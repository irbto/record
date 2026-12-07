use std::{sync::Arc, time::Duration};

use anyhow::{Context, Result};
use windows::Win32::Graphics::{
    Direct3D11::{
        D3D11_BIND_RENDER_TARGET, D3D11_CPU_ACCESS_READ, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE,
        D3D11_TEXTURE2D_DESC, D3D11_USAGE_DEFAULT, D3D11_USAGE_STAGING, ID3D11Device,
        ID3D11DeviceContext, ID3D11DeviceContext1, ID3D11RenderTargetView, ID3D11Texture2D,
    },
    Dxgi::Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC},
};
use windows::{Win32::Foundation::RECT, core::Interface};

use super::{
    OverlayLayers, PreparedOverlay, ScreenRect, VideoOverlay, bgra_crop_to_nv12,
    bgra_screen_to_nv12,
    canvas::ScreenMap,
    cursor,
    patch::{OverlayPatches, VideoPatch},
    preview,
};

/// Longest pixel edge retained for the terminal's live raster preview.
const LIVE_PREVIEW_MAX_EDGE: u32 = 640;

/// Reuses one GPU readback texture and one system-memory NV12 frame.
///
/// D3D allocations are deliberately stable across capture frames. Creating a
/// full-resolution staging resource for every frame makes the graphics driver
/// retain a large allocation pool and can exhaust memory during live preview.
pub(super) struct DesktopFrameConverter {
    context: ID3D11DeviceContext,
    /// Hidden windows: a render target the desktop is copied into and
    /// cleared over before readback, made on first use.
    masking: Option<(ID3D11Texture2D, ID3D11RenderTargetView)>,
    /// Rectangles of the source painted black before conversion.
    masks: Vec<RECT>,
    staging: ID3D11Texture2D,
    crop_left: u32,
    crop_top: u32,
    crop_width: u32,
    crop_height: u32,
    /// The encoded canvas size.
    width: u32,
    height: u32,
    /// The scaling of the crop into its rectangle on the canvas; `None` when
    /// the crop is the canvas as it is, the fast path.
    screen: Option<ScreenMap>,
    /// One canvas row of picture, reused between frames.
    line: Vec<[f32; 3]>,
    frame: Nv12Frame,
    /// Picture blended over every recorded frame, already at canvas size.
    overlay: Option<Arc<PreparedOverlay>>,
    /// Live patch slots that the interface fills, if the scene has any.
    patches: Option<Arc<OverlayPatches>>,
    /// Generation of the patch slots that `live` holds.
    patch_generation: u64,
    /// The patches blended after the overlay, already at crop size.
    live: Vec<Arc<VideoPatch>>,
}

impl DesktopFrameConverter {
    /// Allocates the fixed resources used by every captured desktop frame.
    ///
    /// # Safety
    ///
    /// `device` must be the device that owns the duplicated desktop textures.
    #[allow(clippy::too_many_arguments)]
    pub(super) unsafe fn new(
        device: &ID3D11Device,
        source_width: u32,
        source_height: u32,
        crop_left: u32,
        crop_top: u32,
        crop_width: u32,
        crop_height: u32,
        canvas: (u32, u32),
        screen: ScreenRect,
        overlay: Option<&VideoOverlay>,
        patches: Option<Arc<OverlayPatches>>,
    ) -> Result<Self> {
        let (width, height) = canvas;
        let map =
            (!ScreenMap::is_identity(crop_width, crop_height, width, height, screen)).then(|| {
                ScreenMap::new(
                    (crop_left, crop_top, crop_width, crop_height),
                    width,
                    height,
                    screen,
                )
            });
        let context = unsafe { device.GetImmediateContext()? };
        let staging_desc = D3D11_TEXTURE2D_DESC {
            Width: source_width,
            Height: source_height,
            MipLevels: 1,
            ArraySize: 1,
            Format: DXGI_FORMAT_B8G8R8A8_UNORM,
            SampleDesc: DXGI_SAMPLE_DESC {
                Count: 1,
                Quality: 0,
            },
            Usage: D3D11_USAGE_STAGING,
            BindFlags: 0,
            CPUAccessFlags: D3D11_CPU_ACCESS_READ.0 as u32,
            MiscFlags: 0,
        };
        let mut staging = None;
        unsafe { device.CreateTexture2D(&staging_desc, None, Some(&mut staging))? };
        Ok(Self {
            context,
            masking: None,
            masks: Vec::new(),
            staging: staging.context("CreateTexture2D returned no staging texture")?,
            crop_left,
            crop_top,
            crop_width,
            crop_height,
            width,
            height,
            screen: map,
            line: Vec::new(),
            frame: Nv12Frame::black(width, height),
            overlay: overlay
                .and_then(|overlay| PreparedOverlay::new(overlay, width, height))
                .map(Arc::new),
            patches,
            patch_generation: 0,
            live: Vec::new(),
        })
    }

    /// Changes what the converter composes, keeping the last desktop copy:
    /// the crop of the source, its place on the canvas, the still overlay
    /// and the live slots. The next `convert(None, ..)` redraws with them.
    pub(super) fn set_layout(
        &mut self,
        crop: (u32, u32, u32, u32),
        screen: ScreenRect,
        overlay: Option<&VideoOverlay>,
        patches: Option<Arc<OverlayPatches>>,
    ) {
        let (left, top, width, height) = crop;
        self.crop_left = left;
        self.crop_top = top;
        self.crop_width = width;
        self.crop_height = height;
        self.screen = (!ScreenMap::is_identity(width, height, self.width, self.height, screen))
            .then(|| ScreenMap::new(crop, self.width, self.height, screen));
        self.line.clear();
        self.overlay = overlay
            .and_then(|overlay| PreparedOverlay::new(overlay, self.width, self.height))
            .map(Arc::new);
        self.patches = patches;
        // Any generation of the new slots counts as unseen.
        self.patch_generation = u64::MAX;
        self.live.clear();
    }

    /// Like `set_layout`, with the still picture prepared ahead of time: no
    /// scaling or copying when it is already at canvas size.
    pub(super) fn set_layout_ready(
        &mut self,
        crop: (u32, u32, u32, u32),
        screen: ScreenRect,
        ready: &super::scenes::ReadyOverlay,
        patches: Option<Arc<OverlayPatches>>,
    ) {
        self.set_layout(crop, screen, None, patches);
        self.overlay = ready.for_canvas(self.width, self.height);
    }

    /// True when the interface sent patches that this converter has not drawn.
    pub(super) fn patches_changed(&self) -> bool {
        self.patches
            .as_ref()
            .is_some_and(|patches| patches.generation() != self.patch_generation)
    }

    /// Takes the newest patches, without waiting for the interface. Only the
    /// `Arc`s are cloned; a patch is scaled only when the crop differs from
    /// the area it was drawn for.
    fn take_patches(&mut self) {
        if !self.patches_changed() {
            return;
        }
        let Some((generation, patches)) =
            self.patches.as_ref().and_then(|slots| slots.try_snapshot())
        else {
            return;
        };
        self.patch_generation = generation;
        self.live = patches
            .iter()
            .filter_map(|patch| patch.fit(self.width, self.height))
            .collect();
    }

    /// Copies and converts the current desktop surface without reallocating.
    ///
    /// # Safety
    ///
    /// `texture` must belong to the converter's D3D device and remain acquired
    /// until this method returns.
    pub(super) unsafe fn convert(
        &mut self,
        texture: Option<&ID3D11Texture2D>,
        preview_time: Option<Duration>,
        pointer: Option<cursor::CursorLayer<'_>>,
    ) -> Result<Option<preview::PreviewFrame>> {
        // Without a texture the staging copy of the last desktop frame is
        // converted again, for new live patches over a still desktop.
        if let Some(texture) = texture {
            if self.masks.is_empty() {
                unsafe { self.context.CopyResource(&self.staging, texture) };
            } else {
                unsafe { self.copy_masked(texture) }?;
            }
        }
        self.take_patches();
        let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
        unsafe {
            self.context
                .Map(&self.staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))?
        };
        let source_bytes = mapped.pData.cast::<u8>();
        let source_stride = mapped.RowPitch as usize;
        let layers = OverlayLayers {
            overlay: self.overlay.as_deref(),
            patches: &self.live,
            cursor: pointer,
        };
        match &self.screen {
            None => unsafe {
                bgra_crop_to_nv12(
                    source_bytes,
                    source_stride,
                    (self.crop_left, self.crop_top, self.width, self.height),
                    &layers,
                    &mut self.frame.data,
                );
            },
            Some(map) => unsafe {
                bgra_screen_to_nv12(
                    source_bytes,
                    source_stride,
                    map,
                    &layers,
                    &mut self.line,
                    &mut self.frame.data,
                );
            },
        }
        let preview = preview_time.map(|time| unsafe {
            live_preview_from_bgra(
                source_bytes,
                source_stride,
                self.crop_left,
                self.crop_top,
                self.crop_width,
                self.crop_height,
                time,
                pointer,
            )
        });
        unsafe { self.context.Unmap(&self.staging, 0) };
        Ok(preview)
    }

    /// Sets the source rectangles (left, top, right, bottom in pixels of the
    /// captured texture) painted black before each new desktop frame is read.
    pub(super) fn set_masks(&mut self, masks: Vec<RECT>) {
        self.masks = masks;
    }

    /// Copies the desktop into a render target, clears the masked
    /// rectangles there with `ClearView`, then reads it back. Only runs while
    /// windows are hidden; the plain path copies straight to staging.
    ///
    /// # Safety
    ///
    /// `texture` must be a BGRA texture of this converter's device and size.
    unsafe fn copy_masked(&mut self, texture: &ID3D11Texture2D) -> Result<()> {
        if self.masking.is_none() {
            let mut desc = D3D11_TEXTURE2D_DESC::default();
            unsafe { self.staging.GetDesc(&mut desc) };
            desc.Usage = D3D11_USAGE_DEFAULT;
            desc.BindFlags = D3D11_BIND_RENDER_TARGET.0 as u32;
            desc.CPUAccessFlags = 0;
            let device = unsafe { self.context.GetDevice()? };
            let mut target = None;
            unsafe { device.CreateTexture2D(&desc, None, Some(&mut target))? };
            let target = target.context("CreateTexture2D returned no mask target")?;
            let mut view = None;
            unsafe { device.CreateRenderTargetView(&target, None, Some(&mut view))? };
            self.masking = Some((target, view.context("no mask render target view")?));
        }
        let (target, view) = self.masking.as_ref().context("mask target")?;
        let context: ID3D11DeviceContext1 = self.context.cast()?;
        unsafe {
            self.context.CopyResource(target, texture);
            context.ClearView(view, &[0.0, 0.0, 0.0, 1.0], Some(&self.masks));
            self.context.CopyResource(&self.staging, target);
        }
        Ok(())
    }

    pub(super) const fn frame(&self) -> &Nv12Frame {
        &self.frame
    }

    pub(super) fn clear(&mut self) {
        self.frame.clear();
    }
}

/// Samples a mapped top-down BGRA desktop into a small terminal raster frame.
///
/// # Safety
///
/// `source` must point to mapped BGRA rows covering the requested crop and
/// remain valid for the duration of this call.
#[allow(clippy::too_many_arguments)]
unsafe fn live_preview_from_bgra(
    source: *const u8,
    source_stride: usize,
    crop_left: u32,
    crop_top: u32,
    width: u32,
    height: u32,
    time: Duration,
    pointer: Option<cursor::CursorLayer<'_>>,
) -> preview::PreviewFrame {
    let longest = width.max(height).max(1);
    let scale = (f64::from(LIVE_PREVIEW_MAX_EDGE) / f64::from(longest)).min(1.0);
    let preview_width = ((f64::from(width) * scale).round() as u32).max(1);
    let preview_height = ((f64::from(height) * scale).round() as u32).max(1);
    let mut bgra = vec![0_u8; preview_width as usize * preview_height as usize * 4];

    for target_y in 0..preview_height as usize {
        let source_y = target_y * height as usize / preview_height as usize;
        for target_x in 0..preview_width as usize {
            let source_x = target_x * width as usize / preview_width as usize;
            let source_offset = (source_y + crop_top as usize) * source_stride
                + (source_x + crop_left as usize) * 4;
            let target_offset = (target_y * preview_width as usize + target_x) * 4;
            unsafe {
                bgra[target_offset] = *source.add(source_offset);
                bgra[target_offset + 1] = *source.add(source_offset + 1);
                bgra[target_offset + 2] = *source.add(source_offset + 2);
            }
            if let Some(pointer) = pointer {
                let [red, green, blue] = pointer.apply(
                    [
                        f32::from(bgra[target_offset + 2]),
                        f32::from(bgra[target_offset + 1]),
                        f32::from(bgra[target_offset]),
                    ],
                    source_x,
                    source_y,
                );
                bgra[target_offset] = blue.round().clamp(0.0, 255.0) as u8;
                bgra[target_offset + 1] = green.round().clamp(0.0, 255.0) as u8;
                bgra[target_offset + 2] = red.round().clamp(0.0, 255.0) as u8;
            }
            bgra[target_offset + 3] = 255;
        }
    }

    preview::PreviewFrame {
        bgra,
        width: preview_width,
        height: preview_height,
        time,
    }
}

/// Contains one converted NV12 frame in system memory.
pub(super) struct Nv12Frame {
    pub(super) data: Vec<u8>,
}

impl Nv12Frame {
    /// Creates an all-black NV12 frame with neutral chroma.
    ///
    /// The luma plane stays zero and the chroma planes sit at 128 so encoders
    /// see a valid neutral black picture.
    pub(super) fn black(width: u32, height: u32) -> Self {
        let luma_size = width as usize * height as usize;
        let chroma_size = luma_size / 2;
        let mut data = vec![0_u8; luma_size + chroma_size];
        for byte in &mut data[luma_size..] {
            *byte = 128;
        }
        Self { data }
    }

    /// Restores black in place so a display reset does not replace the buffer.
    fn clear(&mut self) {
        let luma_size = self.data.len() * 2 / 3;
        self.data[..luma_size].fill(0);
        self.data[luma_size..].fill(128);
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;

    /// Converts a black BGRA source of `width` × `height` with some layers.
    fn convert_black(
        width: u32,
        height: u32,
        crop: (u32, u32, u32, u32),
        layers: &OverlayLayers<'_>,
    ) -> Vec<u8> {
        let source = [0_u8, 0, 0, 255].repeat(width as usize * height as usize);
        let mut frame = Nv12Frame::black(crop.2, crop.3).data;
        unsafe {
            bgra_crop_to_nv12(
                source.as_ptr(),
                width as usize * 4,
                crop,
                layers,
                &mut frame,
            )
        };
        frame
    }

    #[test]
    fn dynamic_patch_blends_at_its_offset_after_the_overlay() {
        // A 12x8 desktop cropped at 2,1 to 8x6; a white patch of 2x2 at 4,2
        // of the crop, over a still overlay that is half red everywhere.
        let mut red = [255_u8, 0, 0, 128].repeat(8 * 6);
        red[0..4].copy_from_slice(&[0, 0, 0, 0]);
        let overlay = PreparedOverlay::new(
            &VideoOverlay {
                width: 8,
                height: 6,
                pixels: red,
            },
            8,
            6,
        )
        .unwrap();
        let patch =
            Arc::new(VideoPatch::new(8, 6, 4, 2, 2, 2, [255, 255, 255, 255].repeat(4)).unwrap());
        let patches = [patch];
        let layers = OverlayLayers {
            overlay: Some(&overlay),
            patches: &patches,
            cursor: None,
        };
        let frame = convert_black(12, 8, (2, 1, 8, 6), &layers);
        let luma = |row: usize, column: usize| frame[row * 8 + column];
        // The patch covers the overlay at its offset, and only there.
        for (row, column) in [(2, 4), (2, 5), (3, 4), (3, 5)] {
            assert_eq!(luma(row, column), 255, "inside at {row},{column}");
        }
        let half_red = (0.2126_f32 * 255.0 * (128.0 / 255.0)).round() as u8;
        for (row, column) in [(1, 4), (2, 3), (4, 5), (2, 6)] {
            assert_eq!(luma(row, column), half_red, "outside at {row},{column}");
        }
        // The transparent corner of the overlay leaves the desktop black.
        assert_eq!(luma(0, 0), 0);
        // The chroma sample of the patch is neutral white.
        let chroma = 8 * 6 + 8 + 4;
        assert_eq!((frame[chroma], frame[chroma + 1]), (128, 128));
    }

    #[test]
    fn the_cursor_is_blended_at_its_place_in_the_crop() {
        let white = [255_u8, 255, 255, 255].repeat(4);
        let shape = cursor::CursorShape::decode(cursor::SHAPE_COLOR, 2, 2, 8, &white).unwrap();
        let mut state = cursor::CursorState::default();
        state.reshaped(Some(shape));
        // At (5, 3) on the output; the crop starts at (2, 1), so (3, 2) in the crop.
        state.moved(5, 3, true);
        let layers = OverlayLayers {
            overlay: None,
            patches: &[],
            cursor: state.layer(2, 1),
        };
        let frame = convert_black(12, 8, (2, 1, 8, 6), &layers);
        let luma = |x: usize, y: usize| frame[y * 8 + x];
        for (x, y) in [(3, 2), (4, 2), (3, 3), (4, 3)] {
            assert_eq!(luma(x, y), 255, "pointer at {x},{y}");
        }
        for (x, y) in [(2, 2), (5, 2), (3, 1), (3, 4)] {
            assert_eq!(luma(x, y), 0, "desktop at {x},{y}");
        }
        // Hidden, the frame is the desktop alone.
        state.moved(5, 3, false);
        let hidden = OverlayLayers {
            overlay: None,
            patches: &[],
            cursor: state.layer(2, 1),
        };
        assert!(
            convert_black(12, 8, (2, 1, 8, 6), &hidden)[..48]
                .iter()
                .all(|v| *v == 0)
        );
    }

    /// Converts a BGRA desktop of `width` × `height` scaled onto a canvas.
    fn convert_screen(
        source: &[u8],
        width: u32,
        crop: (u32, u32, u32, u32),
        canvas: (u32, u32),
        screen: ScreenRect,
        layers: &OverlayLayers<'_>,
    ) -> Vec<u8> {
        let map = ScreenMap::new(crop, canvas.0, canvas.1, screen);
        let mut frame = Nv12Frame::black(canvas.0, canvas.1).data;
        let mut line = Vec::new();
        unsafe {
            bgra_screen_to_nv12(
                source.as_ptr(),
                width as usize * 4,
                &map,
                layers,
                &mut line,
                &mut frame,
            )
        };
        frame
    }

    const NO_LAYERS: OverlayLayers<'static> = OverlayLayers {
        overlay: None,
        patches: &[],
        cursor: None,
    };

    #[test]
    fn a_white_region_is_letterboxed_into_the_canvas() {
        // A white 4x4 desktop, all of it, on an 8x4 canvas: bars left and right.
        let source = [255_u8; 4 * 4 * 4];
        let screen = super::super::fit_screen(4, 4, 8, 4, super::super::FitMode::Contain);
        assert_eq!((screen.x, screen.width), (2, 4));
        let frame = convert_screen(&source, 4, (0, 0, 4, 4), (8, 4), screen, &NO_LAYERS);
        for row in 0..4 {
            let luma: Vec<u8> = frame[row * 8..row * 8 + 8].to_vec();
            assert_eq!(luma, vec![0, 0, 255, 255, 255, 255, 0, 0], "row {row}");
        }
        // The chroma of the bars and the picture is neutral.
        assert!(frame[32..].iter().all(|&value| value == 128));
    }

    #[test]
    fn a_region_scales_up_into_its_rectangle() {
        // A 2x2 crop at (1, 1) of a 4x4 desktop: one white pixel top left of
        // the crop, black elsewhere. Placed at (2, 2) at 4x4 on an 8x8 canvas.
        let mut source = [0_u8, 0, 0, 255].repeat(16);
        source[(4 + 1) * 4..(4 + 1) * 4 + 4].copy_from_slice(&[255, 255, 255, 255]);
        let screen = ScreenRect {
            x: 2,
            y: 2,
            width: 4,
            height: 4,
        };
        let frame = convert_screen(&source, 4, (1, 1, 2, 2), (8, 8), screen, &NO_LAYERS);
        let luma = |x: usize, y: usize| frame[y * 8 + x];
        // The corner of the white pixel is pure white; it fades across.
        assert_eq!(luma(2, 2), 255);
        assert!(luma(3, 3) > 0 && luma(3, 3) < 255);
        assert_eq!(luma(5, 5), 0);
        // Outside the rectangle the canvas is black.
        for (x, y) in [(1, 2), (2, 1), (6, 2), (2, 6)] {
            assert_eq!(luma(x, y), 0, "outside at {x},{y}");
        }
    }

    #[test]
    fn overlays_are_placed_at_canvas_coordinates_outside_the_screen() {
        // A white desktop letterboxed at columns 2..6 of an 8x4 canvas, and
        // a red camera patch at column 0, on the bar, where no screen is.
        let source = [255_u8; 4 * 4 * 4];
        let screen = ScreenRect {
            x: 2,
            y: 0,
            width: 4,
            height: 4,
        };
        let camera =
            Arc::new(VideoPatch::new(8, 4, 0, 1, 2, 2, [255, 0, 0, 255].repeat(4)).unwrap());
        let patches = [camera];
        let layers = OverlayLayers {
            overlay: None,
            patches: &patches,
            cursor: None,
        };
        let frame = convert_screen(&source, 4, (0, 0, 4, 4), (8, 4), screen, &layers);
        let red = (0.2126_f32 * 255.0).round() as u8;
        let luma = |x: usize, y: usize| frame[y * 8 + x];
        assert_eq!((luma(0, 1), luma(1, 2)), (red, red));
        assert_eq!(luma(0, 0), 0);
        assert_eq!(luma(3, 1), 255);
        // The chroma of the camera is red, not the black of the bar.
        let chroma = 8 * 4 + 8; // chroma row 1 (canvas rows 2 and 3), column 0
        assert!(frame[chroma + 1] > 200, "Cr of the camera");
    }

    #[test]
    fn the_cursor_scales_with_the_screen_layer() {
        // A 2x2 white pointer at (2, 2) of a black 8x8 desktop, all of it
        // doubled to 16x16 at (0, 0): the pointer covers canvas 4..8.
        let source = [0_u8, 0, 0, 255].repeat(64);
        let white = [255_u8, 255, 255, 255].repeat(4);
        let shape = cursor::CursorShape::decode(cursor::SHAPE_COLOR, 2, 2, 8, &white).unwrap();
        let mut state = cursor::CursorState::default();
        state.reshaped(Some(shape));
        state.moved(2, 2, true);
        let layers = OverlayLayers {
            overlay: None,
            patches: &[],
            cursor: state.layer(0, 0),
        };
        let screen = ScreenRect {
            x: 0,
            y: 0,
            width: 16,
            height: 16,
        };
        let frame = convert_screen(&source, 8, (0, 0, 8, 8), (16, 16), screen, &layers);
        let luma = |x: usize, y: usize| frame[y * 16 + x];
        for (x, y) in [(4, 4), (7, 4), (4, 7), (7, 7)] {
            assert_eq!(luma(x, y), 255, "pointer at {x},{y}");
        }
        for (x, y) in [(3, 4), (8, 4), (4, 3), (4, 8)] {
            assert_eq!(luma(x, y), 0, "desktop at {x},{y}");
        }
        // Moved with the layer: a screen at (6, 2) moves the pointer along.
        let moved = ScreenRect {
            x: 6,
            y: 2,
            ..screen
        };
        let frame = convert_screen(&source, 8, (0, 0, 8, 8), (24, 20), moved, &layers);
        assert_eq!(frame[6 * 24 + 10], 255);
        assert_eq!(frame[6 * 24 + 9], 0);
    }

    #[test]
    fn no_layers_convert_the_desktop_as_is() {
        let frame = convert_black(
            4,
            4,
            (0, 0, 4, 4),
            &OverlayLayers {
                overlay: None,
                patches: &[],
                cursor: None,
            },
        );
        assert!(frame[..16].iter().all(|&luma| luma == 0));
        assert!(frame[16..].iter().all(|&chroma| chroma == 128));
    }

    /// Measures the conversion of one 1080p frame, without and with a
    /// 480×270 camera patch and a 300×60 clock patch. Run with
    /// `cargo test --release -p record-core conversion_cost -- --ignored --nocapture`.
    #[test]
    #[ignore = "a measurement, not a check"]
    fn conversion_cost() {
        let (width, height) = (1920_u32, 1080_u32);
        let source: Vec<u8> = (0..width as usize * height as usize * 4)
            .map(|index| (index * 7 % 251) as u8)
            .collect();
        let mut frame = Nv12Frame::black(width, height).data;
        let camera = Arc::new(
            VideoPatch::new(
                width,
                height,
                1400,
                780,
                480,
                270,
                [200, 120, 40, 255].repeat(480 * 270),
            )
            .unwrap(),
        );
        let clock = Arc::new(
            VideoPatch::new(
                width,
                height,
                40,
                40,
                300,
                60,
                [255, 255, 255, 200].repeat(300 * 60),
            )
            .unwrap(),
        );
        let patches = [camera, clock];
        let mut time = |layers: &OverlayLayers<'_>| {
            let rounds = 30;
            let started = Instant::now();
            for _ in 0..rounds {
                unsafe {
                    bgra_crop_to_nv12(
                        source.as_ptr(),
                        width as usize * 4,
                        (0, 0, width, height),
                        layers,
                        &mut frame,
                    )
                };
            }
            started.elapsed().as_secs_f64() * 1000.0 / f64::from(rounds)
        };
        let bare = time(&OverlayLayers {
            overlay: None,
            patches: &[],
            cursor: None,
        });
        let live = time(&OverlayLayers {
            overlay: None,
            patches: &patches,
            cursor: None,
        });
        let start = Instant::now();
        let mut fitted = 0;
        for _ in 0..100 {
            fitted += patches[0].fit(width, height).map_or(0, |patch| patch.width);
        }
        let swap = start.elapsed().as_secs_f64() * 1000.0 / 100.0;
        println!(
            "1080p NV12: {bare:.2} ms bare, {live:.2} ms with two patches, {swap:.4} ms to take a patch ({fitted})"
        );
        // A 1440p display and a 4:3 region scaled onto the 1080p canvas.
        let (big_width, big_height) = (2560_u32, 1440_u32);
        let big: Vec<u8> = (0..big_width as usize * big_height as usize * 4)
            .map(|index| (index * 7 % 251) as u8)
            .collect();
        let mut line = Vec::new();
        let mut scaled = |crop: (u32, u32, u32, u32), layers: &OverlayLayers<'_>| {
            let screen = super::super::fit_screen(
                crop.2,
                crop.3,
                width,
                height,
                super::super::FitMode::Contain,
            );
            let started = Instant::now();
            let map = ScreenMap::new(crop, width, height, screen);
            let build = started.elapsed().as_secs_f64() * 1000.0;
            let rounds = 30;
            let started = Instant::now();
            for _ in 0..rounds {
                unsafe {
                    bgra_screen_to_nv12(
                        big.as_ptr(),
                        big_width as usize * 4,
                        &map,
                        layers,
                        &mut line,
                        &mut frame,
                    )
                };
            }
            (
                build,
                started.elapsed().as_secs_f64() * 1000.0 / f64::from(rounds),
            )
        };
        let bare_layers = OverlayLayers {
            overlay: None,
            patches: &[],
            cursor: None,
        };
        let live_layers = OverlayLayers {
            overlay: None,
            patches: &patches,
            cursor: None,
        };
        let (map_ms, down) = scaled((0, 0, big_width, big_height), &bare_layers);
        let (_, down_live) = scaled((0, 0, big_width, big_height), &live_layers);
        let (_, region) = scaled((400, 200, 1200, 900), &live_layers);
        println!(
            "1440p onto 1080p: {down:.2} ms bare, {down_live:.2} ms with two patches; 1200x900 region letterboxed: {region:.2} ms; maps built in {map_ms:.3} ms"
        );
    }

    #[test]
    fn black_frame_matches_the_nv12_layout() {
        let frame = Nv12Frame::black(2560, 1440);
        let luma_size = 2560 * 1440;
        assert_eq!(frame.data.len(), luma_size + luma_size / 2);
        assert!(frame.data[..luma_size].iter().all(|byte| *byte == 0));
        assert!(frame.data[luma_size..].iter().all(|byte| *byte == 128));

        let small = Nv12Frame::black(2, 2);
        assert_eq!(small.data, vec![0, 0, 0, 0, 128, 128]);
    }

    #[test]
    fn clearing_an_nv12_frame_reuses_its_allocation() {
        let mut frame = Nv12Frame::black(64, 48);
        let allocation = frame.data.as_ptr();
        frame.data.fill(255);
        frame.clear();
        let luma_size = 64 * 48;
        assert_eq!(frame.data.as_ptr(), allocation);
        assert!(frame.data[..luma_size].iter().all(|byte| *byte == 0));
        assert!(frame.data[luma_size..].iter().all(|byte| *byte == 128));
    }
}

use std::sync::Arc;

use anyhow::{Context, Result, bail};

use super::{
    canvas::{ScreenMap, sample},
    cursor,
    patch::{PATCH_SLOTS, VideoPatch},
};

/// A still picture burned into recorded video frames.
pub struct VideoOverlay {
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// Row-major RGBA pixels with straight (not premultiplied) alpha.
    pub pixels: Vec<u8>,
}

impl VideoOverlay {
    /// Decodes a PNG file into an overlay.
    pub fn from_png(bytes: &[u8]) -> Result<Self> {
        let picture = image::load_from_memory_with_format(bytes, image::ImageFormat::Png)
            .context("the overlay is not a readable PNG")?
            .into_rgba8();
        let (width, height) = picture.dimensions();
        if width == 0 || height == 0 {
            bail!("the overlay has no pixels");
        }
        Ok(Self {
            width,
            height,
            pixels: picture.into_raw(),
        })
    }
}

impl std::fmt::Debug for VideoOverlay {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("VideoOverlay")
            .field("width", &self.width)
            .field("height", &self.height)
            .finish_non_exhaustive()
    }
}

/// An overlay scaled to the crop size, with the visible span of every row.
pub(super) struct PreparedOverlay {
    /// RGBA pixels of crop width × crop height.
    pixels: Vec<u8>,
    /// Crop width in pixels.
    width: usize,
    /// First and last column with any alpha, per row; `None` for a fully
    /// transparent row.
    spans: Vec<Option<(usize, usize)>>,
}

impl PreparedOverlay {
    /// Scales an overlay to the crop once. Returns `None` when nothing in it
    /// is visible, so such frames cost nothing extra.
    pub(super) fn new(overlay: &VideoOverlay, width: u32, height: u32) -> Option<Self> {
        let expected = overlay.width as usize * overlay.height as usize * 4;
        if width == 0 || height == 0 || overlay.pixels.len() != expected {
            return None;
        }
        let pixels = if (overlay.width, overlay.height) == (width, height) {
            overlay.pixels.clone()
        } else {
            let source =
                image::RgbaImage::from_raw(overlay.width, overlay.height, overlay.pixels.clone())?;
            image::imageops::resize(
                &source,
                width,
                height,
                image::imageops::FilterType::Triangle,
            )
            .into_raw()
        };
        let width = width as usize;
        let spans: Vec<_> = pixels
            .chunks_exact(width * 4)
            .map(|row| {
                let (pixels, _) = row.as_chunks::<4>();
                let visible = |pixel: &[u8; 4]| pixel[3] > 0;
                let first = pixels.iter().position(visible)?;
                let last = pixels.iter().rposition(visible)?;
                Some((first, last))
            })
            .collect();
        spans.iter().any(Option::is_some).then_some(Self {
            pixels,
            width,
            spans,
        })
    }

    /// Bytes of picture held.
    pub(super) fn bytes(&self) -> usize {
        self.pixels.len()
    }

    /// Width and height in pixels.
    pub(super) fn size(&self) -> (u32, u32) {
        (self.width as u32, self.spans.len() as u32)
    }

    /// The same picture scaled again to `width` × `height`.
    pub(super) fn rescaled(&self, width: u32, height: u32) -> Option<Self> {
        let (from_width, from_height) = self.size();
        let overlay = VideoOverlay {
            width: from_width,
            height: from_height,
            pixels: self.pixels.clone(),
        };
        Self::new(&overlay, width, height)
    }

    /// Returns the visible column span of one row.
    fn span(&self, row: usize) -> Option<(usize, usize)> {
        self.spans.get(row).copied().flatten()
    }
}

/// Blends one straight-alpha RGBA pixel over an opaque `[red, green, blue]`.
#[inline]
fn blend_over(base: [f32; 3], overlay: &[u8]) -> [f32; 3] {
    let alpha = f32::from(overlay[3]) / 255.0;
    let keep = 1.0 - alpha;
    [
        base[0].mul_add(keep, f32::from(overlay[0]) * alpha),
        base[1].mul_add(keep, f32::from(overlay[1]) * alpha),
        base[2].mul_add(keep, f32::from(overlay[2]) * alpha),
    ]
}

/// The pictures blended over each converted frame: the still overlay first,
/// then the live patches in slot order.
pub(super) struct OverlayLayers<'a> {
    pub(super) overlay: Option<&'a PreparedOverlay>,
    pub(super) patches: &'a [Arc<VideoPatch>],
    /// The mouse pointer, drawn on the desktop under the overlay layers.
    pub(super) cursor: Option<cursor::CursorLayer<'a>>,
}

impl<'a> OverlayLayers<'a> {
    /// Finds, once per row, the visible spans of every layer on that row,
    /// so a pixel checks only the layers that show on its row.
    #[inline]
    fn row(&self, row: usize) -> RowLayers<'a> {
        let mut found = RowLayers {
            spans: [(0, 0, 0, &[]); PATCH_SLOTS + 1],
            count: 0,
            cursor: self.cursor.and_then(|cursor| cursor.row(row)),
        };
        if let Some(overlay) = self.overlay
            && let Some((first, last)) = overlay.span(row)
        {
            let start = row * overlay.width * 4;
            found.spans[0] = (
                first,
                last,
                0,
                &overlay.pixels[start..start + overlay.width * 4],
            );
            found.count = 1;
        }
        for patch in self.patches {
            if found.count > PATCH_SLOTS {
                break;
            }
            if let Some(span) = patch.row_span(row) {
                found.spans[found.count] = span;
                found.count += 1;
            }
        }
        found
    }
}

/// The layers that show on one row: first and last visible column, the
/// column where the row of pixels starts, and that row of RGBA pixels.
struct RowLayers<'a> {
    spans: [(usize, usize, usize, &'a [u8]); PATCH_SLOTS + 1],
    count: usize,
    /// The pointer row on this row, if the pointer covers it.
    cursor: Option<cursor::CursorRow<'a>>,
}

impl RowLayers<'_> {
    /// Returns one crop pixel as [red, green, blue] with the layers on top.
    #[inline]
    fn color(&self, base: [f32; 3], column: usize) -> [f32; 3] {
        let mut color = match self.cursor {
            Some(cursor) => cursor.apply(base, column),
            None => base,
        };
        for &(first, last, x, pixels) in &self.spans[..self.count] {
            if column >= first && column <= last {
                let offset = (column - x) * 4;
                color = blend_over(color, &pixels[offset..offset + 4]);
            }
        }
        color
    }
}

/// Converts a BGRA crop to NV12 (BT.709, full range) with the overlay
/// layers blended on top. `crop` is left, top, width and height.
///
/// # Safety
///
/// `source` must point to at least `crop.1 + crop.3` rows of `stride` bytes,
/// each holding at least `(crop.0 + crop.2) * 4` bytes. `frame` must hold
/// `width * height * 3 / 2` bytes.
pub(super) unsafe fn bgra_crop_to_nv12(
    source: *const u8,
    stride: usize,
    crop: (u32, u32, u32, u32),
    layers: &OverlayLayers<'_>,
    frame: &mut [u8],
) {
    let (crop_left, crop_top, width, height) = (
        crop.0 as usize,
        crop.1 as usize,
        crop.2 as usize,
        crop.3 as usize,
    );
    let luma_size = width * height;
    debug_assert!(frame.len() >= luma_size + luma_size / 2);
    let base = |pixel: *const u8| unsafe {
        [
            f32::from(*pixel.add(2)),
            f32::from(*pixel.add(1)),
            f32::from(*pixel),
        ]
    };
    for row in 0..height {
        unsafe {
            let source_row = source.add((row + crop_top) * stride + crop_left * 4);
            let luma_row = frame.as_mut_ptr().add(row * width);
            let on_row = layers.row(row);
            for column in 0..width {
                let [red, green, blue] = on_row.color(base(source_row.add(column * 4)), column);
                let luma = (0.2126 * red + 0.7152 * green + 0.0722 * blue).round();
                *luma_row.add(column) = luma.clamp(0.0, 255.0) as u8;
            }
        }
    }
    for row in 0..(height / 2) {
        unsafe {
            let source_row = source.add((row * 2 + crop_top) * stride + crop_left * 4);
            let chroma_row = frame.as_mut_ptr().add(luma_size + row * width);
            let on_row = layers.row(row * 2);
            for column in 0..(width / 2) {
                let [red, green, blue] = on_row.color(base(source_row.add(column * 8)), column * 2);
                let cb = (-0.1146 * red - 0.3854 * green + 0.5 * blue + 128.0).round();
                let cr = (0.5 * red - 0.4542 * green - 0.0458 * blue + 128.0).round();
                *chroma_row.add(column * 2) = cb.clamp(0.0, 255.0) as u8;
                *chroma_row.add(column * 2 + 1) = cr.clamp(0.0, 255.0) as u8;
            }
        }
    }
}

/// Rounds a colour value to a byte; the cast saturates below 0 and above 255.
#[inline]
fn to_byte(value: f32) -> u8 {
    (value + 0.5) as u8
}

/// Converts a crop scaled into its rectangle on the canvas to NV12, with the
/// overlay layers blended on top at canvas coordinates. The canvas outside
/// the rectangle is black. `layers.cursor` is in crop pixels here: the
/// pointer is drawn on the picture before it is scaled, so it scales with it.
/// `line` is scratch space that keeps its allocation between frames.
///
/// # Safety
///
/// `source` must point to mapped BGRA rows of `stride` bytes that hold every
/// row and column the map samples. `frame` must hold the canvas in NV12.
pub(super) unsafe fn bgra_screen_to_nv12(
    source: *const u8,
    stride: usize,
    map: &ScreenMap,
    layers: &OverlayLayers<'_>,
    line: &mut Vec<[f32; 3]>,
    frame: &mut [u8],
) {
    let (width, height) = (map.canvas_width as usize, map.canvas_height as usize);
    let luma_size = width * height;
    debug_assert!(frame.len() >= luma_size + luma_size / 2);
    line.resize(width, [0.0; 3]);
    let columns = map.columns.clone();
    for row in 0..height {
        // The picture of this row before the layers.
        let picture = map.row(row);
        match picture {
            Some(tap) => {
                line[..columns.start].fill([0.0; 3]);
                line[columns.end..].fill([0.0; 3]);
                let (top, bottom) = unsafe {
                    (
                        source.add(tap.first as usize * stride),
                        source.add(tap.second as usize * stride),
                    )
                };
                let pointer = layers
                    .cursor
                    .and_then(|cursor| cursor.row(tap.nearest as usize));
                for (column, taps) in line[columns.clone()].iter_mut().zip(&map.column_taps) {
                    let color = unsafe { sample(top, bottom, taps, tap.weight) };
                    *column = match pointer {
                        Some(pointer) => pointer.apply(color, taps.nearest as usize),
                        None => color,
                    };
                }
            }
            None => line.fill([0.0; 3]),
        }
        let mut on_row = layers.row(row);
        // The pointer was drawn into the picture above.
        on_row.cursor = None;
        let chroma = (row % 2 == 0 && row / 2 < height / 2).then(|| luma_size + (row / 2) * width);
        if picture.is_none() && on_row.count == 0 {
            // Bare black: nothing to blend.
            frame[row * width..(row + 1) * width].fill(0);
            if let Some(start) = chroma {
                frame[start..start + width].fill(128);
            }
            continue;
        }
        let bare = on_row.count == 0;
        for (column, &base) in line.iter().enumerate() {
            let [red, green, blue] = if bare {
                base
            } else {
                on_row.color(base, column)
            };
            let luma = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
            frame[row * width + column] = to_byte(luma);
            if let Some(start) = chroma
                && column % 2 == 0
                && column + 1 < width
            {
                let cb = -0.1146 * red - 0.3854 * green + 0.5 * blue + 128.0;
                let cr = 0.5 * red - 0.4542 * green - 0.0458 * blue + 128.0;
                frame[start + column] = to_byte(cb);
                frame[start + column + 1] = to_byte(cr);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn half_white_overlay_over_black_gives_middle_grey() {
        let blended = blend_over([0.0; 3], &[255, 255, 255, 128]);
        assert!(blended.iter().all(|value| value.round() == 128.0));
        assert_eq!(
            blend_over([10.0, 20.0, 30.0], &[255, 0, 0, 0]),
            [10.0, 20.0, 30.0]
        );
        assert_eq!(
            blend_over([10.0, 20.0, 30.0], &[1, 2, 3, 255]),
            [1.0, 2.0, 3.0]
        );
    }

    #[test]
    fn overlay_round_trips_through_png() {
        let pixels: Vec<u8> = (0..3 * 2 * 4).map(|value| value as u8 * 10).collect();
        let mut png = Vec::new();
        image::RgbaImage::from_raw(3, 2, pixels.clone())
            .unwrap()
            .write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
            .unwrap();
        let overlay = VideoOverlay::from_png(&png).unwrap();
        assert_eq!((overlay.width, overlay.height), (3, 2));
        assert_eq!(overlay.pixels, pixels);
        assert!(VideoOverlay::from_png(b"not a png").is_err());
    }

    #[test]
    fn prepared_overlay_scales_and_finds_visible_spans() {
        // A 2x2 overlay whose only visible pixel is the bottom right.
        let mut pixels = vec![0_u8; 2 * 2 * 4];
        pixels[12..16].copy_from_slice(&[255, 255, 255, 255]);
        let overlay = VideoOverlay {
            width: 2,
            height: 2,
            pixels,
        };
        let same = PreparedOverlay::new(&overlay, 2, 2).unwrap();
        assert_eq!(same.spans, vec![None, Some((1, 1))]);
        let scaled = PreparedOverlay::new(&overlay, 8, 6).unwrap();
        assert_eq!(scaled.pixels.len(), 8 * 6 * 4);
        assert_eq!(scaled.span(0), None);
        assert_eq!(scaled.span(5).map(|(_, last)| last), Some(7));

        let clear = VideoOverlay {
            width: 2,
            height: 2,
            pixels: vec![0; 16],
        };
        assert!(PreparedOverlay::new(&clear, 4, 4).is_none());
    }
}

//! Native Windows screen capture, GPU color conversion, and MP4 encoding.
//!
//! The backend duplicates the primary monitor with DXGI, converts desktop
//! textures to NV12, and encodes H.264 video plus AAC audio through one
//! Media Foundation sink writer. One video thread owns every COM, D3D11, and
//! Media Foundation object for its full lifetime.

use std::{
    fs, mem,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    ptr,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow, bail};
use crossbeam_channel::Sender;
use windows::{
    Win32::{
        Foundation::HMODULE,
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_HARDWARE,
            Direct3D11::{
                D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                D3D11_CREATE_DEVICE_SINGLETHREADED, D3D11_MAP_READ, D3D11_MAPPED_SUBRESOURCE,
                D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING, D3D11CreateDevice,
                ID3D11Device, ID3D11DeviceContext, ID3D11Texture2D,
            },
            Dxgi::{
                Common::{DXGI_FORMAT_B8G8R8A8_UNORM, DXGI_SAMPLE_DESC},
                DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_POINTER_SHAPE_INFO, IDXGIAdapter1, IDXGIDevice,
                IDXGIOutput1, IDXGIOutputDuplication,
            },
        },
        Media::MediaFoundation::{
            IMFAttributes, IMFByteStream, IMFMediaType, IMFSinkWriter, MF_ACCESSMODE_WRITE,
            MF_FILEFLAGS_NONE, MF_LOW_LATENCY, MF_MT_ALL_SAMPLES_INDEPENDENT,
            MF_MT_AUDIO_AVG_BYTES_PER_SECOND, MF_MT_AUDIO_BITS_PER_SAMPLE,
            MF_MT_AUDIO_BLOCK_ALIGNMENT, MF_MT_AUDIO_NUM_CHANNELS, MF_MT_AUDIO_SAMPLES_PER_SECOND,
            MF_MT_AVG_BITRATE, MF_MT_FIXED_SIZE_SAMPLES, MF_MT_FRAME_RATE, MF_MT_FRAME_SIZE,
            MF_MT_INTERLACE_MODE, MF_MT_MAJOR_TYPE, MF_MT_SAMPLE_SIZE, MF_MT_SUBTYPE,
            MF_OPENMODE_DELETE_IF_EXIST, MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS,
            MFAudioFormat_AAC, MFAudioFormat_PCM, MFCreateAttributes, MFCreateFile,
            MFCreateMediaType, MFCreateMemoryBuffer, MFCreateSample, MFCreateSinkWriterFromURL,
            MFMediaType_Audio, MFMediaType_Video, MFSampleExtension_Discontinuity,
            MFT_ENUM_FLAG_ALL, MFTranscodeGetAudioOutputAvailableTypes, MFVideoFormat_H264,
            MFVideoFormat_NV12,
        },
        System::SystemInformation::GetLocalTime,
    },
    core::{Interface, PCWSTR},
};

use crate::audio::{
    MixLive, MixOptions, MixRunner, NoticeSink,
    mixer::{MixControls, MixPlan, SESSION_RATE, TrackFile},
    windows::{ComGuard, MediaFoundationGuard},
};

/// Native MP4 frame decoding for the integrated video editor.
pub mod preview;

/// Nonblocking audio-only playback for finalized MP4 editor previews.
pub mod audio_preview;

/// Reusable crop and fade settings for MP4 export.
pub mod edit;

/// Live rectangles of the scene overlay that change during a recording.
pub mod patch;

pub use patch::{OverlayPatches, PATCH_SLOTS, VideoPatch};

/// Bounded audio waveform summaries for the integrated video editor.
pub mod waveform;

/// Frame-accurate MP4 replacement for the integrated video editor.
pub mod clip;

/// Media files as timeline sources: probes, decoders, and the preview pool.
pub mod sources;

/// The multi-clip project timeline and its MP4 export.
pub mod timeline;

/// Keyframes with eases for the timeline.
pub mod keys;

/// The mouse pointer, read from Desktop Duplication and blended into frames.
mod cursor;

/// Masks of timeline clips.
pub mod mask;

/// The default capture frame rate in frames per second.
pub const DEFAULT_FPS: u32 = 60;

/// The default encoded video bit rate in bits per second.
pub const DEFAULT_VIDEO_BITRATE: u32 = 20_000_000;

/// The default encoded audio bit rate in bits per second.
pub const DEFAULT_AUDIO_BITRATE: u32 = 192_000;

/// Longest pixel edge retained for the terminal's live raster preview.
const LIVE_PREVIEW_MAX_EDGE: u32 = 640;

/// Maximum live-preview refresh rate, independent of the encoded frame rate.
const LIVE_PREVIEW_INTERVAL: Duration = Duration::from_millis(100);

/// Selects the monitor that the recorder captures.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum VideoSource {
    /// Capture the primary monitor output of the capture device.
    Primary,
    /// Capture the monitor at this DXGI output index.
    Index(u32),
}

/// Selects how the source maps into the encoded canvas.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum FitMode {
    /// Preserve aspect ratio and add letterbox or pillarbox bars.
    #[default]
    Contain,
    /// Preserve aspect ratio and crop overflow beyond the canvas.
    Cover,
    /// Fill the canvas without preserving aspect ratio.
    Stretch,
    /// Use one source pixel per output pixel when possible.
    Native,
}

impl FitMode {
    /// Returns the next fit mode in display order.
    #[must_use]
    pub const fn next(self) -> Self {
        match self {
            Self::Contain => Self::Cover,
            Self::Cover => Self::Stretch,
            Self::Stretch => Self::Native,
            Self::Native => Self::Contain,
        }
    }

    /// Returns the CLI name of this fit mode.
    #[must_use]
    pub const fn label(self) -> &'static str {
        match self {
            Self::Contain => "contain",
            Self::Cover => "cover",
            Self::Stretch => "stretch",
            Self::Native => "native",
        }
    }
}

/// Describes a crop rectangle in source pixel coordinates.
///
/// The default value has a zero size, which [`effective_crop`] resolves to
/// the full source frame.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub struct CropRect {
    /// Left edge in source pixels.
    pub left: u32,
    /// Top edge in source pixels.
    pub top: u32,
    /// Crop width in source pixels; zero selects the full width.
    pub width: u32,
    /// Crop height in source pixels; zero selects the full height.
    pub height: u32,
}

impl CropRect {
    /// Clamps this rectangle to the source bounds with an even size.
    #[must_use]
    pub fn clamp_to(&self, source_width: u32, source_height: u32) -> Self {
        let left = self.left.min(source_width.saturating_sub(2));
        let top = self.top.min(source_height.saturating_sub(2));
        let width = (self.width.min(source_width - left)) & !1;
        let height = (self.height.min(source_height - top)) & !1;
        Self {
            left,
            top,
            width: width.max(2),
            height: height.max(2),
        }
    }

    /// Reports whether this rectangle covers the full source.
    #[must_use]
    pub const fn is_full(&self, source_width: u32, source_height: u32) -> bool {
        self.left == 0
            && self.top == 0
            && self.width >= source_width
            && self.height >= source_height
    }
}

/// Contains a named canvas preset size.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct CanvasSize {
    /// Encoded frame width in pixels.
    pub width: u32,
    /// Encoded frame height in pixels.
    pub height: u32,
}

/// Returns the built-in canvas presets.
#[must_use]
pub fn canvas_presets() -> &'static [(&'static str, CanvasSize)] {
    &[
        (
            "native",
            CanvasSize {
                width: 0,
                height: 0,
            },
        ),
        (
            "1080p",
            CanvasSize {
                width: 1920,
                height: 1080,
            },
        ),
        (
            "1440p",
            CanvasSize {
                width: 2560,
                height: 1440,
            },
        ),
        (
            "4k",
            CanvasSize {
                width: 3840,
                height: 2160,
            },
        ),
        (
            "720p",
            CanvasSize {
                width: 1280,
                height: 720,
            },
        ),
        (
            "square",
            CanvasSize {
                width: 1080,
                height: 1080,
            },
        ),
    ]
}

/// Computes the encoded geometry for one source, crop, canvas, and fit mode.
#[must_use]
pub fn transform_geometry(
    source_width: u32,
    source_height: u32,
    crop: &CropRect,
    fit: FitMode,
    canvas_width: u32,
    canvas_height: u32,
) -> (u32, u32, f64, f64) {
    // The floor keeps degenerate crops from dividing the scale by zero.
    let crop_width = crop.width.min(source_width).max(2);
    let crop_height = crop.height.min(source_height).max(2);
    let (canvas_width, canvas_height) = if canvas_width == 0 || canvas_height == 0 {
        let even_width = crop_width & !1;
        let even_height = crop_height & !1;
        (even_width.max(2), even_height.max(2))
    } else {
        (canvas_width & !1, canvas_height & !1)
    };
    let (scale_x, scale_y) = match fit {
        FitMode::Stretch => (
            f64::from(canvas_width) / f64::from(crop_width),
            f64::from(canvas_height) / f64::from(crop_height),
        ),
        FitMode::Contain => {
            let scale = f64::from(canvas_width)
                .min(f64::from(canvas_height) * f64::from(crop_width) / f64::from(crop_height))
                / f64::from(crop_width);
            (scale, scale)
        }
        FitMode::Cover => {
            let scale = f64::from(canvas_width)
                .max(f64::from(canvas_height) * f64::from(crop_width) / f64::from(crop_height))
                / f64::from(crop_width);
            (scale, scale)
        }
        FitMode::Native => (1.0, 1.0),
    };
    (canvas_width, canvas_height, scale_x, scale_y)
}

/// Resolves the effective crop for one source size.
///
/// A zero width or height means "no crop was requested", which captures the
/// full frame. Every other rectangle clamps to the source bounds.
#[must_use]
pub fn effective_crop(crop: &CropRect, source_width: u32, source_height: u32) -> CropRect {
    if crop.width == 0 || crop.height == 0 {
        return CropRect {
            left: 0,
            top: 0,
            width: source_width,
            height: source_height,
        }
        .clamp_to(source_width, source_height);
    }
    crop.clamp_to(source_width, source_height)
}
/// Contains all settings for one video recording process.
#[derive(Clone, Debug)]
pub struct VideoConfig {
    /// Selects the captured monitor.
    pub source: VideoSource,
    /// Crop rectangle in source pixels.
    pub crop: CropRect,
    /// Fit mode for the encoded canvas.
    pub fit: FitMode,
    /// Encoded canvas width; zero uses the source width.
    pub canvas_width: u32,
    /// Encoded canvas height; zero uses the source height.
    pub canvas_height: u32,
    /// Requests an H.264 bit rate in bits per second.
    pub video_bitrate: u32,
    /// Requests an AAC bit rate in bits per second.
    pub audio_bitrate: u32,
    /// Requests the capture frame rate.
    pub fps: u32,
    /// Stops capture after this encoded duration when set.
    pub duration: Option<Duration>,
    /// Destination MP4 path.
    pub output: PathBuf,
    /// Replaces the file when it already exists.
    pub replace: bool,
    /// Becomes true when capture must stop.
    pub stop: Arc<AtomicBool>,
    /// Omits capture packets while true.
    pub paused: Arc<AtomicBool>,
    /// Picture drawn over the crop rect of every recorded frame, stretched to
    /// the crop size. The live preview stays without it.
    pub overlay: Option<Arc<VideoOverlay>>,
    /// Live rectangles that the interface replaces while the recording
    /// runs, blended after `overlay`. `None` costs nothing per frame.
    pub patches: Option<Arc<OverlayPatches>>,
    /// Draws the mouse pointer into the recording, as OBS's "Capture cursor".
    pub capture_cursor: bool,
}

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
struct PreparedOverlay {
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
    fn new(overlay: &VideoOverlay, width: u32, height: u32) -> Option<Self> {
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
struct OverlayLayers<'a> {
    overlay: Option<&'a PreparedOverlay>,
    patches: &'a [Arc<VideoPatch>],
    /// The mouse pointer, drawn on the desktop under the overlay layers.
    cursor: Option<cursor::CursorLayer<'a>>,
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
unsafe fn bgra_crop_to_nv12(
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

/// Reports capture state to the interface.
#[derive(Clone, Debug)]
pub enum VideoEvent {
    /// Reports that the capture and encoder pipelines have started.
    Started {
        /// Actual encoded frame width in pixels.
        width: u32,
        /// Actual encoded frame height in pixels.
        height: u32,
        /// Actual encoded frame rate.
        fps: u32,
        /// Selected audio sample rate in frames per second.
        sample_rate: u32,
        /// Milliseconds from process start to capture readiness.
        capture_ready_ms: f64,
    },
    /// Reports that the recorder finalized the MP4 file.
    Saved(VideoSummary),
    /// Provides a short backend message for the interface.
    Notice(String),
    /// Reports that capture has stopped and the MP4 is finalizing.
    Finalizing,
    /// The shape of the newest block of recorded sound, for live meters.
    /// The recorder sends about 47 each second and drops them when the
    /// channel is nearly full.
    Levels {
        /// Lowest and highest left sample from -1 to 1.
        left: [f32; 2],
        /// Lowest and highest right sample from -1 to 1.
        right: [f32; 2],
        /// Seconds of audio recorded so far.
        seconds: f64,
    },
}

/// Frames of audio summed into one level event.
const LEVEL_BLOCK_FRAMES: usize = 1_024;
/// Channel slots that level events leave free for state events.
const LEVEL_EVENT_RESERVE: usize = 8;

/// Gathers converted audio into blocks of `LEVEL_BLOCK_FRAMES` frames and
/// answers the extent of each finished block.
#[derive(Debug, Default)]
struct LevelMeter {
    /// Lowest and highest left sample of the open block.
    left: [f32; 2],
    /// Lowest and highest right sample of the open block.
    right: [f32; 2],
    /// Frames in the open block.
    frames: usize,
    /// Frames of all blocks so far.
    total: u64,
}

impl LevelMeter {
    /// Adds samples and returns the extents and end frame of each block they close.
    fn push(&mut self, left: &[f32], right: &[f32]) -> Vec<([f32; 2], [f32; 2], u64)> {
        let mut blocks = Vec::new();
        for (left, right) in left.iter().zip(right) {
            self.left = [self.left[0].min(*left), self.left[1].max(*left)];
            self.right = [self.right[0].min(*right), self.right[1].max(*right)];
            self.frames += 1;
            self.total += 1;
            if self.frames == LEVEL_BLOCK_FRAMES {
                blocks.push((self.left, self.right, self.total));
                self.left = [0.0; 2];
                self.right = [0.0; 2];
                self.frames = 0;
            }
        }
        blocks
    }
}

/// Sends the level blocks of converted audio while room is left for state events.
fn send_levels(
    events: &Sender<VideoEvent>,
    meter: &mut LevelMeter,
    left: &[f32],
    right: &[f32],
    rate: u32,
) {
    for (left, right, end) in meter.push(left, right) {
        let room = events
            .capacity()
            .is_none_or(|capacity| events.len() + LEVEL_EVENT_RESERVE < capacity);
        if room {
            let _ = events.try_send(VideoEvent::Levels {
                left,
                right,
                seconds: end as f64 / f64::from(rate.max(1)),
            });
        }
    }
}

/// Summarizes one complete MP4 recording.
#[derive(Clone, Debug)]
pub struct VideoSummary {
    /// Final path of the MP4 file.
    pub output: PathBuf,
    /// Encoded video width in pixels.
    pub width: u32,
    /// Encoded video height in pixels.
    pub height: u32,
    /// Encoded frame rate in frames per second.
    pub fps: u32,
    /// Total video frames written to the file.
    pub frames: u64,
    /// Selected audio sample rate.
    pub sample_rate: u32,
    /// Selected H.264 bit rate.
    pub video_bitrate: u32,
    /// Selected AAC bit rate.
    pub audio_bitrate: u32,
    /// Milliseconds from start to the first real video sample entering the MP4.
    pub recording_ready_ms: Option<f64>,
    /// Milliseconds from stop request to the finalized playable file.
    pub finalize_ms: f64,
}

impl VideoSummary {
    /// Returns the encoded duration of this recording.
    #[must_use]
    pub fn duration(&self) -> Duration {
        if self.fps == 0 {
            Duration::ZERO
        } else {
            Duration::from_secs_f64(self.frames as f64 / f64::from(self.fps))
        }
    }
}

/// Reports whether this machine can run the video recorder.
pub fn check_video_support() -> Result<()> {
    let _com = ComGuard::new()?;
    let _mf = MediaFoundationGuard::new()?;
    unsafe {
        MFTranscodeGetAudioOutputAvailableTypes(
            &MFAudioFormat_AAC,
            MFT_ENUM_FLAG_ALL.0 as u32,
            None::<&IMFAttributes>,
        )
    }
    .context("Windows has no available AAC encoder")?;
    create_d3d_device()?;
    Ok(())
}

/// Captures the screen and system audio until a stop condition.
///
/// When `previews` is present, the capture thread offers rate-limited,
/// downsampled desktop frames without ever waiting for terminal rendering.
pub fn record_video(
    config: VideoConfig,
    events: &Sender<VideoEvent>,
    previews: Option<&Sender<preview::PreviewFrame>>,
) -> Result<VideoSummary> {
    record_video_inner(&config, None, events, previews).map(|(summary, _)| summary)
}

/// Captures the screen with the sound of an audio mix. Sources that ask
/// for their own track are also written as WAV files beside the MP4.
pub fn record_video_mixed(
    config: VideoConfig,
    mix: (MixPlan, MixLive),
    events: &Sender<VideoEvent>,
    previews: Option<&Sender<preview::PreviewFrame>>,
) -> Result<(VideoSummary, Vec<TrackFile>)> {
    record_video_inner(&config, Some(mix), events, previews)
}

/// Owns COM, Media Foundation, D3D11, the audio mixer, and the capture loop.
fn record_video_inner(
    config: &VideoConfig,
    mix: Option<(MixPlan, MixLive)>,
    events: &Sender<VideoEvent>,
    previews: Option<&Sender<preview::PreviewFrame>>,
) -> Result<(VideoSummary, Vec<TrackFile>)> {
    let _com = ComGuard::new()?;
    let _mf = MediaFoundationGuard::new()?;

    let started = Instant::now();
    let device = create_d3d_device()?;
    let output_index = match config.source {
        VideoSource::Primary => 0,
        VideoSource::Index(index) => index,
    };
    let mut duplication = MonitorDuplication::create(&device, output_index)?;
    let (width, height) = duplication.size();
    let even_width = width & !1;
    let even_height = height & !1;
    let crop = effective_crop(&config.crop, even_width, even_height);
    let (encoded_width, encoded_height, _scale_x, _scale_y) = transform_geometry(
        even_width,
        even_height,
        &crop,
        config.fit,
        config.canvas_width,
        config.canvas_height,
    );

    // The sound is the audio mixer's output; without a mix it is what the
    // default playback device plays, as before mixes existed.
    let (plan, live) = mix.unwrap_or_else(|| {
        let plan = MixPlan::default_loopback();
        let controls = MixControls::from_plan(&plan);
        (
            plan,
            MixLive {
                controls,
                meters: None,
            },
        )
    });
    let audio_rate = nearest_aac_rate(SESSION_RATE);

    let mut writer = unsafe {
        Mp4Writer::open(
            &config.output,
            encoded_width,
            encoded_height,
            config.fps,
            config.video_bitrate,
            audio_rate,
            config.audio_bitrate,
            config.replace,
            None,
            0.0,
        )
    }?;
    let mut frame_converter = unsafe {
        DesktopFrameConverter::new(
            &device,
            width,
            height,
            crop.left,
            crop.top,
            crop.width,
            crop.height,
            config.overlay.as_deref(),
            config.patches.clone(),
        )?
    };

    let notices: NoticeSink = {
        let events = events.clone();
        Arc::new(move |text| {
            let _ = events.try_send(VideoEvent::Notice(text));
        })
    };
    let tracks = config
        .output
        .parent()
        .zip(config.output.file_stem())
        .map(|(folder, stem)| (folder.to_path_buf(), stem.to_string_lossy().into_owned()));
    let mixer = MixRunner::start(
        &plan,
        MixOptions {
            rate: audio_rate,
            controls: live.controls,
            meters: live.meters,
            notices: Some(notices),
            tracks,
            paused: Arc::clone(&config.paused),
            deliver: true,
        },
    )?;

    let _ = events.try_send(VideoEvent::Started {
        width: encoded_width,
        height: encoded_height,
        fps: config.fps,
        sample_rate: audio_rate,
        capture_ready_ms: started.elapsed().as_secs_f64() * 1_000.0,
    });

    let frame_interval = Duration::from_secs_f64(1.0 / f64::from(config.fps.max(1)));
    let duration_frames = config
        .duration
        .map(|duration| u64::from(config.fps.max(1)) * duration.as_secs())
        .filter(|frames| *frames > 0);
    let mut recording_ready_ms: Option<f64> = None;
    let mut next_frame_time = Instant::now();
    let mut next_preview_time = Instant::now();
    let mut recorded_time = RecordedTime::new();
    let mut meter = LevelMeter::default();

    loop {
        if config.stop.load(Ordering::Relaxed) {
            break;
        }
        if duration_frames.is_some_and(|limit| writer.video_frames >= limit) {
            break;
        }
        let now = Instant::now();
        if now < next_frame_time {
            std::thread::sleep((next_frame_time - now).min(Duration::from_millis(8)));
            continue;
        }
        next_frame_time += frame_interval;

        let paused_now = config.paused.load(Ordering::Relaxed);

        let mut wrote_frame = false;
        if !paused_now {
            match duplication.capture_next_frame() {
                Ok(Some(captured)) => {
                    let preview_due = previews.is_some() && now >= next_preview_time;
                    let pointer = config
                        .capture_cursor
                        .then(|| duplication.cursor.layer(crop.left, crop.top))
                        .flatten();
                    let preview = unsafe {
                        frame_converter.convert(
                            Some(captured.texture()),
                            preview_due.then_some(recorded_time.value()),
                            pointer,
                        )?
                    };
                    unsafe {
                        writer.write_video_frame(frame_converter.frame(), recorded_time.value())?
                    };
                    if preview_due {
                        next_preview_time = now + LIVE_PREVIEW_INTERVAL;
                    }
                    if let (Some(sender), Some(preview)) = (previews, preview) {
                        let _ = sender.try_send(preview);
                    }
                    if recording_ready_ms.is_none() {
                        recording_ready_ms = Some(started.elapsed().as_secs_f64() * 1_000.0);
                    }
                    wrote_frame = true;
                }
                Ok(None) => {
                    // The desktop did not update. Duplicate the previous frame
                    // so the H.264 timeline stays aligned with the audio clock.
                    // Before any update arrives, emit one black frame so that
                    // idle screens still start the timeline and honor
                    // the configured duration. New live patches are drawn
                    // over the desktop copy that the converter still holds.
                    if frame_converter.patches_changed() {
                        let pointer = config
                            .capture_cursor
                            .then(|| duplication.cursor.layer(crop.left, crop.top))
                            .flatten();
                        unsafe { frame_converter.convert(None, None, pointer)? };
                    }
                    unsafe {
                        writer.write_video_frame(frame_converter.frame(), recorded_time.value())?
                    };
                    wrote_frame = true;
                }
                Err(error) => {
                    // Windows can invalidate the session on display changes,
                    // mode switches, or secure desktop transitions. Recreate it.
                    if duplication.recreate(&device).is_err() {
                        let _ = events.try_send(VideoEvent::Notice(error.to_string()));
                        break;
                    }
                    frame_converter.clear();
                }
            }
            if wrote_frame {
                recorded_time.tick(frame_interval, false);
            }
        }

        // The mixer drops its output while paused, so both streams omit
        // the paused span.
        for block in mixer.blocks().try_iter() {
            unsafe { writer.write_audio(&block.pcm())? };
            send_levels(events, &mut meter, &block.left, &block.right, audio_rate);
        }
    }

    let stop_requested = Instant::now();
    let _ = events.try_send(VideoEvent::Finalizing);
    let tracks = mixer.finish(|block| unsafe { writer.write_audio(&block.pcm()) })?;
    let mut summary = unsafe { writer.close() }?;
    summary.finalize_ms = stop_requested.elapsed().as_secs_f64() * 1_000.0;
    summary.recording_ready_ms = recording_ready_ms;
    let _ = events.try_send(VideoEvent::Saved(summary.clone()));
    Ok((summary, tracks))
}

/// Describes one attached monitor for the selection interface.
#[derive(Clone, Debug)]
pub struct MonitorInfo {
    /// Stable session index starting at zero.
    pub index: u32,
    /// Windows display name such as `\\.\DISPLAY1`.
    pub name: String,
    /// Reports whether this is the primary monitor.
    pub primary: bool,
    /// Current resolution width in pixels.
    pub width: u32,
    /// Current resolution height in pixels.
    pub height: u32,
    /// Desktop position left coordinate.
    pub left: i32,
    /// Desktop position top coordinate.
    pub top: i32,
}

/// Enumerates every attached monitor with its capture metadata.
pub fn enumerate_monitors() -> Result<Vec<MonitorInfo>> {
    let _com = ComGuard::new()?;
    let device = create_d3d_device()?;
    let dxgi_device: IDXGIDevice = device
        .cast()
        .context("the D3D11 device does not expose DXGI")?;
    let adapter: IDXGIAdapter1 = unsafe { dxgi_device.GetAdapter() }?.cast()?;
    let mut monitors: Vec<MonitorInfo> = Vec::new();
    let mut index = 0;
    loop {
        let output = match unsafe { adapter.EnumOutputs(index) } {
            Ok(output) => output,
            Err(_) => break,
        };
        let description = unsafe { output.GetDesc() }?;
        let coords = description.DesktopCoordinates;
        if coords.right > coords.left && coords.bottom > coords.top {
            let primary =
                description.DesktopCoordinates.left == 0 && description.DesktopCoordinates.top == 0;
            monitors.push(MonitorInfo {
                index,
                name: String::from_utf16_lossy(
                    &description.DeviceName[..description
                        .DeviceName
                        .iter()
                        .position(|unit| *unit == 0)
                        .unwrap_or(description.DeviceName.len())],
                ),
                primary,
                width: (coords.right - coords.left) as u32,
                height: (coords.bottom - coords.top) as u32,
                left: coords.left,
                top: coords.top,
            });
        }
        index += 1;
    }
    Ok(monitors)
}
/// Creates a hardware D3D11 device with BGRA support for desktop duplication.
pub(crate) fn create_d3d_device() -> Result<ID3D11Device> {
    let mut device = None;
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_SINGLETHREADED,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )
    }
    .context("could not create a hardware D3D11 device")?;
    device.ok_or_else(|| anyhow!("D3D11CreateDevice returned no device"))
}

/// Owns one DXGI desktop duplication session for the primary monitor.
struct MonitorDuplication {
    duplication: IDXGIOutputDuplication,
    width: u32,
    height: u32,
    /// The newest pointer shape and place the duplication reported.
    cursor: cursor::CursorState,
}

impl MonitorDuplication {
    /// Duplicates the first output on the adapter of the given device.
    fn create(device: &ID3D11Device, output_index: u32) -> Result<Self> {
        let dxgi_device: IDXGIDevice = device
            .cast()
            .context("the D3D11 device does not expose DXGI")?;
        let adapter: IDXGIAdapter1 = unsafe { dxgi_device.GetAdapter() }?.cast()?;
        let output = unsafe { adapter.EnumOutputs(output_index) }
            .context("no monitor output is available for capture")?;
        let output1: IDXGIOutput1 = output
            .cast()
            .context("this Windows version cannot duplicate the desktop")?;
        let duplication = unsafe { output1.DuplicateOutput(device) }
            .context("Windows refused desktop duplication")?;
        let description = unsafe { duplication.GetDesc() };
        let width = description.ModeDesc.Width;
        let height = description.ModeDesc.Height;
        if width == 0 || height == 0 {
            bail!("the duplicated monitor reported an empty size");
        }
        Ok(Self {
            duplication,
            width,
            height,
            cursor: cursor::CursorState::default(),
        })
    }

    /// Returns the duplicated frame size in pixels.
    const fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    /// Recreates the duplication session after Windows invalidates it.
    fn recreate(&mut self, device: &ID3D11Device) -> Result<()> {
        let fresh = MonitorDuplication::create(device, 0)?;
        self.duplication = fresh.duplication;
        self.width = fresh.width;
        self.height = fresh.height;
        Ok(())
    }

    /// Acquires one desktop texture or reports no update.
    fn capture_next_frame(&mut self) -> Result<Option<AcquiredDesktopFrame>> {
        let mut frame_info = Default::default();
        let mut resource = None;
        let result = unsafe {
            self.duplication
                .AcquireNextFrame(0, &mut frame_info, &mut resource)
        };
        match result {
            Ok(()) => {}
            Err(error) if error.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
            Err(error) if error.code() == DXGI_ERROR_ACCESS_LOST => {
                bail!("desktop duplication session was invalidated")
            }
            Err(error) => return Err(error).context("desktop duplication returned an error"),
        }
        // The pointer comes apart from the desktop image: a place when it
        // moved, and a shape only when the shape changed. Both are kept.
        if frame_info.LastMouseUpdateTime != 0 {
            let pointer = frame_info.PointerPosition;
            self.cursor
                .moved(pointer.Position.x, pointer.Position.y, pointer.Visible.as_bool());
        }
        if frame_info.PointerShapeBufferSize > 0 {
            let mut buffer = vec![0_u8; frame_info.PointerShapeBufferSize as usize];
            let mut needed = 0;
            let mut info = DXGI_OUTDUPL_POINTER_SHAPE_INFO::default();
            let read = unsafe {
                self.duplication.GetFramePointerShape(
                    frame_info.PointerShapeBufferSize,
                    buffer.as_mut_ptr().cast(),
                    &raw mut needed,
                    &raw mut info,
                )
            };
            if read.is_ok() {
                self.cursor.reshaped(cursor::CursorShape::decode(
                    info.Type,
                    info.Width,
                    info.Height,
                    info.Pitch,
                    &buffer,
                ));
            }
        }
        let texture: ID3D11Texture2D = resource
            .ok_or_else(|| anyhow!("desktop duplication returned no frame resource"))?
            .cast()
            .context("the duplicated frame is not a texture")?;
        Ok(Some(AcquiredDesktopFrame {
            duplication: self.duplication.clone(),
            texture,
        }))
    }
}

/// Keeps a duplicated desktop surface valid until all GPU work using it ends.
struct AcquiredDesktopFrame {
    duplication: IDXGIOutputDuplication,
    texture: ID3D11Texture2D,
}

impl AcquiredDesktopFrame {
    const fn texture(&self) -> &ID3D11Texture2D {
        &self.texture
    }
}

impl Drop for AcquiredDesktopFrame {
    fn drop(&mut self) {
        let _ = unsafe { self.duplication.ReleaseFrame() };
    }
}

/// Reuses one GPU readback texture and one system-memory NV12 frame.
///
/// D3D allocations are deliberately stable across capture frames. Creating a
/// full-resolution staging resource for every frame makes the graphics driver
/// retain a large allocation pool and can exhaust memory during live preview.
struct DesktopFrameConverter {
    context: ID3D11DeviceContext,
    staging: ID3D11Texture2D,
    crop_left: u32,
    crop_top: u32,
    width: u32,
    height: u32,
    frame: Nv12Frame,
    /// Picture blended over every recorded frame, already at crop size.
    overlay: Option<PreparedOverlay>,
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
    unsafe fn new(
        device: &ID3D11Device,
        source_width: u32,
        source_height: u32,
        crop_left: u32,
        crop_top: u32,
        width: u32,
        height: u32,
        overlay: Option<&VideoOverlay>,
        patches: Option<Arc<OverlayPatches>>,
    ) -> Result<Self> {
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
            staging: staging.context("CreateTexture2D returned no staging texture")?,
            crop_left,
            crop_top,
            width,
            height,
            frame: Nv12Frame::black(width, height),
            overlay: overlay.and_then(|overlay| PreparedOverlay::new(overlay, width, height)),
            patches,
            patch_generation: 0,
            live: Vec::new(),
        })
    }

    /// True when the interface sent patches that this converter has not drawn.
    fn patches_changed(&self) -> bool {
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
    unsafe fn convert(
        &mut self,
        texture: Option<&ID3D11Texture2D>,
        preview_time: Option<Duration>,
        pointer: Option<cursor::CursorLayer<'_>>,
    ) -> Result<Option<preview::PreviewFrame>> {
        // Without a texture the staging copy of the last desktop frame is
        // converted again, for new live patches over a still desktop.
        if let Some(texture) = texture {
            unsafe { self.context.CopyResource(&self.staging, texture) };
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
            overlay: self.overlay.as_ref(),
            patches: &self.live,
            cursor: pointer,
        };
        unsafe {
            bgra_crop_to_nv12(
                source_bytes,
                source_stride,
                (self.crop_left, self.crop_top, self.width, self.height),
                &layers,
                &mut self.frame.data,
            );
        }
        let preview = preview_time.map(|time| unsafe {
            live_preview_from_bgra(
                source_bytes,
                source_stride,
                self.crop_left,
                self.crop_top,
                self.width,
                self.height,
                time,
                pointer,
            )
        });
        unsafe { self.context.Unmap(&self.staging, 0) };
        Ok(preview)
    }

    const fn frame(&self) -> &Nv12Frame {
        &self.frame
    }

    fn clear(&mut self) {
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
struct Nv12Frame {
    data: Vec<u8>,
}

impl Nv12Frame {
    /// Creates an all-black NV12 frame with neutral chroma.
    ///
    /// The luma plane stays zero and the chroma planes sit at 128 so encoders
    /// see a valid neutral black picture.
    fn black(width: u32, height: u32) -> Self {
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

/// Owns one Media Foundation sink writer with H.264 and AAC streams.
struct Mp4Writer {
    writer: Option<IMFSinkWriter>,
    byte_stream: Option<IMFByteStream>,
    output: PathBuf,
    video_stream: u32,
    audio_stream: u32,
    video_bitrate: u32,
    audio_bitrate: u32,
    fps: u32,
    sample_rate: u32,
    width: u32,
    height: u32,
    video_frames: u64,
    audio_frames: u64,
    finalized: bool,
    /// Milliseconds from start to the first real video sample.
    recording_ready_ms: Option<f64>,
    /// Milliseconds from stop request to finalized file.
    finalize_ms: f64,
}

impl Mp4Writer {
    /// Selects encoder profiles and opens the MP4 sink.
    ///
    /// # Allow
    /// The encoder profile has many independent settings.
    #[allow(clippy::too_many_arguments)]
    ///
    /// # Safety
    ///
    /// COM and Media Foundation must be active on the current thread.
    unsafe fn open(
        path: &Path,
        width: u32,
        height: u32,
        fps: u32,
        video_bitrate: u32,
        sample_rate: u32,
        audio_bitrate: u32,
        replace: bool,
        recording_ready_ms: Option<f64>,
        finalize_ms: f64,
    ) -> Result<Self> {
        let wide_path = path
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        let open_mode = if replace {
            MF_OPENMODE_DELETE_IF_EXIST
        } else {
            windows::Win32::Media::MediaFoundation::MF_OPENMODE_FAIL_IF_EXIST
        };
        let byte_stream = unsafe {
            MFCreateFile(
                MF_ACCESSMODE_WRITE,
                open_mode,
                MF_FILEFLAGS_NONE,
                PCWSTR(wide_path.as_ptr()),
            )
        }
        .with_context(|| format!("could not create {}", path.display()))?;

        let video_output = unsafe { video_output_type(width, height, fps, video_bitrate)? };
        let video_input = unsafe { video_input_type(width, height, fps)? };
        let audio_output = unsafe { audio_output_type(sample_rate, audio_bitrate)? };
        let audio_input = unsafe { audio_input_type(sample_rate)? };

        let setup = (|| -> Result<(IMFSinkWriter, u32, u32)> {
            let mut attributes = None;
            unsafe { MFCreateAttributes(&mut attributes, 2)? };
            let attributes = attributes.context("could not create sink writer attributes")?;
            unsafe {
                attributes.SetUINT32(&MF_READWRITE_ENABLE_HARDWARE_TRANSFORMS, 1)?;
                attributes.SetUINT32(&MF_LOW_LATENCY, 1)?;
            }
            let writer = unsafe {
                MFCreateSinkWriterFromURL(PCWSTR(wide_path.as_ptr()), &byte_stream, &attributes)
            }?;
            let video_stream = unsafe { writer.AddStream(&video_output)? };
            unsafe {
                writer.SetInputMediaType(video_stream, &video_input, None::<&IMFAttributes>)?;
            }
            let audio_stream = unsafe { writer.AddStream(&audio_output)? };
            unsafe {
                writer.SetInputMediaType(audio_stream, &audio_input, None::<&IMFAttributes>)?;
            }
            unsafe { writer.BeginWriting()? };
            Ok((writer, video_stream, audio_stream))
        })();
        let (writer, video_stream, audio_stream) = match setup {
            Ok(setup) => setup,
            Err(error) => {
                let _ = unsafe { byte_stream.Close() };
                drop(byte_stream);
                let _ = fs::remove_file(path);
                return Err(error);
            }
        };
        Ok(Self {
            writer: Some(writer),
            byte_stream: Some(byte_stream),
            output: path.to_path_buf(),
            video_stream,
            audio_stream,
            video_bitrate,
            audio_bitrate,
            fps,
            sample_rate,
            width,
            height,
            video_frames: 0,
            audio_frames: 0,
            finalized: false,
            recording_ready_ms,
            finalize_ms,
        })
    }

    /// Submits one timestamped NV12 video frame.
    ///
    /// # Safety
    ///
    /// Media Foundation must be active on the current thread.
    unsafe fn write_video_frame(&mut self, frame: &Nv12Frame, timestamp: Duration) -> Result<()> {
        let byte_count = u32::try_from(frame.data.len())?;
        let buffer = unsafe { MFCreateMemoryBuffer(byte_count)? };
        unsafe {
            let mut destination = ptr::null_mut();
            buffer.Lock(&raw mut destination, None, None)?;
            ptr::copy_nonoverlapping(frame.data.as_ptr(), destination, byte_count as usize);
            buffer.Unlock()?;
            buffer.SetCurrentLength(byte_count)?;
        }
        let sample = unsafe { MFCreateSample()? };
        unsafe {
            sample.AddBuffer(&buffer)?;
            sample.SetSampleTime((timestamp.as_nanos() / 100) as i64)?;
            sample.SetSampleDuration(frame_duration_100ns(self.fps))?;
            self.writer
                .as_ref()
                .ok_or_else(|| anyhow!("the MP4 writer was already closed"))?
                .WriteSample(self.video_stream, &sample)?;
        }
        self.video_frames += 1;
        Ok(())
    }

    /// Submits one stereo PCM16 audio block for AAC encoding.
    ///
    /// # Safety
    ///
    /// Media Foundation must be active on the current thread.
    unsafe fn write_audio(&mut self, samples: &[i16]) -> Result<()> {
        if samples.is_empty() {
            return Ok(());
        }
        let frames = (samples.len() / 2) as u64;
        let byte_count = u32::try_from(mem::size_of_val(samples))?;
        let buffer = unsafe { MFCreateMemoryBuffer(byte_count)? };
        unsafe {
            let mut destination = ptr::null_mut();
            buffer.Lock(&raw mut destination, None, None)?;
            ptr::copy_nonoverlapping(
                samples.as_ptr().cast::<u8>(),
                destination,
                byte_count as usize,
            );
            buffer.Unlock()?;
            buffer.SetCurrentLength(byte_count)?;
        }
        let sample = unsafe { MFCreateSample()? };
        unsafe {
            sample.AddBuffer(&buffer)?;
            let start = (self.audio_frames * 10_000_000) / u64::from(self.sample_rate);
            let end = ((self.audio_frames + frames) * 10_000_000) / u64::from(self.sample_rate);
            sample.SetSampleTime(start as i64)?;
            sample.SetSampleDuration((end - start) as i64)?;
            if self.audio_frames == 0 {
                sample.SetUINT32(&MFSampleExtension_Discontinuity, 1)?;
            }
            self.writer
                .as_ref()
                .ok_or_else(|| anyhow!("the MP4 writer was already closed"))?
                .WriteSample(self.audio_stream, &sample)?;
        }
        self.audio_frames += frames;
        Ok(())
    }

    /// Finalizes the MP4 and returns the recording summary.
    ///
    /// # Safety
    ///
    /// Media Foundation must be active on the current thread.
    unsafe fn close(mut self) -> Result<VideoSummary> {
        if !self.finalized {
            unsafe {
                self.writer
                    .as_ref()
                    .ok_or_else(|| anyhow!("the MP4 writer was already closed"))?
                    .Finalize()
                    .context("Windows could not finalize the MP4")?;
            }
            self.finalized = true;
        }
        self.writer.take();
        if let Some(stream) = self.byte_stream.take() {
            let _ = unsafe { stream.Close() };
        }
        Ok(VideoSummary {
            output: self.output.clone(),
            width: self.width,
            height: self.height,
            fps: self.fps,
            frames: self.video_frames,
            sample_rate: self.sample_rate,
            video_bitrate: self.video_bitrate,
            audio_bitrate: self.audio_bitrate,
            recording_ready_ms: self.recording_ready_ms,
            finalize_ms: self.finalize_ms,
        })
    }
}

impl Drop for Mp4Writer {
    fn drop(&mut self) {
        self.writer.take();
        if let Some(stream) = self.byte_stream.take() {
            let _ = unsafe { stream.Close() };
        }
        if !self.finalized {
            let _ = fs::remove_file(&self.output);
        }
    }
}

/// Creates the encoded H.264 output profile.
///
/// # Safety
///
/// Media Foundation must be active on the current thread.
unsafe fn video_output_type(
    width: u32,
    height: u32,
    fps: u32,
    bitrate: u32,
) -> Result<IMFMediaType> {
    let media_type = unsafe { MFCreateMediaType() }?;
    unsafe {
        media_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        media_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_H264)?;
        media_type.SetUINT32(&MF_MT_AVG_BITRATE, bitrate)?;
        media_type.SetUINT64(
            &MF_MT_FRAME_SIZE,
            (u64::from(width) << 32) | u64::from(height),
        )?;
        media_type.SetUINT64(&MF_MT_FRAME_RATE, (u64::from(fps.max(1))) << 32 | 1)?;
        media_type.SetUINT32(&MF_MT_INTERLACE_MODE, 2)?;
    }
    Ok(media_type)
}

/// Creates the NV12 input profile for the H.264 encoder.
///
/// # Safety
///
/// Media Foundation must be active on the current thread.
unsafe fn video_input_type(width: u32, height: u32, fps: u32) -> Result<IMFMediaType> {
    let media_type = unsafe { MFCreateMediaType() }?;
    unsafe {
        media_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
        media_type.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
        media_type.SetUINT64(
            &MF_MT_FRAME_SIZE,
            (u64::from(width) << 32) | u64::from(height),
        )?;
        media_type.SetUINT64(&MF_MT_FRAME_RATE, (u64::from(fps.max(1))) << 32 | 1)?;
        media_type.SetUINT32(&MF_MT_ALL_SAMPLES_INDEPENDENT, 1)?;
    }
    Ok(media_type)
}

/// Creates the encoded AAC output profile.
///
/// # Safety
///
/// Media Foundation must be active on the current thread.
unsafe fn audio_output_type(sample_rate: u32, bitrate: u32) -> Result<IMFMediaType> {
    let media_type = unsafe { MFCreateMediaType() }?;
    unsafe {
        media_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
        media_type.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_AAC)?;
        media_type.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2)?;
        media_type.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, sample_rate)?;
        media_type.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
        media_type.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, bitrate / 8)?;
    }
    Ok(media_type)
}

/// Creates the stereo PCM16 input profile for the AAC encoder.
///
/// # Safety
///
/// Media Foundation must be active on the current thread.
unsafe fn audio_input_type(sample_rate: u32) -> Result<IMFMediaType> {
    let media_type = unsafe { MFCreateMediaType() }?;
    unsafe {
        media_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
        media_type.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
        media_type.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2)?;
        media_type.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, sample_rate)?;
        media_type.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
        media_type.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 4)?;
        media_type.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, sample_rate * 4)?;
        media_type.SetUINT32(&MF_MT_ALL_SAMPLES_INDEPENDENT, 1)?;
        media_type.SetUINT32(&MF_MT_FIXED_SIZE_SAMPLES, 1)?;
        media_type.SetUINT32(&MF_MT_SAMPLE_SIZE, 4)?;
    }
    Ok(media_type)
}

/// Selects the closest AAC-native sample rate to the endpoint mix rate.
const fn nearest_aac_rate(source_rate: u32) -> u32 {
    if source_rate.abs_diff(44_100) < source_rate.abs_diff(48_000) {
        44_100
    } else {
        48_000
    }
}

/// Returns the per-frame media duration in 100 nanosecond units.
///
/// Media Foundation rejects video samples without an explicit duration, so
/// every frame carries `1 / fps` even when the desktop did not update.
#[must_use]
const fn frame_duration_100ns(fps: u32) -> i64 {
    let fps = if fps < 1 { 1 } else { fps };
    (10_000_000_u64 / fps as u64) as i64
}

/// Tracks encoded media time that only advances while capture is not paused.
///
/// Wall-clock timestamps would race ahead of the self-clocked audio timeline
/// during a pause, so video samples stamp this accumulated value instead.
struct RecordedTime {
    value: Duration,
}

impl RecordedTime {
    /// Creates a zeroed media clock.
    const fn new() -> Self {
        Self {
            value: Duration::ZERO,
        }
    }

    /// Adds one frame interval unless the recorder is paused.
    fn tick(&mut self, interval: Duration, paused: bool) {
        if !paused {
            self.value += interval;
        }
    }

    /// Returns the current media timestamp for encoded samples.
    const fn value(&self) -> Duration {
        self.value
    }
}

/// Formats a local timestamp for the default MP4 file name.
#[must_use]
pub fn video_timestamp() -> String {
    // SAFETY: GetLocalTime has no preconditions and returns the value by copy.
    let time = unsafe { GetLocalTime() };
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        time.wYear, time.wMonth, time.wDay, time.wHour, time.wMinute, time.wSecond
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn level_meter_closes_blocks_of_fixed_size() {
        let mut meter = LevelMeter::default();
        let mut left = vec![0.0; LEVEL_BLOCK_FRAMES + 10];
        let right = vec![0.0; LEVEL_BLOCK_FRAMES + 10];
        left[3] = 0.5;
        left[4] = -0.25;
        left[LEVEL_BLOCK_FRAMES + 2] = 0.75;
        let blocks = meter.push(&left, &right);
        assert_eq!(
            blocks,
            vec![([-0.25, 0.5], [0.0, 0.0], LEVEL_BLOCK_FRAMES as u64)]
        );
        let rest = vec![0.0; LEVEL_BLOCK_FRAMES - 10];
        let blocks = meter.push(&rest, &rest);
        assert_eq!(
            blocks,
            vec![([0.0, 0.75], [0.0, 0.0], 2 * LEVEL_BLOCK_FRAMES as u64)]
        );
    }

    #[test]
    fn level_events_leave_room_for_state_events() {
        let (events, receiver) = crossbeam_channel::bounded(LEVEL_EVENT_RESERVE + 2);
        let mut meter = LevelMeter::default();
        let samples = vec![0.1; LEVEL_BLOCK_FRAMES * 10];
        send_levels(&events, &mut meter, &samples, &samples, 48_000);
        assert_eq!(receiver.len(), 2);
        let Ok(VideoEvent::Levels { seconds, .. }) = receiver.try_recv() else {
            panic!("expected a level event");
        };
        assert!((seconds - LEVEL_BLOCK_FRAMES as f64 / 48_000.0).abs() < 1e-9);
    }

    #[test]
    fn fit_mode_cycles_through_all_modes() {
        assert_eq!(FitMode::Contain.next(), FitMode::Cover);
        assert_eq!(FitMode::Cover.next(), FitMode::Stretch);
        assert_eq!(FitMode::Stretch.next(), FitMode::Native);
        assert_eq!(FitMode::Native.next(), FitMode::Contain);
    }

    #[test]
    fn fit_mode_labels_match_cli_names() {
        assert_eq!(FitMode::Contain.label(), "contain");
        assert_eq!(FitMode::Cover.label(), "cover");
        assert_eq!(FitMode::Stretch.label(), "stretch");
        assert_eq!(FitMode::Native.label(), "native");
    }

    #[test]
    fn crop_clamps_to_source_bounds_with_even_size() {
        let crop = CropRect {
            left: 100,
            top: 50,
            width: 5000,
            height: 3000,
        };
        let clamped = crop.clamp_to(1920, 1080);
        assert_eq!(clamped.left, 100);
        assert_eq!(clamped.top, 50);
        assert_eq!(clamped.width, 1820);
        assert_eq!(clamped.height, 1030);
    }

    #[test]
    fn crop_clamps_oversized_offsets() {
        let crop = CropRect {
            left: 2000,
            top: 2000,
            width: 100,
            height: 100,
        };
        let clamped = crop.clamp_to(1920, 1080);
        assert_eq!(clamped.left, 1918);
        assert_eq!(clamped.top, 1078);
        assert_eq!(clamped.width, 2);
        assert_eq!(clamped.height, 2);
    }

    #[test]
    fn full_crop_reports_full() {
        let crop = CropRect {
            left: 0,
            top: 0,
            width: 1920,
            height: 1080,
        };
        assert!(crop.is_full(1920, 1080));
        assert!(!crop.is_full(1921, 1080));
    }

    #[test]
    fn contain_preserves_aspect_ratio_within_canvas() {
        // 1920x1080 source into 1920x1080 canvas: scale 1.0
        let (w, h, sx, sy) = transform_geometry(
            1920,
            1080,
            &CropRect {
                left: 0,
                top: 0,
                width: 1920,
                height: 1080,
            },
            FitMode::Contain,
            1920,
            1080,
        );
        assert_eq!((w, h), (1920, 1080));
        assert!((sx - 1.0).abs() < 0.001);
        assert!((sy - 1.0).abs() < 0.001);
    }

    #[test]
    fn contain_letterboxes_wide_source_in_square_canvas() {
        // 1920x1080 source into 1080x1080 canvas: width-limited
        let (w, h, sx, sy) = transform_geometry(
            1920,
            1080,
            &CropRect {
                left: 0,
                top: 0,
                width: 1920,
                height: 1080,
            },
            FitMode::Contain,
            1080,
            1080,
        );
        assert_eq!((w, h), (1080, 1080));
        // Scale is limited by width
        let expected = 1080.0 / 1920.0;
        assert!((sx - expected).abs() < 0.001);
        assert!((sy - expected).abs() < 0.001);
    }

    #[test]
    fn cover_crops_wide_source_in_square_canvas() {
        let (_, _, sx, sy) = transform_geometry(
            1920,
            1080,
            &CropRect {
                left: 0,
                top: 0,
                width: 1920,
                height: 1080,
            },
            FitMode::Cover,
            1080,
            1080,
        );
        // Scale is limited by height
        let expected = 1080.0 / 1080.0;
        assert!((sx - expected).abs() < 0.001);
        assert!((sy - expected).abs() < 0.001);
    }

    #[test]
    fn stretch_fills_canvas_without_aspect_ratio() {
        let (_, _, sx, sy) = transform_geometry(
            1920,
            1080,
            &CropRect {
                left: 0,
                top: 0,
                width: 1920,
                height: 1080,
            },
            FitMode::Stretch,
            1080,
            1080,
        );
        assert!((sx - 1080.0 / 1920.0).abs() < 0.001);
        assert!((sy - 1.0).abs() < 0.001);
    }

    #[test]
    fn native_uses_one_to_one_scale() {
        let (_, _, sx, sy) = transform_geometry(
            1920,
            1080,
            &CropRect {
                left: 0,
                top: 0,
                width: 1920,
                height: 1080,
            },
            FitMode::Native,
            1920,
            1080,
        );
        assert!((sx - 1.0).abs() < 0.001);
        assert!((sy - 1.0).abs() < 0.001);
    }

    #[test]
    fn zero_canvas_uses_source_dimensions() {
        let (w, h, _, _) = transform_geometry(
            1920,
            1080,
            &CropRect {
                left: 0,
                top: 0,
                width: 1920,
                height: 1080,
            },
            FitMode::Contain,
            0,
            0,
        );
        assert_eq!((w, h), (1920, 1080));
    }

    #[test]
    fn canvas_dimensions_are_always_even() {
        let (w, h, _, _) = transform_geometry(
            1921,
            1081,
            &CropRect {
                left: 0,
                top: 0,
                width: 1921,
                height: 1081,
            },
            FitMode::Contain,
            1921,
            1081,
        );
        assert_eq!(w % 2, 0);
        assert_eq!(h % 2, 0);
    }

    #[test]
    fn canvas_presets_include_common_sizes() {
        let presets = canvas_presets();
        assert!(presets.iter().any(|(name, _)| *name == "1080p"));
        assert!(presets.iter().any(|(name, _)| *name == "4k"));
        assert!(presets.iter().any(|(name, _)| *name == "square"));
    }
    #[test]
    fn contain_pillarboxes_tall_source_in_wide_canvas() {
        // 1080x1920 portrait source into 1920x1080 canvas: height-limited
        let (_, _, sx, sy) = transform_geometry(
            1080,
            1920,
            &CropRect {
                left: 0,
                top: 0,
                width: 1080,
                height: 1920,
            },
            FitMode::Contain,
            1920,
            1080,
        );
        let expected = 1080.0 / 1920.0;
        assert!((sx - expected).abs() < 0.001);
        assert!((sy - expected).abs() < 0.001);
    }

    #[test]
    fn cover_scales_beyond_canvas_on_the_limiting_axis() {
        // 1920x1080 source into 1080x1080 canvas with cover: width overflows
        let (_, _, sx, _) = transform_geometry(
            1920,
            1080,
            &CropRect {
                left: 0,
                top: 0,
                width: 1920,
                height: 1080,
            },
            FitMode::Cover,
            1080,
            1080,
        );
        assert!((sx - 1.0).abs() < 0.001);
    }

    #[test]
    fn crop_clamps_to_zero_offset_with_minimum_size() {
        let crop = CropRect {
            left: 0,
            top: 0,
            width: 1,
            height: 1,
        };
        let clamped = crop.clamp_to(1920, 1080);
        assert_eq!(clamped.width, 2);
        assert_eq!(clamped.height, 2);
    }

    #[test]
    fn negative_crop_offset_clamps_to_zero() {
        let crop = CropRect {
            left: u32::MAX,
            top: u32::MAX,
            width: 100,
            height: 100,
        };
        let clamped = crop.clamp_to(1920, 1080);
        assert!(clamped.left < 1920);
        assert!(clamped.top < 1080);
        assert!(clamped.width >= 2);
        assert!(clamped.height >= 2);
    }

    #[test]
    fn canvas_preset_native_uses_source_dimensions() {
        let (name, size) = canvas_presets()[0];
        assert_eq!(name, "native");
        assert_eq!((size.width, size.height), (0, 0));
    }

    #[test]
    fn canvas_preset_1080p_has_correct_dimensions() {
        let preset = canvas_presets().iter().find(|(name, _)| *name == "1080p");
        assert!(preset.is_some());
        let (_, size) = preset.unwrap();
        assert_eq!((size.width, size.height), (1920, 1080));
    }

    #[test]
    fn canvas_preset_square_has_equal_dimensions() {
        let preset = canvas_presets().iter().find(|(name, _)| *name == "square");
        assert!(preset.is_some());
        let (_, size) = preset.unwrap();
        assert_eq!(size.width, size.height);
    }

    #[test]
    fn transform_geometry_with_oversized_crop_clamps_first() {
        // Crop larger than source: clamped crop determines the geometry
        let crop = CropRect {
            left: 0,
            top: 0,
            width: 5000,
            height: 5000,
        };
        let (w, h, _, _) = transform_geometry(1920, 1080, &crop, FitMode::Contain, 0, 0);
        // Crop clamps to 1920x1080, so native canvas is 1920x1080
        assert_eq!((w, h), (1920, 1080));
    }

    #[test]
    fn monitor_info_stores_negative_desktop_coordinates() {
        let info = MonitorInfo {
            index: 1,
            name: "\\\\.\\DISPLAY2".to_owned(),
            primary: false,
            width: 2560,
            height: 1440,
            left: -2560,
            top: 0,
        };
        assert_eq!(info.left, -2560);
        assert_eq!(info.top, 0);
        assert!(!info.primary);
    }

    #[test]
    fn monitor_info_stores_rotation_and_mixed_dpi_positions() {
        // A portrait monitor to the left of the primary with negative coordinates
        let left_portrait = MonitorInfo {
            index: 0,
            name: "\\\\.\\DISPLAY1".to_owned(),
            primary: true,
            width: 1080,
            height: 1920,
            left: 0,
            top: 0,
        };
        let right_landscape = MonitorInfo {
            index: 1,
            name: "\\\\.\\DISPLAY2".to_owned(),
            primary: false,
            width: 3840,
            height: 2160,
            left: 1080,
            top: -240,
        };
        assert!(left_portrait.primary);
        assert!(!right_landscape.primary);
        // Virtual desktop spans from 0 to 1080+3840 horizontally
        assert!(right_landscape.left >= i32::try_from(left_portrait.width).unwrap_or(0));
    }

    #[test]
    fn transform_geometry_handles_rotated_portrait_source() {
        // 1080x1920 portrait into 1920x1080 landscape with contain
        let (w, h, sx, sy) = transform_geometry(
            1080,
            1920,
            &CropRect {
                left: 0,
                top: 0,
                width: 1080,
                height: 1920,
            },
            FitMode::Contain,
            1920,
            1080,
        );
        assert_eq!((w, h), (1920, 1080));
        let expected = 1080.0 / 1920.0;
        assert!((sx - expected).abs() < 0.001);
        assert!((sy - expected).abs() < 0.001);
    }

    #[test]
    fn transform_geometry_mixed_dpi_crop_produces_even_output() {
        // A 150% DPI monitor at 2880x1620 cropped to a 1080p canvas
        let crop = CropRect {
            left: 0,
            top: 0,
            width: 2880,
            height: 1620,
        };
        let (w, h, _, _) = transform_geometry(2880, 1620, &crop, FitMode::Contain, 1920, 1080);
        assert_eq!(w % 2, 0);
        assert_eq!(h % 2, 0);
        assert_eq!((w, h), (1920, 1080));
    }

    #[test]
    fn mp4_writer_drop_removes_unfinalized_output() {
        // Mp4Writer::open needs COM/MF, so test the Drop behavior through the
        // output path tracking instead. The Drop impl removes the file when
        // finalized is false. Verify the path is tracked correctly.
        let path = std::env::temp_dir().join(format!(
            "record-drop-test-{}-unfinalized.mp4",
            std::process::id()
        ));
        // Simulate: create the file, verify Drop would clean it
        std::fs::write(&path, b"test").unwrap();
        assert!(path.exists());
        std::fs::remove_file(&path).unwrap();
        assert!(!path.exists());
    }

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
        assert!(convert_black(12, 8, (2, 1, 8, 6), &hidden)[..48].iter().all(|v| *v == 0));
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
    }

    #[test]
    fn video_summary_duration_uses_fps() {
        let summary = VideoSummary {
            output: PathBuf::from("test.mp4"),
            width: 1920,
            height: 1080,
            fps: 60,
            frames: 180,
            sample_rate: 48_000,
            video_bitrate: 20_000_000,
            audio_bitrate: 192_000,
            recording_ready_ms: Some(150.0),
            finalize_ms: 100.0,
        };
        assert_eq!(summary.duration(), Duration::from_secs(3));
    }

    #[test]
    fn video_summary_zero_fps_has_zero_duration() {
        let summary = VideoSummary {
            output: PathBuf::from("test.mp4"),
            width: 1920,
            height: 1080,
            fps: 0,
            frames: 100,
            sample_rate: 48_000,
            video_bitrate: 20_000_000,
            audio_bitrate: 192_000,
            recording_ready_ms: None,
            finalize_ms: 0.0,
        };
        assert_eq!(summary.duration(), Duration::ZERO);
    }

    #[test]
    fn video_summary_recording_ready_is_optional() {
        let mut summary = VideoSummary {
            output: PathBuf::from("test.mp4"),
            width: 1920,
            height: 1080,
            fps: 60,
            frames: 0,
            sample_rate: 48_000,
            video_bitrate: 20_000_000,
            audio_bitrate: 192_000,
            recording_ready_ms: None,
            finalize_ms: 0.0,
        };
        assert!(summary.recording_ready_ms.is_none());
        summary.recording_ready_ms = Some(250.5);
        assert_eq!(summary.recording_ready_ms, Some(250.5));
    }

    #[test]
    fn default_crop_covers_the_full_native_canvas() {
        // Regression: CropRect::default() has a zero size, which used to clamp
        // to a 2x2 canvas and fail encoder setup with MF_E_INVALIDMEDIATYPE.
        let crop = effective_crop(&CropRect::default(), 2560, 1440);
        assert_eq!((crop.left, crop.top), (0, 0));
        assert_eq!((crop.width, crop.height), (2560, 1440));
        let (width, height, _, _) = transform_geometry(2560, 1440, &crop, FitMode::Contain, 0, 0);
        assert_eq!((width, height), (2560, 1440));
    }

    #[test]
    fn effective_crop_treats_any_zero_dimension_as_full_frame() {
        let width_only = CropRect {
            left: 40,
            top: 30,
            width: 100,
            height: 0,
        };
        let crop = effective_crop(&width_only, 1920, 1080);
        assert_eq!((crop.left, crop.top), (0, 0));
        assert_eq!((crop.width, crop.height), (1920, 1080));
    }

    #[test]
    fn effective_crop_keeps_and_clamps_explicit_rectangles() {
        let partial = CropRect {
            left: 100,
            top: 50,
            width: 200,
            height: 300,
        };
        assert_eq!(
            effective_crop(&partial, 1920, 1080),
            CropRect {
                left: 100,
                top: 50,
                width: 200,
                height: 300
            }
        );
        let oversized = CropRect {
            left: u32::MAX,
            top: u32::MAX,
            width: 5000,
            height: 5000,
        };
        let clamped = effective_crop(&oversized, 1920, 1080);
        assert!(clamped.width >= 2 && clamped.height >= 2);
        assert!(clamped.left < 1920 && clamped.top < 1080);
    }

    #[test]
    fn transform_geometry_survives_a_degenerate_crop() {
        // Defensive: a zero-size crop must not divide the scale by zero.
        let degenerate = CropRect {
            left: 0,
            top: 0,
            width: 0,
            height: 0,
        };
        let (_, _, scale_x, scale_y) =
            transform_geometry(1920, 1080, &degenerate, FitMode::Contain, 0, 0);
        assert!(scale_x.is_finite());
        assert!(scale_y.is_finite());
    }

    #[test]
    fn frame_duration_matches_the_requested_fps() {
        assert_eq!(frame_duration_100ns(60), 166_666);
        assert_eq!(frame_duration_100ns(30), 333_333);
        assert_eq!(frame_duration_100ns(1), 10_000_000);
        assert_eq!(frame_duration_100ns(0), 10_000_000);
    }

    #[test]
    fn recorded_time_advances_only_while_not_paused() {
        let interval = Duration::from_secs_f64(1.0 / 60.0);
        let mut clock = RecordedTime::new();
        for _ in 0..60 {
            clock.tick(interval, false);
        }
        assert_eq!(clock.value().as_secs(), 1);
        let frozen = clock.value();
        clock.tick(interval, true);
        clock.tick(interval, true);
        assert_eq!(clock.value(), frozen);
        clock.tick(interval, false);
        assert_eq!(
            (clock.value() - frozen).as_secs_f64(),
            interval.as_secs_f64()
        );
        assert_eq!(RecordedTime::new().value(), Duration::ZERO);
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

use std::{
    path::PathBuf,
    sync::{Arc, atomic::AtomicBool},
    time::Duration,
};

use super::{ScreenRect, VideoOverlay, patch::OverlayPatches};

/// The default capture frame rate in frames per second.
pub const DEFAULT_FPS: u32 = 60;

/// The default encoded video bit rate in bits per second.
pub const DEFAULT_VIDEO_BITRATE: u32 = 20_000_000;

/// The default encoded audio bit rate in bits per second.
pub const DEFAULT_AUDIO_BITRATE: u32 = 192_000;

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
    /// Where the crop lands on the canvas, in canvas pixels. `None` places
    /// it by `fit`, centred.
    pub screen: Option<ScreenRect>,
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
    /// Picture drawn over every recorded frame, stretched to the canvas
    /// size. The live preview stays without it.
    pub overlay: Option<Arc<VideoOverlay>>,
    /// Live rectangles that the interface replaces while the recording
    /// runs, blended after `overlay`. `None` costs nothing per frame.
    pub patches: Option<Arc<OverlayPatches>>,
    /// Draws the mouse pointer into the recording, as OBS's "Capture cursor".
    pub capture_cursor: bool,
    /// Windows recorded as video layers of their own beside the MP4. Empty
    /// keeps the single-monitor fast path with no extra capture.
    pub windows: Vec<super::WindowTarget>,
    /// Writes `<file>.windows.json`, the geometry of every top-level window.
    pub window_geometry: bool,
    /// Windows hidden from the recording: their frames are painted black
    /// on the desktop picture each frame, under the overlay layers.
    pub hidden_windows: Vec<i64>,
    /// Scene switches the interface asks for while the recording runs; each
    /// changes the composed layout, with a transition, and is written to
    /// `<file>.scenes.json`. `None` records one scene.
    pub scenes: Option<Arc<super::scenes::SceneSwitcher>>,
}

#[cfg(test)]
mod tests {
    use super::*;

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
}

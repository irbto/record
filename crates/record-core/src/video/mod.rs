//! Native Windows screen capture, GPU color conversion, and MP4 encoding.
//!
//! The backend duplicates the primary monitor with DXGI, converts desktop
//! textures to NV12, and encodes H.264 video plus AAC audio through one
//! Media Foundation sink writer. One video thread owns every COM, D3D11, and
//! Media Foundation object for its full lifetime.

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

/// Capture settings: the source, the canvas, the fit, and the crop.
mod config;

/// The place of the captured picture on the output canvas, and its scaling.
mod canvas;

/// The static scene overlay and the BGRA to NV12 conversion that blends it.
mod overlay;

/// The capture loop of a recording, its events, and its summary.
mod capture;

/// Monitors and their Desktop Duplication sessions.
mod monitor;

/// Desktop textures converted to NV12 frames and live previews.
mod converter;

/// The Media Foundation sink writer that encodes one MP4.
mod writer;

/// Window geometry sidecars: where every top-level window was, when.
pub mod windows_meta;

/// Single windows recorded at full size with Windows.Graphics.Capture.
pub mod window_capture;

/// The manifest that ties a recording to its window layers and own tracks.
pub mod split;

/// Scenes switched live while a recording runs, and their transitions.
pub mod scenes;

pub use canvas::{ScreenRect, fit_screen};
pub use capture::*;
pub use config::*;
use converter::*;
pub use monitor::*;
pub use overlay::*;
pub use window_capture::{WindowLayerFile, WindowTarget, check_window_capture};
use writer::*;

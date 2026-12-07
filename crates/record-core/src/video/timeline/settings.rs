//! The settings of an export, its frame map, and the checks before it runs.

use anyhow::{Result, bail};

use super::super::sources::MIX_RATE;

use super::{Timeline, audio_index};

/// Smallest and largest edge of an exported picture.
const EDGE_RANGE: std::ops::RangeInclusive<u32> = 16..=8_192;
/// Highest sequence rate.
pub(super) const MAX_FPS: u32 = 240;

/// One stage of an export.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum ExportProgress {
    /// The sources open and the file starts.
    Preparing,
    /// Frames written so far.
    Rendering {
        /// Frames written.
        done: u64,
        /// Frames in all.
        total: u64,
    },
    /// The file is being finished.
    Finishing,
}

/// How a clip at the default place meets a frame of another shape.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum FrameFit {
    /// The whole picture shows, with bars.
    #[default]
    Fit,
    /// The picture covers the frame; the middle shows and the sides are cut.
    Fill,
}

/// The encoding and the frame of an export.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct ExportSettings {
    /// H.264 bit rate in bits per second.
    pub video_bitrate: u32,
    /// AAC bit rate in bits per second. The encoder takes 96, 128, 160 or
    /// 192 kbps; any other value goes to the nearest of them.
    pub audio_bitrate: u32,
    /// Picture width in pixels; even.
    pub width: u32,
    /// Picture height in pixels; even.
    pub height: u32,
    /// Frames per second of the file. Timeline frames map to it by time.
    pub fps: u32,
    /// How clips at the default place fill a frame of another shape.
    pub fit: FrameFit,
    /// The timeline frames to export, `[start, end)`; `None` exports all.
    pub range: Option<(u64, u64)>,
}

impl ExportSettings {
    /// The whole timeline at its own size and rate.
    #[must_use]
    pub fn of(timeline: &Timeline, video_bitrate: u32, audio_bitrate: u32) -> Self {
        Self {
            video_bitrate,
            audio_bitrate,
            width: timeline.width,
            height: timeline.height,
            fps: timeline.fps,
            fit: FrameFit::Fit,
            range: None,
        }
    }
}

/// The AAC bit rates that Media Foundation's encoder takes, in bits per
/// second.
pub const AAC_BITRATES: [u32; 4] = [96_000, 128_000, 160_000, 192_000];

/// The AAC bit rate the encoder takes that is nearest to `bits`.
#[must_use]
pub fn nearest_aac_bitrate(bits: u32) -> u32 {
    AAC_BITRATES
        .into_iter()
        .min_by_key(|rate| rate.abs_diff(bits))
        .unwrap_or(192_000)
}

/// Bytes of an MP4 that are not sound or picture: the boxes at the start,
/// and the tables of every sample, per second.
pub const MP4_OVERHEAD_BYTES: u64 = 65_536;
/// Table bytes per second of an MP4 (about 60 video and 47 audio samples).
pub const MP4_OVERHEAD_PER_SECOND: u64 = 1_024;
/// The share of a size budget the streams aim at: the H.264 encoder may
/// overshoot its rate on busy pictures.
pub const BUDGET_HEADROOM: f64 = 0.92;

/// The H.264 bit rate that keeps an export of `seconds` with sound at
/// `audio_bitrate` under `max_bytes`, after the MP4 overhead and a headroom
/// for the encoder. `None` when nothing is left for the picture.
///
/// `video = (max − 65 536 − 1 024 × s) × 8 × 0.92 / s − audio`
#[must_use]
pub fn budget_video_bitrate(max_bytes: u64, seconds: f64, audio_bitrate: u32) -> Option<u32> {
    if !(seconds.is_finite() && seconds > 0.0) {
        return None;
    }
    let overhead = MP4_OVERHEAD_BYTES as f64 + MP4_OVERHEAD_PER_SECOND as f64 * seconds;
    let payload = (max_bytes as f64 - overhead) * 8.0 * BUDGET_HEADROOM;
    let video = payload / seconds - f64::from(audio_bitrate);
    (video >= 1.0).then(|| video.min(f64::from(u32::MAX)) as u32)
}

/// The scale that turns a picture that fits a frame into one that covers
/// it: 1 for the same shape.
#[must_use]
pub fn fill_scale(picture: (u32, u32), frame: (u32, u32)) -> f64 {
    if picture.0 == 0 || picture.1 == 0 || frame.0 == 0 || frame.1 == 0 {
        return 1.0;
    }
    let across = f64::from(frame.0) / f64::from(picture.0);
    let down = f64::from(frame.1) / f64::from(picture.1);
    across.max(down) / across.min(down)
}

/// How the frames of an export map onto the timeline: the export frame `k`
/// starts at `start / timeline_fps + k / fps` seconds of the timeline.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct FrameMap {
    /// The first timeline frame of the range.
    pub start: u64,
    /// The timeline frame after the range.
    pub end: u64,
    /// The rate of the timeline.
    pub timeline_fps: u32,
    /// The rate of the file.
    pub fps: u32,
}

impl FrameMap {
    /// The map of an export of a timeline; the range is cut to the
    /// timeline.
    #[must_use]
    pub fn new(timeline: &Timeline, settings: &ExportSettings) -> Self {
        let frames = timeline.frames();
        let (start, end) = settings.range.unwrap_or((0, frames));
        let end = end.min(frames);
        Self {
            start: start.min(end),
            end,
            timeline_fps: timeline.fps.max(1),
            fps: settings.fps.max(1),
        }
    }

    /// The number of frames of the file: the length of the range at the
    /// rate of the file, at least one.
    #[must_use]
    pub fn frames(&self) -> u64 {
        let span = u128::from(self.end - self.start);
        let (from, to) = (u128::from(self.timeline_fps), u128::from(self.fps));
        u64::try_from((span * to + from / 2) / from)
            .unwrap_or(u64::MAX)
            .max(1)
    }

    /// The timeline frame that shows in the middle of export frame `k`.
    #[must_use]
    pub fn timeline_frame(&self, k: u64) -> u64 {
        let (from, to) = (u128::from(self.timeline_fps), u128::from(self.fps));
        let offset = (u128::from(k) * 2 + 1) * from / (2 * to);
        let frame = u64::try_from(offset).map_or(u64::MAX, |offset| self.start + offset);
        frame.min(self.end.saturating_sub(1).max(self.start))
    }

    /// The timeline time at the start of export frame `k`, in seconds.
    #[must_use]
    pub fn seconds(&self, k: u64) -> f64 {
        self.start as f64 / f64::from(self.timeline_fps) + k as f64 / f64::from(self.fps)
    }

    /// The first 48 kHz audio frame of the timeline in export frame `k`.
    #[must_use]
    pub fn audio_first(&self, k: u64) -> u64 {
        let offset = u128::from(k) * u128::from(MIX_RATE) / u128::from(self.fps);
        audio_index(self.start as f64, self.timeline_fps)
            .saturating_add(u64::try_from(offset).unwrap_or(u64::MAX))
    }
}

/// Checks the size and rate of a timeline and that it has something on it.
///
/// # Errors
///
/// Explains the first problem.
pub fn check_timeline(timeline: &Timeline) -> Result<()> {
    check_frame(timeline.width, timeline.height, timeline.fps)?;
    if timeline.frames() == 0 {
        bail!("the timeline is empty");
    }
    Ok(())
}

/// Checks a picture size and rate.
fn check_frame(width: u32, height: u32, fps: u32) -> Result<()> {
    if !EDGE_RANGE.contains(&width) || !EDGE_RANGE.contains(&height) {
        bail!(
            "the picture size must be between {} and {} pixels",
            EDGE_RANGE.start(),
            EDGE_RANGE.end()
        );
    }
    if !width.is_multiple_of(2) || !height.is_multiple_of(2) {
        bail!("the picture width and height must be even");
    }
    if fps == 0 || fps > MAX_FPS {
        bail!("the frame rate must be between 1 and {MAX_FPS}");
    }
    Ok(())
}

/// Checks a timeline and what an export of it asks for.
///
/// # Errors
///
/// Explains the first problem.
pub fn check_export(timeline: &Timeline, settings: &ExportSettings) -> Result<()> {
    check_timeline(timeline)?;
    check_frame(settings.width, settings.height, settings.fps)?;
    if settings.video_bitrate < 50_000 {
        bail!("the video bit rate is too low");
    }
    if let Some((start, end)) = settings.range
        && (end <= start || start >= timeline.frames())
    {
        bail!("the range to export is empty");
    }
    Ok(())
}

//! The values of a timeline: tracks, clips, transforms, keys, and transitions.

use std::path::PathBuf;

use super::super::{keys::Key, mask::ClipMask};

/// What a track holds.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TrackKind {
    /// Pictures.
    Video,
    /// Sound.
    Audio,
}

/// The kinds of transition into a clip.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum TransitionKind {
    /// The clip dissolves in over the clip before.
    Crossfade,
    /// The clip before goes to black, then the clip comes up from black.
    DipToBlack,
}

/// A transition from the clip before on the same track.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Transition {
    /// Its kind.
    pub kind: TransitionKind,
    /// Its length in seconds.
    pub seconds: f64,
}

/// Where a clip sits in the frame. The default fits it with bars.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ClipTransform {
    /// Offset of the centre from the middle of the frame, as a fraction of
    /// the frame width.
    pub x: f64,
    /// Offset of the centre from the middle of the frame, as a fraction of
    /// the frame height.
    pub y: f64,
    /// Size relative to the fitted size.
    pub scale: f64,
    /// Clockwise turn in degrees.
    pub rotation: f64,
    /// Tilt about the horizontal axis in degrees; positive takes the top
    /// away from the camera.
    pub rotate_x: f64,
    /// Turn about the vertical axis in degrees; positive takes the right
    /// side away from the camera.
    pub rotate_y: f64,
    /// Distance of the camera in frame widths.
    pub perspective: f64,
}

impl Default for ClipTransform {
    fn default() -> Self {
        Self {
            x: 0.0,
            y: 0.0,
            scale: 1.0,
            rotation: 0.0,
            rotate_x: 0.0,
            rotate_y: 0.0,
            perspective: DEFAULT_PERSPECTIVE,
        }
    }
}

impl ClipTransform {
    /// Reports whether the clip turns in 3D.
    #[must_use]
    pub fn is_3d(&self) -> bool {
        (self.rotate_x != 0.0 && self.rotate_x.is_finite())
            || (self.rotate_y != 0.0 && self.rotate_y.is_finite())
    }
}

/// The camera distance of a 3D turn, in frame widths, when none is set.
pub const DEFAULT_PERSPECTIVE: f64 = 2.0;

/// The edges cut from a source picture, in its pixels. The cut parts
/// vanish; the rest keeps its place and size.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Crop {
    /// Pixels cut on the left.
    pub left: f64,
    /// Pixels cut on the right.
    pub right: f64,
    /// Pixels cut at the top.
    pub top: f64,
    /// Pixels cut at the bottom.
    pub bottom: f64,
}

impl Crop {
    /// Reports whether nothing is cut.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.left <= 0.0 && self.right <= 0.0 && self.top <= 0.0 && self.bottom <= 0.0
    }
}

/// Keyframes of the place and crop of a clip: seconds from the clip start
/// and a value. A property with keyframes ignores its plain value.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct ClipKeys {
    /// Keyframes of `transform.x`.
    pub x: Vec<Key>,
    /// Keyframes of `transform.y`.
    pub y: Vec<Key>,
    /// Keyframes of `transform.scale`.
    pub scale: Vec<Key>,
    /// Keyframes of `transform.rotation`.
    pub rotation: Vec<Key>,
    /// Keyframes of `transform.rotate_x`.
    pub rotate_x: Vec<Key>,
    /// Keyframes of `transform.rotate_y`.
    pub rotate_y: Vec<Key>,
    /// Keyframes of `transform.perspective`.
    pub perspective: Vec<Key>,
    /// Keyframes of the left crop, in source pixels.
    pub crop_left: Vec<Key>,
    /// Keyframes of the right crop, in source pixels.
    pub crop_right: Vec<Key>,
    /// Keyframes of the top crop, in source pixels.
    pub crop_top: Vec<Key>,
    /// Keyframes of the bottom crop, in source pixels.
    pub crop_bottom: Vec<Key>,
}

impl ClipKeys {
    /// Every list of keyframes.
    pub(super) fn all_mut(&mut self) -> [&mut Vec<Key>; 11] {
        [
            &mut self.x,
            &mut self.y,
            &mut self.scale,
            &mut self.rotation,
            &mut self.rotate_x,
            &mut self.rotate_y,
            &mut self.perspective,
            &mut self.crop_left,
            &mut self.crop_right,
            &mut self.crop_top,
            &mut self.crop_bottom,
        ]
    }
}

/// One clip on a track.
#[derive(Clone, Debug, PartialEq)]
pub struct TimelineClip {
    /// The file it shows.
    pub source: PathBuf,
    /// Where it starts on the timeline, in frames; it may fall between
    /// frames.
    pub start: f64,
    /// Seconds into the source where it begins.
    pub in_seconds: f64,
    /// Seconds into the source where it ends, exclusive.
    pub out_seconds: f64,
    /// A disabled clip neither shows nor sounds.
    pub enabled: bool,
    /// Playback speed; 1 is normal.
    pub speed: f64,
    /// The edges cut from the picture.
    pub crop: Crop,
    /// Fade in, in seconds.
    pub fade_in: f64,
    /// Fade out, in seconds.
    pub fade_out: f64,
    /// Opacity keyframes: seconds from the clip start, level 0 to 1.
    pub opacity: Vec<Key>,
    /// Volume keyframes: seconds from the clip start, level 0 to 1.
    pub volume: Vec<Key>,
    /// Where the picture sits.
    pub transform: ClipTransform,
    /// The transition from the clip before.
    pub transition_in: Option<Transition>,
    /// Keyframes of the place and crop, which replace the plain values.
    pub keys: ClipKeys,
    /// Masks in order; none shows the whole picture.
    pub masks: Vec<ClipMask>,
}

impl TimelineClip {
    /// A plain clip of a whole range at normal speed.
    #[must_use]
    pub fn new(
        source: impl Into<PathBuf>,
        start: impl Into<f64>,
        in_seconds: f64,
        out_seconds: f64,
    ) -> Self {
        Self {
            source: source.into(),
            start: start.into(),
            in_seconds,
            out_seconds,
            enabled: true,
            speed: 1.0,
            crop: Crop::default(),
            fade_in: 0.0,
            fade_out: 0.0,
            opacity: Vec::new(),
            volume: Vec::new(),
            transform: ClipTransform::default(),
            transition_in: None,
            keys: ClipKeys::default(),
            masks: Vec::new(),
        }
    }

    /// Its length on the timeline in frames, which may hold a part of a
    /// frame. A length within a millionth of a whole frame is that frame.
    #[must_use]
    pub fn frames(&self, fps: u32) -> f64 {
        if !(self.speed.is_finite() && self.speed > 0.0) {
            return 0.0;
        }
        let seconds = (self.out_seconds - self.in_seconds) / self.speed;
        if seconds.is_finite() && seconds > 0.0 {
            snap_frame(seconds * f64::from(fps))
        } else {
            0.0
        }
    }

    /// Where it ends on the timeline, in frames.
    #[must_use]
    pub fn end(&self, fps: u32) -> f64 {
        self.start + self.frames(fps)
    }

    /// Whether the clip shows in timeline frame `frame`: the frame begins
    /// at or after its start and before its end.
    #[must_use]
    pub fn covers(&self, frame: u64, fps: u32) -> bool {
        covers(self.start, self.end(fps), frame)
    }

    /// The source time that one timeline frame shows, or `None` when the
    /// clip does not cover the frame. A clip that starts between frames
    /// shows the source at its exact time from the clip start.
    #[must_use]
    pub fn source_seconds(&self, frame: u64, fps: u32) -> Option<f64> {
        if fps == 0 || !self.covers(frame, fps) {
            return None;
        }
        let seconds = self.in_seconds + (frame as f64 - self.start) / f64::from(fps) * self.speed;
        Some(seconds.min(self.out_seconds).max(self.in_seconds))
    }
}

/// How near a fractional frame must be to a whole one to count as it.
const FRAME_EPSILON: f64 = 1e-6;

/// A count of frames, a whole number when it lies within a millionth of
/// one.
#[must_use]
pub fn snap_frame(frames: f64) -> f64 {
    let whole = frames.round();
    if (frames - whole).abs() < FRAME_EPSILON {
        whole
    } else {
        frames
    }
}

/// Whether the span from `start` to `end`, in frames, covers frame `frame`.
#[must_use]
pub fn covers(start: f64, end: f64, frame: u64) -> bool {
    let at = frame as f64;
    at >= start - FRAME_EPSILON && at < end - FRAME_EPSILON
}

/// One track of clips.
#[derive(Clone, Debug, PartialEq)]
pub struct TimelineTrack {
    /// What it holds.
    pub kind: TrackKind,
    /// A muted audio track gives no sound.
    pub muted: bool,
    /// A hidden video track draws nothing.
    pub hidden: bool,
    /// When any audio track is solo, only the solo tracks sound.
    pub solo: bool,
    /// Its clips, in any order.
    pub clips: Vec<TimelineClip>,
}

/// A whole timeline.
#[derive(Clone, Debug, PartialEq)]
pub struct Timeline {
    /// Picture width in pixels; even.
    pub width: u32,
    /// Picture height in pixels; even.
    pub height: u32,
    /// Frames per second.
    pub fps: u32,
    /// The video tracks bottom first (V1, V2, ...), and the audio tracks.
    pub tracks: Vec<TimelineTrack>,
}

impl Timeline {
    /// The length in frames: up to the end of the last enabled clip,
    /// with a frame that a clip ends inside counted whole.
    #[must_use]
    pub fn frames(&self) -> u64 {
        let end = self
            .tracks
            .iter()
            .flat_map(|track| &track.clips)
            .filter(|clip| clip.enabled)
            .map(|clip| clip.end(self.fps))
            .filter(|end| end.is_finite())
            .fold(0.0_f64, f64::max);
        (end - FRAME_EPSILON).ceil().max(0.0) as u64
    }

    /// Which tracks sound: audio tracks that are not muted, and when any
    /// audio track is solo, only the solo ones.
    #[must_use]
    pub fn audible(&self) -> Vec<bool> {
        let solo = self
            .tracks
            .iter()
            .any(|track| track.kind == TrackKind::Audio && track.solo);
        self.tracks
            .iter()
            .map(|track| track.kind == TrackKind::Audio && !track.muted && (!solo || track.solo))
            .collect()
    }

    /// Which tracks draw: the video tracks that are not hidden.
    #[must_use]
    pub fn visible(&self) -> Vec<bool> {
        self.tracks
            .iter()
            .map(|track| track.kind == TrackKind::Video && !track.hidden)
            .collect()
    }

    /// The files that the export reads, each once.
    #[must_use]
    pub fn sources(&self) -> Vec<PathBuf> {
        let used: Vec<bool> = self
            .audible()
            .iter()
            .zip(self.visible())
            .map(|(audible, visible)| *audible || visible)
            .collect();
        let mut sources: Vec<PathBuf> = Vec::new();
        for (track, used) in self.tracks.iter().zip(used) {
            for clip in track.clips.iter().filter(|clip| used && clip.enabled) {
                if !sources.contains(&clip.source) {
                    sources.push(clip.source.clone());
                }
            }
        }
        sources
    }
}

/// The two levels of a transition at a progress from 0 to 1: the level of
/// the clip that leaves and of the clip that enters.
///
/// A crossfade crosses linearly. A dip to black takes the leaving clip down
/// over the first half and the entering clip up over the second.
#[must_use]
pub fn transition_levels(kind: TransitionKind, progress: f64) -> (f64, f64) {
    let progress = progress.clamp(0.0, 1.0);
    match kind {
        TransitionKind::Crossfade => (1.0 - progress, progress),
        TransitionKind::DipToBlack => (
            (1.0 - 2.0 * progress).max(0.0),
            (2.0 * progress - 1.0).max(0.0),
        ),
    }
}

/// The level of the fades at a time from the clip start.
#[must_use]
pub fn fade_level(seconds: f64, length: f64, fade_in: f64, fade_out: f64) -> f64 {
    let rising = if fade_in > 0.0 {
        (seconds / fade_in).clamp(0.0, 1.0)
    } else {
        1.0
    };
    let falling = if fade_out > 0.0 {
        ((length - seconds) / fade_out).clamp(0.0, 1.0)
    } else {
        1.0
    };
    rising.min(falling)
}

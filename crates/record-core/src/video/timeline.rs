//! A project timeline: clips of many files on video and audio tracks,
//! rendered to one MP4.
//!
//! Positions on the timeline count frames at the sequence rate. In and out
//! points of a clip are seconds of its source, so a source of any rate fits.
//! A clip shows from `start` for `(out - in) / speed` seconds, and frame `f`
//! shows the source at `in + (f - start) / fps * speed`.
//!
//! Pictures: the visible video tracks draw from the first (V1, the bottom)
//! up. A clip fits into the frame with bars (letterbox); its crop, in
//! source pixels, cuts parts away in place without moving the rest. Its
//! transform moves the centre by `x` and `y` (fractions of the frame
//! from the middle), multiplies the fitted size by `scale`, and turns it by
//! `rotation` degrees clockwise. The opacity is the keyframes × the fades ×
//! the transition. An empty frame is black.
//!
//! Sound: the audible audio tracks mix (mute and solo apply). Video tracks
//! give no sound; linked sound sits on an audio track. The gain is the volume
//! keyframes × the fades × the transition. A speed other than 1 resamples
//! the sound, so its pitch changes too.
//!
//! Transitions: `transitionIn` covers the first seconds of a clip. The clip
//! before on the track (when it reaches the start) plays on past its out
//! point under it, holding its last picture if its source ends. A crossfade
//! dissolves the new clip in over it, which stays opaque below, while their
//! sounds cross linearly. A dip to black darkens the clip before to black
//! over the first half and brightens the new clip from black over the
//! second.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::atomic::{AtomicBool, Ordering},
    thread,
    time::Duration,
};

use anyhow::{Context, Result, bail};

use super::{
    Mp4Writer, Nv12Frame, VideoSummary,
    mask::{MaskFrame, MaskPlane},
    sources::{AudioStream, MIX_RATE, MediaKind, Picture, Pixels, VideoStream, load_picture},
};
pub use super::{
    keys::{Ease, Key, keyed_value, keyframe_level, linear_keys},
    mask::{ClipMask, MaskKey, MaskMode, MaskShape},
};
use crate::audio::windows::{ComGuard, MediaFoundationGuard};

/// Smallest and largest edge of an exported picture.
const EDGE_RANGE: std::ops::RangeInclusive<u32> = 16..=8_192;
/// Highest sequence rate.
const MAX_FPS: u32 = 240;
/// Canvases with fewer pixels than this draw on one thread.
const PARALLEL_PIXELS: usize = 65_536;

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
    fn all_mut(&mut self) -> [&mut Vec<Key>; 11] {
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
    /// Its first frame on the timeline.
    pub start: u64,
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
    pub fn new(source: impl Into<PathBuf>, start: u64, in_seconds: f64, out_seconds: f64) -> Self {
        Self {
            source: source.into(),
            start,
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

    /// Its length on the timeline in frames.
    #[must_use]
    pub fn frames(&self, fps: u32) -> u64 {
        if !(self.speed.is_finite() && self.speed > 0.0) {
            return 0;
        }
        let seconds = (self.out_seconds - self.in_seconds) / self.speed;
        if seconds.is_finite() && seconds > 0.0 {
            (seconds * f64::from(fps)).round() as u64
        } else {
            0
        }
    }

    /// The frame after its last one.
    #[must_use]
    pub fn end(&self, fps: u32) -> u64 {
        self.start.saturating_add(self.frames(fps))
    }

    /// The source time that one timeline frame shows, or `None` when the
    /// clip does not cover the frame.
    #[must_use]
    pub fn source_seconds(&self, frame: u64, fps: u32) -> Option<f64> {
        if frame < self.start || frame >= self.end(fps) || fps == 0 {
            return None;
        }
        let seconds = self.in_seconds + (frame - self.start) as f64 / f64::from(fps) * self.speed;
        Some(seconds.min(self.out_seconds).max(self.in_seconds))
    }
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
    /// The length in frames: the end of the last enabled clip.
    #[must_use]
    pub fn frames(&self) -> u64 {
        self.tracks
            .iter()
            .flat_map(|track| &track.clips)
            .filter(|clip| clip.enabled)
            .map(|clip| clip.end(self.fps))
            .max()
            .unwrap_or(0)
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

/// The span of a transition on the timeline, in seconds.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Window {
    kind: TransitionKind,
    start: f64,
    length: f64,
}

impl Window {
    fn progress(&self, seconds: f64) -> f64 {
        ((seconds - self.start) / self.length).clamp(0.0, 1.0)
    }
}

/// How a clip draws in one frame.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Look {
    /// Opacity from 0 to 1.
    pub(crate) alpha: f32,
    /// 1 is the picture as it is, 0 is black.
    pub(crate) brightness: f32,
}

/// One clip with what the export needs to know around it.
#[derive(Clone, Debug)]
struct ClipPlan {
    track: usize,
    clip: TimelineClip,
    start: u64,
    /// The frame after its last, past its out point while a crossfade
    /// holds it under the next clip.
    end: u64,
    /// The frame after its last by its own length.
    own_end: u64,
    /// The transition into it.
    entering: Option<Window>,
    /// The transition into the clip after it, while it still plays.
    leaving: Option<Window>,
}

impl ClipPlan {
    fn local(&self, seconds: f64, fps: u32) -> f64 {
        seconds - self.start as f64 / f64::from(fps)
    }

    fn length(&self, fps: u32) -> f64 {
        (self.own_end - self.start) as f64 / f64::from(fps)
    }

    /// The crop at a time on the timeline: keyframed or plain, each side an
    /// even number of pixels, never negative.
    fn crop(&self, seconds: f64, fps: u32) -> Crop {
        let local = self.local(seconds, fps);
        let (keys, plain) = (&self.clip.keys, &self.clip.crop);
        let side = |keys: &[Key], plain: f64| {
            let value = keyed_value(keys, local, plain);
            if value.is_finite() {
                ((value / 2.0).round() * 2.0).max(0.0)
            } else {
                0.0
            }
        };
        Crop {
            left: side(&keys.crop_left, plain.left),
            right: side(&keys.crop_right, plain.right),
            top: side(&keys.crop_top, plain.top),
            bottom: side(&keys.crop_bottom, plain.bottom),
        }
    }

    /// The place at a time on the timeline: keyframed or plain.
    fn transform(&self, seconds: f64, fps: u32) -> ClipTransform {
        let local = self.local(seconds, fps);
        let (keys, plain) = (&self.clip.keys, &self.clip.transform);
        ClipTransform {
            x: keyed_value(&keys.x, local, plain.x),
            y: keyed_value(&keys.y, local, plain.y),
            scale: keyed_value(&keys.scale, local, plain.scale),
            rotation: keyed_value(&keys.rotation, local, plain.rotation),
            rotate_x: keyed_value(&keys.rotate_x, local, plain.rotate_x),
            rotate_y: keyed_value(&keys.rotate_y, local, plain.rotate_y),
            perspective: keyed_value(&keys.perspective, local, plain.perspective),
        }
    }

    /// The source time at a time on the timeline, on past the out point.
    fn source_at(&self, seconds: f64, fps: u32) -> f64 {
        self.clip.in_seconds + self.local(seconds, fps).max(0.0) * self.clip.speed
    }

    /// Whether the clip sits at the default place: fitted, in the middle,
    /// unturned, with no keyframes of its place.
    fn default_place(&self) -> bool {
        let keys = &self.clip.keys;
        self.clip.transform == ClipTransform::default()
            && keys.x.is_empty()
            && keys.y.is_empty()
            && keys.scale.is_empty()
            && keys.rotation.is_empty()
    }

    /// The gain of its sound at a time on the timeline.
    fn gain(&self, seconds: f64, fps: u32) -> f64 {
        let local = self.local(seconds, fps);
        let mut gain = keyframe_level(&self.clip.volume, local)
            * fade_level(
                local,
                self.length(fps),
                self.clip.fade_in,
                self.clip.fade_out,
            );
        if let Some(window) = self.entering {
            gain *= transition_levels(window.kind, window.progress(seconds)).1;
        }
        if let Some(window) = self.leaving {
            gain *= transition_levels(window.kind, window.progress(seconds)).0;
        }
        gain
    }

    /// How its picture draws at a time on the timeline.
    fn look(&self, seconds: f64, fps: u32) -> Look {
        let local = self.local(seconds, fps);
        let mut alpha = keyframe_level(&self.clip.opacity, local)
            * fade_level(
                local,
                self.length(fps),
                self.clip.fade_in,
                self.clip.fade_out,
            );
        let mut brightness = 1.0;
        if let Some(window) = self.entering {
            let level = transition_levels(window.kind, window.progress(seconds)).1;
            match window.kind {
                TransitionKind::Crossfade => alpha *= level,
                TransitionKind::DipToBlack => brightness *= level,
            }
        }
        if let Some(window) = self.leaving
            && window.kind == TransitionKind::DipToBlack
        {
            brightness *= transition_levels(window.kind, window.progress(seconds)).0;
        }
        Look {
            alpha: alpha as f32,
            brightness: brightness as f32,
        }
    }
}

/// Plans the enabled clips of one track, in start order, with their
/// transitions.
fn plan_track(index: usize, track: &TimelineTrack, fps: u32) -> Vec<ClipPlan> {
    let mut clips: Vec<&TimelineClip> = track
        .clips
        .iter()
        .filter(|clip| clip.enabled && clip.frames(fps) > 0)
        .collect();
    clips.sort_by_key(|clip| clip.start);
    let rate = f64::from(fps);
    let mut plans: Vec<ClipPlan> = Vec::with_capacity(clips.len());
    for clip in clips {
        let mut clip = clip.clone();
        for keyframes in [&mut clip.opacity, &mut clip.volume]
            .into_iter()
            .chain(clip.keys.all_mut())
        {
            keyframes.retain(|key| key.at.is_finite() && key.value.is_finite());
            keyframes.sort_by(|left, right| left.at.total_cmp(&right.at));
        }
        let (start, end) = (clip.start, clip.end(fps));
        let mut plan = ClipPlan {
            track: index,
            clip,
            start,
            end,
            own_end: end,
            entering: None,
            leaving: None,
        };
        if let Some(transition) = plan.clip.transition_in
            && transition.seconds.is_finite()
            && transition.seconds > 0.0
        {
            let length = ((transition.seconds * rate).round() as u64).clamp(1, end - start);
            let window = Window {
                kind: transition.kind,
                start: start as f64 / rate,
                length: length as f64 / rate,
            };
            plan.entering = Some(window);
            // The clip before plays on past its out point under the
            // transition, holding its last picture if its source ends.
            if let Some(previous) = plans.last_mut()
                && previous.end >= start
            {
                previous.leaving = Some(window);
                previous.end = previous.end.max(start + length);
            }
        }
        plans.push(plan);
    }
    plans
}

/// The first audio frame of a timeline frame.
fn audio_index(frame: u64, fps: u32) -> u64 {
    u64::try_from(u128::from(frame) * u128::from(MIX_RATE) / u128::from(fps.max(1)))
        .unwrap_or(u64::MAX)
}

// ---- Compositing ----

/// The part of the canvas a picture covers and how a canvas pixel maps back
/// into the picture.
#[derive(Clone, Copy, Debug)]
struct Mapping {
    /// The picture point of a canvas pixel `(x, y)` is
    /// `(a x + b y + c, d x + e y + f)`.
    a: f32,
    b: f32,
    c: f32,
    d: f32,
    e: f32,
    f: f32,
    /// The crop of the picture in its pixels: left, top, right and bottom,
    /// the last two exclusive.
    crop: [i32; 4],
    /// The rows and columns of the canvas that the picture may cover.
    columns: (usize, usize),
    rows: (usize, usize),
    /// For a clip turned in 3D: the canvas-to-picture homography for pixel
    /// centres, and the last row of its inverse, whose sign tells a point in
    /// front of the camera.
    projective: Option<([f64; 9], [f64; 3])>,
}

/// Works out where a picture lands on a canvas.
fn mapping(
    picture: (u32, u32),
    crop: &Crop,
    transform: &ClipTransform,
    canvas: (usize, usize),
) -> Option<Mapping> {
    let (width, height) = (f64::from(picture.0), f64::from(picture.1));
    let edge = |pixels: f64, size: f64| pixels.round().clamp(0.0, size);
    let left = edge(crop.left, width);
    let right = width - edge(crop.right, width);
    let top = edge(crop.top, height);
    let bottom = height - edge(crop.bottom, height);
    if right - left < 1.0 || bottom - top < 1.0 {
        return None;
    }
    // The crop cuts in place: the whole picture fits and keeps its centre.
    let (canvas_width, canvas_height) = (canvas.0 as f64, canvas.1 as f64);
    let scale = (canvas_width / width).min(canvas_height / height) * transform.scale;
    if !(scale.is_finite() && scale > 0.0) {
        return None;
    }
    let centre_x = canvas_width / 2.0 + transform.x * canvas_width;
    let centre_y = canvas_height / 2.0 + transform.y * canvas_height;
    let angle = if transform.rotation.is_finite() {
        transform.rotation.to_radians()
    } else {
        0.0
    };
    let (sin, cos) = angle.sin_cos();
    let tidy = |value: f64| if value.abs() < 1e-12 { 0.0 } else { value };
    let (sin, cos) = (tidy(sin), tidy(cos));
    let (a, b, d, e) = (cos / scale, sin / scale, -sin / scale, cos / scale);
    let (source_x, source_y) = (width / 2.0, height / 2.0);
    let c = source_x - a * (centre_x - 0.5) - b * (centre_y - 0.5);
    let f = source_y - d * (centre_x - 0.5) - e * (centre_y - 0.5);
    if transform.is_3d() {
        let corners = [(left, top), (right, top), (right, bottom), (left, bottom)];
        return projective_mapping(
            (width, height),
            corners,
            [left as i32, top as i32, right as i32, bottom as i32],
            (scale, sin, cos),
            (centre_x, centre_y),
            transform,
            canvas,
        );
    }
    let half_width = width * scale / 2.0;
    let half_height = height * scale / 2.0;
    let reach_x = cos.abs() * half_width + sin.abs() * half_height;
    let reach_y = sin.abs() * half_width + cos.abs() * half_height;
    let clamp = |value: f64, limit: usize| value.clamp(0.0, limit as f64) as usize;
    let columns = (
        clamp((centre_x - reach_x).floor(), canvas.0),
        clamp((centre_x + reach_x).ceil(), canvas.0),
    );
    let rows = (
        clamp((centre_y - reach_y).floor(), canvas.1),
        clamp((centre_y + reach_y).ceil(), canvas.1),
    );
    if columns.0 >= columns.1 || rows.0 >= rows.1 {
        return None;
    }
    Some(Mapping {
        a: a as f32,
        b: b as f32,
        c: c as f32,
        d: d as f32,
        e: e as f32,
        f: f as f32,
        crop: [left as i32, top as i32, right as i32, bottom as i32],
        columns,
        rows,
        projective: None,
    })
}

/// Inverts a 3x3 matrix in rows, or `None` when it is singular.
fn invert3(m: [f64; 9]) -> Option<[f64; 9]> {
    let cofactors = [
        m[4] * m[8] - m[5] * m[7],
        m[5] * m[6] - m[3] * m[8],
        m[3] * m[7] - m[4] * m[6],
        m[2] * m[7] - m[1] * m[8],
        m[0] * m[8] - m[2] * m[6],
        m[1] * m[6] - m[0] * m[7],
        m[1] * m[5] - m[2] * m[4],
        m[2] * m[3] - m[0] * m[5],
        m[0] * m[4] - m[1] * m[3],
    ];
    let determinant = m[0] * cofactors[0] + m[1] * cofactors[1] + m[2] * cofactors[2];
    if !determinant.is_finite() || determinant.abs() < 1e-12 {
        return None;
    }
    // The inverse is the transposed cofactor matrix over the determinant.
    Some([
        cofactors[0] / determinant,
        cofactors[3] / determinant,
        cofactors[6] / determinant,
        cofactors[1] / determinant,
        cofactors[4] / determinant,
        cofactors[7] / determinant,
        cofactors[2] / determinant,
        cofactors[5] / determinant,
        cofactors[8] / determinant,
    ])
}

/// The forward homography of a clip turned in 3D, from picture pixels to
/// homogeneous canvas points.
///
/// A picture point, centred, is scaled and turned in 2D, then tilted about
/// the horizontal axis (`rotate_x`, the top away) and turned about the
/// vertical axis (`rotate_y`, the right away), seen by a camera
/// `perspective` frame widths away, and moved to its place.
fn forward_homography(
    picture: (f64, f64),
    (scale, sin, cos): (f64, f64, f64),
    centre: (f64, f64),
    transform: &ClipTransform,
    canvas_width: f64,
) -> [f64; 9] {
    let finite = |degrees: f64| {
        if degrees.is_finite() {
            degrees.to_radians()
        } else {
            0.0
        }
    };
    let (sin_x, cos_x) = finite(transform.rotate_x).sin_cos();
    let (sin_y, cos_y) = finite(transform.rotate_y).sin_cos();
    let perspective = if transform.perspective.is_finite() && transform.perspective > 0.01 {
        transform.perspective
    } else {
        DEFAULT_PERSPECTIVE
    };
    let distance = perspective * canvas_width;
    // The plane after the 2D scale and turn: X = p1 u + p2 v, Y = p3 u + p4 v.
    let (p1, p2, p3, p4) = (scale * cos, -scale * sin, scale * sin, scale * cos);
    // The 3D turns: X'' and Y'' on the screen, Z'' away from the camera.
    let row_x = (
        cos_y * p1 + sin_y * sin_x * p3,
        cos_y * p2 + sin_y * sin_x * p4,
    );
    let row_y = (cos_x * p3, cos_x * p4);
    let row_z = (
        (sin_y * p1 - cos_y * sin_x * p3) / distance,
        (sin_y * p2 - cos_y * sin_x * p4) / distance,
    );
    let (cx, cy) = centre;
    // On (u, v, 1): x = X'' + cx w, y = Y'' + cy w, w = 1 + Z'' / distance.
    let h = [
        row_x.0 + cx * row_z.0,
        row_x.1 + cx * row_z.1,
        cx,
        row_y.0 + cy * row_z.0,
        row_y.1 + cy * row_z.1,
        cy,
        row_z.0,
        row_z.1,
        1.0,
    ];
    // Picture pixels to centred points: u = x - width / 2, v = y - height / 2.
    let (half_width, half_height) = (picture.0 / 2.0, picture.1 / 2.0);
    [
        h[0],
        h[1],
        h[2] - h[0] * half_width - h[1] * half_height,
        h[3],
        h[4],
        h[5] - h[3] * half_width - h[4] * half_height,
        h[6],
        h[7],
        h[8] - h[6] * half_width - h[7] * half_height,
    ]
}

/// Works out where a picture turned in 3D lands on a canvas.
fn projective_mapping(
    picture: (f64, f64),
    corners: [(f64, f64); 4],
    crop: [i32; 4],
    turn: (f64, f64, f64),
    centre: (f64, f64),
    transform: &ClipTransform,
    canvas: (usize, usize),
) -> Option<Mapping> {
    let forward = forward_homography(picture, turn, centre, transform, canvas.0 as f64);
    let inverse = invert3(forward)?;
    // The covered box: the projected corners, or the whole canvas when a
    // corner lies behind the camera.
    let mut low = (f64::INFINITY, f64::INFINITY);
    let mut high = (f64::NEG_INFINITY, f64::NEG_INFINITY);
    let mut behind = false;
    for (x, y) in corners {
        let w = forward[6] * x + forward[7] * y + forward[8];
        if w <= 1e-9 {
            behind = true;
            break;
        }
        let (px, py) = (
            (forward[0] * x + forward[1] * y + forward[2]) / w,
            (forward[3] * x + forward[4] * y + forward[5]) / w,
        );
        low = (low.0.min(px), low.1.min(py));
        high = (high.0.max(px), high.1.max(py));
    }
    let clamp = |value: f64, limit: usize| value.clamp(0.0, limit as f64) as usize;
    let (columns, rows) = if behind {
        ((0, canvas.0), (0, canvas.1))
    } else {
        (
            (
                clamp(low.0.floor(), canvas.0),
                clamp(high.0.ceil(), canvas.0),
            ),
            (
                clamp(low.1.floor(), canvas.1),
                clamp(high.1.ceil(), canvas.1),
            ),
        )
    };
    if columns.0 >= columns.1 || rows.0 >= rows.1 {
        return None;
    }
    Some(Mapping {
        a: 0.0,
        b: 0.0,
        c: 0.0,
        d: 0.0,
        e: 0.0,
        f: 0.0,
        crop,
        columns,
        rows,
        projective: Some((inverse, [forward[6], forward[7], forward[8]])),
    })
}

/// One picture to draw, with its place and look.
pub(crate) struct Layer<'a> {
    /// The picture.
    pub(crate) picture: &'a Picture,
    /// The edges cut from it.
    pub(crate) crop: Crop,
    /// Where it sits.
    pub(crate) transform: ClipTransform,
    /// Opacity from 0 to 1.
    pub(crate) alpha: f32,
    /// 1 is the picture as it is, 0 is black.
    pub(crate) brightness: f32,
    /// The alpha of its masks in picture space, if it has any.
    pub(crate) mask: Option<&'a MaskPlane>,
}

/// An opaque BGRA picture that layers draw over.
pub(crate) struct Canvas {
    width: usize,
    height: usize,
    bgra: Vec<u8>,
}

/// The number of threads for a canvas of a size.
fn worker_count(pixels: usize) -> usize {
    if pixels < PARALLEL_PIXELS {
        1
    } else {
        thread::available_parallelism().map_or(4, |count| count.get().min(16))
    }
}

/// Converts full-range BT.709 YCbCr to `[blue, green, red]`, the inverse of
/// the conversion the recorder encodes with.
#[inline]
fn bgr_from_yuv(y: f32, u: f32, v: f32) -> [f32; 3] {
    let (u, v) = (u - 128.0, v - 128.0);
    [y + 1.8556 * u, y - 0.1873 * u - 0.4681 * v, y + 1.5748 * v]
        .map(|value| value.clamp(0.0, 255.0))
}

/// Samples NV12 at a picture point: luma bilinear, chroma nearest.
#[inline]
fn sample_nv12(
    data: &[u8],
    width: usize,
    chroma: usize,
    crop: [i32; 4],
    x: f32,
    y: f32,
) -> [f32; 4] {
    let fx = x - 0.5;
    let fy = y - 0.5;
    let (x0, y0) = (fx.floor(), fy.floor());
    let (tx, ty) = (fx - x0, fy - y0);
    let column = |value: i32| value.clamp(crop[0], crop[2] - 1) as usize;
    let row = |value: i32| value.clamp(crop[1], crop[3] - 1) as usize;
    let (left, right) = (column(x0 as i32), column(x0 as i32 + 1));
    let (top, bottom) = (row(y0 as i32), row(y0 as i32 + 1));
    let luma = |column: usize, row: usize| f32::from(data[row * width + column]);
    let upper = luma(left, top) + (luma(right, top) - luma(left, top)) * tx;
    let lower = luma(left, bottom) + (luma(right, bottom) - luma(left, bottom)) * tx;
    let value = upper + (lower - upper) * ty;
    let chroma_x = (column(x as i32) / 2) * 2;
    let chroma_y = row(y as i32) / 2;
    let offset = chroma + chroma_y * width + chroma_x;
    let [blue, green, red] =
        bgr_from_yuv(value, f32::from(data[offset]), f32::from(data[offset + 1]));
    [blue, green, red, 1.0]
}

/// Samples straight-alpha BGRA at a picture point, bilinear with the alpha
/// weighing the colors.
#[inline]
fn sample_bgra(data: &[u8], width: usize, crop: [i32; 4], x: f32, y: f32) -> [f32; 4] {
    let fx = x - 0.5;
    let fy = y - 0.5;
    let (x0, y0) = (fx.floor(), fy.floor());
    let (tx, ty) = (fx - x0, fy - y0);
    let column = |value: i32| value.clamp(crop[0], crop[2] - 1) as usize;
    let row = |value: i32| value.clamp(crop[1], crop[3] - 1) as usize;
    let taps = [
        (column(x0 as i32), row(y0 as i32), (1.0 - tx) * (1.0 - ty)),
        (column(x0 as i32 + 1), row(y0 as i32), tx * (1.0 - ty)),
        (column(x0 as i32), row(y0 as i32 + 1), (1.0 - tx) * ty),
        (column(x0 as i32 + 1), row(y0 as i32 + 1), tx * ty),
    ];
    let mut sum = [0.0_f32; 4];
    for (column, row, weight) in taps {
        let pixel = &data[(row * width + column) * 4..(row * width + column) * 4 + 4];
        let alpha = f32::from(pixel[3]) * weight;
        sum[0] += f32::from(pixel[0]) * alpha;
        sum[1] += f32::from(pixel[1]) * alpha;
        sum[2] += f32::from(pixel[2]) * alpha;
        sum[3] += alpha;
    }
    if sum[3] <= 0.0 {
        return [0.0; 4];
    }
    [
        sum[0] / sum[3],
        sum[1] / sum[3],
        sum[2] / sum[3],
        sum[3] / 255.0,
    ]
}

/// Draws the rows of one band of the canvas.
fn draw_band(
    band: &mut [u8],
    first_row: usize,
    width: usize,
    map: &Mapping,
    (look, mask): (Look, Option<&MaskPlane>),
    sample: impl Fn(f32, f32) -> [f32; 4],
) {
    let bounds = map.crop.map(|value| value as f32);
    for (offset, row) in band.chunks_exact_mut(width * 4).enumerate() {
        let y = (first_row + offset) as f32;
        let (row_x, row_y) = (map.b * y + map.c, map.e * y + map.f);
        for x in map.columns.0..map.columns.1 {
            let (source_x, source_y) = if let Some((inverse, front)) = &map.projective {
                let (dx, dy) = (x as f64 + 0.5, first_row as f64 + offset as f64 + 0.5);
                let w = inverse[6] * dx + inverse[7] * dy + inverse[8];
                if w.abs() < 1e-12 {
                    continue;
                }
                let sx = (inverse[0] * dx + inverse[1] * dy + inverse[2]) / w;
                let sy = (inverse[3] * dx + inverse[4] * dy + inverse[5]) / w;
                if front[0] * sx + front[1] * sy + front[2] <= 0.0 {
                    continue;
                }
                (sx as f32, sy as f32)
            } else {
                let column = x as f32;
                (map.a * column + row_x, map.d * column + row_y)
            };
            if source_x < bounds[0]
                || source_x >= bounds[2]
                || source_y < bounds[1]
                || source_y >= bounds[3]
            {
                continue;
            }
            let kept = mask.map_or(1.0, |mask| mask.sample(source_x, source_y));
            if kept <= 0.0 {
                continue;
            }
            let [blue, green, red, alpha] = sample(source_x, source_y);
            let alpha = alpha * look.alpha * kept;
            if alpha <= 0.0 {
                continue;
            }
            let pixel = &mut row[x * 4..x * 4 + 3];
            for (target, value) in pixel.iter_mut().zip([blue, green, red]) {
                let base = f32::from(*target);
                *target = (base + (value * look.brightness - base) * alpha)
                    .round()
                    .clamp(0.0, 255.0) as u8;
            }
        }
    }
}

impl Canvas {
    /// A black canvas.
    pub(crate) fn new(width: u32, height: u32) -> Self {
        let (width, height) = (width.max(1) as usize, height.max(1) as usize);
        let mut canvas = Self {
            width,
            height,
            bgra: vec![0; width * height * 4],
        };
        canvas.clear();
        canvas
    }

    /// Paints the canvas black.
    pub(crate) fn clear(&mut self) {
        for pixel in self.bgra.as_chunks_mut::<4>().0 {
            *pixel = [0, 0, 0, 255];
        }
    }

    /// One pixel as BGRA.
    #[cfg(test)]
    pub(crate) fn pixel(&self, x: usize, y: usize) -> [u8; 4] {
        let offset = (y * self.width + x) * 4;
        [
            self.bgra[offset],
            self.bgra[offset + 1],
            self.bgra[offset + 2],
            self.bgra[offset + 3],
        ]
    }

    /// Draws a layer over what the canvas holds.
    pub(crate) fn draw(&mut self, layer: &Layer<'_>) {
        if layer.alpha <= 0.0 {
            return;
        }
        let picture = layer.picture;
        let Some(map) = mapping(
            (picture.width, picture.height),
            &layer.crop,
            &layer.transform,
            (self.width, self.height),
        ) else {
            return;
        };
        let look = Look {
            alpha: layer.alpha.min(1.0),
            brightness: layer.brightness.clamp(0.0, 1.0),
        };
        let mask = layer.mask;
        let width = self.width;
        let picture_width = picture.width as usize;
        let chroma = picture_width * picture.height as usize;
        let rows = &mut self.bgra[map.rows.0 * width * 4..map.rows.1 * width * 4];
        let workers = worker_count((map.rows.1 - map.rows.0) * width);
        let band = (map.rows.1 - map.rows.0).div_ceil(workers).max(1);
        thread::scope(|scope| {
            for (index, chunk) in rows.chunks_mut(band * width * 4).enumerate() {
                let first_row = map.rows.0 + index * band;
                let map = &map;
                let mut work = move || match &picture.pixels {
                    Pixels::Nv12(data) => {
                        draw_band(chunk, first_row, width, map, (look, mask), |x, y| {
                            sample_nv12(data, picture_width, chroma, map.crop, x, y)
                        })
                    }
                    Pixels::Bgra(data) => {
                        draw_band(chunk, first_row, width, map, (look, mask), |x, y| {
                            sample_bgra(data, picture_width, map.crop, x, y)
                        })
                    }
                };
                if workers == 1 {
                    work();
                } else {
                    scope.spawn(work);
                }
            }
        });
    }

    /// The canvas as packed RGB.
    pub(crate) fn rgb(&self) -> Vec<u8> {
        self.bgra
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|pixel| [pixel[2], pixel[1], pixel[0]])
            .collect()
    }

    /// Converts the canvas to NV12 (BT.709, full range, as the recorder
    /// writes). The size must be even.
    pub(crate) fn nv12_into(&self, out: &mut Vec<u8>) {
        let (width, height) = (self.width, self.height);
        out.resize(width * height * 3 / 2, 0);
        let (luma, chroma) = out.split_at_mut(width * height);
        let pairs = height / 2;
        let workers = worker_count(width * height);
        let band = pairs.div_ceil(workers).max(1);
        let bgra = &self.bgra;
        thread::scope(|scope| {
            for (index, (luma, chroma)) in luma
                .chunks_mut(band * 2 * width)
                .zip(chroma.chunks_mut(band * width))
                .enumerate()
            {
                let mut work = move || {
                    let first_pair = index * band;
                    for (pair, chroma_row) in chroma.chunks_exact_mut(width).enumerate() {
                        let row = (first_pair + pair) * 2;
                        let mut sums = vec![[0.0_f32; 3]; width / 2];
                        for line in 0..2 {
                            let source =
                                &bgra[(row + line) * width * 4..(row + line + 1) * width * 4];
                            let target =
                                &mut luma[(pair * 2 + line) * width..(pair * 2 + line + 1) * width];
                            for (column, (pixel, luma)) in source
                                .as_chunks::<4>()
                                .0
                                .iter()
                                .zip(target.iter_mut())
                                .enumerate()
                            {
                                let (blue, green, red) = (
                                    f32::from(pixel[0]),
                                    f32::from(pixel[1]),
                                    f32::from(pixel[2]),
                                );
                                *luma = (0.2126 * red + 0.7152 * green + 0.0722 * blue)
                                    .round()
                                    .clamp(0.0, 255.0)
                                    as u8;
                                let sum = &mut sums[column / 2];
                                sum[0] += blue;
                                sum[1] += green;
                                sum[2] += red;
                            }
                        }
                        for (sum, target) in sums.iter().zip(chroma_row.as_chunks_mut::<2>().0) {
                            let [blue, green, red] = sum.map(|value| value / 4.0);
                            let cb = -0.1146 * red - 0.3854 * green + 0.5 * blue + 128.0;
                            let cr = 0.5 * red - 0.4542 * green - 0.0458 * blue + 128.0;
                            target[0] = cb.round().clamp(0.0, 255.0) as u8;
                            target[1] = cr.round().clamp(0.0, 255.0) as u8;
                        }
                    }
                };
                if workers == 1 {
                    work();
                } else {
                    scope.spawn(work);
                }
            }
        });
    }
}

// ---- Export ----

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
        audio_index(self.start, self.timeline_fps)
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

/// The picture source of one clip while it plays.
enum PictureSource {
    Video(Box<VideoStream>),
    Image(std::rc::Rc<Picture>),
    /// A sound file on a video track draws nothing.
    Nothing,
}

impl PictureSource {
    fn picture(&self) -> Option<&Picture> {
        match self {
            Self::Video(stream) => stream.current_picture(),
            Self::Image(picture) => Some(picture),
            Self::Nothing => None,
        }
    }
}

/// Renders a whole timeline to a new MP4.
///
/// The file is written beside `output` under a temporary name and takes its
/// name only when it is complete. Setting `cancel` stops the export and
/// removes the partial file.
///
/// # Errors
///
/// Fails on an invalid timeline, a missing or unreadable source, a cancel,
/// or an encoder failure.
pub fn export_timeline(
    timeline: &Timeline,
    output: &Path,
    settings: &ExportSettings,
    cancel: &AtomicBool,
    mut progress: impl FnMut(ExportProgress),
) -> Result<VideoSummary> {
    check_export(timeline, settings)?;
    let missing: Vec<String> = timeline
        .sources()
        .iter()
        .filter(|source| !source.is_file())
        .map(|source| source.display().to_string())
        .collect();
    if !missing.is_empty() {
        bail!("missing sources: {}", missing.join(", "));
    }
    progress(ExportProgress::Preparing);
    let parent = output.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent).with_context(|| format!("could not create {}", parent.display()))?;
    let stem = output
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("export");
    let temporary = parent.join(format!(".{stem}.record-export-{}.mp4", std::process::id()));
    let result = render(timeline, &temporary, settings, cancel, &mut progress);
    let mut summary = match result {
        Ok(summary) => summary,
        Err(error) => {
            let _ = fs::remove_file(&temporary);
            return Err(error);
        }
    };
    if let Err(error) = fs::rename(&temporary, output) {
        let _ = fs::remove_file(&temporary);
        return Err(error).with_context(|| format!("could not name {}", output.display()));
    }
    summary.output = output.to_path_buf();
    Ok(summary)
}

/// Opens the picture source of a clip.
fn open_picture(
    clip: &TimelineClip,
    images: &mut HashMap<PathBuf, std::rc::Rc<Picture>>,
) -> Result<PictureSource> {
    match MediaKind::from_path(&clip.source) {
        Some(MediaKind::Image) => {
            if let Some(picture) = images.get(&clip.source) {
                return Ok(PictureSource::Image(std::rc::Rc::clone(picture)));
            }
            let picture = std::rc::Rc::new(load_picture(&clip.source)?);
            images.insert(clip.source.clone(), std::rc::Rc::clone(&picture));
            Ok(PictureSource::Image(picture))
        }
        Some(MediaKind::Audio) => Ok(PictureSource::Nothing),
        _ => Ok(PictureSource::Video(Box::new(unsafe {
            VideoStream::open(&clip.source)?
        }))),
    }
}

/// Mixes the audible clips of a timeline, block after block, at 48 kHz
/// stereo. The blocks must follow each other.
struct AudioMixer {
    fps: u32,
    plans: Vec<ClipPlan>,
    open: HashMap<usize, AudioStream>,
    block: Vec<f32>,
    mix: Vec<f32>,
}

impl AudioMixer {
    /// Plans the clips of the audible tracks. Pictures give no sound.
    fn new(timeline: &Timeline) -> Self {
        let audible = timeline.audible();
        let plans = timeline
            .tracks
            .iter()
            .enumerate()
            .filter(|(index, _)| audible[*index])
            .flat_map(|(index, track)| plan_track(index, track, timeline.fps))
            .filter(|plan| MediaKind::from_path(&plan.clip.source) != Some(MediaKind::Image))
            .collect();
        Self {
            fps: timeline.fps,
            plans,
            open: HashMap::new(),
            block: Vec::new(),
            mix: Vec::new(),
        }
    }

    /// Mixes `count` frames from audio frame `first` into `pcm`.
    ///
    /// # Safety
    ///
    /// COM and Media Foundation must be initialized on the calling thread.
    unsafe fn mix(&mut self, first: u64, count: usize, pcm: &mut Vec<i16>) -> Result<()> {
        let last = first + count as u64;
        let rate = f64::from(MIX_RATE);
        self.mix.clear();
        self.mix.resize(count * 2, 0.0);
        for (plan_index, plan) in self.plans.iter().enumerate() {
            let begin = audio_index(plan.start, self.fps).max(first);
            let end = audio_index(plan.end, self.fps).min(last);
            if begin >= end {
                continue;
            }
            let stream = match self.open.entry(plan_index) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    // A clip that starts before the block opens part way in.
                    let late = begin as f64 / rate - plan.start as f64 / f64::from(self.fps);
                    let at = plan.clip.in_seconds + late.max(0.0) * plan.clip.speed;
                    entry.insert(
                        unsafe { AudioStream::open(&plan.clip.source, at, plan.clip.speed) }
                            .with_context(|| {
                                format!("could not open {}", plan.clip.source.display())
                            })?,
                    )
                }
            };
            let frames = usize::try_from(end - begin)?;
            self.block.resize(frames * 2, 0.0);
            unsafe { stream.pull(&mut self.block)? };
            let offset = usize::try_from(begin - first)?;
            let targets = &mut self.mix.as_chunks_mut::<2>().0[offset..offset + frames];
            for (index, (target, value)) in targets
                .iter_mut()
                .zip(self.block.as_chunks::<2>().0)
                .enumerate()
            {
                let gain = plan.gain((begin + index as u64) as f64 / rate, self.fps) as f32;
                target[0] += value[0] * gain;
                target[1] += value[1] * gain;
            }
        }
        // Clips that ended free their decoders.
        let (plans, fps) = (&self.plans, self.fps);
        self.open
            .retain(|plan_index, _| audio_index(plans[*plan_index].end, fps) > last);
        pcm.clear();
        pcm.extend(
            self.mix
                .iter()
                .map(|value| (value * 32_767.0).round().clamp(-32_768.0, 32_767.0) as i16),
        );
        Ok(())
    }
}

/// Mixes the sound of a timeline from a time on, for at most `seconds`, as
/// interleaved 48 kHz stereo PCM16.
///
/// # Errors
///
/// Fails on a missing or unreadable source, or a cancel.
pub fn render_timeline_audio(
    timeline: &Timeline,
    from_seconds: f64,
    seconds: f64,
    cancel: &AtomicBool,
) -> Result<Vec<i16>> {
    if timeline.fps == 0 || timeline.fps > MAX_FPS {
        bail!("the frame rate must be between 1 and {MAX_FPS}");
    }
    let mixer = AudioMixer::new(timeline);
    let missing: Vec<String> = mixer
        .plans
        .iter()
        .map(|plan| &plan.clip.source)
        .filter(|source| !source.is_file())
        .map(|source| source.display().to_string())
        .collect();
    if !missing.is_empty() {
        bail!("missing sources: {}", missing.join(", "));
    }
    let rate = f64::from(MIX_RATE);
    let first = (from_seconds.max(0.0) * rate).round() as u64;
    let end = audio_index(timeline.frames(), timeline.fps)
        .min(first + (seconds.max(0.0) * rate).round() as u64);
    let _com = ComGuard::new()?;
    let _media_foundation = MediaFoundationGuard::new()?;
    let mut mixer = mixer;
    let mut out = Vec::with_capacity(usize::try_from(end.saturating_sub(first) * 2)?);
    let mut pcm = Vec::new();
    let mut at = first;
    while at < end {
        if cancel.load(Ordering::Relaxed) {
            bail!("the mix was cancelled");
        }
        let count = usize::try_from((end - at).min(u64::from(MIX_RATE / 10)))?;
        unsafe { mixer.mix(at, count, &mut pcm)? };
        out.extend_from_slice(&pcm);
        at += count as u64;
    }
    Ok(out)
}

/// Writes interleaved stereo PCM16 as a WAV file.
///
/// # Errors
///
/// Fails when the file cannot be written.
pub fn write_wav(path: &Path, samples: &[i16], rate: u32) -> Result<()> {
    let data = u32::try_from(samples.len() * 2).context("the sound is too long for a WAV")?;
    let mut bytes = Vec::with_capacity(44 + samples.len() * 2);
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16_u32.to_le_bytes());
    bytes.extend_from_slice(&1_u16.to_le_bytes());
    bytes.extend_from_slice(&2_u16.to_le_bytes());
    bytes.extend_from_slice(&rate.to_le_bytes());
    bytes.extend_from_slice(&(rate * 4).to_le_bytes());
    bytes.extend_from_slice(&4_u16.to_le_bytes());
    bytes.extend_from_slice(&16_u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data.to_le_bytes());
    for sample in samples {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    fs::write(path, bytes).with_context(|| format!("could not write {}", path.display()))
}

/// Runs the export into one file. COM-bound work stays on this thread.
fn render(
    timeline: &Timeline,
    path: &Path,
    settings: &ExportSettings,
    cancel: &AtomicBool,
    progress: &mut impl FnMut(ExportProgress),
) -> Result<VideoSummary> {
    let _com = ComGuard::new()?;
    let _media_foundation = MediaFoundationGuard::new()?;
    let fps = timeline.fps;
    let map = FrameMap::new(timeline, settings);
    let rate = f64::from(map.fps);
    let total = map.frames();
    let fill = settings.fit == FrameFit::Fill;
    let visible = timeline.visible();
    // Video plans bottom track first, then by start; audio plans after.
    let mut pictures: Vec<ClipPlan> = Vec::new();
    for (index, track) in timeline.tracks.iter().enumerate() {
        if visible[index] {
            pictures.extend(plan_track(index, track, fps));
        }
    }
    let mut mixer = AudioMixer::new(timeline);
    let mut writer = unsafe {
        Mp4Writer::open(
            path,
            settings.width,
            settings.height,
            map.fps,
            settings.video_bitrate,
            MIX_RATE,
            nearest_aac_bitrate(settings.audio_bitrate),
            true,
            None,
            0.0,
        )?
    };
    let mut canvas = Canvas::new(settings.width, settings.height);
    let mut frame = Nv12Frame::black(settings.width, settings.height);
    let mut images = HashMap::new();
    let mut open_pictures: HashMap<usize, PictureSource> = HashMap::new();
    let mut masks: HashMap<usize, (MaskFrame, MaskPlane)> = HashMap::new();
    let mut pcm: Vec<i16> = Vec::new();
    progress(ExportProgress::Rendering { done: 0, total });
    for out in 0..total {
        if cancel.load(Ordering::Relaxed) {
            bail!("the export was cancelled");
        }
        // The timeline frame this file frame shows, the timeline time at
        // its middle (for looks and places), and at its start (for the
        // source picture).
        let index = map.timeline_frame(out);
        let seconds = map.seconds(out) + 0.5 / rate;
        let begins = map.seconds(out);
        // Pictures: decode every clip that shows, then draw them in order.
        let mut shown: Vec<(usize, Look)> = Vec::new();
        for (plan_index, plan) in pictures.iter().enumerate() {
            if index < plan.start || index >= plan.end {
                continue;
            }
            let look = plan.look(seconds, fps);
            let covered = shown
                .last()
                .is_some_and(|(previous, _)| pictures[*previous].track == plan.track);
            if look.alpha <= 0.0 || (look.brightness <= 0.0 && covered) {
                continue;
            }
            let source = match open_pictures.entry(plan_index) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    entry.insert(open_picture(&plan.clip, &mut images)?)
                }
            };
            if let PictureSource::Video(stream) = source {
                let at = plan.source_at(begins, fps);
                unsafe { stream.picture_at(at) }
                    .with_context(|| format!("could not decode {}", plan.clip.source.display()))?;
            }
            shown.push((plan_index, look));
        }
        // Places, and the mask planes of the masked clips; a plane stays
        // while its masks do not change.
        let mut placed: Vec<(usize, Look, ClipTransform)> = Vec::new();
        for (plan_index, look) in &shown {
            let plan = &pictures[*plan_index];
            let Some(picture) = open_pictures
                .get(plan_index)
                .and_then(PictureSource::picture)
            else {
                continue;
            };
            let mut transform = plan.transform(seconds, fps);
            // Fill covers the frame with a clip at the default place.
            if fill && plan.default_place() {
                transform.scale *= fill_scale(
                    (picture.width, picture.height),
                    (settings.width, settings.height),
                );
            }
            let fit = (f64::from(settings.width) / f64::from(picture.width.max(1)))
                .min(f64::from(settings.height) / f64::from(picture.height.max(1)));
            let wanted = MaskFrame::new(
                &plan.clip.masks,
                plan.local(seconds, fps),
                (picture.width, picture.height),
                fit * transform.scale,
            );
            match wanted {
                None => {
                    masks.remove(plan_index);
                }
                Some(wanted) => {
                    if masks
                        .get(plan_index)
                        .is_none_or(|(known, _)| *known != wanted)
                    {
                        let plane = wanted.raster();
                        masks.insert(*plan_index, (wanted, plane));
                    }
                }
            }
            placed.push((*plan_index, *look, transform));
        }
        let layers: Vec<Layer<'_>> = placed
            .iter()
            .filter_map(|(plan_index, look, transform)| {
                let plan = &pictures[*plan_index];
                Some(Layer {
                    picture: open_pictures.get(plan_index)?.picture()?,
                    crop: plan.crop(seconds, fps),
                    transform: *transform,
                    alpha: look.alpha,
                    brightness: look.brightness,
                    mask: masks.get(plan_index).map(|(_, plane)| plane),
                })
            })
            .collect();
        compose(&mut canvas, &layers, &mut frame);
        let timestamp = Duration::from_secs_f64(out as f64 / rate);
        unsafe { writer.write_video_frame(&frame, timestamp)? };

        // Sound: mix every clip that sounds over this frame.
        let first = map.audio_first(out);
        let count = usize::try_from(map.audio_first(out + 1) - first)?;
        unsafe { mixer.mix(first, count, &mut pcm)? };
        unsafe { writer.write_audio(&pcm)? };

        // Clips that ended free their decoders.
        let next = map.timeline_frame(out + 1);
        open_pictures.retain(|plan_index, _| pictures[*plan_index].end > next);
        masks.retain(|plan_index, _| pictures[*plan_index].end > next);
        progress(ExportProgress::Rendering {
            done: out + 1,
            total,
        });
    }
    progress(ExportProgress::Finishing);
    unsafe { writer.close() }
}

/// Draws the layers of one frame into an NV12 frame. A single opaque NV12
/// picture of the frame size, untouched, is copied as it is.
fn compose(canvas: &mut Canvas, layers: &[Layer<'_>], frame: &mut Nv12Frame) {
    if let [layer] = layers
        && let Pixels::Nv12(data) = &layer.picture.pixels
        && layer.picture.width as usize == canvas.width
        && layer.picture.height as usize == canvas.height
        && layer.crop.is_empty()
        && layer.transform == ClipTransform::default()
        && layer.alpha >= 1.0
        && layer.brightness >= 1.0
        && layer.mask.is_none()
    {
        frame.data.clear();
        frame.data.extend_from_slice(data);
        return;
    }
    canvas.clear();
    for layer in layers {
        canvas.draw(layer);
    }
    canvas.nv12_into(&mut frame.data);
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;
    use crate::video::{check_video_support, sources::probe_media};

    fn bgra(width: u32, height: u32, pixel: [u8; 4]) -> Picture {
        Picture {
            width,
            height,
            pixels: Pixels::Bgra(pixel.repeat((width * height) as usize)),
        }
    }

    fn layer(picture: &Picture, alpha: f32) -> Layer<'_> {
        Layer {
            picture,
            crop: Crop::default(),
            transform: ClipTransform::default(),
            alpha,
            brightness: 1.0,
            mask: None,
        }
    }

    fn close(left: f64, right: f64) -> bool {
        (left - right).abs() < 1e-9
    }

    fn track(kind: TrackKind, clips: Vec<TimelineClip>) -> TimelineTrack {
        TimelineTrack {
            kind,
            muted: false,
            hidden: false,
            solo: false,
            clips,
        }
    }

    #[test]
    fn frames_map_to_source_times_through_start_in_and_speed() {
        let mut clip = TimelineClip::new("a.mp4", 10, 2.0, 4.0);
        clip.speed = 2.0;
        assert_eq!(clip.frames(30), 30);
        assert_eq!(clip.end(30), 40);
        assert_eq!(clip.source_seconds(9, 30), None);
        assert_eq!(clip.source_seconds(10, 30), Some(2.0));
        assert!(close(clip.source_seconds(25, 30).unwrap(), 3.0));
        assert!(clip.source_seconds(39, 30).unwrap() < 4.0);
        assert_eq!(clip.source_seconds(40, 30), None);
        clip.speed = 0.5;
        assert_eq!(clip.frames(30), 120);
        assert!(close(clip.source_seconds(70, 30).unwrap(), 3.0));
        clip.speed = 0.0;
        assert_eq!(clip.frames(30), 0);
        let timeline = Timeline {
            width: 64,
            height: 48,
            fps: 30,
            tracks: vec![track(
                TrackKind::Video,
                vec![
                    TimelineClip::new("a.mp4", 0, 0.0, 1.0),
                    TimelineClip::new("b.mp4", 45, 1.0, 2.5),
                ],
            )],
        };
        assert_eq!(timeline.frames(), 90);
    }

    #[test]
    fn transition_levels_cross_and_dip() {
        assert_eq!(
            transition_levels(TransitionKind::Crossfade, 0.25),
            (0.75, 0.25)
        );
        assert_eq!(
            transition_levels(TransitionKind::Crossfade, 2.0),
            (0.0, 1.0)
        );
        assert_eq!(
            transition_levels(TransitionKind::DipToBlack, 0.25),
            (0.5, 0.0)
        );
        assert_eq!(
            transition_levels(TransitionKind::DipToBlack, 0.5),
            (0.0, 0.0)
        );
        assert_eq!(
            transition_levels(TransitionKind::DipToBlack, 0.75),
            (0.0, 0.5)
        );
    }

    #[test]
    fn keyframes_and_fades_shape_the_level() {
        let keys = [(0.0, 1.0), (2.0, 0.0)];
        assert!(close(keyframe_level(&linear_keys(&keys), 1.0), 0.5));
        assert!(close(keyframe_level(&linear_keys(&keys), -1.0), 1.0));
        assert!(close(keyframe_level(&linear_keys(&keys), 5.0), 0.0));
        assert!(close(keyframe_level(&[], 5.0), 1.0));
        assert!(close(fade_level(0.25, 4.0, 1.0, 2.0), 0.25));
        assert!(close(fade_level(3.0, 4.0, 1.0, 2.0), 0.5));
        assert!(close(fade_level(2.0, 4.0, 0.0, 0.0), 1.0));
    }

    #[test]
    fn keyed_values_interpolate_and_hold() {
        let keys = [(1.0, 10.0), (3.0, 30.0)];
        assert!(close(keyed_value(&linear_keys(&keys), 0.0, 5.0), 10.0));
        assert!(close(keyed_value(&linear_keys(&keys), 2.0, 5.0), 20.0));
        assert!(close(keyed_value(&linear_keys(&keys), 9.0, 5.0), 30.0));
        assert!(close(
            keyed_value(&linear_keys(&[(4.0, -2.0)]), 0.0, 5.0),
            -2.0
        ));
        assert!(close(keyed_value(&[], 2.0, 5.0), 5.0));
    }

    #[test]
    fn an_animated_scale_zooms_and_an_animated_crop_cuts_per_frame() {
        let picture = bgra(8, 8, [0, 0, 255, 255]);
        let mut clip = TimelineClip::new("a.png", 10, 0.0, 4.0);
        // Zoom from a quarter of the fitted size to all of it over 2 s.
        clip.keys.scale = linear_keys(&[(2.0, 1.0), (0.0, 0.25)]);
        // Cut the right side from nothing to 4 source pixels over 1 s.
        clip.keys.crop_right = linear_keys(&[(0.0, 0.0), (1.0, 4.0)]);
        clip.crop.left = 2.0;
        // A key replaces the plain value.
        clip.transform.scale = 9.0;
        let plans = plan_track(0, &track(TrackKind::Video, vec![clip]), 10);
        let plan = &plans[0];
        // The clip starts at 1 s on the timeline.
        assert!(close(plan.transform(1.0, 10).scale, 0.25));
        assert!(close(plan.transform(2.0, 10).scale, 0.625));
        assert!(close(plan.transform(5.0, 10).scale, 1.0));
        let crop = plan.crop(1.5, 10);
        assert_eq!((crop.left, crop.right, crop.top), (2.0, 2.0, 0.0));
        assert!(close(plan.crop(9.0, 10).right, 4.0));
        // Sides stay even and never negative.
        let mut odd = plan.clone();
        odd.clip.keys.crop_top = linear_keys(&[(0.0, 2.6), (1.0, -8.0)]);
        assert!(close(odd.crop(1.0, 10).top, 2.0));
        assert!(close(odd.crop(3.0, 10).top, 0.0));
        let shown = |seconds: f64| {
            let mut canvas = Canvas::new(16, 16);
            canvas.draw(&Layer {
                picture: &picture,
                crop: plan.crop(seconds, 10),
                transform: plan.transform(seconds, 10),
                alpha: 1.0,
                brightness: 1.0,
                mask: None,
            });
            (0..16)
                .flat_map(|y| (0..16).map(move |x| (x, y)))
                .filter(|(x, y)| canvas.pixel(*x, *y)[2] == 255)
                .count()
        };
        // At the start: a 4 x 4 picture less its left 2 of 8 source
        // columns, which is 1 of its 4 canvas columns.
        assert_eq!(shown(1.0), 12);
        // At the end: the whole frame, less 2 + 4 of 8 source columns,
        // in place: 4 of 16 canvas columns stay.
        assert_eq!(shown(4.0), 64);
    }

    #[test]
    fn audio_gains_multiply_keyframes_fades_and_the_crossfade() {
        let first = TimelineClip::new("a.wav", 0, 0.0, 2.0);
        let mut second = TimelineClip::new("b.wav", 10, 0.0, 2.0);
        second.transition_in = Some(Transition {
            kind: TransitionKind::Crossfade,
            seconds: 1.0,
        });
        second.volume = linear_keys(&[(2.0, 0.0), (0.0, 1.0)]);
        second.fade_out = 0.5;
        let plans = plan_track(0, &track(TrackKind::Audio, vec![second, first]), 10);
        assert_eq!(plans.len(), 2);
        // Half way through the crossfade, at 1.5 s.
        assert!(close(plans[0].gain(1.5, 10), 0.5));
        // The second clip: keyframes 0.75 at 0.5 s local × crossfade 0.5.
        assert!(close(plans[1].gain(1.5, 10), 0.375));
        // Before the crossfade the first clip is whole.
        assert!(close(plans[0].gain(0.5, 10), 1.0));
        // Near the end the fade out takes the second clip down.
        let late = plans[1].gain(2.75, 10);
        assert!(close(late, 0.125 * 0.5), "{late}");
    }

    #[test]
    fn solo_and_mute_choose_the_audible_tracks() {
        let mut timeline = Timeline {
            width: 64,
            height: 48,
            fps: 30,
            tracks: vec![
                track(TrackKind::Video, Vec::new()),
                track(TrackKind::Audio, Vec::new()),
                track(TrackKind::Audio, Vec::new()),
                track(TrackKind::Audio, Vec::new()),
            ],
        };
        timeline.tracks[3].muted = true;
        assert_eq!(timeline.audible(), [false, true, true, false]);
        timeline.tracks[2].solo = true;
        assert_eq!(timeline.audible(), [false, false, true, false]);
        assert_eq!(timeline.visible(), [true, false, false, false]);
        timeline.tracks[0].hidden = true;
        assert_eq!(timeline.visible(), [false, false, false, false]);
    }

    #[test]
    fn video_looks_dissolve_over_an_opaque_clip_and_dip_through_black() {
        let first = TimelineClip::new("a.mp4", 0, 0.0, 2.0);
        let mut second = TimelineClip::new("b.mp4", 10, 0.0, 2.0);
        second.transition_in = Some(Transition {
            kind: TransitionKind::Crossfade,
            seconds: 1.0,
        });
        let plans = plan_track(
            0,
            &track(TrackKind::Video, vec![first.clone(), second.clone()]),
            10,
        );
        let whole = Look {
            alpha: 1.0,
            brightness: 1.0,
        };
        assert_eq!(plans[0].look(1.25, 10), whole);
        assert_eq!(
            plans[1].look(1.25, 10),
            Look {
                alpha: 0.25,
                brightness: 1.0
            }
        );
        // Clips that only touch: the clip before plays on under the new
        // clip, past its out point, through the transition.
        let mut first = first;
        first.out_seconds = 1.0;
        second.transition_in = Some(Transition {
            kind: TransitionKind::DipToBlack,
            seconds: 1.0,
        });
        let plans = plan_track(0, &track(TrackKind::Video, vec![first, second]), 10);
        assert_eq!((plans[0].own_end, plans[0].end), (10, 20));
        assert!(close(plans[0].source_at(1.5, 10), 1.5));
        let brightness = |plan: &ClipPlan, at: f64| f64::from(plan.look(at, 10).brightness);
        assert!(close(brightness(&plans[0], 0.5), 1.0));
        assert!(close(brightness(&plans[0], 1.25), 0.5));
        assert!(close(brightness(&plans[0], 1.75), 0.0));
        assert!(close(brightness(&plans[1], 1.25), 0.0));
        assert!(close(brightness(&plans[1], 1.75), 0.5));
        assert!(close(brightness(&plans[1], 2.5), 1.0));
    }

    #[test]
    fn layers_composite_bottom_first() {
        let red = bgra(2, 2, [0, 0, 255, 255]);
        let blue = bgra(2, 2, [255, 0, 0, 255]);
        let mut canvas = Canvas::new(4, 4);
        canvas.draw(&layer(&red, 1.0));
        canvas.draw(&layer(&blue, 0.5));
        assert_eq!(canvas.pixel(1, 1), [128, 0, 128, 255]);
        let mut canvas = Canvas::new(4, 4);
        canvas.draw(&layer(&blue, 1.0));
        canvas.draw(&layer(&red, 1.0));
        assert_eq!(canvas.pixel(3, 3), [0, 0, 255, 255]);
        // A half-transparent picture keeps half of what is below.
        let mut canvas = Canvas::new(4, 4);
        canvas.draw(&layer(&red, 1.0));
        canvas.draw(&layer(&bgra(2, 2, [255, 0, 0, 128]), 1.0));
        assert_eq!(canvas.pixel(0, 0), [128, 0, 127, 255]);
    }

    #[test]
    fn a_wide_picture_fits_with_bars_and_turns_clockwise() {
        // Left half red, right half blue.
        let mut data = Vec::new();
        for _ in 0..2 {
            for pixel in [
                [0, 0, 255, 255],
                [0, 0, 255, 255],
                [255, 0, 0, 255],
                [255, 0, 0, 255],
            ] {
                data.extend_from_slice(&pixel);
            }
        }
        let picture = Picture {
            width: 4,
            height: 2,
            pixels: Pixels::Bgra(data),
        };
        let black = [0, 0, 0, 255];
        let (red, blue) = ([0, 0, 255, 255], [255, 0, 0, 255]);
        let mut canvas = Canvas::new(8, 8);
        canvas.draw(&layer(&picture, 1.0));
        assert_eq!(canvas.pixel(0, 0), black);
        assert_eq!(canvas.pixel(0, 3), red);
        assert_eq!(canvas.pixel(7, 4), blue);
        assert_eq!(canvas.pixel(7, 6), black);
        // A quarter turn clockwise puts the left (red) half at the top.
        let mut turned = layer(&picture, 1.0);
        turned.transform.rotation = 90.0;
        let mut canvas = Canvas::new(8, 8);
        canvas.draw(&turned);
        assert_eq!(canvas.pixel(4, 0), red);
        assert_eq!(canvas.pixel(4, 7), blue);
        assert_eq!(canvas.pixel(0, 4), black);
        // Picture in picture: half size in the top left quarter.
        let mut small = layer(&picture, 1.0);
        small.transform = ClipTransform {
            x: -0.25,
            y: -0.25,
            scale: 0.5,
            rotation: 0.0,
            ..ClipTransform::default()
        };
        let mut canvas = Canvas::new(8, 8);
        canvas.draw(&small);
        assert_eq!(canvas.pixel(0, 1), red);
        assert_eq!(canvas.pixel(3, 2), blue);
        assert_eq!(canvas.pixel(5, 5), black);
        // Cropping two pixels on the right cuts the blue half in place: the
        // red half keeps its place and size.
        let mut cropped = layer(&picture, 1.0);
        cropped.crop.right = 2.0;
        let mut canvas = Canvas::new(8, 8);
        canvas.draw(&cropped);
        assert_eq!(canvas.pixel(0, 4), red);
        assert_eq!(canvas.pixel(3, 4), red);
        assert_eq!(canvas.pixel(4, 4), black);
        assert_eq!(canvas.pixel(7, 4), black);
    }

    #[test]
    fn nv12_survives_the_canvas_round_trip() {
        let mut data = vec![150_u8; 16];
        data.extend_from_slice(&[100, 160, 100, 160, 100, 160, 100, 160]);
        let picture = Picture {
            width: 4,
            height: 4,
            pixels: Pixels::Nv12(data.clone()),
        };
        let mut canvas = Canvas::new(4, 4);
        canvas.draw(&layer(&picture, 1.0));
        let mut out = Vec::new();
        canvas.nv12_into(&mut out);
        for (got, want) in out.iter().zip(&data) {
            assert!(got.abs_diff(*want) <= 1, "{out:?}");
        }
    }

    /// A picture whose every pixel differs: red across, green down.
    fn gradient(width: u32, height: u32) -> Picture {
        let mut data = Vec::new();
        for y in 0..height {
            for x in 0..width {
                data.extend_from_slice(&[
                    40,
                    (y * 255 / height.max(1)) as u8,
                    (x * 255 / width.max(1)) as u8,
                    255,
                ]);
            }
        }
        Picture {
            width,
            height,
            pixels: Pixels::Bgra(data),
        }
    }

    fn drawn(picture: &Picture, transform: ClipTransform, size: (u32, u32)) -> Canvas {
        let mut canvas = Canvas::new(size.0, size.1);
        canvas.draw(&Layer {
            transform,
            ..layer(picture, 1.0)
        });
        canvas
    }

    /// The lit rows of a column of a canvas drawn over black.
    fn lit_rows(canvas: &Canvas, x: usize) -> usize {
        (0..canvas.height)
            .filter(|y| canvas.pixel(x, *y)[..3] != [0, 0, 0])
            .count()
    }

    #[test]
    fn no_3d_turn_draws_exactly_as_the_2d_path() {
        let picture = gradient(64, 36);
        let flat = ClipTransform {
            x: 0.1,
            y: -0.05,
            scale: 0.7,
            rotation: 17.0,
            ..ClipTransform::default()
        };
        let zero = ClipTransform {
            rotate_x: 0.0,
            rotate_y: 0.0,
            perspective: 5.0,
            ..flat
        };
        let reference = drawn(&picture, flat, (96, 54));
        assert_eq!(drawn(&picture, zero, (96, 54)).bgra, reference.bgra);
        // The projective path with a vanishing turn lands on the same pixels.
        let tiny = ClipTransform {
            rotate_y: 1e-7,
            ..flat
        };
        let projected = drawn(&picture, tiny, (96, 54));
        let largest = projected
            .bgra
            .iter()
            .zip(&reference.bgra)
            .map(|(left, right)| left.abs_diff(*right))
            .max()
            .unwrap();
        assert!(largest <= 1, "{largest}");
    }

    #[test]
    fn a_turn_about_y_takes_the_right_edge_away() {
        let picture = bgra(64, 64, [200, 200, 200, 255]);
        let turned = ClipTransform {
            scale: 0.6,
            rotate_y: 30.0,
            ..ClipTransform::default()
        };
        let canvas = drawn(&picture, turned, (128, 128));
        let columns: Vec<usize> = (0..128).filter(|x| lit_rows(&canvas, *x) > 0).collect();
        let (left, right) = (columns[0], *columns.last().unwrap());
        // The far side is shorter, and the picture narrower than unturned.
        assert!(lit_rows(&canvas, right) + 4 < lit_rows(&canvas, left));
        assert!(right - left < 76);
        // Tilting about x takes the top away: the top row is narrower.
        let tilted = drawn(
            &picture,
            ClipTransform {
                scale: 0.6,
                rotate_x: 30.0,
                ..ClipTransform::default()
            },
            (128, 128),
        );
        let lit_columns = |y: usize| {
            (0..128)
                .filter(|x| tilted.pixel(*x, y)[..3] != [0, 0, 0])
                .count()
        };
        let rows: Vec<usize> = (0..128).filter(|y| lit_columns(*y) > 0).collect();
        assert!(lit_columns(rows[0]) + 4 < lit_columns(*rows.last().unwrap()));
    }

    #[test]
    fn perspective_animates_with_keys() {
        let picture = bgra(64, 64, [200, 200, 200, 255]);
        let mut clip = TimelineClip::new("a.png", 0, 0.0, 4.0);
        clip.transform.scale = 0.6;
        clip.transform.rotate_y = 40.0;
        clip.keys.perspective = vec![
            Key {
                at: 0.0,
                value: 0.6,
                ease: Ease::EaseIn,
            },
            Key::linear(2.0, 8.0),
        ];
        let plans = plan_track(0, &track(TrackKind::Video, vec![clip]), 10);
        let plan = &plans[0];
        assert!(close(plan.transform(0.0, 10).perspective, 0.6));
        assert!(close(plan.transform(1.0, 10).perspective, 0.6 + 7.4 * 0.25));
        assert!(close(plan.transform(3.0, 10).perspective, 8.0));
        // A near camera makes the far edge much shorter than a far camera.
        let ratio = |seconds: f64| {
            let canvas = drawn(&picture, plan.transform(seconds, 10), (128, 128));
            let columns: Vec<usize> = (0..128).filter(|x| lit_rows(&canvas, *x) > 0).collect();
            lit_rows(&canvas, *columns.last().unwrap()) as f64
                / lit_rows(&canvas, columns[0]) as f64
        };
        assert!(
            ratio(0.0) + 0.1 < ratio(3.0),
            "{} {}",
            ratio(0.0),
            ratio(3.0)
        );
    }

    fn masked(
        picture: &Picture,
        masks: &[ClipMask],
        crop: Crop,
        transform: ClipTransform,
        size: (u32, u32),
    ) -> Canvas {
        let fit = (f64::from(size.0) / f64::from(picture.width))
            .min(f64::from(size.1) / f64::from(picture.height));
        let plane = MaskFrame::new(
            masks,
            0.0,
            (picture.width, picture.height),
            fit * transform.scale,
        )
        .unwrap()
        .raster();
        let mut canvas = Canvas::new(size.0, size.1);
        canvas.draw(&Layer {
            crop,
            transform,
            mask: Some(&plane),
            ..layer(picture, 1.0)
        });
        canvas
    }

    #[test]
    fn a_rectangle_mask_keeps_exactly_its_inside_in_the_frame() {
        let picture = bgra(8, 8, [0, 0, 255, 255]);
        let mask = ClipMask::new(MaskShape::Rectangle, vec![(0.25, 0.25), (0.75, 0.75)]);
        let canvas = masked(
            &picture,
            &[mask],
            Crop::default(),
            ClipTransform::default(),
            (8, 8),
        );
        for y in 0..8 {
            for x in 0..8 {
                let inside = (2..6).contains(&x) && (2..6).contains(&y);
                let want = if inside {
                    [0, 0, 255, 255]
                } else {
                    [0, 0, 0, 255]
                };
                assert_eq!(canvas.pixel(x, y), want, "{x} {y}");
            }
        }
    }

    #[test]
    fn masks_move_with_the_crop_and_the_transform() {
        let picture = bgra(8, 8, [0, 0, 255, 255]);
        // The left half of the source.
        let mask = ClipMask::new(MaskShape::Rectangle, vec![(0.0, 0.0), (0.5, 1.0)]);
        // Half size in the bottom right quarter of a 16 x 16 frame.
        let corner = ClipTransform {
            x: 0.25,
            y: 0.25,
            scale: 0.5,
            ..ClipTransform::default()
        };
        let canvas = masked(
            &picture,
            std::slice::from_ref(&mask),
            Crop::default(),
            corner,
            (16, 16),
        );
        let red = [0, 0, 255, 255];
        let black = [0, 0, 0, 255];
        assert_eq!(canvas.pixel(9, 12), red);
        assert_eq!(canvas.pixel(13, 12), black);
        assert_eq!(canvas.pixel(3, 3), black);
        // A crop of the top 4 source rows cuts in place; the mask stays.
        let crop = Crop {
            top: 4.0,
            ..Crop::default()
        };
        let canvas = masked(&picture, &[mask], crop, corner, (16, 16));
        assert_eq!(canvas.pixel(9, 9), black);
        assert_eq!(canvas.pixel(9, 14), red);
        assert_eq!(canvas.pixel(13, 14), black);
    }

    /// Writes a test video of one luma level with a steady tone.
    fn write_source(path: &Path, size: (u32, u32), fps: u32, frames: u64, luma: u8) {
        let (width, height) = size;
        let _com = ComGuard::new().unwrap();
        let _media_foundation = MediaFoundationGuard::new().unwrap();
        let mut writer = unsafe {
            Mp4Writer::open(
                path, width, height, fps, 4_000_000, 48_000, 192_000, true, None, 0.0,
            )
        }
        .unwrap();
        let mut frame = Nv12Frame::black(width, height);
        let luma_size = (width * height) as usize;
        for index in 0..frames {
            frame.data[..luma_size].fill(luma);
            if width >= 256 {
                // A moving bar, so the encoder has real work.
                let column = (index as usize * 16) % width as usize;
                for row in frame.data[..luma_size].chunks_exact_mut(width as usize) {
                    row[column..(column + 16).min(width as usize)].fill(255);
                }
            }
            let timestamp = Duration::from_secs_f64(index as f64 / f64::from(fps));
            unsafe { writer.write_video_frame(&frame, timestamp).unwrap() };
            // Sound with each frame: the sink writer stalls when one stream
            // runs far ahead of the other.
            let first = index * 48_000 / u64::from(fps);
            let last = (index + 1) * 48_000 / u64::from(fps);
            let tone: Vec<i16> = (first..last)
                .flat_map(|index| {
                    let phase = index as f64 * 440.0 * std::f64::consts::TAU / 48_000.0;
                    let value = (phase.sin() * 8_000.0) as i16;
                    [value, value]
                })
                .collect();
            unsafe { writer.write_audio(&tone).unwrap() };
        }
        unsafe { writer.close().unwrap() };
    }

    fn luma_at(path: &Path, seconds: f64) -> f64 {
        let _com = ComGuard::new().unwrap();
        let _media_foundation = MediaFoundationGuard::new().unwrap();
        let mut stream = unsafe { VideoStream::open(path).unwrap() };
        let picture = unsafe { stream.picture_at(seconds).unwrap() };
        let Pixels::Nv12(data) = &picture.pixels else {
            panic!("a video decodes to NV12");
        };
        let luma = &data[..(picture.width * picture.height) as usize];
        luma.iter().map(|value| f64::from(*value)).sum::<f64>() / luma.len() as f64
    }

    fn settings(timeline: &Timeline) -> ExportSettings {
        ExportSettings::of(timeline, 2_000_000, 192_000)
    }

    #[test]
    fn a_two_clip_timeline_renders_to_an_mp4() {
        if check_video_support().is_err() {
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let bright = directory.path().join("bright.mp4");
        let dark = directory.path().join("dark.mp4");
        write_source(&bright, (64, 48), 10, 20, 200);
        write_source(&dark, (64, 48), 10, 20, 40);
        let first = TimelineClip::new(&bright, 0, 0.0, 1.5);
        let mut second = TimelineClip::new(&dark, 10, 0.0, 1.5);
        second.transition_in = Some(Transition {
            kind: TransitionKind::Crossfade,
            seconds: 0.5,
        });
        let timeline = Timeline {
            width: 64,
            height: 48,
            fps: 10,
            tracks: vec![
                track(TrackKind::Video, vec![first.clone(), second.clone()]),
                track(TrackKind::Audio, vec![first, second]),
            ],
        };
        assert_eq!(timeline.frames(), 25);
        let output = directory.path().join("timeline.mp4");
        let mut stages = Vec::new();
        let summary = export_timeline(
            &timeline,
            &output,
            &settings(&timeline),
            &AtomicBool::new(false),
            |stage| stages.push(stage),
        )
        .unwrap();
        assert_eq!(summary.frames, 25);
        assert_eq!(summary.output, output);
        assert_eq!(stages.first(), Some(&ExportProgress::Preparing));
        assert_eq!(stages.last(), Some(&ExportProgress::Finishing));
        assert!(stages.contains(&ExportProgress::Rendering {
            done: 25,
            total: 25
        }));
        let probe = probe_media(&output).unwrap();
        assert!((probe.seconds - 2.5).abs() < 0.2, "{} s", probe.seconds);
        assert!(probe.has_audio);
        assert_eq!((probe.width, probe.height), (64, 48));
        let start = luma_at(&output, 0.3);
        let middle = luma_at(&output, 1.21);
        let end = luma_at(&output, 2.2);
        assert!((start - 200.0).abs() < 12.0, "{start}");
        assert!((end - 40.0).abs() < 12.0, "{end}");
        assert!((middle - 120.0).abs() < 25.0, "{middle}");
        // Only the two sources and the result stay in the folder.
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 3);
        // The sound alone, from a time, as for playback.
        let sound = render_timeline_audio(&timeline, 2.0, 5.0, &AtomicBool::new(false)).unwrap();
        assert_eq!(sound.len(), 24_000 * 2);
        let loudest = sound
            .iter()
            .map(|value| value.unsigned_abs())
            .max()
            .unwrap();
        assert!((6_000..10_000).contains(&loudest), "{loudest}");
        let wav = directory.path().join("mix.wav");
        write_wav(&wav, &sound, 48_000).unwrap();
        assert_eq!(fs::metadata(&wav).unwrap().len(), 44 + 96_000);
    }

    #[test]
    fn a_missing_source_is_named_and_cancel_stops() {
        let timeline = Timeline {
            width: 64,
            height: 48,
            fps: 10,
            tracks: vec![track(
                TrackKind::Video,
                vec![TimelineClip::new("Z:/nowhere/gone.mp4", 0, 0.0, 1.0)],
            )],
        };
        let directory = tempfile::tempdir().unwrap();
        let output = directory.path().join("out.mp4");
        let error = export_timeline(
            &timeline,
            &output,
            &settings(&timeline),
            &AtomicBool::new(false),
            |_| {},
        )
        .unwrap_err();
        assert!(format!("{error:#}").contains("gone.mp4"), "{error:#}");
        if check_video_support().is_err() {
            return;
        }
        let source = directory.path().join("source.mp4");
        write_source(&source, (64, 48), 10, 10, 100);
        let timeline = Timeline {
            tracks: vec![track(
                TrackKind::Video,
                vec![TimelineClip::new(&source, 0, 0.0, 1.0)],
            )],
            ..timeline
        };
        let error = export_timeline(
            &timeline,
            &output,
            &settings(&timeline),
            &AtomicBool::new(true),
            |_| {},
        )
        .unwrap_err();
        assert!(format!("{error:#}").contains("cancelled"));
        assert!(!output.exists());
        assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
    }

    /// Measures the render speed of a 1080p30 timeline. Run it with
    /// `cargo test --release -p record-core render_speed -- --ignored --nocapture`.
    #[test]
    #[ignore = "measures speed; slow in a debug build"]
    fn render_speed_of_a_1080p30_timeline() {
        if check_video_support().is_err() {
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let first = directory.path().join("first.mp4");
        let second = directory.path().join("second.mp4");
        write_source(&first, (1_920, 1_080), 30, 300, 120);
        write_source(&second, (1_920, 1_080), 30, 300, 60);
        let run = |name: &str, tracks: Vec<TimelineTrack>| {
            let timeline = Timeline {
                width: 1_920,
                height: 1_080,
                fps: 30,
                tracks,
            };
            let frames = timeline.frames();
            let started = Instant::now();
            export_timeline(
                &timeline,
                &directory.path().join(format!("{name}.mp4")),
                &ExportSettings::of(&timeline, 20_000_000, 192_000),
                &AtomicBool::new(false),
                |_| {},
            )
            .unwrap();
            let seconds = started.elapsed().as_secs_f64();
            println!(
                "{name}: {frames} frames in {seconds:.2} s = {:.1} fps ({:.2}x real time)",
                frames as f64 / seconds,
                frames as f64 / 30.0 / seconds
            );
        };
        let plain = || {
            let clips = vec![
                TimelineClip::new(&first, 0, 0.0, 10.0),
                TimelineClip::new(&second, 300, 0.0, 10.0),
            ];
            vec![
                track(TrackKind::Video, clips.clone()),
                track(TrackKind::Audio, clips),
            ]
        };
        run("cuts", plain());
        let mut composed = plain();
        composed[0].clips[1].start = 270;
        composed[0].clips[1].transition_in = Some(Transition {
            kind: TransitionKind::Crossfade,
            seconds: 1.0,
        });
        let mut corner = TimelineClip::new(&second, 0, 0.0, 9.5);
        corner.transform = ClipTransform {
            x: 0.3,
            y: 0.3,
            scale: 0.3,
            rotation: 0.0,
            ..ClipTransform::default()
        };
        corner.opacity = linear_keys(&[(0.0, 0.8)]);
        composed.insert(1, track(TrackKind::Video, vec![corner]));
        run("crossfade and picture in picture", composed);
        let mut turned = TimelineClip::new(&second, 0, 0.0, 9.5);
        turned.transform = ClipTransform {
            x: 0.2,
            y: 0.1,
            scale: 0.5,
            rotate_x: 10.0,
            rotate_y: 25.0,
            ..ClipTransform::default()
        };
        let mut ellipse = ClipMask::new(MaskShape::Ellipse, vec![(0.1, 0.1), (0.9, 0.9)]);
        ellipse.feather = 20.0;
        turned.masks = vec![ellipse.clone()];
        let mut with_3d = plain();
        with_3d.insert(1, track(TrackKind::Video, vec![turned.clone()]));
        run("3D picture in picture with a feathered ellipse", with_3d);
        // A mask that moves every frame is rastered every frame.
        ellipse.keys = vec![
            MaskKey {
                seconds: 0.0,
                points: vec![(0.1, 0.1), (0.9, 0.9)],
                ease: Ease::Linear,
            },
            MaskKey {
                seconds: 9.5,
                points: vec![(0.0, 0.2), (0.6, 1.0)],
                ease: Ease::Linear,
            },
        ];
        turned.masks = vec![ellipse];
        let mut moving = plain();
        moving.insert(1, track(TrackKind::Video, vec![turned]));
        run("the same with a moving mask", moving);
    }

    #[test]
    fn export_frames_map_to_the_timeline_by_time() {
        let map = |start, end, timeline_fps, fps| FrameMap {
            start,
            end,
            timeline_fps,
            fps,
        };
        // The same rate maps one to one.
        let same = map(0, 90, 30, 30);
        assert_eq!(same.frames(), 90);
        assert_eq!(same.timeline_frame(0), 0);
        assert_eq!(same.timeline_frame(89), 89);
        assert_eq!(same.audio_first(1), 1_600);
        // 60 into 30: every other frame; three seconds stay three seconds.
        let half = map(0, 180, 60, 30);
        assert_eq!(half.frames(), 90);
        assert_eq!(half.timeline_frame(0), 1);
        assert_eq!(half.timeline_frame(10), 21);
        assert!(close(half.seconds(30), 1.0));
        // 30 into 60: each frame shows twice.
        let double = map(0, 30, 30, 60);
        assert_eq!(double.frames(), 60);
        assert_eq!(
            (0..4).map(|k| double.timeline_frame(k)).collect::<Vec<_>>(),
            [0, 0, 1, 1]
        );
        assert_eq!(double.timeline_frame(59), 29);
        // 30 into 25 with a range: the range starts at 2 s.
        let ranged = map(60, 150, 30, 25);
        assert_eq!(ranged.frames(), 75);
        assert!(close(ranged.seconds(0), 2.0));
        assert!(close(ranged.seconds(25), 3.0));
        assert_eq!(ranged.timeline_frame(0), 60);
        assert_eq!(ranged.timeline_frame(74), 149);
        assert_eq!(ranged.audio_first(0), 96_000);
        assert_eq!(ranged.audio_first(25), 144_000);
        // The sound blocks follow each other with no gap.
        let total: u64 = (0..ranged.frames())
            .map(|k| ranged.audio_first(k + 1) - ranged.audio_first(k))
            .sum();
        assert_eq!(total, 3 * 48_000);
        // The range is cut to the timeline.
        let timeline = Timeline {
            width: 64,
            height: 48,
            fps: 30,
            tracks: vec![track(
                TrackKind::Video,
                vec![TimelineClip::new("a.mp4", 0, 0.0, 2.0)],
            )],
        };
        let mut settings = ExportSettings::of(&timeline, 1_000_000, 96_000);
        settings.range = Some((30, 500));
        let cut = FrameMap::new(&timeline, &settings);
        assert_eq!((cut.start, cut.end), (30, 60));
        settings.range = Some((70, 80));
        assert!(check_export(&timeline, &settings).is_err());
    }

    #[test]
    fn fill_covers_the_frame_and_fit_keeps_bars() {
        // 16:9 into 9:16: the fitted picture is 1080 wide; covering takes
        // the full 1920 height, (16/9) squared times larger.
        assert!(close(
            fill_scale((1_920, 1_080), (1_080, 1_920)),
            (16.0f64 / 9.0).powi(2)
        ));
        assert!(close(fill_scale((1_920, 1_080), (1_280, 720)), 1.0));
        assert!(close(
            fill_scale((1_920, 1_080), (1_080, 1_080)),
            16.0 / 9.0
        ));
        assert!(close(fill_scale((0, 0), (1_080, 1_080)), 1.0));
        // A wide picture (left red, right blue) in a tall frame.
        let mut data = Vec::new();
        for _ in 0..2 {
            for pixel in [
                [0, 0, 255, 255],
                [0, 0, 255, 255],
                [255, 0, 0, 255],
                [255, 0, 0, 255],
            ] {
                data.extend_from_slice(&pixel);
            }
        }
        let picture = Picture {
            width: 4,
            height: 2,
            pixels: Pixels::Bgra(data),
        };
        let black = [0, 0, 0, 255];
        // Fit: bars above and below.
        let mut canvas = Canvas::new(4, 8);
        canvas.draw(&layer(&picture, 1.0));
        assert_eq!(canvas.pixel(1, 0), black);
        assert_eq!(canvas.pixel(1, 7), black);
        assert_eq!(canvas.pixel(0, 4), [0, 0, 255, 255]);
        // Fill: the middle covers the whole frame, mostly red on the left
        // and blue on the right (blended where they meet); the sides are cut.
        let mut filled = layer(&picture, 1.0);
        filled.transform.scale = fill_scale((4, 2), (4, 8));
        let mut canvas = Canvas::new(4, 8);
        canvas.draw(&filled);
        for y in 0..8 {
            let [blue, _, red, _] = canvas.pixel(0, y);
            assert!(red > 200 && blue < 60, "row {y}: left {red} {blue}");
            let [blue, _, red, _] = canvas.pixel(3, y);
            assert!(blue > 200 && red < 60, "row {y}: right {red} {blue}");
        }
        // A clip at its own place keeps it; one at the default place fills.
        let plain = plan_track(
            0,
            &track(
                TrackKind::Video,
                vec![TimelineClip::new("a.mp4", 0, 0.0, 1.0)],
            ),
            30,
        );
        assert!(plain[0].default_place());
        let mut moved = TimelineClip::new("a.mp4", 0, 0.0, 1.0);
        moved.transform.scale = 0.5;
        let moved = plan_track(0, &track(TrackKind::Video, vec![moved]), 30);
        assert!(!moved[0].default_place());
    }

    #[test]
    fn a_size_budget_sets_the_video_bit_rate() {
        // 60 s under 9.5 MB with 96 kbps sound.
        let rate = budget_video_bitrate(9_500_000, 60.0, 96_000).unwrap();
        let expected = (9_500_000.0 - 65_536.0 - 1_024.0 * 60.0) * 8.0 * 0.92 / 60.0 - 96_000.0;
        assert_eq!(rate, expected as u32);
        assert!((1_030_000..1_060_000).contains(&rate), "{rate}");
        // What it promises fits under the limit with room to spare.
        let bytes = (f64::from(rate) + 96_000.0) * 60.0 / 8.0 + 65_536.0 + 1_024.0 * 60.0;
        assert!(bytes < 9_500_000.0 * 0.95, "{bytes}");
        // Twice as long, about half the rate.
        let longer = budget_video_bitrate(9_500_000, 120.0, 96_000).unwrap();
        assert!(
            longer < rate / 2 + 10_000 && longer > rate / 2 - 60_000,
            "{longer}"
        );
        // Too long, or no time: nothing is left.
        assert_eq!(budget_video_bitrate(9_500_000, 1_000.0, 96_000), None);
        assert_eq!(budget_video_bitrate(9_500_000, 0.0, 96_000), None);
        assert_eq!(budget_video_bitrate(10_000, 1.0, 96_000), None);
        // The encoder takes four sound rates.
        assert_eq!(nearest_aac_bitrate(64_000), 96_000);
        assert_eq!(nearest_aac_bitrate(100_000), 96_000);
        assert_eq!(nearest_aac_bitrate(150_000), 160_000);
        assert_eq!(nearest_aac_bitrate(320_000), 192_000);
    }

    #[test]
    fn a_range_exports_at_another_size_and_rate() {
        if check_video_support().is_err() {
            return;
        }
        let directory = tempfile::tempdir().unwrap();
        let bright = directory.path().join("bright.mp4");
        let dark = directory.path().join("dark.mp4");
        write_source(&bright, (64, 48), 10, 20, 200);
        write_source(&dark, (64, 48), 10, 20, 40);
        let timeline = Timeline {
            width: 64,
            height: 48,
            fps: 10,
            tracks: vec![
                track(
                    TrackKind::Video,
                    vec![
                        TimelineClip::new(&bright, 0, 0.0, 2.0),
                        TimelineClip::new(&dark, 20, 0.0, 2.0),
                    ],
                ),
                track(
                    TrackKind::Audio,
                    vec![TimelineClip::new(&bright, 0, 0.0, 2.0)],
                ),
            ],
        };
        // From 1.5 s to 3 s, at 20 fps, tall, filled.
        let settings = ExportSettings {
            width: 48,
            height: 64,
            fps: 20,
            fit: FrameFit::Fill,
            range: Some((15, 30)),
            ..ExportSettings::of(&timeline, 1_000_000, 100_000)
        };
        let output = directory.path().join("range.mp4");
        let mut stages = Vec::new();
        let summary = export_timeline(
            &timeline,
            &output,
            &settings,
            &AtomicBool::new(false),
            |stage| stages.push(stage),
        )
        .unwrap();
        assert_eq!(summary.frames, 30);
        assert!(stages.contains(&ExportProgress::Rendering {
            done: 30,
            total: 30
        }));
        let probe = probe_media(&output).unwrap();
        assert_eq!((probe.width, probe.height), (48, 64));
        assert!((probe.seconds - 1.5).abs() < 0.2, "{} s", probe.seconds);
        assert!(probe.has_audio);
        // The first half second is the bright clip; the rest the dark one.
        // Filled, no bar darkens the top rows.
        let start = luma_at(&output, 0.2);
        let end = luma_at(&output, 1.2);
        assert!((start - 200.0).abs() < 14.0, "{start}");
        assert!((end - 40.0).abs() < 14.0, "{end}");
    }
}

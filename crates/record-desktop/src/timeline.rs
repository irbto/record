//! The video project: a timeline of clips from many files.
//!
//! The interface keeps the project; this module checks what it may read,
//! probes and decodes the media for it, saves and opens project files, and
//! renders the timeline through the engine of `record-core`.
//!
//! The program reads only files the user chose: the folders of the program
//! (the recordings among them), folders picked with the system folder
//! picker, and files picked with the system file picker. The picks are
//! remembered. A project file that names other folders does not open them.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use record_core::{
    clip::PreviewPlayer,
    screenshot::{
        format::jpeg,
        upload::{read_setting, write_setting},
    },
    video::{
        sources::{FrameServer, MIX_RATE, MediaKind as CoreKind, MediaProbe, probe_media_files},
        timeline::{
            ClipKeys as CoreKeys, ClipMask as CoreMask, ClipTransform as CoreTransform, Crop,
            DEFAULT_PERSPECTIVE, Ease as CoreEase, ExportProgress, ExportSettings, FrameFit,
            FrameMap, Key as CoreKey, MaskKey as CoreMaskKey, MaskMode as CoreMaskMode,
            MaskShape as CoreMaskShape, Timeline, TimelineClip as CoreClip,
            TimelineTrack as CoreTrack, TrackKind as CoreTrackKind, Transition as CoreTransition,
            TransitionKind as CoreTransitionKind, budget_video_bitrate,
            export_timeline as render_timeline, nearest_aac_bitrate, render_timeline_audio,
            write_wav,
        },
        waveform::{WaveformLoad, load_mp4_waveform},
    },
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow, ipc::Response};

use crate::{
    commands::{AppState, lock},
    editing::EditState,
    engines::{VIDEO_AUDIO_BITRATE, VIDEO_BITRATE, default_folder},
    payload::{EditUpdate, Mode, VideoInfo, file_name},
};

/// Event that carries the progress of an export.
const EDIT_EVENT: &str = "edit";
/// Settings file that remembers the folders and files the user picked.
const ACCESS_SETTING: &str = "desktop-media-access.txt";
/// Most folders and files that the program remembers.
const ACCESS_LIMIT: usize = 2_000;
/// Most media files that one listing returns.
const LIST_LIMIT: usize = 2_000;
/// The extension of a project file.
const PROJECT_EXTENSION: &str = "recproj";
/// Largest project file that opens.
const PROJECT_LIMIT: u64 = 32 * 1_024 * 1_024;
/// Most project files that the list returns.
const PROJECT_LIST_LIMIT: usize = 500;
/// JPEG quality of a source picture.
const FRAME_QUALITY: u8 = 82;
/// Most columns of a waveform.
const WAVEFORM_LIMIT: usize = 16_384;
/// Shortest time between two progress events.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
/// The sizes the bit rate of an export scales from: 1080p gets the bit rate
/// of a recording.
const REFERENCE_PIXELS: f64 = 1_920.0 * 1_080.0;

// ---- The values that cross to the interface. They mirror `ui/src/types.ts`.

/// What a media file holds.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MediaKind {
    /// Pictures, perhaps with sound.
    Video,
    /// Sound only.
    Audio,
    /// One still picture.
    Image,
}

/// One file the project can use.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaItem {
    /// Full path of the file.
    pub path: String,
    /// File name without its folder.
    pub name: String,
    /// What it holds.
    pub kind: MediaKind,
    /// Length in seconds; 0 for a picture.
    pub seconds: f64,
    /// Picture width in pixels; 0 for sound.
    pub width: u32,
    /// Picture height in pixels; 0 for sound.
    pub height: u32,
    /// Pictures per second; 0 for sound and pictures.
    pub fps: f64,
    /// Whether it has sound.
    pub has_audio: bool,
    /// Size of the file in bytes.
    pub size_bytes: u64,
    /// Last change, in milliseconds since 1970.
    pub modified_ms: f64,
    /// The folder of the listing that found it.
    pub folder: String,
}

/// Picture in picture: where a clip sits in the frame.
///
/// `x` and `y` move the centre from the middle of the frame, as fractions of
/// the frame width and height. `scale` multiplies the size that fits the
/// frame. `rotation` turns clockwise in degrees. The default fits the clip
/// with bars.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipTransform {
    /// Centre offset, as a fraction of the frame width.
    pub x: f64,
    /// Centre offset, as a fraction of the frame height.
    pub y: f64,
    /// Size relative to the fitted size.
    pub scale: f64,
    /// Clockwise degrees.
    pub rotation: f64,
    /// Tilt in degrees about the horizontal axis; positive takes the top away.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotate_x: Option<f64>,
    /// Turn in degrees about the vertical axis; positive takes the right away.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotate_y: Option<f64>,
    /// Distance of the camera in frame widths; 2 when missing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perspective: Option<f64>,
}

/// The kinds of transition.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TransitionKind {
    /// The clip dissolves in over the clip before.
    Crossfade,
    /// Through black.
    DipToBlack,
}

/// A transition from the clip before on the same track.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
pub struct Transition {
    /// Its kind.
    pub kind: TransitionKind,
    /// Its length in seconds.
    pub seconds: f64,
}

/// One clip on a track. Crops are source pixels, cut in place.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TimelineClip {
    /// Its own id.
    pub id: String,
    /// The file it shows.
    pub source: String,
    /// The first frame on the timeline.
    pub start: f64,
    /// Seconds into the source where it begins.
    pub in_seconds: f64,
    /// Seconds into the source where it ends, exclusive.
    pub out_seconds: f64,
    /// A video clip and its sound share a link.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link: Option<String>,
    /// A disabled clip neither shows nor sounds.
    pub enabled: bool,
    /// 1 is normal speed.
    pub speed: f64,
    /// Source pixels cut on the left.
    pub crop_left: f64,
    /// Source pixels cut on the right.
    pub crop_right: f64,
    /// Source pixels cut at the top.
    pub crop_top: f64,
    /// Source pixels cut at the bottom.
    pub crop_bottom: f64,
    /// Fade in, in seconds.
    pub fade_in: f64,
    /// Fade out, in seconds.
    pub fade_out: f64,
    /// Opacity keyframes: seconds from the clip start, level 0 to 1.
    pub opacity: Vec<KeyPoint>,
    /// Volume keyframes: seconds from the clip start, level 0 to 1.
    pub volume: Vec<KeyPoint>,
    /// Where the picture sits.
    pub transform: ClipTransform,
    /// The transition from the clip before.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transition_in: Option<Transition>,
    /// Keyframes of the place and crop, which replace the plain values.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<ClipKeys>,
    /// Masks in order; none shows the whole picture.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub masks: Option<Vec<ClipMask>>,
}

/// Keyframes of the place and crop of a clip: seconds from the clip start
/// and a value, held flat outside the first and last. Crops are source
/// pixels.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipKeys {
    /// Keyframes of `transform.x`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<Vec<KeyPoint>>,
    /// Keyframes of `transform.y`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<Vec<KeyPoint>>,
    /// Keyframes of `transform.scale`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scale: Option<Vec<KeyPoint>>,
    /// Keyframes of `transform.rotation`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotation: Option<Vec<KeyPoint>>,
    /// Keyframes of `transform.rotateX`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotate_x: Option<Vec<KeyPoint>>,
    /// Keyframes of `transform.rotateY`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rotate_y: Option<Vec<KeyPoint>>,
    /// Keyframes of `transform.perspective`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub perspective: Option<Vec<KeyPoint>>,
    /// Keyframes of the left crop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop_left: Option<Vec<KeyPoint>>,
    /// Keyframes of the right crop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop_right: Option<Vec<KeyPoint>>,
    /// Keyframes of the top crop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop_top: Option<Vec<KeyPoint>>,
    /// Keyframes of the bottom crop.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub crop_bottom: Option<Vec<KeyPoint>>,
}

/// One list of keyframes with its name and the range of its values.
type KeyList<'a> = (Option<&'a Vec<KeyPoint>>, &'static str, f64, f64);

impl ClipKeys {
    /// Every list with its name and the range of its values.
    fn lists(&self) -> [KeyList<'_>; 11] {
        [
            (self.x.as_ref(), "x", -100.0, 100.0),
            (self.y.as_ref(), "y", -100.0, 100.0),
            (self.scale.as_ref(), "scale", 0.0, 100.0),
            (self.rotation.as_ref(), "rotation", -36_000.0, 36_000.0),
            (self.rotate_x.as_ref(), "x tilt", -36_000.0, 36_000.0),
            (self.rotate_y.as_ref(), "y turn", -36_000.0, 36_000.0),
            (self.perspective.as_ref(), "perspective", 0.05, 1_000.0),
            (self.crop_left.as_ref(), "left crop", 0.0, 100_000.0),
            (self.crop_right.as_ref(), "right crop", 0.0, 100_000.0),
            (self.crop_top.as_ref(), "top crop", 0.0, 100_000.0),
            (self.crop_bottom.as_ref(), "bottom crop", 0.0, 100_000.0),
        ]
    }
}

/// How a segment between two keys moves.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Ease {
    /// Straight.
    #[default]
    Linear,
    /// Slow, then fast.
    EaseIn,
    /// Fast, then slow.
    EaseOut,
    /// Slow at both ends.
    EaseInOut,
    /// Stays until the next key.
    Hold,
}

impl Ease {
    fn core(self) -> CoreEase {
        match self {
            Self::Linear => CoreEase::Linear,
            Self::EaseIn => CoreEase::EaseIn,
            Self::EaseOut => CoreEase::EaseOut,
            Self::EaseInOut => CoreEase::EaseInOut,
            Self::Hold => CoreEase::Hold,
        }
    }
}

/// One key: `[seconds, value]` or `[seconds, value, ease]`; without an ease
/// the segment after it is linear.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Serialize)]
#[serde(untagged)]
pub enum KeyPoint {
    /// A key with its ease.
    Eased(f64, f64, Ease),
    /// A linear key.
    Plain(f64, f64),
}

impl KeyPoint {
    /// Seconds from the clip start.
    #[must_use]
    pub fn at(&self) -> f64 {
        match *self {
            Self::Eased(at, ..) | Self::Plain(at, _) => at,
        }
    }

    /// The value.
    #[must_use]
    pub fn value(&self) -> f64 {
        match *self {
            Self::Eased(_, value, _) | Self::Plain(_, value) => value,
        }
    }

    /// The ease of the segment after it.
    #[must_use]
    pub fn ease(&self) -> Ease {
        match *self {
            Self::Eased(_, _, ease) => ease,
            Self::Plain(..) => Ease::Linear,
        }
    }

    fn core(&self) -> CoreKey {
        CoreKey {
            at: self.at(),
            value: self.value(),
            ease: self.ease().core(),
        }
    }
}

/// The outline of a mask.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MaskShape {
    /// Between two corners.
    Rectangle,
    /// In the box between two corners.
    Ellipse,
    /// Three or more points, filled even-odd.
    Path,
}

/// How a mask joins the masks before it.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum MaskMode {
    /// Source-over.
    Add,
    /// Destination-out.
    Subtract,
    /// Destination-in.
    Intersect,
}

/// The points of a mask at one time.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct MaskKey {
    /// Seconds from the clip start.
    pub t: f64,
    /// As many points as the mask has.
    pub points: Vec<[f64; 2]>,
    /// The ease toward the next key; linear when missing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ease: Option<Ease>,
}

/// One mask of a clip. Points are fractions of the source picture before
/// its crop.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct ClipMask {
    /// Its own id.
    pub id: String,
    /// Its name.
    pub name: String,
    /// Its outline.
    pub shape: MaskShape,
    /// Its points.
    pub points: Vec<[f64; 2]>,
    /// Its points over time.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keys: Option<Vec<MaskKey>>,
    /// The soft edge: the standard deviation of a blur, in frame pixels.
    pub feather: f64,
    /// Keeps the outside.
    pub invert: bool,
    /// Strength from 0 to 1.
    pub opacity: f64,
    /// How it joins the masks before it.
    pub mode: MaskMode,
    /// A disabled mask is skipped.
    pub enabled: bool,
}

impl ClipMask {
    /// The mask of the engine.
    fn core(&self) -> CoreMask {
        let points = |points: &[[f64; 2]]| points.iter().map(|[x, y]| (*x, *y)).collect();
        CoreMask {
            shape: match self.shape {
                MaskShape::Rectangle => CoreMaskShape::Rectangle,
                MaskShape::Ellipse => CoreMaskShape::Ellipse,
                MaskShape::Path => CoreMaskShape::Path,
            },
            points: points(&self.points),
            keys: self
                .keys
                .iter()
                .flatten()
                .map(|key| CoreMaskKey {
                    seconds: key.t,
                    points: points(&key.points),
                    ease: key.ease.unwrap_or_default().core(),
                })
                .collect(),
            feather: self.feather,
            invert: self.invert,
            opacity: self.opacity,
            mode: match self.mode {
                MaskMode::Add => CoreMaskMode::Add,
                MaskMode::Subtract => CoreMaskMode::Subtract,
                MaskMode::Intersect => CoreMaskMode::Intersect,
            },
            enabled: self.enabled,
        }
    }

    /// Checks its values.
    fn check(&self) -> Result<(), String> {
        let name = &self.name;
        if self.id.chars().count() > 100 || name.chars().count() > 200 {
            return Err(format!("mask {name}: the id or the name is too long"));
        }
        let fine =
            |value: f64, low: f64, high: f64| value.is_finite() && (low..=high).contains(&value);
        let fine_points = |points: &[[f64; 2]]| {
            points.len() <= 10_000
                && points
                    .iter()
                    .flatten()
                    .all(|value| fine(*value, -100.0, 100.0))
        };
        if !fine_points(&self.points) {
            return Err(format!(
                "mask {name}: a point is not a fraction of the picture"
            ));
        }
        if !fine(self.feather, 0.0, 10_000.0) || !fine(self.opacity, 0.0, 1.0) {
            return Err(format!(
                "mask {name}: the feather or the opacity is out of range"
            ));
        }
        let keys = self.keys.as_deref().unwrap_or_default();
        if keys.len() > 10_000 {
            return Err(format!("mask {name} has too many keys"));
        }
        for key in keys {
            if !fine(key.t, -1e7, 1e7) || !fine_points(&key.points) {
                return Err(format!("mask {name}: a key is out of range"));
            }
            if key.points.len() != self.points.len() {
                return Err(format!("mask {name}: a key has another number of points"));
            }
        }
        Ok(())
    }
}

/// What a track holds.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TrackKind {
    /// Pictures.
    Video,
    /// Sound.
    Audio,
}

/// One track of clips.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct TimelineTrack {
    /// Its own id.
    pub id: String,
    /// What it holds.
    pub kind: TrackKind,
    /// Its name, such as V1.
    pub name: String,
    /// A muted audio track gives no sound.
    pub muted: bool,
    /// A locked track does not change in the interface.
    pub locked: bool,
    /// A hidden video track draws nothing.
    pub hidden: bool,
    /// When any audio track is solo, only the solo ones sound.
    pub solo: bool,
    /// Its clips.
    pub clips: Vec<TimelineClip>,
}

/// A named place on the timeline.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct Marker {
    /// The frame it marks.
    pub frame: f64,
    /// Its name.
    pub name: String,
    /// Its color, as CSS.
    pub color: String,
}

/// A whole project.
#[derive(Clone, Debug, Deserialize, PartialEq, Serialize)]
pub struct VideoProject {
    /// Always 1.
    pub version: u32,
    /// Its name.
    pub name: String,
    /// Folders whose media the project shows, besides the recordings.
    pub folders: Vec<String>,
    /// Picture width in pixels.
    pub width: u32,
    /// Picture height in pixels.
    pub height: u32,
    /// Frames per second.
    pub fps: f64,
    /// The video tracks bottom first (V1 first), then the audio tracks.
    pub tracks: Vec<TimelineTrack>,
    /// Named places.
    pub markers: Vec<Marker>,
}

/// One saved project in a list.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectEntry {
    /// Full path of the file.
    pub path: String,
    /// File name without the extension.
    pub name: String,
    /// Last change, in milliseconds since 1970.
    pub modified_ms: f64,
}

// ---- Checks of a project ----

/// Checks every value of a project and explains the first bad one.
///
/// # Errors
///
/// Returns the explanation.
pub fn validate_project(project: &VideoProject) -> Result<(), String> {
    let finite = |value: f64, what: &str| {
        if value.is_finite() {
            Ok(value)
        } else {
            Err(format!("{what} is not a number"))
        }
    };
    let within = |value: f64, low: f64, high: f64, what: &str| {
        let value = finite(value, what)?;
        if (low..=high).contains(&value) {
            Ok(value)
        } else {
            Err(format!("{what} must be between {low} and {high}"))
        }
    };
    let text = |value: &str, limit: usize, what: &str| {
        if value.chars().count() > limit {
            Err(format!("{what} is longer than {limit} characters"))
        } else {
            Ok(())
        }
    };
    if project.version != 1 {
        return Err(format!(
            "this program opens projects of version 1, not {}",
            project.version
        ));
    }
    text(&project.name, 200, "The project name")?;
    if project.folders.len() > 100 {
        return Err("The project names too many folders".to_owned());
    }
    for folder in &project.folders {
        text(folder, 4_096, "A folder")?;
    }
    for (size, what) in [(project.width, "The width"), (project.height, "The height")] {
        if !(16..=8_192).contains(&size) || !size.is_multiple_of(2) {
            return Err(format!("{what} must be even and between 16 and 8192"));
        }
    }
    within(project.fps, 1.0, 240.0, "The frame rate")?;
    if project.tracks.len() > 99 {
        return Err("The project has too many tracks".to_owned());
    }
    let mut clips = 0_usize;
    for track in &project.tracks {
        text(&track.id, 100, "A track id")?;
        text(&track.name, 200, "A track name")?;
        clips += track.clips.len();
        if clips > 20_000 {
            return Err("The project has too many clips".to_owned());
        }
        for clip in &track.clips {
            validate_clip(clip, &within, &text)
                .map_err(|error| format!("{} in track {}: {error}", clip_name(clip), track.name))?;
        }
    }
    if project.markers.len() > 10_000 {
        return Err("The project has too many markers".to_owned());
    }
    for marker in &project.markers {
        within(marker.frame, 0.0, 1e9, "A marker frame")?;
        text(&marker.name, 200, "A marker name")?;
        text(&marker.color, 64, "A marker color")?;
    }
    Ok(())
}

/// The file name of a clip's source, for messages.
fn clip_name(clip: &TimelineClip) -> String {
    format!("Clip {}", file_name(Path::new(&clip.source)))
}

/// Checks the values of one clip.
fn validate_clip(
    clip: &TimelineClip,
    within: &impl Fn(f64, f64, f64, &str) -> Result<f64, String>,
    text: &impl Fn(&str, usize, &str) -> Result<(), String>,
) -> Result<(), String> {
    text(&clip.id, 100, "the id")?;
    text(clip.link.as_deref().unwrap_or_default(), 100, "the link")?;
    if clip.source.trim().is_empty() {
        return Err("the source is empty".to_owned());
    }
    text(&clip.source, 4_096, "the source")?;
    within(clip.start, 0.0, 1e9, "the start")?;
    let start = within(clip.in_seconds, 0.0, 1e7, "the in point")?;
    let end = within(clip.out_seconds, 0.0, 1e7, "the out point")?;
    if end <= start {
        return Err("the out point must come after the in point".to_owned());
    }
    within(clip.speed, 0.05, 16.0, "the speed")?;
    for (value, what) in [
        (clip.crop_left, "the left crop"),
        (clip.crop_right, "the right crop"),
        (clip.crop_top, "the top crop"),
        (clip.crop_bottom, "the bottom crop"),
    ] {
        within(value, 0.0, 100_000.0, what)?;
    }
    within(clip.fade_in, 0.0, 3_600.0, "the fade in")?;
    within(clip.fade_out, 0.0, 3_600.0, "the fade out")?;
    for (keyframes, what) in [(&clip.opacity, "an opacity"), (&clip.volume, "a volume")] {
        if keyframes.len() > 10_000 {
            return Err(format!("{what} curve has too many keyframes"));
        }
        for key in keyframes {
            let (at, level) = (&key.at(), &key.value());
            within(*at, -1e7, 1e7, &format!("{what} keyframe time"))?;
            within(*level, 0.0, 1.0, &format!("{what} keyframe level"))?;
        }
    }
    let transform = &clip.transform;
    within(transform.x, -100.0, 100.0, "the x position")?;
    within(transform.y, -100.0, 100.0, "the y position")?;
    within(transform.scale, 0.001, 100.0, "the scale")?;
    within(transform.rotation, -36_000.0, 36_000.0, "the rotation")?;
    within(
        transform.rotate_x.unwrap_or(0.0),
        -36_000.0,
        36_000.0,
        "the x tilt",
    )?;
    within(
        transform.rotate_y.unwrap_or(0.0),
        -36_000.0,
        36_000.0,
        "the y turn",
    )?;
    within(
        transform.perspective.unwrap_or(DEFAULT_PERSPECTIVE),
        0.05,
        1_000.0,
        "the perspective",
    )?;
    let masks = clip.masks.as_deref().unwrap_or_default();
    if masks.len() > 100 {
        return Err("too many masks".to_owned());
    }
    for mask in masks {
        mask.check()?;
    }
    for (keys, what, low, high) in clip
        .keys
        .as_ref()
        .map(ClipKeys::lists)
        .into_iter()
        .flatten()
    {
        let Some(keys) = keys else { continue };
        if keys.len() > 10_000 {
            return Err(format!("the {what} has too many keyframes"));
        }
        for key in keys {
            let (at, value) = (&key.at(), &key.value());
            within(*at, -1e7, 1e7, &format!("a {what} keyframe time"))?;
            within(*value, low, high, &format!("a {what} keyframe"))?;
        }
    }
    if let Some(transition) = &clip.transition_in {
        within(transition.seconds, 0.0, 600.0, "the transition length")?;
    }
    Ok(())
}

/// Turns a checked project into the timeline of the engine.
#[must_use]
pub fn engine_timeline(project: &VideoProject) -> Timeline {
    let clip = |clip: &TimelineClip| CoreClip {
        source: PathBuf::from(&clip.source),
        start: clip.start.round().max(0.0) as u64,
        in_seconds: clip.in_seconds,
        out_seconds: clip.out_seconds,
        enabled: clip.enabled,
        speed: clip.speed,
        crop: Crop {
            left: clip.crop_left,
            right: clip.crop_right,
            top: clip.crop_top,
            bottom: clip.crop_bottom,
        },
        fade_in: clip.fade_in,
        fade_out: clip.fade_out,
        opacity: clip.opacity.iter().map(KeyPoint::core).collect(),
        volume: clip.volume.iter().map(KeyPoint::core).collect(),
        transform: CoreTransform {
            x: clip.transform.x,
            y: clip.transform.y,
            scale: clip.transform.scale,
            rotation: clip.transform.rotation,
            rotate_x: clip.transform.rotate_x.unwrap_or(0.0),
            rotate_y: clip.transform.rotate_y.unwrap_or(0.0),
            perspective: clip.transform.perspective.unwrap_or(DEFAULT_PERSPECTIVE),
        },
        keys: clip.keys.as_ref().map_or_else(CoreKeys::default, |keys| {
            let pairs =
                |list: &Option<Vec<KeyPoint>>| list.iter().flatten().map(KeyPoint::core).collect();
            CoreKeys {
                x: pairs(&keys.x),
                y: pairs(&keys.y),
                scale: pairs(&keys.scale),
                rotation: pairs(&keys.rotation),
                rotate_x: pairs(&keys.rotate_x),
                rotate_y: pairs(&keys.rotate_y),
                perspective: pairs(&keys.perspective),
                crop_left: pairs(&keys.crop_left),
                crop_right: pairs(&keys.crop_right),
                crop_top: pairs(&keys.crop_top),
                crop_bottom: pairs(&keys.crop_bottom),
            }
        }),
        masks: clip.masks.iter().flatten().map(ClipMask::core).collect(),
        transition_in: clip.transition_in.map(|transition| CoreTransition {
            kind: match transition.kind {
                TransitionKind::Crossfade => CoreTransitionKind::Crossfade,
                TransitionKind::DipToBlack => CoreTransitionKind::DipToBlack,
            },
            seconds: transition.seconds,
        }),
    };
    Timeline {
        width: project.width,
        height: project.height,
        fps: project.fps.round().clamp(1.0, 240.0) as u32,
        tracks: bottom_first(&project.tracks)
            .into_iter()
            .map(|track| CoreTrack {
                kind: match track.kind {
                    TrackKind::Video => CoreTrackKind::Video,
                    TrackKind::Audio => CoreTrackKind::Audio,
                },
                muted: track.muted,
                hidden: track.hidden,
                solo: track.solo,
                clips: track.clips.iter().map(clip).collect(),
            })
            .collect(),
    }
}

/// The tracks in drawing order: the video tracks by the number in their
/// names (V1 at the bottom, a higher number on top; a track without a
/// number goes on top), then the audio tracks.
fn bottom_first(tracks: &[TimelineTrack]) -> Vec<&TimelineTrack> {
    let number = |track: &TimelineTrack| {
        let digits: String = track
            .name
            .chars()
            .rev()
            .take_while(char::is_ascii_digit)
            .collect::<Vec<_>>()
            .into_iter()
            .rev()
            .collect();
        digits.parse::<u32>().ok()
    };
    let mut video: Vec<(usize, &TimelineTrack)> = tracks
        .iter()
        .enumerate()
        .filter(|(_, track)| track.kind == TrackKind::Video)
        .collect();
    video.sort_by_key(|(index, track)| (number(track).unwrap_or(u32::MAX), *index));
    video
        .into_iter()
        .map(|(_, track)| track)
        .chain(tracks.iter().filter(|track| track.kind == TrackKind::Audio))
        .collect()
}

// ---- What the program may read ----

/// The folders and files that the user picked.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Access {
    /// Picked folders. Their files and the files one folder deeper may be read.
    pub folders: Vec<PathBuf>,
    /// Picked files.
    pub files: Vec<PathBuf>,
}

impl Access {
    /// Reads the stored picks.
    #[must_use]
    pub fn parse(text: &str) -> Self {
        let mut access = Self::default();
        for line in text.lines() {
            match line.split_once('\t') {
                Some(("folder", path)) if !path.is_empty() => {
                    access.folders.push(PathBuf::from(path))
                }
                Some(("file", path)) if !path.is_empty() => access.files.push(PathBuf::from(path)),
                _ => {}
            }
        }
        access
    }

    /// Writes the picks as text.
    #[must_use]
    pub fn text(&self) -> String {
        let folders = self
            .folders
            .iter()
            .map(|path| format!("folder\t{}\n", path.display()));
        let files = self
            .files
            .iter()
            .map(|path| format!("file\t{}\n", path.display()));
        folders.chain(files).collect()
    }

    /// Adds picks, newest last, and keeps each once.
    fn add(list: &mut Vec<PathBuf>, picked: &[PathBuf]) {
        for path in picked {
            list.retain(|known| known != path);
            list.push(path.clone());
        }
        let skip = list.len().saturating_sub(ACCESS_LIMIT);
        list.drain(..skip);
    }

    /// Reports whether a file (an absolute path without `..`) lies in a
    /// picked folder, one folder deeper, or was picked itself.
    #[must_use]
    pub fn allows(&self, file: &Path) -> bool {
        let parent = file.parent();
        self.files.iter().any(|known| same(known, file))
            || self.folders.iter().any(|folder| {
                parent.is_some_and(|parent| {
                    same(folder, parent) || parent.parent().is_some_and(|up| same(folder, up))
                })
            })
    }

    /// Reports whether a folder was picked.
    #[must_use]
    pub fn has_folder(&self, folder: &Path) -> bool {
        self.folders.iter().any(|known| same(known, folder))
    }
}

/// Compares two Windows paths without regard to case.
fn same(left: &Path, right: &Path) -> bool {
    left.as_os_str().eq_ignore_ascii_case(right.as_os_str())
}

/// Removes the `\\?\` prefix that canonical Windows paths of a drive carry.
#[must_use]
pub fn plain(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => PathBuf::from(rest),
        _ => path.to_path_buf(),
    }
}

/// Resolves a path to its plain canonical form.
fn resolved(path: &Path) -> Option<PathBuf> {
    path.canonicalize().ok().map(|path| plain(&path))
}

/// One cached probe.
struct Probed {
    modified: Option<SystemTime>,
    size: u64,
    probe: MediaProbe,
}

/// One cached waveform.
struct Shape {
    modified: Option<SystemTime>,
    peaks: Arc<Vec<[f32; 2]>>,
}

/// Everything the project commands keep between calls.
pub struct TimelineState {
    /// The picks of the user.
    access: Mutex<Access>,
    /// Probes by path, checked against the time and size of the file.
    probes: Mutex<HashMap<PathBuf, Probed>>,
    /// Waveforms by path and column count.
    waveforms: Mutex<HashMap<(PathBuf, usize), Shape>>,
    /// The decoder pool of the source pictures.
    frames: Mutex<Option<FrameServer>>,
    /// Stops the export that runs now.
    export: Mutex<Option<Arc<AtomicBool>>>,
    /// Stops the timeline sound that plays now.
    playing: Mutex<Option<Arc<AtomicBool>>>,
}

impl TimelineState {
    /// Loads the stored picks.
    #[must_use]
    pub fn load() -> Self {
        Self {
            access: Mutex::new(Access::parse(
                &read_setting(ACCESS_SETTING).unwrap_or_default(),
            )),
            probes: Mutex::new(HashMap::new()),
            waveforms: Mutex::new(HashMap::new()),
            frames: Mutex::new(None),
            export: Mutex::new(None),
            playing: Mutex::new(None),
        }
    }

    /// Adds picks and stores them.
    fn allow(&self, folders: &[PathBuf], files: &[PathBuf]) -> Result<(), String> {
        let mut access = lock(&self.access);
        Access::add(&mut access.folders, folders);
        Access::add(&mut access.files, files);
        write_setting(ACCESS_SETTING, &access.text())
    }
}

/// The folders whose media list: the recordings first, then the other
/// folders of the program, then the picked folders.
fn media_roots(state: &AppState, timeline: &TimelineState) -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = vec![default_folder(Mode::Video)];
    roots.extend(state.folders().into_iter().map(|(folder, _)| folder));
    roots.extend(lock(&timeline.access).folders.iter().cloned());
    let mut seen: Vec<PathBuf> = Vec::new();
    for root in roots {
        let root = resolved(&root).unwrap_or(root);
        if !seen.iter().any(|known| same(known, &root)) {
            seen.push(root);
        }
    }
    seen
}

/// Accepts a path from the interface only when the program may read it.
fn media_path(state: &AppState, timeline: &TimelineState, path: &str) -> Result<PathBuf, String> {
    if let Ok(file) = state.listed(path) {
        return Ok(plain(&file));
    }
    let refusal = || format!("{path} is not a file this program may read. Add its folder first.");
    let file = resolved(Path::new(path)).ok_or_else(|| {
        if Path::new(path).exists() {
            refusal()
        } else {
            format!("{path} is missing")
        }
    })?;
    if file.is_file() && lock(&timeline.access).allows(&file) {
        Ok(file)
    } else {
        Err(refusal())
    }
}

/// Milliseconds since 1970 of a time.
fn millis(time: Option<SystemTime>) -> f64 {
    time.and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0.0, |since| since.as_secs_f64() * 1_000.0)
}

/// Probes files, from the cache where the file did not change.
fn probe_all(timeline: &TimelineState, files: &[PathBuf], folder: Option<&Path>) -> Vec<MediaItem> {
    let facts: Vec<(Option<SystemTime>, u64)> = files
        .iter()
        .map(|file| {
            fs::metadata(file).map_or((None, 0), |metadata| {
                (metadata.modified().ok(), metadata.len())
            })
        })
        .collect();
    let missing: Vec<PathBuf> = {
        let probes = lock(&timeline.probes);
        files
            .iter()
            .zip(&facts)
            .filter(|(file, (modified, size))| {
                probes
                    .get(*file)
                    .is_none_or(|known| known.modified != *modified || known.size != *size)
            })
            .map(|(file, _)| file.clone())
            .collect()
    };
    let fresh = probe_media_files(&missing);
    let mut probes = lock(&timeline.probes);
    for (file, probe) in missing.iter().zip(fresh) {
        if let Ok(probe) = probe {
            let (modified, size) = fs::metadata(file).map_or((None, 0), |metadata| {
                (metadata.modified().ok(), metadata.len())
            });
            probes.insert(
                file.clone(),
                Probed {
                    modified,
                    size,
                    probe,
                },
            );
        } else {
            probes.remove(file);
        }
    }
    files
        .iter()
        .zip(facts)
        .filter_map(|(file, (modified, size))| {
            let probe = probes.get(file)?.probe;
            Some(MediaItem {
                path: file.display().to_string(),
                name: file_name(file),
                kind: match probe.kind {
                    CoreKind::Video => MediaKind::Video,
                    CoreKind::Audio => MediaKind::Audio,
                    CoreKind::Image => MediaKind::Image,
                },
                seconds: probe.seconds,
                width: probe.width,
                height: probe.height,
                fps: probe.fps,
                has_audio: probe.has_audio,
                size_bytes: size,
                modified_ms: millis(modified),
                folder: folder
                    .or_else(|| file.parent())
                    .map(|folder| folder.display().to_string())
                    .unwrap_or_default(),
            })
        })
        .collect()
}

/// Finds the media files of a folder and of the folders directly in it.
#[must_use]
pub fn scan_media(folder: &Path, limit: usize) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut nested = Vec::new();
    let Ok(entries) = fs::read_dir(folder) else {
        return found;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            nested.push(path);
        } else if kind.is_file() && CoreKind::from_path(&path).is_some() && found.len() < limit {
            found.push(path);
        }
    }
    nested.sort();
    for inner in nested {
        let Ok(entries) = fs::read_dir(&inner) else {
            continue;
        };
        for entry in entries.flatten() {
            if found.len() >= limit {
                return found;
            }
            let path = entry.path();
            if entry.file_type().is_ok_and(|kind| kind.is_file())
                && CoreKind::from_path(&path).is_some()
            {
                found.push(path);
            }
        }
    }
    found
}

// ---- The native pickers ----

mod picker {
    //! The system pickers of Windows, on a thread of their own.

    use std::{path::PathBuf, thread};

    use windows::{
        Win32::{
            Foundation::{ERROR_CANCELLED, HWND},
            System::Com::{
                CLSCTX_INPROC_SERVER, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE,
                CoCreateInstance, CoInitializeEx, CoTaskMemFree, CoUninitialize,
            },
            UI::Shell::{
                Common::COMDLG_FILTERSPEC, FOS_ALLOWMULTISELECT, FOS_FILEMUSTEXIST,
                FOS_FORCEFILESYSTEM, FOS_PATHMUSTEXIST, FOS_PICKFOLDERS, FileOpenDialog,
                IFileOpenDialog, SIGDN_FILESYSPATH,
            },
        },
        core::{HSTRING, PCWSTR},
    };

    /// Balances the COM start of the picker thread.
    struct Apartment;

    impl Drop for Apartment {
        fn drop(&mut self) {
            // SAFETY: Balances the successful CoInitializeEx of this thread.
            unsafe { CoUninitialize() };
        }
    }

    /// Shows the picker owned by a window and returns the chosen paths. A
    /// cancel gives none.
    pub fn pick(owner: isize, folders: bool) -> Result<Vec<PathBuf>, String> {
        thread::Builder::new()
            .name("record-picker".to_owned())
            .spawn(move || {
                // SAFETY: The thread starts its own apartment and the dialog
                // lives only inside it.
                unsafe { show(owner, folders) }.map_err(|error| error.message())
            })
            .map_err(|error| format!("could not open the picker: {error}"))?
            .join()
            .map_err(|_| "the picker failed".to_owned())?
    }

    /// Runs the dialog on this thread.
    unsafe fn show(owner: isize, folders: bool) -> windows::core::Result<Vec<PathBuf>> {
        unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE).ok()? };
        let _apartment = Apartment;
        let dialog: IFileOpenDialog =
            unsafe { CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)? };
        let mut options = unsafe { dialog.GetOptions()? } | FOS_FORCEFILESYSTEM | FOS_PATHMUSTEXIST;
        let title = HSTRING::from(if folders {
            "Add a media folder"
        } else {
            "Add media files"
        });
        unsafe { dialog.SetTitle(&title)? };
        // The filter strings must outlive the call that reads them.
        let names = [
            HSTRING::from("Media"),
            HSTRING::from("Video"),
            HSTRING::from("Audio"),
            HSTRING::from("Pictures"),
        ];
        let patterns = [
            HSTRING::from(
                "*.mp4;*.mov;*.mkv;*.webm;*.avi;*.wmv;*.m4v;*.mp3;*.wav;*.m4a;*.flac;*.aac;*.ogg;*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp",
            ),
            HSTRING::from("*.mp4;*.mov;*.mkv;*.webm;*.avi;*.wmv;*.m4v"),
            HSTRING::from("*.mp3;*.wav;*.m4a;*.flac;*.aac;*.ogg"),
            HSTRING::from("*.png;*.jpg;*.jpeg;*.webp;*.gif;*.bmp"),
        ];
        if folders {
            options |= FOS_PICKFOLDERS;
        } else {
            options |= FOS_ALLOWMULTISELECT | FOS_FILEMUSTEXIST;
            let filters: Vec<COMDLG_FILTERSPEC> = names
                .iter()
                .zip(&patterns)
                .map(|(name, pattern)| COMDLG_FILTERSPEC {
                    pszName: PCWSTR(name.as_ptr()),
                    pszSpec: PCWSTR(pattern.as_ptr()),
                })
                .collect();
            unsafe { dialog.SetFileTypes(&filters)? };
        }
        unsafe { dialog.SetOptions(options)? };
        let owner = (owner != 0).then_some(HWND(owner as *mut _));
        if let Err(error) = unsafe { dialog.Show(owner) } {
            if error.code() == ERROR_CANCELLED.to_hresult() {
                return Ok(Vec::new());
            }
            return Err(error);
        }
        let results = unsafe { dialog.GetResults()? };
        let count = unsafe { results.GetCount()? };
        let mut paths = Vec::new();
        for index in 0..count {
            let item = unsafe { results.GetItemAt(index)? };
            let name = unsafe { item.GetDisplayName(SIGDN_FILESYSPATH)? };
            // SAFETY: The shell returned a nul-terminated string that this
            // thread now owns and frees once.
            let text = unsafe { name.to_string() };
            unsafe { CoTaskMemFree(Some(name.0 as *const _)) };
            if let Ok(text) = text {
                paths.push(PathBuf::from(text));
            }
        }
        Ok(paths)
    }
}

/// The window handle that owns a picker.
fn owner_of(window: &WebviewWindow) -> isize {
    window.hwnd().map_or(0, |handle| handle.0 as isize)
}

/// Opens the system folder picker. The chosen folder becomes readable and
/// stays so. Answers `None` when the user cancels.
#[tauri::command(async)]
pub fn pick_media_folder(
    window: WebviewWindow,
    timeline: State<'_, TimelineState>,
) -> Result<Option<String>, String> {
    let picked = picker::pick(owner_of(&window), true)?;
    let Some(folder) = picked.first().and_then(|folder| resolved(folder)) else {
        return Ok(None);
    };
    if !folder.is_dir() {
        return Err(format!("{} is not a folder", folder.display()));
    }
    timeline.allow(std::slice::from_ref(&folder), &[])?;
    Ok(Some(folder.display().to_string()))
}

/// Opens the system file picker for media files. The chosen files become
/// readable and stay so.
#[tauri::command(async)]
pub fn pick_media_files(
    window: WebviewWindow,
    timeline: State<'_, TimelineState>,
) -> Result<Vec<String>, String> {
    let files: Vec<PathBuf> = picker::pick(owner_of(&window), false)?
        .iter()
        .filter_map(|file| resolved(file))
        .filter(|file| file.is_file() && CoreKind::from_path(file).is_some())
        .collect();
    if !files.is_empty() {
        timeline.allow(&[], &files)?;
    }
    Ok(files
        .iter()
        .map(|file| file.display().to_string())
        .collect())
}

/// The folders whose media the program may list: the recordings first.
#[tauri::command(async)]
pub fn media_folders(
    state: State<'_, AppState>,
    timeline: State<'_, TimelineState>,
) -> Vec<String> {
    media_roots(&state, &timeline)
        .iter()
        .map(|folder| folder.display().to_string())
        .collect()
}

/// Lists the media of a folder that the program may read, and of the
/// folders directly in it, newest first.
#[tauri::command(async)]
pub fn list_media(
    state: State<'_, AppState>,
    timeline: State<'_, TimelineState>,
    folder: &str,
) -> Result<Vec<MediaItem>, String> {
    let wanted = resolved(Path::new(folder)).ok_or_else(|| format!("{folder} is missing"))?;
    if !media_roots(&state, &timeline)
        .iter()
        .any(|root| same(root, &wanted))
    {
        return Err(format!(
            "{folder} is not a folder this program may read. Add it first."
        ));
    }
    let files = scan_media(&wanted, LIST_LIMIT);
    let mut items = probe_all(&timeline, &files, Some(&wanted));
    items.sort_by(|left, right| right.modified_ms.total_cmp(&left.modified_ms));
    Ok(items)
}

/// Probes one media file that the program may read.
#[tauri::command(async)]
pub fn probe_media(
    state: State<'_, AppState>,
    timeline: State<'_, TimelineState>,
    path: &str,
) -> Result<MediaItem, String> {
    let file = media_path(&state, &timeline, path)?;
    if CoreKind::from_path(&file).is_none() {
        return Err(format!("{path} is not a media file"));
    }
    probe_all(&timeline, std::slice::from_ref(&file), None)
        .pop()
        .ok_or_else(|| format!("Windows cannot read {path}"))
}

/// Returns a picture of a source at a time, at most `max_width` wide, as a
/// JPEG. A few sources stay open, so scrubbing is quick.
#[tauri::command(async)]
pub fn source_frame(
    state: State<'_, AppState>,
    timeline: State<'_, TimelineState>,
    path: &str,
    seconds: f64,
    max_width: u32,
) -> Result<Response, String> {
    let file = media_path(&state, &timeline, path)?;
    if CoreKind::from_path(&file).is_none_or(|kind| kind == CoreKind::Audio) {
        return Err(format!("{path} has no pictures"));
    }
    let server = {
        let mut frames = lock(&timeline.frames);
        if frames.is_none() {
            *frames = Some(FrameServer::start().map_err(|error| format!("{error:#}"))?);
        }
        frames.clone()
    }
    .ok_or("The picture thread did not start")?;
    let picture = server
        .picture(&file, seconds, max_width)
        .map_err(|error| format!("{error:#}"))?;
    jpeg(&picture.rgb, picture.width, picture.height, FRAME_QUALITY)
        .map(Response::new)
        .map_err(|error| format!("{error:#}"))
}

/// Returns the peaks of the sound of a source over its whole length: for
/// each of `bins` columns the lowest and the highest sample. A source
/// without sound gives an empty list.
#[tauri::command(async)]
pub fn source_waveform(
    state: State<'_, AppState>,
    timeline: State<'_, TimelineState>,
    path: &str,
    bins: usize,
) -> Result<Arc<Vec<[f32; 2]>>, String> {
    let file = media_path(&state, &timeline, path)?;
    let bins = bins.clamp(1, WAVEFORM_LIMIT);
    if CoreKind::from_path(&file) == Some(CoreKind::Image) {
        return Ok(Arc::new(Vec::new()));
    }
    let modified = fs::metadata(&file)
        .and_then(|metadata| metadata.modified())
        .ok();
    let key = (file.clone(), bins);
    if let Some(shape) = lock(&timeline.waveforms).get(&key)
        && shape.modified == modified
    {
        return Ok(Arc::clone(&shape.peaks));
    }
    let never = AtomicBool::new(false);
    let peaks = match load_mp4_waveform(&file, bins, &never)
        .map_err(|error| format!("{error:#}"))?
    {
        WaveformLoad::Ready(peaks) => peaks.iter().map(|bin| [bin.minimum, bin.maximum]).collect(),
        WaveformLoad::Unavailable | WaveformLoad::Cancelled => Vec::new(),
    };
    let peaks = Arc::new(peaks);
    let mut waveforms = lock(&timeline.waveforms);
    if waveforms.len() > 256 {
        waveforms.clear();
    }
    waveforms.insert(
        key,
        Shape {
            modified,
            peaks: Arc::clone(&peaks),
        },
    );
    Ok(peaks)
}

// ---- Project files ----

/// Makes a name safe as a file name.
#[must_use]
pub fn file_stem_of(name: &str, fallback: &str) -> String {
    let cleaned: String = name
        .chars()
        .map(|character| {
            if character.is_control() || r#"<>:"/\|?*"#.contains(character) {
                '_'
            } else {
                character
            }
        })
        .collect();
    let cleaned = cleaned.trim().trim_end_matches('.').trim();
    let cleaned: String = cleaned.chars().take(120).collect();
    if cleaned.is_empty() {
        fallback.to_owned()
    } else {
        cleaned
    }
}

/// The first free path `<stem>.<extension>`, `<stem> (2).<extension>`, ...
#[must_use]
pub fn free_path(folder: &Path, stem: &str, extension: &str) -> PathBuf {
    let mut candidate = folder.join(format!("{stem}.{extension}"));
    let mut number = 2;
    while candidate.exists() && number < 10_000 {
        candidate = folder.join(format!("{stem} ({number}).{extension}"));
        number += 1;
    }
    candidate
}

/// Reports whether a path names a project file.
fn is_project(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| extension.eq_ignore_ascii_case(PROJECT_EXTENSION))
}

/// The folders that hold projects: the recordings and the picked folders.
fn project_roots(timeline: &TimelineState) -> Vec<PathBuf> {
    let mut roots = vec![default_folder(Mode::Video)];
    roots.extend(lock(&timeline.access).folders.iter().cloned());
    roots
        .into_iter()
        .map(|root| resolved(&root).unwrap_or(root))
        .collect()
}

/// Accepts a project path in the recordings folder or a picked folder.
fn project_path(timeline: &TimelineState, path: &str, existing: bool) -> Result<PathBuf, String> {
    let target = PathBuf::from(path);
    let refusal = || format!("{path} is not a project place this program may use");
    if !is_project(&target) || target.file_name().is_none() {
        return Err(format!("A project file ends in .{PROJECT_EXTENSION}"));
    }
    let parent = target.parent().and_then(resolved).ok_or_else(refusal)?;
    let roots = project_roots(timeline);
    let allowed = roots.iter().any(|root| same(root, &parent))
        || lock(&timeline.access).allows(&parent.join("probe"));
    if !allowed {
        return Err(refusal());
    }
    let file = parent.join(target.file_name().ok_or_else(refusal)?);
    if existing && !file.is_file() {
        return Err(format!("{path} is missing"));
    }
    Ok(file)
}

/// Saves a project as pretty JSON and returns its path. Without a path it
/// goes into the recordings folder under its name.
#[tauri::command(async)]
pub fn save_project(
    timeline: State<'_, TimelineState>,
    project: VideoProject,
    path: Option<String>,
) -> Result<String, String> {
    validate_project(&project)?;
    let file = match path {
        Some(path) => project_path(&timeline, &path, false)?,
        None => {
            let folder = default_folder(Mode::Video);
            fs::create_dir_all(&folder)
                .map_err(|error| format!("could not create {}: {error}", folder.display()))?;
            free_path(
                &folder,
                &file_stem_of(&project.name, "Project"),
                PROJECT_EXTENSION,
            )
        }
    };
    let text = serde_json::to_string_pretty(&project).map_err(|error| error.to_string())?;
    // A new file first, so a failed write keeps the old project.
    let temporary = file.with_extension("recproj-saving");
    fs::write(&temporary, text)
        .map_err(|error| format!("could not write {}: {error}", file.display()))?;
    fs::rename(&temporary, &file).map_err(|error| {
        let _ = fs::remove_file(&temporary);
        format!("could not save {}: {error}", file.display())
    })?;
    Ok(file.display().to_string())
}

/// Reads and checks a project file.
///
/// # Errors
///
/// Explains why the file is not a project.
pub fn read_project(file: &Path) -> Result<VideoProject, String> {
    let size = fs::metadata(file)
        .map_err(|error| format!("could not read {}: {error}", file.display()))?
        .len();
    if size > PROJECT_LIMIT {
        return Err(format!("{} is too large for a project", file.display()));
    }
    let text = fs::read_to_string(file)
        .map_err(|error| format!("could not read {}: {error}", file.display()))?;
    let project: VideoProject = serde_json::from_str(&text)
        .map_err(|error| format!("{} is not a project: {error}", file.display()))?;
    validate_project(&project)?;
    Ok(project)
}

/// Opens a project file of the recordings folder or a picked folder.
#[tauri::command(async)]
pub fn open_project(
    timeline: State<'_, TimelineState>,
    path: &str,
) -> Result<VideoProject, String> {
    read_project(&project_path(&timeline, path, true)?)
}

/// Lists the project files of the recordings folder and the picked folders,
/// newest first.
#[tauri::command(async)]
pub fn list_projects(timeline: State<'_, TimelineState>) -> Vec<ProjectEntry> {
    let mut entries: Vec<ProjectEntry> = Vec::new();
    for root in project_roots(&timeline) {
        let Ok(read) = fs::read_dir(&root) else {
            continue;
        };
        for entry in read.flatten() {
            let path = entry.path();
            if !is_project(&path) || !entry.file_type().is_ok_and(|kind| kind.is_file()) {
                continue;
            }
            if entries
                .iter()
                .any(|known| same(Path::new(&known.path), &path))
            {
                continue;
            }
            entries.push(ProjectEntry {
                path: path.display().to_string(),
                name: path
                    .file_stem()
                    .map(|stem| stem.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                modified_ms: millis(
                    entry
                        .metadata()
                        .and_then(|metadata| metadata.modified())
                        .ok(),
                ),
            });
        }
    }
    entries.sort_by(|left, right| right.modified_ms.total_cmp(&left.modified_ms));
    entries.truncate(PROJECT_LIST_LIMIT);
    entries
}

// ---- Export ----

/// The bit rate of an export: the recording rate at 1080p, scaled by size.
fn export_bitrate(width: u32, height: u32) -> u32 {
    let pixels = f64::from(width) * f64::from(height);
    (f64::from(VIDEO_BITRATE) * pixels / REFERENCE_PIXELS).clamp(4_000_000.0, 80_000_000.0) as u32
}

/// How clips at the default place meet a frame of another shape.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ExportFit {
    /// The whole picture, with bars.
    Fit,
    /// The frame covered; the sides cut.
    Fill,
}

/// Part of the timeline, in project frames, the end exclusive.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportRange {
    /// The first frame.
    pub start_frame: f64,
    /// The frame after the last.
    pub end_frame: f64,
}

/// What an export makes. Mirrors `ExportOptions` of `ui/src/types.ts`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
    /// Picture width in pixels; made even.
    pub width: u32,
    /// Picture height in pixels; made even.
    pub height: u32,
    /// Frames per second of the file.
    pub fps: f64,
    /// H.264 bits per second.
    pub video_bitrate: f64,
    /// AAC bits per second; the nearest of 96, 128, 160 or 192 kbps.
    pub audio_bitrate: f64,
    /// How clips at the default place fill a frame of another shape.
    pub fit: ExportFit,
    /// Part of the timeline; all of it when absent.
    #[serde(default)]
    pub range: Option<ExportRange>,
    /// The largest file allowed, in bytes.
    #[serde(default)]
    pub max_bytes: Option<f64>,
}

/// Lowest picture bit rate an export takes.
const MIN_VIDEO_BITRATE: f64 = 100_000.0;
/// Highest picture bit rate an export takes.
const MAX_VIDEO_BITRATE: f64 = 200_000_000.0;

/// The engine settings of an export: the options, or the project at its
/// own size, and with a size limit, the bit rate that fits it.
fn export_settings(
    timeline: &Timeline,
    options: Option<&ExportOptions>,
) -> Result<ExportSettings, String> {
    let Some(options) = options else {
        return Ok(ExportSettings::of(
            timeline,
            export_bitrate(timeline.width, timeline.height),
            VIDEO_AUDIO_BITRATE,
        ));
    };
    let even = |value: u32| value.clamp(16, 8_192) / 2 * 2;
    let number = |value: f64, what: &str| {
        if value.is_finite() {
            Ok(value)
        } else {
            Err(format!("The {what} is not a number"))
        }
    };
    let fps = number(options.fps, "frame rate")?.round().clamp(1.0, 240.0) as u32;
    let audio = nearest_aac_bitrate(
        number(options.audio_bitrate, "sound bit rate")?.clamp(0.0, 1e9) as u32,
    );
    let mut video = number(options.video_bitrate, "video bit rate")?
        .clamp(MIN_VIDEO_BITRATE, MAX_VIDEO_BITRATE) as u32;
    let range = match options.range {
        Some(range) => {
            let start = number(range.start_frame, "range start")?.round().max(0.0) as u64;
            let end = number(range.end_frame, "range end")?.round().max(0.0) as u64;
            if end <= start {
                return Err("The range to export is empty".to_owned());
            }
            Some((start, end))
        }
        None => None,
    };
    let mut settings = ExportSettings {
        video_bitrate: video,
        audio_bitrate: audio,
        width: even(options.width),
        height: even(options.height),
        fps,
        fit: match options.fit {
            ExportFit::Fit => FrameFit::Fit,
            ExportFit::Fill => FrameFit::Fill,
        },
        range,
    };
    if let Some(max) = options.max_bytes {
        let max = number(max, "size limit")?.max(0.0) as u64;
        let map = FrameMap::new(timeline, &settings);
        let seconds = (map.end - map.start) as f64 / f64::from(map.timeline_fps);
        match budget_video_bitrate(max, seconds, audio) {
            Some(budget) if f64::from(budget) >= MIN_VIDEO_BITRATE => video = video.min(budget),
            _ => {
                return Err(format!(
                    "Too long for {}: trim it or pick another format",
                    megabytes(max)
                ));
            }
        }
        settings.video_bitrate = video;
    }
    Ok(settings)
}

/// A size in megabytes for a message.
fn megabytes(bytes: u64) -> String {
    format!("{:.1} MB", bytes as f64 / 1e6)
}

/// The settings of a second try when the file came out over `max` bytes:
/// both rates scaled by how far over it is, with 5% to spare.
fn smaller_settings(settings: &ExportSettings, bytes: u64, max: u64) -> ExportSettings {
    let factor = max as f64 / bytes.max(1) as f64 * 0.95;
    let total = f64::from(settings.video_bitrate) + f64::from(settings.audio_bitrate);
    let video = (total * factor - f64::from(settings.audio_bitrate)).max(MIN_VIDEO_BITRATE);
    ExportSettings {
        video_bitrate: video.min(f64::from(settings.video_bitrate)) as u32,
        ..*settings
    }
}

/// Renders the timeline to a new MP4 in the recordings folder and returns
/// its path. Without options it renders the project at its own size. The
/// `edit` event reports the stages, the frames, and the end.
#[tauri::command]
pub async fn export_timeline(
    app: AppHandle,
    project: VideoProject,
    name: Option<String>,
    options: Option<ExportOptions>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        export_blocking(&app, &project, name.as_deref(), options.as_ref())
    })
    .await
    .map_err(|error| format!("the export failed: {error}"))?
}

/// Stops the export that runs. Answers whether one ran.
#[tauri::command(async)]
pub fn cancel_export(timeline: State<'_, TimelineState>) -> bool {
    lock(&timeline.export).as_ref().is_some_and(|cancel| {
        cancel.store(true, Ordering::Relaxed);
        true
    })
}

/// Clears the running export when the export ends in any way.
struct Running<'a>(&'a TimelineState);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        *lock(&self.0.export) = None;
    }
}

/// Checks a project and turns it into the engine timeline, with every
/// source it reads checked and resolved.
fn checked_timeline(
    state: &AppState,
    timeline_state: &TimelineState,
    project: &VideoProject,
) -> Result<Timeline, String> {
    validate_project(project)?;
    let mut timeline = engine_timeline(project);
    let mut checked: HashMap<PathBuf, PathBuf> = HashMap::new();
    let mut missing = Vec::new();
    for source in timeline.sources() {
        let text = source.display().to_string();
        if !source.is_file() {
            missing.push(text);
            continue;
        }
        checked.insert(source, media_path(state, timeline_state, &text)?);
    }
    if !missing.is_empty() {
        return Err(format!("Missing sources: {}", missing.join(", ")));
    }
    for clip in timeline
        .tracks
        .iter_mut()
        .flat_map(|track| &mut track.clips)
    {
        if let Some(file) = checked.get(&clip.source) {
            clip.source.clone_from(file);
        }
    }
    Ok(timeline)
}

/// Runs one export on this thread.
fn export_blocking(
    app: &AppHandle,
    project: &VideoProject,
    name: Option<&str>,
    options: Option<&ExportOptions>,
) -> Result<String, String> {
    let state = app.state::<AppState>();
    let timeline_state = app.state::<TimelineState>();
    let result = (|| {
        let timeline = checked_timeline(&state, &timeline_state, project)?;
        let settings = export_settings(&timeline, options)?;
        let max_bytes = options
            .and_then(|options| options.max_bytes)
            .filter(|max| max.is_finite())
            .map(|max| max.max(0.0) as u64);
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut running = lock(&timeline_state.export);
            if running.is_some() {
                return Err("An export runs already".to_owned());
            }
            *running = Some(Arc::clone(&cancel));
        }
        let _running = Running(&timeline_state);
        let folder = default_folder(Mode::Video);
        let stem = file_stem_of(name.unwrap_or(&project.name), "Timeline");
        let output = free_path(&folder, &stem, "mp4");
        let mut last = Instant::now();
        let mut run = |settings: &ExportSettings| {
            render_timeline(&timeline, &output, settings, &cancel, |stage| {
                let update = match stage {
                    ExportProgress::Preparing => EditUpdate::Stage { name: "Preparing" },
                    ExportProgress::Finishing => EditUpdate::Stage { name: "Finishing" },
                    ExportProgress::Rendering { done, total } => {
                        if done != 0 && done != total && last.elapsed() < PROGRESS_INTERVAL {
                            return;
                        }
                        last = Instant::now();
                        EditUpdate::Progress { done, total }
                    }
                };
                let _ = app.emit(EDIT_EVENT, update);
            })
            .map_err(|error| {
                let text = format!("{error:#}");
                if text.contains("cancelled") {
                    "The export was cancelled".to_owned()
                } else {
                    text
                }
            })
        };
        let mut summary = run(&settings)?;
        // Over a size limit: once more at a lower rate, then say so.
        if let Some(max) = max_bytes {
            let size = |path: &Path| fs::metadata(path).map_or(0, |metadata| metadata.len());
            let bytes = size(&summary.output);
            if bytes > max {
                let _ = app.emit(
                    EDIT_EVENT,
                    EditUpdate::Stage {
                        name: "Fitting the size limit",
                    },
                );
                let _ = fs::remove_file(&summary.output);
                summary = run(&smaller_settings(&settings, bytes, max))?;
                let bytes = size(&summary.output);
                if bytes > max {
                    app.state::<EditState>().remember_video(&summary);
                    return Err(format!(
                        "{} came out at {}, over the {} limit. It is kept in the recordings folder.",
                        file_name(&summary.output),
                        megabytes(bytes),
                        megabytes(max)
                    ));
                }
            }
        }
        app.state::<EditState>().remember_video(&summary);
        Ok(VideoInfo {
            name: file_name(&summary.output),
            path: summary.output.display().to_string(),
            width: summary.width,
            height: summary.height,
            fps: summary.fps,
            frames: summary.frames,
        })
    })();
    match result {
        Ok(info) => {
            let path = info.path.clone();
            let _ = app.emit(
                EDIT_EVENT,
                EditUpdate::Done {
                    info: Some(info),
                    error: None,
                },
            );
            Ok(path)
        }
        Err(error) => {
            let _ = app.emit(
                EDIT_EVENT,
                EditUpdate::Done {
                    info: None,
                    error: Some(error.clone()),
                },
            );
            Err(error)
        }
    }
}

// ---- Timeline sound ----

/// Event sent when the timeline sound stops by itself or is stopped.
const TIMELINE_PLAYED_EVENT: &str = "timelinePlayed";
/// Longest stretch of timeline sound that one play call mixes.
const PLAY_LIMIT_SECONDS: f64 = 60.0;

/// Mixes the sound of the timeline from a time on (at most a minute) into
/// a temporary WAV file and plays it. Answers the seconds that play; 0 when
/// nothing sounds there. The `timelinePlayed` event follows the end.
#[tauri::command]
pub async fn play_timeline_audio(
    app: AppHandle,
    project: VideoProject,
    from_seconds: f64,
) -> Result<f64, String> {
    tauri::async_runtime::spawn_blocking(move || play_blocking(&app, &project, from_seconds))
        .await
        .map_err(|error| format!("the playback failed: {error}"))?
}

/// Stops the timeline sound.
#[tauri::command(async)]
pub fn stop_timeline_audio(timeline: State<'_, TimelineState>) {
    if let Some(stop) = lock(&timeline.playing).take() {
        stop.store(true, Ordering::Relaxed);
    }
}

/// Mixes and starts the timeline sound on this thread.
fn play_blocking(
    app: &AppHandle,
    project: &VideoProject,
    from_seconds: f64,
) -> Result<f64, String> {
    let state = app.state::<AppState>();
    let timeline_state = app.state::<TimelineState>();
    let stop = Arc::new(AtomicBool::new(false));
    if let Some(previous) = lock(&timeline_state.playing).replace(Arc::clone(&stop)) {
        previous.store(true, Ordering::Relaxed);
    }
    // The clip player shares the one sound device of the program.
    crate::editing::stop_clip(app.state::<EditState>());
    let from = if from_seconds.is_finite() {
        from_seconds.max(0.0)
    } else {
        0.0
    };
    let timeline = checked_timeline(&state, &timeline_state, project)?;
    let samples = render_timeline_audio(&timeline, from, PLAY_LIMIT_SECONDS, &stop)
        .map_err(|error| format!("{error:#}"))?;
    let seconds = samples.len() as f64 / 2.0 / f64::from(MIX_RATE);
    if samples.is_empty() || stop.load(Ordering::Relaxed) {
        return Ok(0.0);
    }
    let wav = std::env::temp_dir().join(format!("record-timeline-{}.wav", std::process::id()));
    // A player of an earlier call may still hold the file for a moment.
    let mut written = write_wav(&wav, &samples, MIX_RATE);
    for _ in 0..10 {
        if written.is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
        written = write_wav(&wav, &samples, MIX_RATE);
    }
    written.map_err(|error| format!("{error:#}"))?;
    let app = app.clone();
    std::thread::Builder::new()
        .name("timeline-player".to_owned())
        .spawn(move || {
            // A running audio recording pauses, so it does not record this.
            let pause = app.state::<AppState>().pause_switch();
            let was_paused = pause
                .as_ref()
                .map(|pause| pause.swap(true, Ordering::Relaxed));
            let end = Duration::from_secs_f64(seconds);
            if let Ok(mut player) = PreviewPlayer::start(&wav, Duration::ZERO, end) {
                while !stop.load(Ordering::Relaxed) && player.is_playing().unwrap_or(false) {
                    std::thread::sleep(Duration::from_millis(40));
                }
                player.stop();
            }
            if let (Some(pause), Some(was_paused)) = (pause, was_paused) {
                pause.store(was_paused, Ordering::Relaxed);
            }
            let _ = app.emit(TIMELINE_PLAYED_EVENT, ());
        })
        .map_err(|error| format!("could not start the player: {error}"))?;
    Ok(seconds)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn clip(source: &str, start: f64) -> TimelineClip {
        TimelineClip {
            id: "c1".to_owned(),
            source: source.to_owned(),
            start,
            in_seconds: 1.0,
            out_seconds: 3.0,
            link: Some("l1".to_owned()),
            enabled: true,
            speed: 1.0,
            crop_left: 0.1,
            crop_right: 0.0,
            crop_top: 0.0,
            crop_bottom: 0.2,
            fade_in: 0.5,
            fade_out: 0.0,
            opacity: vec![
                KeyPoint::Plain(0.0, 1.0),
                KeyPoint::Eased(1.0, 0.5, Ease::Hold),
            ],
            volume: Vec::new(),
            transform: ClipTransform {
                x: 0.25,
                y: -0.25,
                scale: 0.5,
                rotation: 90.0,
                rotate_x: None,
                rotate_y: Some(30.0),
                perspective: None,
            },
            transition_in: Some(Transition {
                kind: TransitionKind::DipToBlack,
                seconds: 0.5,
            }),
            keys: Some(ClipKeys {
                scale: Some(vec![KeyPoint::Plain(0.0, 1.0), KeyPoint::Plain(2.0, 0.5)]),
                crop_left: Some(vec![KeyPoint::Plain(1.0, 40.0)]),
                perspective: Some(vec![
                    KeyPoint::Eased(0.0, 2.0, Ease::EaseInOut),
                    KeyPoint::Plain(1.0, 4.0),
                ]),
                ..ClipKeys::default()
            }),
            masks: Some(vec![ClipMask {
                id: "m1".to_owned(),
                name: "Face".to_owned(),
                shape: MaskShape::Ellipse,
                points: vec![[0.25, 0.25], [0.75, 0.75]],
                keys: Some(vec![
                    MaskKey {
                        t: 0.0,
                        points: vec![[0.25, 0.25], [0.75, 0.75]],
                        ease: Some(Ease::EaseOut),
                    },
                    MaskKey {
                        t: 1.0,
                        points: vec![[0.0, 0.0], [0.5, 0.5]],
                        ease: None,
                    },
                ]),
                feather: 6.0,
                invert: true,
                opacity: 0.8,
                mode: MaskMode::Subtract,
                enabled: true,
            }]),
        }
    }

    fn project() -> VideoProject {
        VideoProject {
            version: 1,
            name: "Trip".to_owned(),
            folders: vec![r"D:\Footage".to_owned()],
            width: 1_920,
            height: 1_080,
            fps: 30.0,
            tracks: vec![
                TimelineTrack {
                    id: "v1".to_owned(),
                    kind: TrackKind::Video,
                    name: "V1".to_owned(),
                    muted: false,
                    locked: false,
                    hidden: false,
                    solo: false,
                    clips: vec![
                        clip(r"D:\Footage\a.mp4", 0.0),
                        clip(r"D:\Footage\b.mp4", 60.0),
                    ],
                },
                TimelineTrack {
                    id: "a1".to_owned(),
                    kind: TrackKind::Audio,
                    name: "A1".to_owned(),
                    muted: true,
                    locked: true,
                    hidden: false,
                    solo: false,
                    clips: Vec::new(),
                },
            ],
            markers: vec![Marker {
                frame: 12.0,
                name: "Here".to_owned(),
                color: "#ff0".to_owned(),
            }],
        }
    }

    #[test]
    fn a_project_round_trips_through_json() {
        let project = project();
        let text = serde_json::to_string_pretty(&project).unwrap();
        assert!(text.contains("\"inSeconds\": 1.0"));
        assert!(text.contains("\"transitionIn\""));
        assert!(text.contains("\"dipToBlack\""));
        assert!(text.contains("\"kind\": \"video\""));
        assert_eq!(
            serde_json::from_str::<VideoProject>(&text).unwrap(),
            project
        );
        // Optional fields may be missing, as the interface leaves them out.
        let mut bare = project.clone();
        bare.tracks[0].clips[0].link = None;
        bare.tracks[0].clips[0].transition_in = None;
        let text = serde_json::to_string(&bare).unwrap();
        assert!(!text.contains("transitionIn\":null"));
        assert_eq!(serde_json::from_str::<VideoProject>(&text).unwrap(), bare);
        validate_project(&project).unwrap();
    }

    #[test]
    fn a_project_file_reads_back_and_bad_files_explain_themselves() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("trip.recproj");
        fs::write(&path, serde_json::to_string_pretty(&project()).unwrap()).unwrap();
        assert_eq!(read_project(&path).unwrap(), project());
        fs::write(&path, "{ \"version\": 1 }").unwrap();
        assert!(read_project(&path).unwrap_err().contains("not a project"));
        let mut odd = project();
        odd.width = 1_921;
        fs::write(&path, serde_json::to_string(&odd).unwrap()).unwrap();
        assert!(read_project(&path).unwrap_err().contains("width"));
    }

    #[test]
    fn validation_refuses_bad_values() {
        type Change = Box<dyn Fn(&mut VideoProject)>;
        let cases: Vec<(Change, &str)> = vec![
            (Box::new(|p| p.version = 2), "version"),
            (Box::new(|p| p.fps = f64::NAN), "frame rate"),
            (Box::new(|p| p.fps = 0.0), "frame rate"),
            (
                Box::new(|p| p.tracks[0].clips[0].out_seconds = 0.5),
                "out point",
            ),
            (Box::new(|p| p.tracks[0].clips[0].speed = 0.0), "speed"),
            (Box::new(|p| p.tracks[0].clips[0].crop_right = -1.0), "crop"),
            (
                Box::new(|p| p.tracks[0].clips[0].volume = vec![KeyPoint::Plain(0.0, 2.0)]),
                "volume",
            ),
            (
                Box::new(|p| p.tracks[0].clips[0].transform.scale = 0.0),
                "scale",
            ),
            (
                Box::new(|p| p.tracks[0].clips[0].source = " ".to_owned()),
                "source",
            ),
            (Box::new(|p| p.markers[0].frame = -1.0), "marker"),
        ];
        for (change, word) in cases {
            let mut project = project();
            change(&mut project);
            let error = validate_project(&project).unwrap_err();
            assert!(error.contains(word), "{error}");
        }
    }

    #[test]
    fn keys_read_with_and_without_an_ease() {
        let keys: Vec<KeyPoint> =
            serde_json::from_str(r#"[[0, 1], [1.5, 0.5, "easeIn"], [2, 0, "hold"]]"#).unwrap();
        assert_eq!(
            keys,
            [
                KeyPoint::Plain(0.0, 1.0),
                KeyPoint::Eased(1.5, 0.5, Ease::EaseIn),
                KeyPoint::Eased(2.0, 0.0, Ease::Hold),
            ]
        );
        assert_eq!(keys[0].ease(), Ease::Linear);
        assert_eq!(
            serde_json::to_string(&keys[1]).unwrap(),
            r#"[1.5,0.5,"easeIn"]"#
        );
        assert_eq!(serde_json::to_string(&keys[0]).unwrap(), "[0.0,1.0]");
        assert!(serde_json::from_str::<KeyPoint>(r#"[1, 2, "bounce"]"#).is_err());
        let transform: ClipTransform =
            serde_json::from_str(r#"{"x":0,"y":0,"scale":1,"rotation":0,"rotateX":10}"#).unwrap();
        assert_eq!((transform.rotate_x, transform.rotate_y), (Some(10.0), None));
    }

    #[test]
    fn a_mask_with_a_short_key_is_refused() {
        let mut project = project();
        if let Some(masks) = &mut project.tracks[0].clips[0].masks
            && let Some(keys) = &mut masks[0].keys
        {
            keys[1].points.pop();
        }
        assert!(
            validate_project(&project)
                .unwrap_err()
                .contains("number of points")
        );
        let mut project = self::project();
        project.tracks[0].clips[0].transform.perspective = Some(0.0);
        assert!(
            validate_project(&project)
                .unwrap_err()
                .contains("perspective")
        );
    }

    #[test]
    fn the_engine_timeline_keeps_every_value() {
        let timeline = engine_timeline(&project());
        assert_eq!(
            (timeline.width, timeline.height, timeline.fps),
            (1_920, 1_080, 30)
        );
        let first = &timeline.tracks[0].clips[0];
        assert_eq!(first.source, PathBuf::from(r"D:\Footage\a.mp4"));
        assert_eq!(first.crop.left, 0.1);
        assert_eq!(first.crop.bottom, 0.2);
        assert_eq!(
            first.opacity,
            [
                CoreKey::linear(0.0, 1.0),
                CoreKey {
                    at: 1.0,
                    value: 0.5,
                    ease: CoreEase::Hold,
                },
            ]
        );
        assert_eq!(first.transform.rotation, 90.0);
        assert_eq!(first.transform.rotate_y, 30.0);
        assert_eq!(first.transform.rotate_x, 0.0);
        assert_eq!(first.transform.perspective, DEFAULT_PERSPECTIVE);
        assert_eq!(first.keys.perspective[0].ease, CoreEase::EaseInOut);
        assert_eq!(first.keys.perspective[1].ease, CoreEase::Linear);
        let mask = &first.masks[0];
        assert_eq!(mask.shape, CoreMaskShape::Ellipse);
        assert_eq!(mask.mode, CoreMaskMode::Subtract);
        assert!(mask.invert);
        assert_eq!(mask.points, [(0.25, 0.25), (0.75, 0.75)]);
        assert_eq!(mask.keys[0].ease, CoreEase::EaseOut);
        assert_eq!(mask.keys[1].points, [(0.0, 0.0), (0.5, 0.5)]);
        assert_eq!(
            first.transition_in.unwrap().kind,
            CoreTransitionKind::DipToBlack
        );
        assert_eq!(timeline.tracks[1].kind, CoreTrackKind::Audio);
        assert!(timeline.tracks[1].muted);
        assert_eq!(timeline.tracks[0].clips[1].start, 60);
        assert_eq!(timeline.frames(), 120);
    }

    #[test]
    fn access_allows_picked_folders_one_level_deep_and_picked_files() {
        let access = Access::parse("folder\tC:\\Media\nfile\tD:\\One\\clip.mp4\nnoise\n");
        assert_eq!(access.folders, [PathBuf::from(r"C:\Media")]);
        assert_eq!(Access::parse(&access.text()), access);
        assert!(access.allows(Path::new(r"C:\Media\a.mp4")));
        assert!(access.allows(Path::new(r"c:\media\Day 1\a.mp4")));
        assert!(!access.allows(Path::new(r"C:\Media\Day 1\deeper\a.mp4")));
        assert!(!access.allows(Path::new(r"C:\Other\a.mp4")));
        assert!(access.allows(Path::new(r"D:\One\clip.mp4")));
        assert!(!access.allows(Path::new(r"D:\One\other.mp4")));
        assert!(access.has_folder(Path::new(r"c:\MEDIA")));
        let mut list = vec![PathBuf::from("a"), PathBuf::from("b")];
        Access::add(&mut list, &[PathBuf::from("a")]);
        assert_eq!(list, [PathBuf::from("b"), PathBuf::from("a")]);
    }

    #[test]
    fn verbatim_prefixes_come_off_drive_paths_only() {
        assert_eq!(
            plain(Path::new(r"\\?\C:\Media")),
            PathBuf::from(r"C:\Media")
        );
        assert_eq!(
            plain(Path::new(r"\\?\UNC\server\share")),
            PathBuf::from(r"\\?\UNC\server\share")
        );
    }

    #[test]
    fn names_become_free_file_names() {
        assert_eq!(file_stem_of("  a/b:c?  ", "x"), "a_b_c_");
        assert_eq!(file_stem_of(" .. ", "x"), "x");
        let directory = tempfile::tempdir().unwrap();
        assert_eq!(
            free_path(directory.path(), "Trip", "mp4"),
            directory.path().join("Trip.mp4")
        );
        fs::write(directory.path().join("Trip.mp4"), b"").unwrap();
        assert_eq!(
            free_path(directory.path(), "Trip", "mp4"),
            directory.path().join("Trip (2).mp4")
        );
    }

    #[test]
    fn scanning_finds_media_one_level_deep_within_the_limit() {
        let directory = tempfile::tempdir().unwrap();
        let inner = directory.path().join("day");
        let deeper = inner.join("deeper");
        fs::create_dir_all(&deeper).unwrap();
        for file in [
            directory.path().join("a.mp4"),
            directory.path().join("notes.txt"),
            inner.join("b.WAV"),
            inner.join("c.png"),
            deeper.join("d.mp4"),
        ] {
            fs::write(file, b"").unwrap();
        }
        let mut found: Vec<String> = scan_media(directory.path(), 10)
            .iter()
            .map(|path| file_name(path))
            .collect();
        found.sort();
        assert_eq!(found, ["a.mp4", "b.WAV", "c.png"]);
        assert_eq!(scan_media(directory.path(), 2).len(), 2);
    }

    #[test]
    fn video_tracks_draw_by_their_number_and_sound_comes_after() {
        let mut project = project();
        let mut upper = project.tracks[0].clone();
        upper.name = "V2".to_owned();
        upper.clips.truncate(1);
        // The interface may list the top track first.
        project.tracks.insert(0, upper);
        let order: Vec<&str> = bottom_first(&project.tracks)
            .iter()
            .map(|track| track.name.as_str())
            .collect();
        assert_eq!(order, ["V1", "V2", "A1"]);
        let timeline = engine_timeline(&project);
        assert_eq!(timeline.tracks[0].clips.len(), 2);
        assert_eq!(timeline.tracks[1].clips.len(), 1);
    }

    #[test]
    fn the_bit_rate_follows_the_picture_size() {
        assert_eq!(export_bitrate(1_920, 1_080), VIDEO_BITRATE);
        assert_eq!(export_bitrate(64, 48), 4_000_000);
        assert_eq!(export_bitrate(7_680, 4_320), 80_000_000);
    }

    fn options() -> ExportOptions {
        ExportOptions {
            width: 1_081,
            height: 1_920,
            fps: 29.97,
            video_bitrate: 12e6,
            audio_bitrate: 100_000.0,
            fit: ExportFit::Fill,
            range: None,
            max_bytes: None,
        }
    }

    #[test]
    fn export_options_become_engine_settings() {
        let timeline = engine_timeline(&project());
        // Without options: the project at its own size and rate.
        let plain = export_settings(&timeline, None).unwrap();
        assert_eq!((plain.width, plain.height, plain.fps), (1_920, 1_080, 30));
        assert_eq!(plain.video_bitrate, VIDEO_BITRATE);
        assert_eq!(plain.fit, FrameFit::Fit);
        // The options: even sizes, a whole rate, a sound rate the encoder
        // takes, and the range in frames.
        let mut options = options();
        options.range = Some(ExportRange {
            start_frame: 10.0,
            end_frame: 70.4,
        });
        let settings = export_settings(&timeline, Some(&options)).unwrap();
        assert_eq!(
            (settings.width, settings.height, settings.fps),
            (1_080, 1_920, 30)
        );
        assert_eq!(settings.audio_bitrate, 96_000);
        assert_eq!(settings.video_bitrate, 12_000_000);
        assert_eq!(settings.fit, FrameFit::Fill);
        assert_eq!(settings.range, Some((10, 70)));
        options.range = Some(ExportRange {
            start_frame: 20.0,
            end_frame: 20.0,
        });
        assert!(export_settings(&timeline, Some(&options)).is_err());
        // The JSON of the interface reads.
        let json = r#"{"width":1280,"height":720,"fps":30,"videoBitrate":6000000,"audioBitrate":128000,"fit":"fit","range":{"startFrame":0,"endFrame":30},"maxBytes":9500000}"#;
        let read: ExportOptions = serde_json::from_str(json).unwrap();
        assert_eq!(read.fit, ExportFit::Fit);
        assert_eq!(read.max_bytes, Some(9_500_000.0));
    }

    #[test]
    fn a_size_limit_caps_the_bit_rate_and_a_retry_lowers_it() {
        let timeline = engine_timeline(&project());
        // The project runs 120 frames at 30 fps: 4 s.
        assert_eq!(timeline.frames(), 120);
        let mut options = options();
        options.max_bytes = Some(9_500_000.0);
        let settings = export_settings(&timeline, Some(&options)).unwrap();
        // 4 s easily fits 12 Mbps under 9.5 MB: the asked rate stays.
        assert_eq!(settings.video_bitrate, 12_000_000);
        options.max_bytes = Some(1_000_000.0);
        let capped = export_settings(&timeline, Some(&options)).unwrap();
        assert_eq!(
            capped.video_bitrate,
            budget_video_bitrate(1_000_000, 4.0, 96_000).unwrap()
        );
        options.max_bytes = Some(70_000.0);
        let error = export_settings(&timeline, Some(&options)).unwrap_err();
        assert!(error.starts_with("Too long for 0.1 MB"), "{error}");
        // A file 20% over comes back at about 79% of the rate.
        let retry = smaller_settings(&capped, 1_200_000, 1_000_000);
        let total = f64::from(capped.video_bitrate + capped.audio_bitrate);
        let expected = total * (1.0 / 1.2) * 0.95 - 96_000.0;
        assert!((f64::from(retry.video_bitrate) - expected).abs() < 2.0);
        assert_eq!(retry.audio_bitrate, capped.audio_bitrate);
    }
}

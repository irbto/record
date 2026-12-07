//! The values that cross to the interface. They mirror `ui/src/types.ts`.

use record_core::video::timeline::{
    ClipMask as CoreMask, Ease as CoreEase, Key as CoreKey, MaskKey as CoreMaskKey,
    MaskMode as CoreMaskMode, MaskShape as CoreMaskShape,
};
use serde::{Deserialize, Serialize};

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
    /// A `<file>.split.json` lies beside it: window layers and own audio tracks.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub split: bool,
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
    pub(super) fn lists(&self) -> [KeyList<'_>; 11] {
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

    pub(super) fn core(&self) -> CoreKey {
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
    pub(super) fn core(&self) -> CoreMask {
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
    pub(super) fn check(&self) -> Result<(), String> {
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
    /// Folders and subfolders whose files the media pool leaves out of
    /// "All media" and search, the folder itself still in the project.
    #[serde(
        default,
        rename = "hiddenFolders",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub hidden_folders: Vec<String>,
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

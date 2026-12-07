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

mod audio;
mod canvas;
mod export;
mod geometry;
mod model;
mod plan;
mod settings;
#[cfg(test)]
mod tests;

pub use super::{
    keys::{Ease, Key, keyed_value, keyframe_level, linear_keys},
    mask::{ClipMask, MaskKey, MaskMode, MaskShape},
};
pub use audio::*;
pub(crate) use canvas::*;
pub use export::*;
use geometry::*;
pub use model::*;
pub(crate) use plan::*;
pub use settings::*;

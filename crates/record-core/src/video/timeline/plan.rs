//! The plan of a track: which clip plays at a frame, and how it looks and sounds.

use super::super::{
    keys::{Key, keyed_scale, keyed_value, keyframe_level},
    sources::MIX_RATE,
};

use super::{
    ClipTransform, Crop, TimelineClip, TimelineTrack, TransitionKind, covers, fade_level,
    transition_levels,
};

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
pub(super) struct ClipPlan {
    pub(super) track: usize,
    pub(super) clip: TimelineClip,
    /// Where it starts, in frames; it may fall between frames.
    pub(super) start: f64,
    /// Where it ends, in frames, past its out point while a crossfade
    /// holds it under the next clip.
    pub(super) end: f64,
    /// Where it ends by its own length, in frames.
    pub(super) own_end: f64,
    /// The transition into it.
    entering: Option<Window>,
    /// The transition into the clip after it, while it still plays.
    leaving: Option<Window>,
}

impl ClipPlan {
    pub(super) fn local(&self, seconds: f64, fps: u32) -> f64 {
        seconds - self.start / f64::from(fps)
    }

    fn length(&self, fps: u32) -> f64 {
        (self.own_end - self.start) / f64::from(fps)
    }

    /// Whether it shows in timeline frame `frame`.
    pub(super) fn covers(&self, frame: u64) -> bool {
        covers(self.start, self.end, frame)
    }

    /// The crop at a time on the timeline: keyframed or plain, each side an
    /// even number of pixels, never negative.
    pub(super) fn crop(&self, seconds: f64, fps: u32) -> Crop {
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
    pub(super) fn transform(&self, seconds: f64, fps: u32) -> ClipTransform {
        let local = self.local(seconds, fps);
        let (keys, plain) = (&self.clip.keys, &self.clip.transform);
        ClipTransform {
            x: keyed_value(&keys.x, local, plain.x),
            y: keyed_value(&keys.y, local, plain.y),
            scale: keyed_scale(&keys.scale, local, plain.scale),
            rotation: keyed_value(&keys.rotation, local, plain.rotation),
            rotate_x: keyed_value(&keys.rotate_x, local, plain.rotate_x),
            rotate_y: keyed_value(&keys.rotate_y, local, plain.rotate_y),
            perspective: keyed_value(&keys.perspective, local, plain.perspective),
        }
    }

    /// The source time at a time on the timeline, on past the out point.
    pub(super) fn source_at(&self, seconds: f64, fps: u32) -> f64 {
        self.clip.in_seconds + self.local(seconds, fps).max(0.0) * self.clip.speed
    }

    /// Whether the clip sits at the default place: fitted, in the middle,
    /// unturned, with no keyframes of its place.
    pub(super) fn default_place(&self) -> bool {
        let keys = &self.clip.keys;
        self.clip.transform == ClipTransform::default()
            && keys.x.is_empty()
            && keys.y.is_empty()
            && keys.scale.is_empty()
            && keys.rotation.is_empty()
    }

    /// The gain of its sound at a time on the timeline.
    pub(super) fn gain(&self, seconds: f64, fps: u32) -> f64 {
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
    pub(super) fn look(&self, seconds: f64, fps: u32) -> Look {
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
pub(super) fn plan_track(index: usize, track: &TimelineTrack, fps: u32) -> Vec<ClipPlan> {
    let mut clips: Vec<&TimelineClip> = track
        .clips
        .iter()
        .filter(|clip| clip.enabled && clip.start.is_finite() && clip.frames(fps) > 0.0)
        .collect();
    clips.sort_by(|left, right| left.start.total_cmp(&right.start));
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
            let length = (transition.seconds * rate)
                .round()
                .max(1.0)
                .min(end - start);
            let window = Window {
                kind: transition.kind,
                start: start / rate,
                length: length / rate,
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

/// The audio frame of a place on the timeline, in frames that may hold a
/// part of a frame: exact to the sample.
pub(crate) fn audio_index(frame: f64, fps: u32) -> u64 {
    if !(frame.is_finite() && frame > 0.0) {
        return 0;
    }
    let samples = frame * f64::from(MIX_RATE) / f64::from(fps.max(1));
    // A place on a sample lands on it despite rounding in the division.
    let whole = samples.round();
    if (samples - whole).abs() < 1e-6 {
        whole as u64
    } else {
        samples.floor() as u64
    }
}

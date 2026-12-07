//! Checks of a project, and its conversion to the timeline of the engine.

use std::path::{Path, PathBuf};

use record_core::video::timeline::{
    ClipKeys as CoreKeys, ClipTransform as CoreTransform, Crop, DEFAULT_PERSPECTIVE, Timeline,
    TimelineClip as CoreClip, TimelineTrack as CoreTrack, TrackKind as CoreTrackKind,
    Transition as CoreTransition, TransitionKind as CoreTransitionKind,
};

use crate::payload::file_name;

use super::{
    ClipKeys, ClipMask, KeyPoint, TimelineClip, TimelineTrack, TrackKind, TransitionKind,
    VideoProject,
};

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
    if project.hidden_folders.len() > 1_000 {
        return Err("The project hides too many folders".to_owned());
    }
    for folder in &project.hidden_folders {
        text(folder, 4_096, "A hidden folder")?;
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
        start: clip.start.max(0.0),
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
pub(super) fn bottom_first(tracks: &[TimelineTrack]) -> Vec<&TimelineTrack> {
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

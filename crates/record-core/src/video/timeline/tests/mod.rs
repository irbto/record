//! Tests of the timeline, with the helpers they share.

use std::{
    fs,
    path::Path,
    sync::atomic::AtomicBool,
    time::{Duration, Instant},
};

use super::*;
use crate::{
    audio::windows::{ComGuard, MediaFoundationGuard},
    video::{
        Mp4Writer, Nv12Frame, check_video_support,
        mask::MaskFrame,
        sources::{Picture, Pixels, VideoStream, probe_media},
    },
};

mod compose;
mod export;
mod levels;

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

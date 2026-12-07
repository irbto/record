//! The workspace edits of the audio editor beyond cut and paste: effects,
//! generators, and analysers that run away from the document, and track
//! operations such as import, mixdown, alignment, envelopes, the pencil,
//! and labels.
//!
//! A long effect does not hold the document. [`Document::effect_job`]
//! copies the segment lists of the selected tracks (cheap: the samples are
//! shared), the job runs on any thread, and [`Document::commit`] writes the
//! result back as one undo step, provided that nothing else changed the
//! document meanwhile.

use std::ops::Range;

use anyhow::{Context as _, Result};

use super::{Document, Signal, Track, TrackId, chain::Ease, effects::NoiseProfile};

mod envelope;
mod jobs;
mod tracks;

pub use jobs::{AnalysisJob, EffectJob, GenerateJob, conform};

/// Whether a track holds audio or text labels.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum TrackKind {
    /// A wave track.
    #[default]
    Audio,
    /// A track of text labels, without audio.
    Label,
}

/// A text label from one frame to another.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Label {
    /// First frame.
    pub start: usize,
    /// Last frame; equal to `start` for a point label.
    pub end: usize,
    /// The text.
    pub text: String,
}

/// A point of a volume envelope.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct EnvelopePoint {
    /// The frame.
    pub frame: usize,
    /// A linear gain from 0 to 4.
    pub gain: f32,
    /// How the gain moves to the next point.
    pub ease: Ease,
}

/// The kind of a new track.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum NewTrack {
    /// One channel.
    Mono,
    /// Two channels.
    Stereo,
    /// Labels only.
    Label,
}

/// How tracks line up.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Align {
    /// Each starts at the start of the document.
    Zero,
    /// Each starts at a frame.
    Cursor,
    /// Each starts where the one before ends.
    End,
    /// All start where the earliest starts.
    Together,
}

/// Fills `out` with the gain of an envelope from frame `start`, linear
/// between points and flat before the first and after the last. An empty
/// envelope is a gain of 1.
pub fn envelope_gains(points: &[EnvelopePoint], start: usize, out: &mut [f32]) {
    let Some(first) = points.first() else {
        out.fill(1.0);
        return;
    };
    let mut next = points.partition_point(|point| point.frame <= start);
    for (offset, slot) in out.iter_mut().enumerate() {
        let frame = start + offset;
        while next < points.len() && points[next].frame <= frame {
            next += 1;
        }
        *slot = if next == 0 {
            first.gain
        } else if next == points.len() {
            points[next - 1].gain
        } else {
            let (a, b) = (points[next - 1], points[next]);
            let u = (frame - a.frame) as f64 / (b.frame - a.frame).max(1) as f64;
            a.gain + (b.gain - a.gain) * a.ease.shape(u) as f32
        };
    }
}

impl Track {
    /// A fingerprint of the source audio: it changes when the samples or
    /// their order change, not when the level, balance, envelope, or chain do.
    #[must_use]
    pub fn source_fingerprint(&self) -> u64 {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        for channel in &self.channels {
            for segment in &channel.segments {
                segment
                    .source
                    .as_ref()
                    .map(std::sync::Arc::as_ptr)
                    .hash(&mut hasher);
                segment.start.hash(&mut hasher);
                segment.len.hash(&mut hasher);
            }
            0xffff_u16.hash(&mut hasher);
        }
        hasher.finish()
    }

    /// Reports whether any effect of the chain is on.
    #[must_use]
    pub fn has_effects(&self) -> bool {
        self.effects.iter().any(|effect| effect.enabled)
    }
}

impl Signal {
    /// Counts the silent frames at the start: silence segments and samples
    /// that are exactly zero.
    #[must_use]
    pub fn leading_silence(&self) -> usize {
        let mut count = 0;
        for segment in &self.segments {
            match &segment.source {
                None => count += segment.len,
                Some(buffer) => {
                    let samples = &buffer.samples[segment.start..segment.start + segment.len];
                    match samples.iter().position(|&sample| sample != 0.0) {
                        Some(found) => return count + found,
                        None => count += segment.len,
                    }
                }
            }
        }
        count
    }
}

/// A change that a job made, for [`Document::commit`].
#[derive(Clone, Debug)]
pub enum Change {
    /// Replaces a range of each channel of a track. One channel goes to
    /// every channel of a stereo track.
    Splice {
        /// The track.
        track: TrackId,
        /// The range it replaces.
        range: Range<usize>,
        /// The new samples.
        channels: Vec<Vec<f32>>,
    },
    /// Adds a track at the end, starting at a frame.
    Add {
        /// Name of the track.
        name: String,
        /// Silent frames before the audio.
        offset: usize,
        /// One or two channels.
        channels: Vec<Vec<f32>>,
    },
    /// Keeps a noise profile for noise reduction.
    Profile(NoiseProfile),
}

/// What a job made: one undo step.
#[derive(Clone, Debug)]
pub struct Outcome {
    /// Name of the undo step.
    pub label: String,
    /// The changes, in order.
    pub changes: Vec<Change>,
}

/// Moves labels and envelope points at or after `at` by `delta` frames.
fn shift_after(track: &mut Track, at: usize, delta: i64) {
    let moved = |frame: usize| (frame as i64 + delta).max(at as i64).max(0) as usize;
    for label in &mut track.labels {
        if label.start >= at {
            label.start = moved(label.start);
            label.end = moved(label.end);
        } else if label.end >= at {
            label.end = moved(label.end);
        }
    }
    for point in &mut track.envelope {
        if point.frame >= at {
            point.frame = moved(point.frame);
        }
    }
}

/// Moves every label and envelope point of a track by `delta` frames.
fn shift_all(track: &mut Track, delta: i64) {
    let moved = |frame: usize| (frame as i64 + delta).max(0) as usize;
    for label in &mut track.labels {
        label.start = moved(label.start);
        label.end = moved(label.end);
    }
    for point in &mut track.envelope {
        point.frame = moved(point.frame);
    }
}

impl Document {
    /// Makes an empty project with one empty stereo track, to record into.
    #[must_use]
    pub fn empty(sample_rate: u32) -> Self {
        let mut document = Self {
            sample_rate: sample_rate.max(1),
            tracks: Vec::new(),
            undo: Vec::new(),
            redo: Vec::new(),
            clipboard: Vec::new(),
            next_id: 1,
            dirty: false,
            revision: 0,
            noise_profile: None,
            live_before: None,
        };
        let track = document.make_track("Audio 1".to_owned(), vec![Signal::default(); 2]);
        document.tracks.push(track);
        document
    }

    /// The version of the tracks; every edit, undo, and redo changes it.
    #[must_use]
    pub const fn revision(&self) -> u64 {
        self.revision
    }

    /// The noise profile that was learned, for chains.
    #[must_use]
    pub const fn noise_profile(&self) -> Option<&NoiseProfile> {
        self.noise_profile.as_ref()
    }

    /// Reports whether a noise profile was learned.
    #[must_use]
    pub const fn has_noise_profile(&self) -> bool {
        self.noise_profile.is_some()
    }

    /// Finds the track of an id, or fails.
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist.
    pub fn track_or_err(&self, id: TrackId) -> Result<&Track> {
        self.track(id).context("The track no longer exists")
    }
}

#[cfg(test)]
mod testing {
    use crate::audio_edit::{Decoded, Document, Track};

    pub(super) fn document(channels: Vec<Vec<f32>>) -> Document {
        Document::new(
            "Test",
            Decoded {
                sample_rate: 48_000,
                channels,
            },
        )
        .unwrap()
    }

    pub(super) fn samples(track: &Track, channel: usize) -> Vec<f32> {
        track.channels[channel].read(0..track.channels[channel].len())
    }
}

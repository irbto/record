//! In-memory multitrack audio documents for the audio editor.
//!
//! A [`Document`] holds tracks that share one sample rate. Each [`Track`]
//! holds one or two channels, and each channel is a [`Signal`]: a list of
//! segments that point into immutable, shared sample buffers. Cut, paste,
//! and delete only rearrange segments. A sample-changing edit such as a gain
//! or a fade writes one new buffer for the edited range only. An undo step
//! is therefore a cheap copy of the segment lists, and ten minutes of stereo
//! audio with a hundred undo steps costs little more than the audio itself
//! plus the ranges that were actually changed.
//!
//! Every buffer builds a min/max pyramid the first time it is drawn. A
//! waveform of any zoom range then reads at most a few hundred values per
//! column, whatever the length of the file.
//!
//! Stem separation plugs in through [`StemSeparator`]: a separator receives
//! the channels of one track and returns any number of named stems, and
//! [`Document::separate`] adds them as new tracks under the source track in
//! one undo step.

pub mod analyze;
pub mod chain;
mod document;
pub mod dsp;
mod edits;
pub mod effects;
pub mod engine;
pub mod generate;
pub mod live;
mod mix;
#[cfg(windows)]
pub mod output;
pub mod params;
mod project;
mod signal;
pub mod stretch;
#[cfg(windows)]
mod windows;

pub use document::{
    Decoded, Document, MidSideSeparator, Stem, StemSeparator, StereoSplit, Track, TrackChange,
};
use edits::adapt_channels;
pub use mix::{
    FadeCurve, LinearResampler, Mix, apply_fade, apply_gain, balance, db_to_gain, mid_side,
    normalize_gain, temporary_path, to_pcm16, wav_header,
};
#[cfg(not(windows))]
pub use mix::{decode_file, write_mp3};
pub use project::{
    Align, AnalysisJob, Change, EffectJob, EnvelopePoint, GenerateJob, Label, NewTrack, Outcome,
    TrackKind, conform, envelope_gains,
};
pub use signal::Signal;
#[cfg(windows)]
pub use windows::{decode_file, write_mp3};

/// Identifies one track for as long as its document is open.
pub type TrackId = u64;

/// Frames that a mixdown renders at a time.
pub const RENDER_CHUNK_FRAMES: usize = 65_536;

#[cfg(test)]
mod testing {
    use super::{Decoded, Document};

    pub(super) fn ramp(len: usize) -> Vec<f32> {
        (0..len).map(|index| index as f32 / len as f32).collect()
    }

    pub(super) fn stereo(left: Vec<f32>, right: Vec<f32>) -> Document {
        Document::new(
            "Test",
            Decoded {
                sample_rate: 48_000,
                channels: vec![left, right],
            },
        )
        .unwrap()
    }

    pub(super) fn mono(samples: Vec<f32>) -> Document {
        Document::new(
            "Test",
            Decoded {
                sample_rate: 48_000,
                channels: vec![samples],
            },
        )
        .unwrap()
    }

    pub(super) fn samples(document: &Document, track: usize, channel: usize) -> Vec<f32> {
        let signal = &document.tracks()[track].channels[channel];
        signal.read(0..signal.len())
    }

    pub(super) fn close(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-5
    }
}

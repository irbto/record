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

use std::{
    f32::consts::FRAC_PI_2,
    fs::File,
    io::{BufWriter, Write},
    ops::Range,
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

use anyhow::{Context, Result, bail};

pub mod analyze;
pub mod chain;
pub mod dsp;
pub mod effects;
pub mod engine;
pub mod generate;
pub mod live;
pub mod params;
mod project;
pub mod stretch;
#[cfg(windows)]
pub mod output;
#[cfg(windows)]
mod windows;
pub use project::{
    Align, AnalysisJob, Change, EffectJob, EnvelopePoint, GenerateJob, Label, NewTrack, Outcome,
    TrackKind, conform, envelope_gains,
};
#[cfg(windows)]
pub use windows::{decode_file, write_mp3};

/// Identifies one track for as long as its document is open.
pub type TrackId = u64;

/// Values that one entry of the first pyramid level summarizes. Each higher
/// level groups this many entries of the level below.
const FAN: usize = 64;
/// Largest number of undo steps that a document keeps.
const HISTORY_LIMIT: usize = 100;
/// Frames that a mixdown renders at a time.
pub const RENDER_CHUNK_FRAMES: usize = 65_536;

// ---------------------------------------------------------------- buffers

/// Immutable samples with a lazily built min/max pyramid.
#[derive(Debug)]
struct Buffer {
    samples: Vec<f32>,
    pyramid: OnceLock<Vec<Vec<[f32; 2]>>>,
}

impl Buffer {
    fn new(samples: Vec<f32>) -> Arc<Self> {
        Arc::new(Self {
            samples,
            pyramid: OnceLock::new(),
        })
    }

    /// Returns the summary levels. Level `k` (from 0) groups `FAN^(k+1)` samples.
    fn pyramid(&self) -> &[Vec<[f32; 2]>] {
        self.pyramid.get_or_init(|| build_pyramid(&self.samples))
    }

    /// Folds the extent of `range` into `extent`.
    fn extent(&self, range: Range<usize>, extent: &mut [f32; 2]) {
        self.query(0, range.start, range.end, extent);
    }

    /// Folds entries `a..b` of one level (0 = raw samples) into `extent`,
    /// using the coarsest summary that covers whole blocks.
    fn query(&self, level: usize, a: usize, b: usize, extent: &mut [f32; 2]) {
        if a >= b {
            return;
        }
        let pyramid = self.pyramid();
        if level >= pyramid.len() || b - a < 2 * FAN {
            self.scan(level, a, b, extent);
            return;
        }
        let low = a.div_ceil(FAN);
        let high = b / FAN;
        if low >= high {
            self.scan(level, a, b, extent);
            return;
        }
        self.scan(level, a, low * FAN, extent);
        self.query(level + 1, low, high, extent);
        self.scan(level, high * FAN, b, extent);
    }

    /// Folds entries `a..b` of one level into `extent` one by one.
    fn scan(&self, level: usize, a: usize, b: usize, extent: &mut [f32; 2]) {
        if a >= b {
            return;
        }
        if level == 0 {
            for &sample in &self.samples[a..b] {
                extent[0] = extent[0].min(sample);
                extent[1] = extent[1].max(sample);
            }
        } else {
            for entry in &self.pyramid()[level - 1][a..b] {
                extent[0] = extent[0].min(entry[0]);
                extent[1] = extent[1].max(entry[1]);
            }
        }
    }
}

/// An extent that holds nothing yet.
const EMPTY_EXTENT: [f32; 2] = [f32::INFINITY, f32::NEG_INFINITY];

/// Returns `[0, 0]` for an extent that saw no sample.
fn settled(extent: [f32; 2]) -> [f32; 2] {
    if extent[0] > extent[1] {
        [0.0, 0.0]
    } else {
        extent
    }
}

/// Builds the min/max pyramid of a sample buffer.
fn build_pyramid(samples: &[f32]) -> Vec<Vec<[f32; 2]>> {
    let mut levels = Vec::new();
    if samples.len() < 2 * FAN {
        return levels;
    }
    let mut current: Vec<[f32; 2]> = samples
        .chunks(FAN)
        .map(|chunk| {
            chunk.iter().fold(EMPTY_EXTENT, |extent, &sample| {
                [extent[0].min(sample), extent[1].max(sample)]
            })
        })
        .collect();
    loop {
        let next = (current.len() >= 2 * FAN).then(|| {
            current
                .chunks(FAN)
                .map(|chunk| {
                    chunk.iter().fold(EMPTY_EXTENT, |extent, entry| {
                        [extent[0].min(entry[0]), extent[1].max(entry[1])]
                    })
                })
                .collect::<Vec<_>>()
        });
        levels.push(current);
        match next {
            Some(next) => current = next,
            None => break,
        }
    }
    levels
}

// ---------------------------------------------------------------- signals

/// One part of a signal: a range of a shared buffer, or silence.
#[derive(Clone, Debug)]
struct Segment {
    /// The samples, or `None` for silence.
    source: Option<Arc<Buffer>>,
    /// First sample of the range in the buffer.
    start: usize,
    /// Length of the range.
    len: usize,
}

impl Segment {
    /// Returns the part `range` of this segment, in segment coordinates.
    fn part(&self, range: Range<usize>) -> Self {
        Self {
            source: self.source.clone(),
            start: self.start + range.start,
            len: range.end - range.start,
        }
    }
}

/// One channel of audio as a list of shared segments.
///
/// Cloning a signal copies only the segment list.
#[derive(Clone, Debug, Default)]
pub struct Signal {
    segments: Vec<Segment>,
    len: usize,
}

impl Signal {
    /// Wraps decoded samples.
    #[must_use]
    pub fn from_samples(samples: Vec<f32>) -> Self {
        let mut signal = Self::default();
        if !samples.is_empty() {
            signal.push(Segment {
                start: 0,
                len: samples.len(),
                source: Some(Buffer::new(samples)),
            });
        }
        signal
    }

    /// Returns `len` samples of silence. Silence takes no memory.
    #[must_use]
    pub fn silence(len: usize) -> Self {
        let mut signal = Self::default();
        signal.push(Segment {
            source: None,
            start: 0,
            len,
        });
        signal
    }

    /// Returns the number of samples.
    #[must_use]
    pub const fn len(&self) -> usize {
        self.len
    }

    /// Reports whether the signal holds no samples.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Appends one segment, merging neighbouring silence.
    fn push(&mut self, segment: Segment) {
        if segment.len == 0 {
            return;
        }
        self.len += segment.len;
        if let Some(last) = self.segments.last_mut()
            && last.source.is_none()
            && segment.source.is_none()
        {
            last.len += segment.len;
            return;
        }
        self.segments.push(segment);
    }

    /// Appends another signal.
    pub fn append(&mut self, other: &Self) {
        for segment in &other.segments {
            self.push(segment.clone());
        }
    }

    /// Visits each segment part inside `range` with its signal offset.
    fn visit(&self, range: Range<usize>, mut visit: impl FnMut(usize, &Segment)) {
        let range = range.start.min(self.len)..range.end.min(self.len);
        if range.is_empty() {
            return;
        }
        let mut offset = 0;
        for segment in &self.segments {
            let end = offset + segment.len;
            if end > range.start && offset < range.end {
                let from = range.start.max(offset) - offset;
                let to = range.end.min(end) - offset;
                visit(offset + from, &segment.part(from..to));
            }
            if end >= range.end {
                break;
            }
            offset = end;
        }
    }

    /// Returns the samples of `range` as a new signal that shares the buffers.
    /// The range is clipped to the signal.
    #[must_use]
    pub fn slice(&self, range: Range<usize>) -> Self {
        let mut slice = Self::default();
        self.visit(range, |_, part| slice.push(part.clone()));
        slice
    }

    /// Copies the samples of `range` into a vector. Samples past the end of
    /// the signal read as silence.
    #[must_use]
    pub fn read(&self, range: Range<usize>) -> Vec<f32> {
        let mut samples = vec![0.0; range.end.saturating_sub(range.start)];
        self.read_into(range.start, &mut samples);
        samples
    }

    /// Fills `out` with the samples from `start`. Past the end it writes silence.
    pub fn read_into(&self, start: usize, out: &mut [f32]) {
        out.fill(0.0);
        self.visit(start..start + out.len(), |at, part| {
            if let Some(buffer) = &part.source {
                out[at - start..at - start + part.len]
                    .copy_from_slice(&buffer.samples[part.start..part.start + part.len]);
            }
        });
    }

    /// Replaces `range` with `insert`. A range that starts past the end
    /// first pads the signal with silence.
    pub fn splice(&mut self, range: Range<usize>, insert: &Self) {
        let start = range.start;
        let end = range.end.max(start);
        let mut next = self.slice(0..start);
        if start > self.len {
            next.push(Segment {
                source: None,
                start: 0,
                len: start - self.len,
            });
        }
        next.append(insert);
        next.append(&self.slice(end..self.len));
        *self = next;
    }

    /// Returns the lowest and the highest sample of `range`, or `[0, 0]`.
    #[must_use]
    pub fn extent(&self, range: Range<usize>) -> [f32; 2] {
        let mut extent = EMPTY_EXTENT;
        self.visit(range, |_, part| match &part.source {
            Some(buffer) => buffer.extent(part.start..part.start + part.len, &mut extent),
            None => {
                extent[0] = extent[0].min(0.0);
                extent[1] = extent[1].max(0.0);
            }
        });
        settled(extent)
    }

    /// Returns the min/max of `bins` equal columns between two sample
    /// positions. Columns past the end of the signal are `[0, 0]`.
    #[must_use]
    pub fn peaks(&self, start: f64, end: f64, bins: usize) -> Vec<[f32; 2]> {
        let mut peaks = vec![[0.0, 0.0]; bins];
        if bins == 0 || !start.is_finite() || !end.is_finite() || end <= start {
            return peaks;
        }
        let width = (end - start) / bins as f64;
        // Offsets of the segments, so that each column finds its first
        // segment by bisection.
        let mut offsets = Vec::with_capacity(self.segments.len());
        let mut offset = 0;
        for segment in &self.segments {
            offsets.push(offset);
            offset += segment.len;
        }
        for (index, peak) in peaks.iter_mut().enumerate() {
            let from = (start + index as f64 * width).floor().max(0.0) as usize;
            let to = ((start + (index + 1) as f64 * width).floor().max(0.0) as usize).max(from + 1);
            let to = to.min(self.len);
            if from >= to {
                continue;
            }
            let mut extent = EMPTY_EXTENT;
            let first = offsets.partition_point(|&offset| offset <= from) - 1;
            for (segment, &offset) in self.segments[first..].iter().zip(&offsets[first..]) {
                if offset >= to {
                    break;
                }
                let a = from.max(offset) - offset;
                let b = to.min(offset + segment.len) - offset;
                match &segment.source {
                    Some(buffer) => {
                        buffer.extent(segment.start + a..segment.start + b, &mut extent);
                    }
                    None => {
                        extent[0] = extent[0].min(0.0);
                        extent[1] = extent[1].max(0.0);
                    }
                }
            }
            *peak = settled(extent);
        }
        peaks
    }

    /// Returns the number of segments. A test can watch fragmentation with it.
    #[must_use]
    pub const fn segment_count(&self) -> usize {
        self.segments.len()
    }
}

// ---------------------------------------------------------------- pure DSP

/// The shape of a fade.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FadeCurve {
    /// The level changes in a straight line.
    Linear,
    /// The level follows a quarter sine, so the power stays even in a crossfade.
    EqualPower,
}

/// Converts decibels to a linear factor.
#[must_use]
pub fn db_to_gain(db: f32) -> f32 {
    10_f32.powf(db / 20.0)
}

/// Multiplies every sample by the gain of `db` decibels.
pub fn apply_gain(samples: &mut [f32], db: f32) {
    let gain = db_to_gain(db);
    for sample in samples {
        *sample *= gain;
    }
}

/// Fades the samples in (from silence) or out (to silence).
pub fn apply_fade(samples: &mut [f32], curve: FadeCurve, fade_in: bool) {
    let count = samples.len();
    if count == 0 {
        return;
    }
    for (index, sample) in samples.iter_mut().enumerate() {
        let step = if fade_in { index } else { count - 1 - index };
        let t = step as f32 / count as f32;
        let gain = match curve {
            FadeCurve::Linear => t,
            FadeCurve::EqualPower => (t * FRAC_PI_2).sin(),
        };
        *sample *= gain;
    }
}

/// Returns the factor that takes a peak to `target_db` dBFS, or `None` for
/// silence.
#[must_use]
pub fn normalize_gain(peak: f32, target_db: f32) -> Option<f32> {
    (peak > 0.0 && peak.is_finite()).then(|| db_to_gain(target_db) / peak)
}

/// Splits left and right into mid (`(L+R)/2`, the centre) and side
/// (`(L-R)/2`, the width). `L = M + S` and `R = M - S` rebuild them.
#[must_use]
pub fn mid_side(left: &[f32], right: &[f32]) -> (Vec<f32>, Vec<f32>) {
    let count = left.len().max(right.len());
    let at = |channel: &[f32], index: usize| channel.get(index).copied().unwrap_or(0.0);
    (0..count)
        .map(|index| {
            let (l, r) = (at(left, index), at(right, index));
            (0.5 * (l + r), 0.5 * (l - r))
        })
        .unzip()
}

/// Returns the left and right factors of a balance control from -1 to 1.
#[must_use]
pub fn balance(pan: f32) -> [f32; 2] {
    let pan = pan.clamp(-1.0, 1.0);
    [(1.0 - pan).min(1.0), (1.0 + pan).min(1.0)]
}

/// Converts one sample to 16-bit PCM.
#[must_use]
pub fn to_pcm16(sample: f32) -> i16 {
    (sample.clamp(-1.0, 1.0) * 32_767.0).round() as i16
}

/// A streaming linear resampler for interleaved stereo.
#[derive(Debug)]
pub struct LinearResampler {
    /// Source frames per output frame.
    step: f64,
    /// Position of the next output frame, counted from the carried frame.
    position: f64,
    /// The last frame of the previous block.
    carry: Option<[f32; 2]>,
}

impl LinearResampler {
    /// Prepares a conversion between two rates.
    #[must_use]
    pub fn new(from_rate: u32, to_rate: u32) -> Self {
        Self {
            step: f64::from(from_rate.max(1)) / f64::from(to_rate.max(1)),
            position: 0.0,
            carry: None,
        }
    }

    /// Converts one block of interleaved stereo frames.
    pub fn process(&mut self, input: &[f32]) -> Vec<f32> {
        let mut frames: Vec<[f32; 2]> = Vec::with_capacity(input.len() / 2 + 1);
        frames.extend(self.carry);
        frames.extend(input.as_chunks::<2>().0.iter().copied());
        let mut output = Vec::new();
        if frames.is_empty() {
            return output;
        }
        while self.position + 1.0 < frames.len() as f64 {
            let index = self.position.floor() as usize;
            let fraction = (self.position - index as f64) as f32;
            let (a, b) = (frames[index], frames[index + 1]);
            output.push(a[0] + (b[0] - a[0]) * fraction);
            output.push(a[1] + (b[1] - a[1]) * fraction);
            self.position += self.step;
        }
        self.position -= (frames.len() - 1) as f64;
        self.carry = frames.last().copied();
        output
    }
}

// ---------------------------------------------------------------- tracks

/// One track: one or two channels and how they mix.
#[derive(Clone, Debug)]
pub struct Track {
    /// Stable identity while the document is open.
    pub id: TrackId,
    /// Name shown in the track header.
    pub name: String,
    /// One channel (mono) or two (left, right).
    pub channels: Vec<Signal>,
    /// Leaves the track out of the mix.
    pub mute: bool,
    /// Leaves every track without solo out of the mix.
    pub solo: bool,
    /// Level in decibels.
    pub gain_db: f32,
    /// Balance from -1 (left) to 1 (right).
    pub pan: f32,
    /// Audio, or labels only (then without channels).
    pub kind: TrackKind,
    /// Text labels, sorted by start.
    pub labels: Vec<Label>,
    /// The volume envelope, sorted by frame; empty is a flat 1.
    pub envelope: Vec<EnvelopePoint>,
    /// The live effect chain, in order, applied as the track plays and saves.
    pub effects: Vec<chain::TrackEffect>,
}

impl Track {
    /// Returns the length of the longest channel.
    #[must_use]
    pub fn frames(&self) -> usize {
        self.channels.iter().map(Signal::len).max().unwrap_or(0)
    }

    /// Returns the factors of this track on the left and right output, or
    /// `None` when it is silent in the mix.
    #[must_use]
    pub fn mix_factors(&self, any_solo: bool) -> Option<[f32; 2]> {
        if self.mute || (any_solo && !self.solo) {
            return None;
        }
        let gain = db_to_gain(self.gain_db);
        let [left, right] = balance(self.pan);
        Some([left * gain, right * gain])
    }
}

/// Changes to the mix settings of one track. `None` keeps a setting.
#[derive(Clone, Debug, Default)]
pub struct TrackChange {
    /// New name.
    pub name: Option<String>,
    /// New mute state.
    pub mute: Option<bool>,
    /// New solo state.
    pub solo: Option<bool>,
    /// New level in decibels.
    pub gain_db: Option<f32>,
    /// New balance.
    pub pan: Option<f32>,
}

/// How a stereo track splits into two mono tracks.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StereoSplit {
    /// Left and right become tracks panned hard left and right. The mix stays the same.
    LeftRight,
    /// Mid (centre, often vocals) and side (width, often ambience). The
    /// source track stays, muted.
    MidSide,
}

// ---------------------------------------------------------------- stems

/// One stem that a separator made.
#[derive(Clone, Debug)]
pub struct Stem {
    /// Name of the new track, such as "Vocals".
    pub name: String,
    /// One channel (mono) or two (stereo), each as long as the source.
    pub channels: Vec<Vec<f32>>,
}

/// Splits the audio of one track into named stems.
///
/// An implementation may run a neural network (for example a source
/// separation model through the OpenVINO runtime) or plain arithmetic, as
/// [`MidSideSeparator`] does. [`Document::separate`] feeds it whole tracks
/// and turns its stems into tracks.
pub trait StemSeparator {
    /// Name of the separation for the undo history, such as "Mid/side".
    fn name(&self) -> &str;

    /// Separates the channels of one track.
    ///
    /// `channels` holds one or two equally long channels at `sample_rate`.
    /// The separator checks `cancelled` now and then and gives up when it is
    /// set, and reports its progress from 0 to 1.
    ///
    /// # Errors
    ///
    /// Fails when the model cannot run or the separation was cancelled.
    fn separate(
        &self,
        sample_rate: u32,
        channels: &[Vec<f32>],
        cancelled: &AtomicBool,
        progress: &mut dyn FnMut(f32),
    ) -> Result<Vec<Stem>>;
}

/// Separates a stereo track into its mid and side signals.
#[derive(Clone, Copy, Debug, Default)]
pub struct MidSideSeparator;

impl StemSeparator for MidSideSeparator {
    fn name(&self) -> &'static str {
        "Mid/side"
    }

    fn separate(
        &self,
        _sample_rate: u32,
        channels: &[Vec<f32>],
        _cancelled: &AtomicBool,
        progress: &mut dyn FnMut(f32),
    ) -> Result<Vec<Stem>> {
        let [left, right] = channels else {
            bail!("mid/side needs a stereo track");
        };
        let (mid, side) = mid_side(left, right);
        progress(1.0);
        Ok(vec![
            Stem {
                name: "Mid".to_owned(),
                channels: vec![mid],
            },
            Stem {
                name: "Side".to_owned(),
                channels: vec![side],
            },
        ])
    }
}

// ---------------------------------------------------------------- documents

/// The tracks before one edit, for undo and redo.
#[derive(Clone, Debug)]
struct Step {
    label: String,
    tracks: Vec<Track>,
}

/// Decoded audio: the sample rate and one vector per channel.
#[derive(Clone, Debug, Default)]
pub struct Decoded {
    /// Frames per second.
    pub sample_rate: u32,
    /// One or two channels of equal length.
    pub channels: Vec<Vec<f32>>,
}

/// A multitrack document with undo, redo, and a clipboard.
#[derive(Debug)]
pub struct Document {
    sample_rate: u32,
    tracks: Vec<Track>,
    undo: Vec<Step>,
    redo: Vec<Step>,
    clipboard: Vec<Vec<Signal>>,
    next_id: TrackId,
    dirty: bool,
    /// Changes with every edit, undo, and redo, so that a job that ran
    /// without the document can tell whether its input is still current.
    revision: u64,
    /// The noise that "Learn Noise Profile" learned. Not part of undo.
    noise_profile: Option<effects::NoiseProfile>,
    /// The chain of a track before live changes, for the undo step that
    /// ends them.
    live_before: Option<(TrackId, Vec<chain::TrackEffect>)>,
}

/// The tracks of a document at one moment, for a mixdown on another thread.
#[derive(Clone, Debug)]
pub struct Mix {
    /// Frames per second.
    pub sample_rate: u32,
    /// Every track with its mix settings.
    pub tracks: Vec<Track>,
    /// The learned noise profile, for noise reduction in chains.
    pub noise: Option<effects::NoiseProfile>,
}

impl Document {
    /// Makes a document with one track of the decoded channels.
    ///
    /// # Errors
    ///
    /// Fails without channels or with a sample rate of zero.
    pub fn new(name: &str, decoded: Decoded) -> Result<Self> {
        if decoded.sample_rate == 0 {
            bail!("the audio has no sample rate");
        }
        if decoded.channels.is_empty() || decoded.channels.len() > 2 {
            bail!("the audio has {} channels", decoded.channels.len());
        }
        let mut document = Self {
            sample_rate: decoded.sample_rate,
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
        let channels = decoded
            .channels
            .into_iter()
            .map(Signal::from_samples)
            .collect();
        let track = document.make_track(name.to_owned(), channels);
        document.tracks.push(track);
        Ok(document)
    }

    /// Returns the shared sample rate.
    #[must_use]
    pub const fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Returns the tracks from top to bottom.
    #[must_use]
    pub fn tracks(&self) -> &[Track] {
        &self.tracks
    }

    /// Finds one track.
    #[must_use]
    pub fn track(&self, id: TrackId) -> Option<&Track> {
        self.tracks.iter().find(|track| track.id == id)
    }

    /// Returns the length of the longest track.
    #[must_use]
    pub fn frames(&self) -> usize {
        self.tracks.iter().map(Track::frames).max().unwrap_or(0)
    }

    /// Reports whether an edit happened since the last save.
    #[must_use]
    pub const fn dirty(&self) -> bool {
        self.dirty
    }

    /// Forgets that there are unsaved edits.
    pub const fn mark_saved(&mut self) {
        self.dirty = false;
    }

    /// Returns the name of the edit that undo would take back.
    #[must_use]
    pub fn undo_label(&self) -> Option<&str> {
        self.undo.last().map(|step| step.label.as_str())
    }

    /// Returns the name of the edit that redo would make again.
    #[must_use]
    pub fn redo_label(&self) -> Option<&str> {
        self.redo.last().map(|step| step.label.as_str())
    }

    /// Returns the length of the clipboard in frames, or 0 when it is empty.
    #[must_use]
    pub fn clipboard_frames(&self) -> usize {
        self.clipboard
            .iter()
            .flat_map(|channels| channels.iter().map(Signal::len))
            .max()
            .unwrap_or(0)
    }

    /// Returns the tracks as they are now, for a mixdown.
    #[must_use]
    pub fn mix(&self) -> Mix {
        Mix {
            sample_rate: self.sample_rate,
            tracks: self.tracks.clone(),
            noise: self.noise_profile.clone(),
        }
    }

    fn make_track(&mut self, name: String, channels: Vec<Signal>) -> Track {
        let id = self.next_id;
        self.next_id += 1;
        Track {
            id,
            name,
            channels,
            mute: false,
            solo: false,
            gain_db: 0.0,
            pan: 0.0,
            kind: TrackKind::Audio,
            labels: Vec::new(),
            envelope: Vec::new(),
            effects: Vec::new(),
        }
    }

    /// Records the tracks before an edit.
    fn begin(&mut self, label: &str) {
        self.revision += 1;
        self.live_before = None;
        self.undo.push(Step {
            label: label.to_owned(),
            tracks: self.tracks.clone(),
        });
        if self.undo.len() > HISTORY_LIMIT {
            self.undo.remove(0);
        }
        self.redo.clear();
        self.dirty = true;
    }

    /// Takes back the last edit. Returns false when there is none.
    pub fn undo(&mut self) -> bool {
        let Some(step) = self.undo.pop() else {
            return false;
        };
        let current = std::mem::replace(&mut self.tracks, step.tracks);
        self.revision += 1;
        self.live_before = None;
        self.redo.push(Step {
            label: step.label,
            tracks: current,
        });
        self.dirty = true;
        true
    }

    /// Makes the last undone edit again. Returns false when there is none.
    pub fn redo(&mut self) -> bool {
        let Some(step) = self.redo.pop() else {
            return false;
        };
        let current = std::mem::replace(&mut self.tracks, step.tracks);
        self.revision += 1;
        self.live_before = None;
        self.undo.push(Step {
            label: step.label,
            tracks: current,
        });
        self.dirty = true;
        true
    }

    /// Returns the positions of the tracks, in document order.
    fn targets(&self, ids: &[TrackId]) -> Result<Vec<usize>> {
        if ids.is_empty() {
            bail!("No track is selected");
        }
        let mut indices = Vec::with_capacity(ids.len());
        for (index, track) in self.tracks.iter().enumerate() {
            if ids.contains(&track.id) {
                indices.push(index);
            }
        }
        if indices.len() != ids.len() {
            bail!("A selected track no longer exists");
        }
        Ok(indices)
    }

    fn index(&self, id: TrackId) -> Result<usize> {
        self.tracks
            .iter()
            .position(|track| track.id == id)
            .context("The track no longer exists")
    }

    /// Checks that a range holds at least one frame.
    fn require(range: &Range<usize>) -> Result<()> {
        if range.is_empty() {
            bail!("Select a range first");
        }
        Ok(())
    }

    /// Changes the mix settings of one track. This is not an undo step.
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist.
    pub fn set_track(&mut self, id: TrackId, change: TrackChange) -> Result<()> {
        let index = self.index(id)?;
        let track = &mut self.tracks[index];
        if let Some(name) = change.name {
            let name = name.trim();
            if !name.is_empty() {
                track.name = name.chars().take(80).collect();
            }
        }
        if let Some(mute) = change.mute {
            track.mute = mute;
        }
        if let Some(solo) = change.solo {
            track.solo = solo;
        }
        if let Some(gain) = change.gain_db.filter(|gain| gain.is_finite()) {
            track.gain_db = gain.clamp(-60.0, 24.0);
        }
        if let Some(pan) = change.pan.filter(|pan| pan.is_finite()) {
            track.pan = pan.clamp(-1.0, 1.0);
        }
        Ok(())
    }

    /// Puts the range of the tracks on the clipboard.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty range.
    pub fn copy(&mut self, ids: &[TrackId], range: Range<usize>) -> Result<()> {
        Self::require(&range)?;
        let targets = self.targets(ids)?;
        self.clipboard = targets
            .iter()
            .map(|&index| {
                self.tracks[index]
                    .channels
                    .iter()
                    .map(|channel| {
                        // The clipboard always holds the whole range, also
                        // past the end of a shorter track.
                        let mut slice = channel.slice(range.clone());
                        let missing = range.len() - slice.len();
                        slice.append(&Signal::silence(missing));
                        slice
                    })
                    .collect()
            })
            .collect();
        Ok(())
    }

    /// Copies the range to the clipboard and removes it.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty range.
    pub fn cut(&mut self, ids: &[TrackId], range: Range<usize>) -> Result<()> {
        self.copy(ids, range.clone())?;
        self.remove(ids, range, "Cut")
    }

    /// Removes the range and closes the gap.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty range.
    pub fn delete(&mut self, ids: &[TrackId], range: Range<usize>) -> Result<()> {
        self.remove(ids, range, "Delete")
    }

    fn remove(&mut self, ids: &[TrackId], range: Range<usize>, label: &str) -> Result<()> {
        Self::require(&range)?;
        let targets = self.targets(ids)?;
        self.begin(label);
        for index in targets {
            for channel in &mut self.tracks[index].channels {
                channel.splice(range.clone(), &Signal::default());
            }
        }
        Ok(())
    }

    /// Replaces the range with silence of the same length.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty range.
    pub fn silence(&mut self, ids: &[TrackId], range: Range<usize>) -> Result<()> {
        Self::require(&range)?;
        let targets = self.targets(ids)?;
        self.begin("Silence");
        for index in targets {
            for channel in &mut self.tracks[index].channels {
                let end = range.end.min(channel.len());
                if range.start < end {
                    channel.splice(range.start..end, &Signal::silence(end - range.start));
                }
            }
        }
        Ok(())
    }

    /// Keeps only the range of the tracks, moved to the start.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty range.
    pub fn trim(&mut self, ids: &[TrackId], range: Range<usize>) -> Result<()> {
        Self::require(&range)?;
        let targets = self.targets(ids)?;
        self.begin("Trim");
        for index in targets {
            for channel in &mut self.tracks[index].channels {
                *channel = channel.slice(range.clone());
            }
        }
        Ok(())
    }

    /// Inserts the clipboard at `range.start`, in place of the range when it
    /// holds frames.
    ///
    /// The n-th selected track takes the n-th clipboard track; the last
    /// clipboard track repeats for extra selected tracks, and clipboard
    /// tracks without a selected track become new tracks.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty clipboard.
    pub fn paste(&mut self, ids: &[TrackId], range: Range<usize>) -> Result<()> {
        if self.clipboard.is_empty() {
            bail!("The clipboard is empty");
        }
        let targets = self.targets(ids)?;
        self.begin("Paste");
        let clipboard = self.clipboard.clone();
        for (order, &index) in targets.iter().enumerate() {
            let clip = &clipboard[order.min(clipboard.len() - 1)];
            let track = &mut self.tracks[index];
            let adapted = adapt_channels(clip, track.channels.len());
            for (channel, insert) in track.channels.iter_mut().zip(&adapted) {
                channel.splice(range.clone(), insert);
            }
        }
        for clip in clipboard.iter().skip(targets.len()) {
            let channels = clip
                .iter()
                .map(|channel| {
                    let mut padded = Signal::silence(range.start);
                    padded.append(channel);
                    padded
                })
                .collect();
            let track = self.make_track("Pasted".to_owned(), channels);
            self.tracks.push(track);
        }
        Ok(())
    }

    /// Copies the range of each track to a new track at the same time.
    /// Returns the new tracks.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty range.
    pub fn duplicate(&mut self, ids: &[TrackId], range: Range<usize>) -> Result<Vec<TrackId>> {
        Self::require(&range)?;
        let targets = self.targets(ids)?;
        self.begin("Duplicate");
        let mut made = Vec::new();
        for index in targets {
            let source = &self.tracks[index];
            let channels = source
                .channels
                .iter()
                .map(|channel| {
                    let mut copy = Signal::silence(range.start.min(channel.len()));
                    copy.append(&channel.slice(range.clone()));
                    copy
                })
                .collect();
            let (name, gain_db, pan) =
                (format!("{} copy", source.name), source.gain_db, source.pan);
            let mut track = self.make_track(name, channels);
            track.gain_db = gain_db;
            track.pan = pan;
            made.push(track.id);
            self.tracks.push(track);
        }
        Ok(made)
    }

    /// Runs `process` over the range of each channel of each track and
    /// writes the result back as new samples.
    fn process(
        &mut self,
        ids: &[TrackId],
        range: Range<usize>,
        label: &str,
        mut process: impl FnMut(&Track, &mut [f32]),
    ) -> Result<()> {
        Self::require(&range)?;
        let targets = self.targets(ids)?;
        self.begin(label);
        for index in targets {
            let before = self.tracks[index].clone();
            for channel in &mut self.tracks[index].channels {
                let end = range.end.min(channel.len());
                if range.start >= end {
                    continue;
                }
                let mut samples = channel.read(range.start..end);
                process(&before, &mut samples);
                channel.splice(range.start..end, &Signal::from_samples(samples));
            }
        }
        Ok(())
    }

    /// Changes the level of the range by `db` decibels.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty range.
    pub fn gain(&mut self, ids: &[TrackId], range: Range<usize>, db: f32) -> Result<()> {
        if !db.is_finite() {
            bail!("The gain is not a number");
        }
        self.process(ids, range, &format!("Gain {db:+.1} dB"), |_, samples| {
            apply_gain(samples, db);
        })
    }

    /// Scales the range of each track so that its peak reaches `target_db`.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty range.
    pub fn normalize(
        &mut self,
        ids: &[TrackId],
        range: Range<usize>,
        target_db: f32,
    ) -> Result<()> {
        let measure = range.clone();
        self.process(ids, range, "Normalize", |track, samples| {
            let peak = track
                .channels
                .iter()
                .map(|channel| {
                    let [low, high] = channel.extent(measure.clone());
                    low.abs().max(high.abs())
                })
                .fold(0.0, f32::max);
            if let Some(gain) = normalize_gain(peak, target_db) {
                for sample in samples {
                    *sample *= gain;
                }
            }
        })
    }

    /// Fades the range in or out.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty range.
    pub fn fade(
        &mut self,
        ids: &[TrackId],
        range: Range<usize>,
        curve: FadeCurve,
        fade_in: bool,
    ) -> Result<()> {
        let label = if fade_in { "Fade in" } else { "Fade out" };
        self.process(ids, range, label, |_, samples| {
            apply_fade(samples, curve, fade_in);
        })
    }

    /// Plays the range backwards.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty range.
    pub fn reverse(&mut self, ids: &[TrackId], range: Range<usize>) -> Result<()> {
        self.process(ids, range, "Reverse", |_, samples| samples.reverse())
    }

    /// Removes one track.
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist or is the last one.
    pub fn delete_track(&mut self, id: TrackId) -> Result<()> {
        let index = self.index(id)?;
        if self.tracks.len() == 1 {
            bail!("The last track cannot be deleted");
        }
        self.begin("Delete track");
        self.tracks.remove(index);
        Ok(())
    }

    /// Splits a stereo track into two mono tracks. Returns the new tracks.
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist or is not stereo.
    pub fn split_stereo(&mut self, id: TrackId, split: StereoSplit) -> Result<Vec<TrackId>> {
        let index = self.index(id)?;
        if self.tracks[index].channels.len() != 2 {
            bail!("Only a stereo track can be split");
        }
        match split {
            StereoSplit::MidSide => {
                self.separate(id, &MidSideSeparator, &AtomicBool::new(false), &mut |_| {})
            }
            StereoSplit::LeftRight => {
                self.begin("Split stereo");
                let source = self.tracks.remove(index);
                let mut made = Vec::new();
                for (offset, (channel, (suffix, pan))) in source
                    .channels
                    .iter()
                    .zip([("L", -1.0), ("R", 1.0)])
                    .enumerate()
                {
                    let mut track =
                        self.make_track(format!("{} {suffix}", source.name), vec![channel.clone()]);
                    track.pan = pan;
                    track.gain_db = source.gain_db;
                    track.mute = source.mute;
                    track.solo = source.solo;
                    made.push(track.id);
                    self.tracks.insert(index + offset, track);
                }
                Ok(made)
            }
        }
    }

    /// Separates one track into stems with `separator` and adds each stem as
    /// a new track under it, in one undo step. The source track stays and is
    /// muted, so the mix plays the stems. Returns the new tracks.
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist, the separator fails, or a stem
    /// has no channels or more than two.
    pub fn separate(
        &mut self,
        id: TrackId,
        separator: &dyn StemSeparator,
        cancelled: &AtomicBool,
        progress: &mut dyn FnMut(f32),
    ) -> Result<Vec<TrackId>> {
        let index = self.index(id)?;
        let source = &self.tracks[index];
        let frames = source.frames();
        let channels: Vec<Vec<f32>> = source
            .channels
            .iter()
            .map(|channel| channel.read(0..frames))
            .collect();
        let stems = separator.separate(self.sample_rate, &channels, cancelled, progress)?;
        if stems
            .iter()
            .any(|stem| stem.channels.is_empty() || stem.channels.len() > 2)
        {
            bail!("A stem must have one or two channels");
        }
        let base = source.name.clone();
        self.begin(&format!("Separate {}", separator.name()));
        self.tracks[index].mute = true;
        let mut made = Vec::new();
        for (offset, stem) in stems.into_iter().enumerate() {
            let channels = stem
                .channels
                .into_iter()
                .map(Signal::from_samples)
                .collect();
            let track = self.make_track(format!("{base} {}", stem.name), channels);
            made.push(track.id);
            self.tracks.insert(index + 1 + offset, track);
        }
        Ok(made)
    }
}

/// Converts clipboard channels to the channel count of a track.
fn adapt_channels(clip: &[Signal], wanted: usize) -> Vec<Signal> {
    match (clip.len(), wanted) {
        (have, wanted) if have == wanted => clip.to_vec(),
        (1, _) => vec![clip[0].clone(); wanted],
        (_, 1) => {
            let frames = clip.iter().map(Signal::len).max().unwrap_or(0);
            let mut mixed = vec![0.0; frames];
            let share = 1.0 / clip.len() as f32;
            for channel in clip {
                for (sum, sample) in mixed.iter_mut().zip(channel.read(0..frames)) {
                    *sum += sample * share;
                }
            }
            vec![Signal::from_samples(mixed)]
        }
        _ => clip.iter().cycle().take(wanted).cloned().collect(),
    }
}

impl Mix {
    /// Returns the length of the longest track.
    #[must_use]
    pub fn frames(&self) -> usize {
        self.tracks.iter().map(Track::frames).max().unwrap_or(0)
    }

    /// Renders the range as interleaved stereo, `chunk` frames at a time,
    /// and hands each block to `sink`. Samples are not clipped.
    ///
    /// Each track runs through its effect chain (on several threads at
    /// once), then its envelope, level, and balance, exactly as playback
    /// does.
    ///
    /// # Errors
    ///
    /// Passes on the first error of `sink`.
    pub fn render(
        &self,
        range: Range<usize>,
        chunk: usize,
        mut sink: impl FnMut(&[f32]) -> Result<()>,
    ) -> Result<()> {
        let chunk = chunk.max(1);
        let mut player = engine::Player::new(self, range.clone());
        player.set_parallel(true);
        let mut block = vec![0.0_f32; chunk * 2];
        while !player.finished() {
            let frames = chunk.min(player.end() - player.position());
            player.fill(&mut block[..frames * 2]);
            sink(&block[..frames * 2])?;
        }
        Ok(())
    }

    /// Writes the range as a 16-bit stereo WAV file.
    ///
    /// # Errors
    ///
    /// Fails when the file cannot be written or is larger than WAV allows.
    pub fn write_wav(&self, path: &Path, range: Range<usize>) -> Result<()> {
        let frames = range.end.saturating_sub(range.start);
        let data_bytes = u32::try_from(frames as u64 * 4)
            .ok()
            .filter(|bytes| *bytes <= u32::MAX - 36)
            .context("The audio is too long for a WAV file")?;
        let file =
            File::create(path).with_context(|| format!("could not create {}", path.display()))?;
        let mut out = BufWriter::with_capacity(1 << 20, file);
        out.write_all(&wav_header(self.sample_rate, data_bytes))?;
        let mut bytes = Vec::with_capacity(RENDER_CHUNK_FRAMES * 4);
        self.render(range, RENDER_CHUNK_FRAMES, |block| {
            bytes.clear();
            for &sample in block {
                bytes.extend_from_slice(&to_pcm16(sample).to_le_bytes());
            }
            out.write_all(&bytes)?;
            Ok(())
        })?;
        out.flush()?;
        Ok(())
    }
}

/// Counts temporary files, so that each name is new.
static TEMPORARY: AtomicU64 = AtomicU64::new(0);

/// Returns a new path in the temporary folder for a file of the editor.
#[must_use]
pub fn temporary_path(extension: &str) -> PathBuf {
    let count = TEMPORARY.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "record-audio-edit-{}-{count}.{extension}",
        std::process::id()
    ))
}

/// Returns the 44-byte header of a 16-bit stereo PCM WAV file.
#[must_use]
pub fn wav_header(sample_rate: u32, data_bytes: u32) -> [u8; 44] {
    let mut header = [0_u8; 44];
    let mut put = |at: usize, bytes: &[u8]| header[at..at + bytes.len()].copy_from_slice(bytes);
    put(0, b"RIFF");
    put(4, &(36 + data_bytes).to_le_bytes());
    put(8, b"WAVEfmt ");
    put(16, &16_u32.to_le_bytes());
    put(20, &1_u16.to_le_bytes());
    put(22, &2_u16.to_le_bytes());
    put(24, &sample_rate.to_le_bytes());
    put(28, &(sample_rate * 4).to_le_bytes());
    put(32, &4_u16.to_le_bytes());
    put(34, &16_u16.to_le_bytes());
    put(36, b"data");
    put(40, &data_bytes.to_le_bytes());
    header
}

/// Stand-in for systems without Media Foundation.
#[cfg(not(windows))]
pub fn decode_file(path: &Path) -> Result<Decoded> {
    bail!("{} cannot be decoded on this system", path.display())
}

/// Stand-in for systems without Media Foundation.
#[cfg(not(windows))]
pub fn write_mp3(_mix: &Mix, path: &Path, _bitrate: u32) -> Result<u64> {
    bail!("{} cannot be encoded on this system", path.display())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ramp(len: usize) -> Vec<f32> {
        (0..len).map(|index| index as f32 / len as f32).collect()
    }

    fn stereo(left: Vec<f32>, right: Vec<f32>) -> Document {
        Document::new(
            "Test",
            Decoded {
                sample_rate: 48_000,
                channels: vec![left, right],
            },
        )
        .unwrap()
    }

    fn mono(samples: Vec<f32>) -> Document {
        Document::new(
            "Test",
            Decoded {
                sample_rate: 48_000,
                channels: vec![samples],
            },
        )
        .unwrap()
    }

    fn samples(document: &Document, track: usize, channel: usize) -> Vec<f32> {
        let signal = &document.tracks()[track].channels[channel];
        signal.read(0..signal.len())
    }

    fn close(a: f32, b: f32) -> bool {
        (a - b).abs() < 1e-5
    }

    #[test]
    fn gain_scales_by_decibels() {
        let mut values = vec![0.5, -0.25, 0.0];
        apply_gain(&mut values, 20.0 * 2_f32.log10());
        assert!(close(values[0], 1.0) && close(values[1], -0.5) && values[2] == 0.0);
        assert!(close(db_to_gain(-6.0), 0.501_187));
    }

    #[test]
    fn fades_start_and_end_silent() {
        for curve in [FadeCurve::Linear, FadeCurve::EqualPower] {
            let mut rising = vec![1.0; 100];
            apply_fade(&mut rising, curve, true);
            assert_eq!(rising[0], 0.0);
            assert!(rising.windows(2).all(|pair| pair[0] <= pair[1]));
            assert!(rising[99] > 0.95);
            let mut falling = vec![1.0; 100];
            apply_fade(&mut falling, curve, false);
            assert_eq!(falling[99], 0.0);
            assert!(close(falling[0], rising[99]));
        }
        let mut linear = vec![1.0; 4];
        apply_fade(&mut linear, FadeCurve::Linear, true);
        assert_eq!(linear, [0.0, 0.25, 0.5, 0.75]);
        let mut power = vec![1.0; 2];
        apply_fade(&mut power, FadeCurve::EqualPower, true);
        assert!(close(power[1], std::f32::consts::FRAC_1_SQRT_2));
    }

    #[test]
    fn normalize_reaches_the_target_peak() {
        assert!(normalize_gain(0.0, -1.0).is_none());
        let mut document = stereo(vec![0.1, -0.4, 0.2], vec![0.05, 0.0, -0.1]);
        let id = document.tracks()[0].id;
        document.normalize(&[id], 0..3, -1.0).unwrap();
        let target = db_to_gain(-1.0);
        assert!(close(samples(&document, 0, 0)[1], -target));
        // Both channels take the same factor.
        assert!(close(samples(&document, 0, 1)[2], -0.1 * target / 0.4));
    }

    #[test]
    fn mid_side_rebuilds_left_and_right() {
        let (left, right) = (vec![1.0, 0.5, -0.2], vec![1.0, -0.5, 0.4]);
        let (mid, side) = mid_side(&left, &right);
        assert_eq!(mid, [1.0, 0.0, 0.1]);
        assert_eq!(side, [0.0, 0.5, -0.3]);
        for index in 0..3 {
            assert!(close(mid[index] + side[index], left[index]));
            assert!(close(mid[index] - side[index], right[index]));
        }
    }

    #[test]
    fn delete_and_paste_move_ranges() {
        let mut document = mono((0..10).map(|value| value as f32).collect());
        let id = document.tracks()[0].id;
        document.cut(&[id], 2..5).unwrap();
        assert_eq!(
            samples(&document, 0, 0),
            [0.0, 1.0, 5.0, 6.0, 7.0, 8.0, 9.0]
        );
        document.paste(&[id], 0..0).unwrap();
        assert_eq!(
            samples(&document, 0, 0),
            [2.0, 3.0, 4.0, 0.0, 1.0, 5.0, 6.0, 7.0, 8.0, 9.0]
        );
        // Paste over a selection replaces it.
        document.paste(&[id], 8..10).unwrap();
        assert_eq!(document.tracks()[0].frames(), 11);
        assert_eq!(samples(&document, 0, 0)[8..], [2.0, 3.0, 4.0]);
        // Paste past the end pads with silence.
        document.paste(&[id], 13..13).unwrap();
        assert_eq!(samples(&document, 0, 0)[11..], [0.0, 0.0, 2.0, 3.0, 4.0]);
        document.delete(&[id], 0..11).unwrap();
        assert_eq!(samples(&document, 0, 0), [0.0, 0.0, 2.0, 3.0, 4.0]);
    }

    #[test]
    fn silence_trim_and_reverse_keep_their_ranges() {
        let mut document = mono((0..6).map(|value| value as f32).collect());
        let id = document.tracks()[0].id;
        document.silence(&[id], 1..3).unwrap();
        assert_eq!(samples(&document, 0, 0), [0.0, 0.0, 0.0, 3.0, 4.0, 5.0]);
        document.reverse(&[id], 3..6).unwrap();
        assert_eq!(samples(&document, 0, 0), [0.0, 0.0, 0.0, 5.0, 4.0, 3.0]);
        document.trim(&[id], 2..5).unwrap();
        assert_eq!(samples(&document, 0, 0), [0.0, 5.0, 4.0]);
        assert!(document.undo() && document.undo() && document.undo());
        assert_eq!(samples(&document, 0, 0), [0.0, 1.0, 2.0, 3.0, 4.0, 5.0]);
        assert!(!document.undo());
        assert!(document.redo());
        assert_eq!(document.redo_label(), Some("Reverse"));
    }

    #[test]
    fn edits_only_copy_the_changed_range() {
        let mut document = mono(ramp(100_000));
        let id = document.tracks()[0].id;
        document.gain(&[id], 40_000..40_010, -6.0).unwrap();
        let signal = &document.tracks()[0].channels[0];
        assert_eq!(signal.segment_count(), 3);
        assert_eq!(signal.len(), 100_000);
        assert!(close(
            signal.read(40_000..40_001)[0],
            0.4 * db_to_gain(-6.0)
        ));
        assert!(close(signal.read(50_000..50_001)[0], 0.5));
    }

    #[test]
    fn paste_adapts_channels_and_makes_extra_tracks() {
        let mut document = stereo(vec![1.0; 4], vec![-1.0; 4]);
        let stereo_id = document.tracks()[0].id;
        document.copy(&[stereo_id], 0..2).unwrap();
        let made = document
            .split_stereo(stereo_id, StereoSplit::LeftRight)
            .unwrap();
        assert_eq!(document.tracks().len(), 2);
        assert_eq!(document.tracks()[0].pan, -1.0);
        // A stereo clip into one mono track mixes down to the mean.
        document.paste(&made[..1], 0..0).unwrap();
        assert_eq!(samples(&document, 0, 0)[..3], [0.0, 0.0, 1.0]);
        let mono_doc_ids: Vec<_> = document.tracks().iter().map(|track| track.id).collect();
        document.copy(&mono_doc_ids, 0..1).unwrap();
        document.paste(&mono_doc_ids[..1], 0..0).unwrap();
        assert_eq!(document.tracks().len(), 3);
        assert_eq!(document.tracks()[2].name, "Pasted");
    }

    #[test]
    fn duplicate_keeps_the_position() {
        let mut document = mono((0..5).map(|value| value as f32).collect());
        let id = document.tracks()[0].id;
        let made = document.duplicate(&[id], 2..4).unwrap();
        let copy = document.track(made[0]).unwrap();
        assert_eq!(
            copy.channels[0].read(0..copy.frames()),
            [0.0, 0.0, 2.0, 3.0]
        );
    }

    #[test]
    fn mid_side_split_adds_muted_source_and_stems() {
        let mut document = stereo(vec![1.0, 0.0], vec![0.0, 1.0]);
        let id = document.tracks()[0].id;
        let made = document.split_stereo(id, StereoSplit::MidSide).unwrap();
        assert_eq!(made.len(), 2);
        assert!(document.tracks()[0].mute);
        assert_eq!(document.tracks()[1].name, "Test Mid");
        assert_eq!(samples(&document, 2, 0), [0.5, -0.5]);
        assert_eq!(document.undo_label(), Some("Separate Mid/side"));
        document.undo();
        assert_eq!(document.tracks().len(), 1);
        assert!(!document.tracks()[0].mute);
    }

    #[test]
    fn peaks_match_a_direct_scan_at_every_zoom() {
        let values: Vec<f32> = (0..300_000)
            .map(|index| ((index as f32) * 0.001).sin() * ((index % 977) as f32 / 977.0))
            .collect();
        let mut signal = Signal::from_samples(values.clone());
        let mut direct = values.clone();
        // Splice a gap of silence in to cross segment edges.
        signal.splice(100_000..100_500, &Signal::silence(500));
        direct[100_000..100_500].fill(0.0);
        for (start, end, bins) in [
            (0.0, 300_000.0, 640),
            (12_345.5, 13_000.25, 300),
            (99_000.0, 101_000.0, 7),
            (250_000.0, 400_000.0, 100),
        ] {
            let peaks = signal.peaks(start, end, bins);
            let width = (end - start) / bins as f64;
            for (index, peak) in peaks.iter().enumerate() {
                let from = (start + index as f64 * width).floor() as usize;
                let to = ((start + (index + 1) as f64 * width).floor() as usize)
                    .max(from + 1)
                    .min(direct.len());
                let expected = if from >= to {
                    [0.0, 0.0]
                } else {
                    direct[from..to]
                        .iter()
                        .fold(EMPTY_EXTENT, |extent, &sample| {
                            [extent[0].min(sample), extent[1].max(sample)]
                        })
                };
                assert_eq!(*peak, expected, "bin {index} of {start}..{end}");
            }
        }
    }

    #[test]
    fn mixdown_applies_mute_solo_gain_and_pan() {
        let mut document = mono(vec![0.5; 4]);
        let first = document.tracks()[0].id;
        let second = document.duplicate(&[first], 0..4).unwrap()[0];
        document
            .set_track(
                first,
                TrackChange {
                    pan: Some(-1.0),
                    ..TrackChange::default()
                },
            )
            .unwrap();
        let render = |document: &Document| {
            let mut out = Vec::new();
            document
                .mix()
                .render(0..2, 1, |block| {
                    out.extend_from_slice(block);
                    Ok(())
                })
                .unwrap();
            out
        };
        assert_eq!(render(&document), [1.0, 0.5, 1.0, 0.5]);
        document
            .set_track(
                second,
                TrackChange {
                    solo: Some(true),
                    gain_db: Some(-120.0),
                    ..TrackChange::default()
                },
            )
            .unwrap();
        // The gain is clamped to -60 dB.
        assert!(render(&document)[0] < 0.001 && render(&document)[0] > 0.0);
        document
            .set_track(
                second,
                TrackChange {
                    mute: Some(true),
                    ..TrackChange::default()
                },
            )
            .unwrap();
        assert_eq!(render(&document), [0.0; 4]);
    }

    #[test]
    fn resampler_keeps_the_length_and_shape() {
        let mut same = LinearResampler::new(48_000, 48_000);
        let input: Vec<f32> = (0..20).map(|value| value as f32).collect();
        let mut out = same.process(&input[..10]);
        out.extend(same.process(&input[10..]));
        assert_eq!(out[..18], input[..18]);
        let mut half = LinearResampler::new(96_000, 48_000);
        let frames: Vec<f32> = (0..2_000).flat_map(|value| [value as f32, 0.0]).collect();
        let mut output = Vec::new();
        for block in frames.chunks(300) {
            output.extend(half.process(block));
        }
        assert!((output.len() / 2).abs_diff(1_000) <= 1);
        assert!(close(output[2 * 10], 20.0));
    }

    #[test]
    fn wav_header_describes_the_data() {
        let header = wav_header(44_100, 400);
        assert_eq!(&header[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(header[4..8].try_into().unwrap()), 436);
        assert_eq!(
            u32::from_le_bytes(header[24..28].try_into().unwrap()),
            44_100
        );
        assert_eq!(u32::from_le_bytes(header[40..44].try_into().unwrap()), 400);
        assert_eq!(to_pcm16(2.0), 32_767);
        assert_eq!(to_pcm16(-1.0), -32_767);
    }

    #[test]
    fn a_written_wav_holds_the_mixdown() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("mix.wav");
        let document = stereo(vec![0.5; 10], vec![-0.5; 10]);
        document.mix().write_wav(&path, 2..6).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert_eq!(bytes.len(), 44 + 16);
        assert_eq!(i16::from_le_bytes([bytes[44], bytes[45]]), 16_384);
        assert_eq!(i16::from_le_bytes([bytes[46], bytes[47]]), -16_384);
    }
}

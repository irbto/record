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

use anyhow::{Context as _, Result, bail};

use super::{
    Decoded, Document, Mix, Signal, Track, TrackId, adapt_channels,
    analyze::{self, Analysis},
    chain::{Ease, TrackEffect},
    effects::{self, Context, NoiseProfile, Output, effect_name},
    generate::{generate, generator_name},
    params::Params,
    stretch::resample,
};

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

/// An effect over the selected range of some tracks, ready to run without
/// the document.
#[derive(Debug)]
pub struct EffectJob {
    revision: u64,
    rate: u32,
    params: Params,
    band: Option<(f64, f64)>,
    inputs: Vec<(TrackId, Range<usize>, Vec<Signal>)>,
    carrier: Option<Vec<Signal>>,
    noise: Option<NoiseProfile>,
}

impl EffectJob {
    /// The version of the document the job read.
    #[must_use]
    pub const fn revision(&self) -> u64 {
        self.revision
    }

    /// Runs the effect.
    ///
    /// # Errors
    ///
    /// Fails when the effect cannot run on this audio.
    pub fn run(self) -> Result<Outcome> {
        let tracks: Vec<Vec<Vec<f32>>> = self
            .inputs
            .iter()
            .map(|(_, range, channels)| {
                channels
                    .iter()
                    .map(|channel| channel.read(range.clone()))
                    .collect()
            })
            .collect();
        let carrier = self.carrier.as_ref().and_then(|channels| {
            let range = self.inputs.first()?.1.clone();
            let mixed: Vec<Vec<f32>> = channels.iter().map(|c| c.read(range.clone())).collect();
            let share = 1.0 / mixed.len().max(1) as f32;
            Some(
                (0..range.len())
                    .map(|i| mixed.iter().map(|c| c[i]).sum::<f32>() * share)
                    .collect::<Vec<f32>>(),
            )
        });
        let context = Context {
            rate: self.rate,
            noise: self.noise.as_ref(),
            carrier: carrier.as_deref(),
        };
        let label = effect_name(self.params.id()).to_owned();
        let changes = match effects::apply(&self.params, self.band, tracks, &context)? {
            Output::Profile(profile) => vec![Change::Profile(profile)],
            Output::Tracks(out) => self
                .inputs
                .into_iter()
                .zip(out)
                .map(|((track, range, _), channels)| Change::Splice {
                    track,
                    range,
                    channels,
                })
                .collect(),
        };
        Ok(Outcome { label, changes })
    }

    /// Runs the effect on the first `seconds` of the range only, for a
    /// preview.
    ///
    /// # Errors
    ///
    /// Fails when the effect cannot run on this audio.
    pub fn preview(mut self, seconds: f64) -> Result<Outcome> {
        let frames = (seconds.clamp(0.1, 60.0) * f64::from(self.rate)) as usize;
        for (_, range, _) in &mut self.inputs {
            range.end = range.end.min(range.start + frames);
        }
        self.run()
    }
}

/// A generator, ready to run without the document.
#[derive(Debug)]
pub struct GenerateJob {
    revision: u64,
    rate: u32,
    params: Params,
    track: Option<TrackId>,
    at: usize,
    frames: Option<usize>,
}

impl GenerateJob {
    /// The version of the document the job read.
    #[must_use]
    pub const fn revision(&self) -> u64 {
        self.revision
    }

    /// Runs the generator; for a preview, keeps only the first `preview`
    /// seconds.
    ///
    /// # Errors
    ///
    /// Fails for bad parameters or a sound that is too long.
    pub fn run(self, preview: Option<f64>) -> Result<Outcome> {
        let mut samples = generate(&self.params, self.rate, self.frames)?;
        if let Some(seconds) = preview {
            samples.truncate((seconds.clamp(0.1, 60.0) * f64::from(self.rate)) as usize);
        }
        let name = generator_name(self.params.id());
        let change = match self.track {
            Some(track) => Change::Splice {
                track,
                range: self.at..self.at + self.frames.unwrap_or(0),
                channels: vec![samples],
            },
            None => Change::Add {
                name: name.to_owned(),
                offset: self.at,
                channels: vec![samples],
            },
        };
        Ok(Outcome {
            label: name.to_owned(),
            changes: vec![change],
        })
    }
}

/// The selected tracks of an analysis, ready to run without the document.
#[derive(Debug)]
pub struct AnalysisJob {
    rate: u32,
    range: Range<usize>,
    tracks: Vec<Track>,
}

impl AnalysisJob {
    /// Runs one analyser.
    ///
    /// # Errors
    ///
    /// Fails without audio in the range.
    pub fn run(self, params: &Params) -> Result<Analysis> {
        let range = self.range;
        let tracks: Vec<Vec<Vec<f32>>> = self
            .tracks
            .iter()
            .map(|track| {
                track
                    .channels
                    .iter()
                    .map(|c| c.read(range.clone()))
                    .collect()
            })
            .collect();
        let mix = if tracks.len() == 1 {
            tracks[0].clone()
        } else {
            let mix = Mix {
                sample_rate: self.rate,
                tracks: self.tracks,
                noise: None,
            };
            let (mut left, mut right) = (
                Vec::with_capacity(range.len()),
                Vec::with_capacity(range.len()),
            );
            mix.render(range.clone(), super::RENDER_CHUNK_FRAMES, |block| {
                for frame in block.as_chunks::<2>().0 {
                    left.push(frame[0]);
                    right.push(frame[1]);
                }
                Ok(())
            })?;
            vec![left, right]
        };
        analyze::analyze(
            params,
            &analyze::Input {
                rate: self.rate,
                start: range.start,
                tracks,
                mix,
            },
        )
    }
}

/// Converts decoded audio to a sample rate with a windowed-sinc resampler.
///
/// # Errors
///
/// Fails when the rates are too far apart.
pub fn conform(decoded: Decoded, rate: u32) -> Result<Decoded> {
    if decoded.sample_rate == rate || decoded.sample_rate == 0 {
        return Ok(decoded);
    }
    let ratio = f64::from(rate) / f64::from(decoded.sample_rate);
    Ok(Decoded {
        sample_rate: rate,
        channels: resample(&decoded.channels, ratio)?,
    })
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

    /// Prepares an effect of the catalogue over the range of some tracks.
    ///
    /// # Errors
    ///
    /// Fails without tracks, or when the range holds no audio.
    pub fn effect_job(
        &self,
        ids: &[TrackId],
        range: Range<usize>,
        params: Params,
        band: Option<(f64, f64)>,
    ) -> Result<EffectJob> {
        Self::require(&range)?;
        let targets = self.targets(ids)?;
        let inputs: Vec<(TrackId, Range<usize>, Vec<Signal>)> = targets
            .iter()
            .map(|&index| &self.tracks[index])
            .filter(|track| !track.channels.is_empty())
            .filter_map(|track| {
                let end = range.end.min(track.frames());
                (range.start < end).then(|| (track.id, range.start..end, track.channels.clone()))
            })
            .collect();
        if inputs.is_empty() {
            bail!("The selection holds no audio");
        }
        let carrier = targets
            .first()
            .and_then(|&index| {
                self.tracks[index + 1..]
                    .iter()
                    .find(|track| !track.channels.is_empty())
            })
            .map(|track| track.channels.clone());
        Ok(EffectJob {
            revision: self.revision,
            rate: self.sample_rate,
            params,
            band,
            inputs,
            carrier,
            noise: self.noise_profile.clone(),
        })
    }

    /// Prepares a generator that writes at `at` into a track (in place of
    /// `frames` frames when given), or into a new track.
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist or holds labels.
    pub fn generate_job(
        &self,
        params: Params,
        track: Option<TrackId>,
        at: usize,
        frames: Option<usize>,
    ) -> Result<GenerateJob> {
        if let Some(id) = track {
            let index = self.index(id)?;
            if self.tracks[index].channels.is_empty() {
                bail!("A label track holds no audio");
            }
        }
        Ok(GenerateJob {
            revision: self.revision,
            rate: self.sample_rate,
            params,
            track,
            at,
            frames: frames.filter(|&frames| frames > 0),
        })
    }

    /// Prepares an analysis of the range of some tracks.
    ///
    /// # Errors
    ///
    /// Fails without tracks or with an empty range.
    pub fn analysis_job(&self, ids: &[TrackId], range: Range<usize>) -> Result<AnalysisJob> {
        Self::require(&range)?;
        let targets = self.targets(ids)?;
        let tracks: Vec<Track> = targets
            .iter()
            .map(|&index| {
                let mut track = self.tracks[index].clone();
                track.mute = false;
                track.solo = false;
                track
            })
            .filter(|track| !track.channels.is_empty())
            .collect();
        let frames = tracks.iter().map(Track::frames).max().unwrap_or(0);
        let range = range.start..range.end.min(frames);
        if tracks.is_empty() || range.is_empty() {
            bail!("The selection holds no audio");
        }
        Ok(AnalysisJob {
            rate: self.sample_rate,
            range,
            tracks,
        })
    }

    /// Writes what a job made as one undo step and returns the new tracks.
    ///
    /// # Errors
    ///
    /// Fails when the document changed since the job read it.
    pub fn commit(&mut self, revision: u64, outcome: Outcome) -> Result<Vec<TrackId>> {
        if revision != self.revision {
            bail!("The audio changed while the effect ran. Try again.");
        }
        let edits = outcome
            .changes
            .iter()
            .any(|change| !matches!(change, Change::Profile(_)));
        if edits {
            self.begin(&outcome.label);
        }
        let mut made = Vec::new();
        for change in outcome.changes {
            match change {
                Change::Profile(profile) => self.noise_profile = Some(profile),
                Change::Splice {
                    track,
                    range,
                    channels,
                } => {
                    let index = self.index(track)?;
                    let target = &mut self.tracks[index];
                    let signals: Vec<Signal> =
                        channels.into_iter().map(Signal::from_samples).collect();
                    let length = signals.first().map_or(0, Signal::len);
                    let adapted = adapt_channels(&signals, target.channels.len());
                    for (channel, insert) in target.channels.iter_mut().zip(&adapted) {
                        channel.splice(range.clone(), insert);
                    }
                    let delta = length as i64 - range.len() as i64;
                    if delta != 0 {
                        shift_after(target, range.end, delta);
                    }
                }
                Change::Add {
                    name,
                    offset,
                    channels,
                } => {
                    let channels = channels
                        .into_iter()
                        .map(|samples| {
                            let mut signal = Signal::silence(offset);
                            signal.append(&Signal::from_samples(samples));
                            signal
                        })
                        .collect();
                    let track = self.make_track(name, channels);
                    made.push(track.id);
                    self.tracks.push(track);
                }
            }
        }
        Ok(made)
    }

    /// The tracks a preview plays: the changed audio of each track with its
    /// level and balance, from frame 0.
    #[must_use]
    pub fn preview_mix(&self, outcome: &Outcome) -> Mix {
        let mut tracks = Vec::new();
        for change in &outcome.changes {
            let (base, channels) = match change {
                Change::Splice {
                    track, channels, ..
                } => match self.track(*track) {
                    Some(track) => (track.clone(), channels),
                    None => continue,
                },
                Change::Add { channels, .. } => match self.tracks.first() {
                    Some(track) => {
                        let mut track = track.clone();
                        track.gain_db = 0.0;
                        track.pan = 0.0;
                        (track, channels)
                    }
                    None => continue,
                },
                Change::Profile(_) => continue,
            };
            let mut track = base;
            track.channels = channels.iter().cloned().map(Signal::from_samples).collect();
            track.mute = false;
            track.solo = false;
            track.envelope.clear();
            track.effects.clear();
            tracks.push(track);
        }
        Mix {
            sample_rate: self.sample_rate,
            tracks,
            noise: None,
        }
    }

    /// Adds an empty track at the bottom and returns it.
    pub fn add_track(&mut self, kind: NewTrack, name: Option<String>) -> TrackId {
        self.begin("Add track");
        let number = self.tracks.len() + 1;
        let (channels, default) = match kind {
            NewTrack::Mono => (1, format!("Audio {number}")),
            NewTrack::Stereo => (2, format!("Audio {number}")),
            NewTrack::Label => (0, format!("Labels {number}")),
        };
        let name = name
            .map(|name| name.trim().chars().take(80).collect::<String>())
            .filter(|name| !name.is_empty())
            .unwrap_or(default);
        let mut track = self.make_track(name, vec![Signal::default(); channels]);
        if kind == NewTrack::Label {
            track.kind = TrackKind::Label;
        }
        let id = track.id;
        self.tracks.push(track);
        id
    }

    /// Adds decoded audio at the document rate (see [`conform`]) as a new
    /// track starting at `at`, or inserts it into a track at `at`.
    ///
    /// # Errors
    ///
    /// Fails when the rates differ or the track does not hold audio.
    pub fn import(
        &mut self,
        decoded: Decoded,
        name: &str,
        track: Option<TrackId>,
        at: usize,
    ) -> Result<Vec<TrackId>> {
        if decoded.sample_rate != self.sample_rate {
            bail!(
                "The audio must be converted to {} Hz first",
                self.sample_rate
            );
        }
        if decoded.channels.is_empty() || decoded.channels.len() > 2 {
            bail!("The audio has {} channels", decoded.channels.len());
        }
        let signals: Vec<Signal> = decoded
            .channels
            .into_iter()
            .map(Signal::from_samples)
            .collect();
        let length = signals.iter().map(Signal::len).max().unwrap_or(0);
        match track {
            Some(id) => {
                let index = self.index(id)?;
                if self.tracks[index].channels.is_empty() {
                    bail!("A label track holds no audio");
                }
                self.begin("Import");
                let target = &mut self.tracks[index];
                let adapted = adapt_channels(&signals, target.channels.len());
                for (channel, insert) in target.channels.iter_mut().zip(&adapted) {
                    channel.splice(at..at, insert);
                }
                shift_after(target, at, length as i64);
                Ok(Vec::new())
            }
            None => {
                self.begin("Import");
                let channels = signals
                    .iter()
                    .map(|signal| {
                        let mut padded = Signal::silence(at);
                        padded.append(signal);
                        padded
                    })
                    .collect();
                let track = self.make_track(name.chars().take(80).collect(), channels);
                let id = track.id;
                self.tracks.push(track);
                Ok(vec![id])
            }
        }
    }

    /// Mixes tracks with their level, balance, and envelope into one new
    /// stereo or mono track, in place of them with `replace`. Muted tracks
    /// stay out unless all of them are muted.
    ///
    /// # Errors
    ///
    /// Fails without tracks or audio.
    pub fn mix_down(&mut self, ids: &[TrackId], mono: bool, replace: bool) -> Result<Vec<TrackId>> {
        let targets = self.targets(ids)?;
        let all_muted = targets.iter().all(|&index| self.tracks[index].mute);
        let tracks: Vec<Track> = targets
            .iter()
            .map(|&index| self.tracks[index].clone())
            .filter(|track| all_muted || !track.mute)
            .map(|mut track| {
                track.mute = false;
                track.solo = false;
                track
            })
            .collect();
        let mix = Mix {
            sample_rate: self.sample_rate,
            tracks,
            noise: self.noise_profile.clone(),
        };
        let frames = mix.frames();
        if frames == 0 {
            bail!("The tracks hold no audio");
        }
        let (mut left, mut right) = (Vec::with_capacity(frames), Vec::with_capacity(frames));
        mix.render(0..frames, super::RENDER_CHUNK_FRAMES, |block| {
            for frame in block.as_chunks::<2>().0 {
                left.push(frame[0]);
                right.push(frame[1]);
            }
            Ok(())
        })?;
        let channels = if mono {
            vec![Signal::from_samples(
                left.iter()
                    .zip(&right)
                    .map(|(l, r)| 0.5 * (l + r))
                    .collect(),
            )]
        } else {
            vec![Signal::from_samples(left), Signal::from_samples(right)]
        };
        self.begin("Mix and render");
        let track = self.make_track("Mix".to_owned(), channels);
        let id = track.id;
        if replace {
            let at = targets[0];
            for &index in targets.iter().rev() {
                self.tracks.remove(index);
            }
            self.tracks.insert(at.min(self.tracks.len()), track);
        } else {
            self.tracks.push(track);
        }
        Ok(vec![id])
    }

    /// The first frame that holds sound in a track.
    fn start_of(track: &Track) -> usize {
        if track.channels.is_empty() {
            return track
                .labels
                .iter()
                .map(|label| label.start)
                .min()
                .unwrap_or(0);
        }
        track
            .channels
            .iter()
            .map(Signal::leading_silence)
            .min()
            .unwrap_or(0)
            .min(track.frames())
    }

    /// Moves the sound of a track to start at `to` instead of `from`.
    fn shift_track(track: &mut Track, from: usize, to: usize) {
        if from == to {
            return;
        }
        for channel in &mut track.channels {
            if to > from {
                channel.splice(0..0, &Signal::silence(to - from));
            } else {
                channel.splice(0..from - to, &Signal::default());
            }
        }
        shift_all(track, to as i64 - from as i64);
    }

    /// Lines tracks up by where their sound starts.
    ///
    /// # Errors
    ///
    /// Fails without tracks.
    pub fn align(&mut self, ids: &[TrackId], mode: Align, at: usize) -> Result<()> {
        let targets = self.targets(ids)?;
        let starts: Vec<usize> = targets
            .iter()
            .map(|&i| Self::start_of(&self.tracks[i]))
            .collect();
        let earliest = starts.iter().copied().min().unwrap_or(0);
        self.begin("Align tracks");
        let mut previous_end: Option<usize> = None;
        for (order, &index) in targets.iter().enumerate() {
            let from = starts[order];
            let to = match mode {
                Align::Zero => 0,
                Align::Cursor => at,
                Align::Together => earliest,
                Align::End => previous_end.unwrap_or(from),
            };
            let track = &mut self.tracks[index];
            Self::shift_track(track, from, to);
            let end = if track.channels.is_empty() {
                track
                    .labels
                    .iter()
                    .map(|label| label.end)
                    .max()
                    .unwrap_or(to)
            } else {
                track.frames()
            };
            previous_end = Some(end);
        }
        Ok(())
    }

    /// Moves a track to another place in the list.
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist.
    pub fn move_track(&mut self, id: TrackId, to: usize) -> Result<()> {
        let index = self.index(id)?;
        let to = to.min(self.tracks.len() - 1);
        // Every edit is one undo step, also one that changes nothing.
        self.begin("Move track");
        let track = self.tracks.remove(index);
        self.tracks.insert(to, track);
        Ok(())
    }

    /// Sets the volume envelope of a track; no points is a flat 1.
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist.
    pub fn set_envelope(&mut self, id: TrackId, points: Vec<EnvelopePoint>) -> Result<()> {
        let index = self.index(id)?;
        let mut points: Vec<EnvelopePoint> = points
            .into_iter()
            .map(|point| EnvelopePoint {
                frame: point.frame,
                gain: if point.gain.is_finite() {
                    point.gain.clamp(0.0, 4.0)
                } else {
                    1.0
                },
                ease: point.ease,
            })
            .collect();
        points.sort_by_key(|point| point.frame);
        points.dedup_by_key(|point| point.frame);
        self.begin("Volume envelope");
        self.tracks[index].envelope = points;
        Ok(())
    }

    /// The pencil: writes samples into one channel from a frame.
    ///
    /// # Errors
    ///
    /// Fails when the track or channel does not exist.
    pub fn draw(
        &mut self,
        id: TrackId,
        channel: usize,
        start: usize,
        samples: Vec<f32>,
    ) -> Result<()> {
        let index = self.index(id)?;
        if channel >= self.tracks[index].channels.len() {
            bail!("The track has no channel {}", channel + 1);
        }
        let samples: Vec<f32> = samples
            .into_iter()
            .map(|sample| {
                if sample.is_finite() {
                    sample.clamp(-1.0, 1.0)
                } else {
                    0.0
                }
            })
            .collect();
        self.begin("Draw");
        let target = &mut self.tracks[index].channels[channel];
        let end = start + samples.len();
        if !samples.is_empty() {
            target.splice(start..end, &Signal::from_samples(samples));
        }
        Ok(())
    }

    /// Sets the labels of a track.
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist.
    pub fn set_labels(&mut self, id: TrackId, labels: Vec<Label>) -> Result<()> {
        let index = self.index(id)?;
        let mut labels: Vec<Label> = labels
            .into_iter()
            .map(|label| Label {
                start: label.start.min(label.end),
                end: label.start.max(label.end),
                text: label.text.chars().take(500).collect(),
            })
            .collect();
        labels.sort_by_key(|label| (label.start, label.end));
        self.begin("Labels");
        self.tracks[index].labels = labels;
        Ok(())
    }

    /// Moves the part of a track from `at` onwards to a new track under it,
    /// at the same time. Returns the new track.
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist or `at` is not inside it.
    pub fn split_new(&mut self, id: TrackId, at: usize) -> Result<Vec<TrackId>> {
        let index = self.index(id)?;
        let frames = self.tracks[index].frames();
        if at == 0 || at >= frames {
            bail!("Place the split inside the track");
        }
        self.begin("Split new");
        let source = &mut self.tracks[index];
        let tail: Vec<Signal> = source
            .channels
            .iter()
            .map(|channel| {
                let mut part = Signal::silence(at);
                part.append(&channel.slice(at..channel.len()));
                part
            })
            .collect();
        for channel in &mut source.channels {
            *channel = channel.slice(0..at);
        }
        let (moved, kept): (Vec<Label>, Vec<Label>) =
            source.labels.drain(..).partition(|label| label.start >= at);
        source.labels = kept;
        let template = source.clone();
        let mut track = self.make_track(format!("{} 2", template.name), tail);
        track.gain_db = template.gain_db;
        track.pan = template.pan;
        track.mute = template.mute;
        track.envelope = template.envelope;
        track.labels = moved;
        let made = track.id;
        self.tracks.insert(index + 1, track);
        Ok(vec![made])
    }

    /// Sets the effect chain of a track as one undo step named `name`, or
    /// "Effects". After live changes ([`Document::set_effects_live`]), the
    /// step undoes back to the chain before the first of them.
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist or holds labels.
    pub fn set_effects(
        &mut self,
        id: TrackId,
        effects: Vec<TrackEffect>,
        name: Option<&str>,
    ) -> Result<()> {
        let index = self.index(id)?;
        if self.tracks[index].channels.is_empty() && !effects.is_empty() {
            bail!("A label track has no sound to process");
        }
        if let Some((track, before)) = self.live_before.take()
            && let Ok(at) = self.index(track)
        {
            self.tracks[at].effects = before;
        }
        let label = name
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .unwrap_or("Effects");
        self.begin(label);
        self.tracks[index].effects = effects;
        Ok(())
    }

    /// Changes the effect chain of a track at once, without an undo step,
    /// while a knob or keyframe is being dragged. The drag ends with
    /// [`Document::set_effects`].
    ///
    /// # Errors
    ///
    /// Fails when the track does not exist or holds labels.
    pub fn set_effects_live(&mut self, id: TrackId, effects: Vec<TrackEffect>) -> Result<()> {
        let index = self.index(id)?;
        if self.tracks[index].channels.is_empty() && !effects.is_empty() {
            bail!("A label track has no sound to process");
        }
        match &self.live_before {
            Some((track, _)) if *track == id => {}
            other => {
                // A drag on another track ends the last one as it is.
                if let Some((track, before)) = other.clone()
                    && let Ok(at) = self.index(track)
                {
                    let now = std::mem::replace(&mut self.tracks[at].effects, before);
                    self.begin("Effects");
                    self.tracks[at].effects = now;
                }
                self.live_before = Some((id, self.tracks[index].effects.clone()));
            }
        }
        self.tracks[index].effects = effects;
        self.dirty = true;
        Ok(())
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
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::audio_edit::params::ParamValue;

    fn document(channels: Vec<Vec<f32>>) -> Document {
        Document::new(
            "Test",
            Decoded {
                sample_rate: 48_000,
                channels,
            },
        )
        .unwrap()
    }

    fn samples(track: &Track, channel: usize) -> Vec<f32> {
        track.channels[channel].read(0..track.channels[channel].len())
    }

    #[test]
    fn effects_commit_as_one_undo_step_and_keep_other_tracks() {
        let mut doc = document(vec![vec![0.5; 48_000]]);
        let first = doc.tracks()[0].id;
        let second = doc.duplicate(&[first], 0..48_000).unwrap()[0];
        let mut params = Params::effect("tempo", HashMap::new()).unwrap();
        params.set("percent", ParamValue::Number(100.0));
        let job = doc
            .effect_job(&[first], 12_000..36_000, params, None)
            .unwrap();
        let revision = job.revision();
        let outcome = job.run().unwrap();
        doc.commit(revision, outcome).unwrap();
        assert_eq!(doc.tracks()[0].frames(), 36_000);
        assert_eq!(doc.track(second).unwrap().frames(), 48_000);
        assert_eq!(doc.undo_label(), Some("Change Tempo"));
        // A job of an older revision does not commit.
        let job = doc
            .effect_job(
                &[first],
                0..100,
                Params::effect("invert", HashMap::new()).unwrap(),
                None,
            )
            .unwrap();
        let revision = job.revision();
        let outcome = job.run().unwrap();
        doc.undo();
        assert!(doc.commit(revision, outcome).is_err());
        assert_eq!(doc.tracks()[0].frames(), 48_000);
    }

    #[test]
    fn generators_write_into_tracks_or_make_one() {
        let mut doc = Document::empty(48_000);
        assert_eq!(doc.tracks()[0].channels.len(), 2);
        let mut params = Params::generator("tone", HashMap::new()).unwrap();
        params.set("seconds", ParamValue::Number(1.0));
        let job = doc.generate_job(params.clone(), None, 4800, None).unwrap();
        let revision = job.revision();
        let made = doc.commit(revision, job.run(None).unwrap()).unwrap();
        let track = doc.track(made[0]).unwrap();
        assert_eq!(track.name, "Tone");
        assert_eq!(track.frames(), 52_800);
        let target = doc.tracks()[0].id;
        let job = doc
            .generate_job(params, Some(target), 0, Some(1000))
            .unwrap();
        let revision = job.revision();
        doc.commit(revision, job.run(None).unwrap()).unwrap();
        assert_eq!(doc.tracks()[0].frames(), 1000);
        assert!(samples(&doc.tracks()[0], 1).iter().any(|&s| s != 0.0));
    }

    #[cfg(windows)]
    #[test]
    fn import_round_trips_through_a_wav_file() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("take.wav");
        let tone: Vec<f32> = (0..44_100)
            .map(|i| ((i as f32) * 0.05).sin() * 0.5)
            .collect();
        let source = Document::new(
            "Take",
            Decoded {
                sample_rate: 44_100,
                channels: vec![tone.clone(), tone],
            },
        )
        .unwrap();
        source.mix().write_wav(&path, 0..44_100).unwrap();
        let decoded = crate::audio_edit::decode_file(&path).unwrap();
        assert_eq!(decoded.sample_rate, 44_100);
        let decoded = conform(decoded, 48_000).unwrap();
        assert_eq!(decoded.sample_rate, 48_000);
        assert_eq!(decoded.channels[0].len(), 48_000);
        let mut doc = Document::empty(48_000);
        let made = doc.import(decoded.clone(), "Take", None, 1000).unwrap();
        assert_eq!(doc.track(made[0]).unwrap().frames(), 49_000);
        let first = doc.tracks()[0].id;
        doc.import(decoded, "Take", Some(first), 0).unwrap();
        assert_eq!(doc.tracks()[0].frames(), 48_000);
        let level = samples(&doc.tracks()[0], 0)[10_000..30_000]
            .iter()
            .fold(0.0_f32, |m, s| m.max(s.abs()));
        assert!((level - 0.5).abs() < 0.02, "{level}");
        doc.undo();
        assert_eq!(doc.tracks()[0].frames(), 0);
    }

    #[test]
    fn track_operations_undo() {
        let mut doc = document(vec![vec![0.25; 1000]]);
        let first = doc.tracks()[0].id;
        let label = doc.add_track(NewTrack::Label, None);
        assert_eq!(doc.track(label).unwrap().kind, TrackKind::Label);
        doc.set_labels(
            label,
            vec![Label {
                start: 10,
                end: 5,
                text: "Intro".to_owned(),
            }],
        )
        .unwrap();
        assert_eq!(doc.track(label).unwrap().labels[0].start, 5);
        doc.set_envelope(
            first,
            vec![
                EnvelopePoint {
                    frame: 0,
                    gain: 1.0,
                    ease: Ease::Linear,
                },
                EnvelopePoint {
                    frame: 1000,
                    gain: 0.0,
                    ease: Ease::Linear,
                },
            ],
        )
        .unwrap();
        let mut out = Vec::new();
        doc.mix()
            .render(500..501, 16, |block| {
                out.extend_from_slice(block);
                Ok(())
            })
            .unwrap();
        assert!((out[0] - 0.125).abs() < 1e-4);
        let made = doc.split_new(first, 400).unwrap();
        assert_eq!(doc.tracks()[0].frames(), 400);
        assert_eq!(doc.track(made[0]).unwrap().frames(), 1000);
        doc.align(&[made[0]], Align::Zero, 0).unwrap();
        assert_eq!(doc.track(made[0]).unwrap().frames(), 600);
        doc.align(&[first, made[0]], Align::End, 0).unwrap();
        assert_eq!(doc.track(made[0]).unwrap().frames(), 1000);
        doc.draw(first, 0, 10, vec![0.9, 2.0]).unwrap();
        assert_eq!(samples(&doc.tracks()[0], 0)[10..12], [0.9, 1.0]);
        doc.move_track(label, 0).unwrap();
        assert_eq!(doc.tracks()[0].id, label);
        let mix = doc.mix_down(&[first, made[0]], true, true).unwrap();
        assert_eq!(doc.track(mix[0]).unwrap().channels.len(), 1);
        assert_eq!(doc.tracks().len(), 2);
        while doc.undo() {}
        assert_eq!(doc.tracks().len(), 1);
        assert_eq!(samples(&doc.tracks()[0], 0), vec![0.25; 1000]);
    }

    #[test]
    fn analysis_and_noise_profile() {
        let mut doc = document(vec![vec![0.5; 48_000]]);
        let id = doc.tracks()[0].id;
        let job = doc.analysis_job(&[id], 0..48_000).unwrap();
        let found = job
            .run(&Params::analyzer("loudnessMeter", HashMap::new()).unwrap())
            .unwrap();
        assert!(!found.lines.is_empty());
        let job = doc
            .effect_job(
                &[id],
                0..24_000,
                Params::effect("learnNoise", HashMap::new()).unwrap(),
                None,
            )
            .unwrap();
        let revision = job.revision();
        doc.commit(revision, job.run().unwrap()).unwrap();
        assert!(doc.has_noise_profile());
        assert_eq!(doc.undo_label(), None);
    }
}

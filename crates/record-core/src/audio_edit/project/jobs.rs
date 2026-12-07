//! Jobs that run away from the document: effects, generators, and analysers,
//! and the commit that writes their outcome back.

use std::ops::Range;

use anyhow::{Result, bail};

use super::{Change, Outcome, shift_after};
use crate::audio_edit::{
    Decoded, Document, Mix, Signal, Track, TrackId, adapt_channels,
    analyze::{self, Analysis},
    effects::{self, Context, NoiseProfile, Output, effect_name},
    generate::{generate, generator_name},
    params::Params,
    stretch::resample,
};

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
            mix.render(
                range.clone(),
                crate::audio_edit::RENDER_CHUNK_FRAMES,
                |block| {
                    for frame in block.as_chunks::<2>().0 {
                        left.push(frame[0]);
                        right.push(frame[1]);
                    }
                    Ok(())
                },
            )?;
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

impl Document {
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
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::{
        super::testing::{document, samples},
        *,
    };
    use crate::audio_edit::params::ParamValue;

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

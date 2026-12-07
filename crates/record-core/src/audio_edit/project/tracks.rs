//! Track operations: new tracks, import, mixdown, alignment, order, and split.

use anyhow::{Result, bail};

use super::{Align, Label, NewTrack, TrackKind, shift_after, shift_all};
use crate::audio_edit::{Decoded, Document, Mix, Signal, Track, TrackId, adapt_channels};

/// Fades the last `fade` frames of a take out and the old audio under them
/// in, with equal power: the take by `cos(u·π/2)`, the old audio by
/// `sin(u·π/2)`, `u` rising across the fade. `old` lies under the take.
pub fn overwrite_fade(take: &mut [f32], old: &[f32], fade: usize) {
    let fade = fade.min(take.len()).min(old.len());
    if fade == 0 {
        return;
    }
    let start = take.len() - fade;
    for (step, (sample, &under)) in take[start..].iter_mut().zip(&old[start..]).enumerate() {
        let u = (step as f64 + 0.5) / fade as f64 * std::f64::consts::FRAC_PI_2;
        *sample = (f64::from(*sample) * u.cos() + f64::from(under) * u.sin()) as f32;
    }
}

impl Document {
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

    /// Records over a track: the take replaces the audio from `at` for its
    /// length, so nothing later moves, and the track grows when the take
    /// runs past its end. When the take ends inside old audio, its last
    /// `crossfade` frames fade into the old audio with equal power. One
    /// undo step, "Record over".
    ///
    /// The fade lies inside the take, ending at its last frame: past its
    /// end the take holds no sound to fade out, so a fade centred on the end
    /// would dip.
    ///
    /// # Errors
    ///
    /// Fails when the rates differ or the track does not hold audio.
    pub fn record_over(
        &mut self,
        decoded: Decoded,
        track: TrackId,
        at: usize,
        crossfade: usize,
    ) -> Result<()> {
        if decoded.sample_rate != self.sample_rate {
            bail!(
                "The audio must be converted to {} Hz first",
                self.sample_rate
            );
        }
        if decoded.channels.is_empty() || decoded.channels.len() > 2 {
            bail!("The audio has {} channels", decoded.channels.len());
        }
        let index = self.index(track)?;
        if self.tracks[index].channels.is_empty() {
            bail!("A label track holds no audio");
        }
        let signals: Vec<Signal> = decoded
            .channels
            .into_iter()
            .map(Signal::from_samples)
            .collect();
        let length = signals.iter().map(Signal::len).max().unwrap_or(0);
        if length == 0 {
            bail!("The recording is empty");
        }
        self.begin("Record over");
        let target = &mut self.tracks[index];
        let adapted = adapt_channels(&signals, target.channels.len());
        let end = at + length;
        for (channel, take) in target.channels.iter_mut().zip(&adapted) {
            let mut samples = take.read(0..length);
            if end < channel.len() {
                let old = channel.read(at..end);
                overwrite_fade(&mut samples, &old, crossfade);
            }
            channel.splice(at..end, &Signal::from_samples(samples));
        }
        Ok(())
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
        mix.render(0..frames, crate::audio_edit::RENDER_CHUNK_FRAMES, |block| {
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
}

#[cfg(test)]
mod tests {
    use super::{
        super::testing::{document, samples},
        *,
    };
    use crate::audio_edit::{EnvelopePoint, chain::Ease};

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
        let decoded = crate::audio_edit::conform(decoded, 48_000).unwrap();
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

    fn take(len: usize) -> Decoded {
        Decoded {
            sample_rate: 48_000,
            channels: vec![vec![1.0; len]],
        }
    }

    #[test]
    fn recording_over_the_middle_keeps_the_length_and_fades_back() {
        let mut doc = document(vec![vec![0.5; 1000]]);
        let id = doc.tracks()[0].id;
        doc.record_over(take(200), id, 300, 10).unwrap();
        let out = samples(&doc.tracks()[0], 0);
        assert_eq!(out.len(), 1000);
        assert_eq!(out[299], 0.5);
        assert_eq!(out[300], 1.0);
        assert_eq!(out[489], 1.0);
        assert_eq!(out[500], 0.5);
        assert_eq!(doc.undo_label(), Some("Record over"));
        doc.undo();
        assert_eq!(samples(&doc.tracks()[0], 0), vec![0.5; 1000]);
    }

    #[test]
    fn the_crossfade_has_equal_power() {
        let mut take = vec![1.0_f32; 8];
        let old = vec![1.0_f32; 8];
        overwrite_fade(&mut take, &old, 4);
        assert_eq!(take[..4], [1.0; 4]);
        for (step, &value) in take[4..].iter().enumerate() {
            let u = (step as f64 + 0.5) / 4.0 * std::f64::consts::FRAC_PI_2;
            assert!((f64::from(value) - (u.cos() + u.sin())).abs() < 1e-6);
            // The two gains keep the power: cos² + sin² = 1.
            assert!((u.cos().powi(2) + u.sin().powi(2) - 1.0).abs() < 1e-12);
        }
        // Fading from the take (1) into silence leaves the cosine alone.
        let mut fading = vec![1.0_f32; 4];
        overwrite_fade(&mut fading, &[0.0; 4], 4);
        assert!(fading.windows(2).all(|pair| pair[1] < pair[0]));
        assert!(fading[3] < 0.2);
    }

    #[test]
    fn recording_over_the_end_or_past_it_grows_the_track() {
        let mut doc = document(vec![vec![0.5; 1000], vec![0.5; 1000]]);
        let id = doc.tracks()[0].id;
        // Ends exactly at the end: no fade, same length.
        doc.record_over(take(100), id, 900, 30).unwrap();
        let out = samples(&doc.tracks()[0], 1);
        assert_eq!(out.len(), 1000);
        assert_eq!(out[999], 1.0);
        // Runs past the end: the track grows.
        doc.record_over(take(300), id, 950, 30).unwrap();
        let out = samples(&doc.tracks()[0], 0);
        assert_eq!(out.len(), 1250);
        assert!(out[950..].iter().all(|&s| s == 1.0));
        // Starts past the end: silence fills the gap.
        doc.record_over(take(10), id, 1300, 30).unwrap();
        let out = samples(&doc.tracks()[0], 0);
        assert_eq!(out.len(), 1310);
        assert_eq!(out[1270], 0.0);
    }
}

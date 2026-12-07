//! The edits of a document: clipboard, range edits, sample-changing edits,
//! and track splits. Each is one undo step.

use std::{ops::Range, sync::atomic::AtomicBool};

use anyhow::{Result, bail};

use super::{
    Document, FadeCurve, MidSideSeparator, Signal, StemSeparator, StereoSplit, Track, TrackChange,
    TrackId, apply_fade, apply_gain, normalize_gain,
};

impl Document {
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
pub(super) fn adapt_channels(clip: &[Signal], wanted: usize) -> Vec<Signal> {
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

#[cfg(test)]
mod tests {
    use super::{
        super::testing::{close, mono, ramp, samples, stereo},
        *,
    };
    use crate::audio_edit::db_to_gain;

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
}

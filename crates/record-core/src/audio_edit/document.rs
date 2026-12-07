//! The document model: tracks, stem separators, and the document with its
//! undo history.

use std::{ops::Range, sync::atomic::AtomicBool};

use anyhow::{Context, Result, bail};

use super::{
    EnvelopePoint, Label, Mix, Signal, TrackId, TrackKind, balance, chain, db_to_gain, effects,
    mid_side,
};

/// Largest number of undo steps that a document keeps.
const HISTORY_LIMIT: usize = 100;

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

/// The tracks before one edit, for undo and redo.
#[derive(Clone, Debug)]
pub(super) struct Step {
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
    pub(super) sample_rate: u32,
    pub(super) tracks: Vec<Track>,
    pub(super) undo: Vec<Step>,
    pub(super) redo: Vec<Step>,
    pub(super) clipboard: Vec<Vec<Signal>>,
    pub(super) next_id: TrackId,
    pub(super) dirty: bool,
    /// Changes with every edit, undo, and redo, so that a job that ran
    /// without the document can tell whether its input is still current.
    pub(super) revision: u64,
    /// The noise that "Learn Noise Profile" learned. Not part of undo.
    pub(super) noise_profile: Option<effects::NoiseProfile>,
    /// The chain of a track before live changes, for the undo step that
    /// ends them.
    pub(super) live_before: Option<(TrackId, Vec<chain::TrackEffect>)>,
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

    pub(super) fn make_track(&mut self, name: String, channels: Vec<Signal>) -> Track {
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
    pub(super) fn begin(&mut self, label: &str) {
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
    pub(super) fn targets(&self, ids: &[TrackId]) -> Result<Vec<usize>> {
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

    pub(super) fn index(&self, id: TrackId) -> Result<usize> {
        self.tracks
            .iter()
            .position(|track| track.id == id)
            .context("The track no longer exists")
    }

    /// Checks that a range holds at least one frame.
    pub(super) fn require(range: &Range<usize>) -> Result<()> {
        if range.is_empty() {
            bail!("Select a range first");
        }
        Ok(())
    }
}

/// Reports whether two versions of a track hold the same audio, settings,
/// labels, envelope, and chain.
fn same_track(a: &Track, b: &Track) -> bool {
    a.name == b.name
        && a.mute == b.mute
        && a.solo == b.solo
        && a.gain_db.to_bits() == b.gain_db.to_bits()
        && a.pan.to_bits() == b.pan.to_bits()
        && a.kind == b.kind
        && a.channels.len() == b.channels.len()
        && a.source_fingerprint() == b.source_fingerprint()
        && a.labels == b.labels
        && a.envelope == b.envelope
        && a.effects == b.effects
}

impl Document {
    /// The number of steps that undo can take back.
    #[must_use]
    pub fn undo_steps(&self) -> usize {
        self.undo.len()
    }

    /// Deletes undo step `step` (1-based; 0 is the oldest state kept) from
    /// the history, as if it never happened.
    ///
    /// Let S(i) be the document after step i. With `track` `None`, the
    /// document becomes S(step − 1) and every step from `step` on is gone.
    /// With a track, every later state gets that track as it was in
    /// S(step − 1) (or loses it, when the step made it); the other tracks
    /// keep their later changes. Then the states of `step` and of every
    /// step in `cascade` (later steps of the same track) go, and the rest
    /// close up. The redo steps go too.
    ///
    /// The drop is itself one undo step, "Delete step: <name>", that brings
    /// back the document as it was. The history below it stays rewritten:
    /// undo past the drop walks the new history, not the old one.
    ///
    /// # Errors
    ///
    /// Fails for a step out of range, a cascade step at or before `step` or
    /// out of range, or a track that the step did not change.
    pub fn drop_step(
        &mut self,
        step: usize,
        track: Option<TrackId>,
        cascade: &[usize],
    ) -> Result<()> {
        let count = self.undo.len();
        if step == 0 || step > count {
            bail!("There is no step {step} to delete (the history has {count})");
        }
        // states[i] = S(i); labels[i - 1] names step i.
        let mut states: Vec<Vec<Track>> = self.undo.iter().map(|s| s.tracks.clone()).collect();
        states.push(self.tracks.clone());
        let mut labels: Vec<String> = self.undo.iter().map(|s| s.label.clone()).collect();
        let name = labels[step - 1].clone();
        match track {
            None => {
                if !cascade.is_empty() {
                    bail!("Deleting every step from {step} on takes no cascade");
                }
                states.truncate(step);
                labels.truncate(step - 1);
            }
            Some(id) => {
                let find = |tracks: &[Track]| tracks.iter().position(|t| t.id == id);
                let before = find(&states[step - 1]).map(|at| (at, states[step - 1][at].clone()));
                let after = find(&states[step]).map(|at| &states[step][at]);
                let touched = match (&before, after) {
                    (Some((_, a)), Some(b)) => !same_track(a, b),
                    (None, None) => false,
                    _ => true,
                };
                if !touched {
                    bail!("Step {step} ({name}) did not change that track");
                }
                let mut removed: Vec<usize> = Vec::with_capacity(cascade.len() + 1);
                removed.push(step);
                for &later in cascade {
                    if later <= step || later > count {
                        bail!(
                            "Step {later} cannot go with step {step}: only later steps, up to {count}"
                        );
                    }
                    removed.push(later);
                }
                removed.sort_unstable();
                removed.dedup();
                for state in &mut states[step..] {
                    let at = find(state);
                    match (&before, at) {
                        (Some((_, old)), Some(at)) => state[at] = old.clone(),
                        (Some((position, old)), None) => {
                            state.insert((*position).min(state.len()), old.clone())
                        }
                        (None, Some(at)) => {
                            state.remove(at);
                        }
                        (None, None) => {}
                    }
                }
                // Remove the states after the removed steps, highest first.
                for &index in removed.iter().rev() {
                    states.remove(index);
                    labels.remove(index - 1);
                }
            }
        }
        let old = std::mem::take(&mut self.tracks);
        self.tracks = states.pop().unwrap_or_default();
        self.undo = states
            .into_iter()
            .zip(labels)
            .map(|(tracks, label)| Step { label, tracks })
            .collect();
        self.undo.push(Step {
            label: format!("Delete step: {name}"),
            tracks: old,
        });
        if self.undo.len() > HISTORY_LIMIT {
            self.undo.remove(0);
        }
        self.redo.clear();
        self.revision += 1;
        self.live_before = None;
        self.dirty = true;
        Ok(())
    }
}

#[cfg(test)]
mod drop_tests {
    use super::*;
    use crate::audio_edit::{Decoded, NewTrack};

    fn two_tracks() -> (Document, TrackId, TrackId) {
        let mut doc = Document::new(
            "A",
            Decoded {
                sample_rate: 48_000,
                channels: vec![vec![0.5; 100]],
            },
        )
        .unwrap();
        let a = doc.tracks()[0].id;
        let b = doc.duplicate(&[a], 0..100).unwrap()[0];
        (doc, a, b)
    }

    fn level(doc: &Document, id: TrackId) -> f32 {
        doc.track(id).unwrap().channels[0].read(0..1)[0]
    }

    #[test]
    fn dropping_a_gain_on_one_track_keeps_a_later_edit_on_another() {
        let (mut doc, a, b) = two_tracks();
        doc.gain(&[a], 0..100, 6.0).unwrap(); // step 2
        doc.gain(&[b], 0..100, -6.0).unwrap(); // step 3
        doc.drop_step(2, Some(a), &[]).unwrap();
        assert_eq!(level(&doc, a), 0.5);
        assert!((level(&doc, b) - 0.5 * db_to_gain(-6.0)).abs() < 1e-6);
        assert_eq!(doc.undo_label(), Some("Delete step: Gain +6.0 dB"));
        // Steps: duplicate, gain on B, then the drop.
        assert_eq!(doc.undo_steps(), 3);
        // Undo brings the dropped gain back.
        assert!(doc.undo());
        assert!((level(&doc, a) - 0.5 * db_to_gain(6.0)).abs() < 1e-6);
        assert!(doc.redo());
        assert_eq!(level(&doc, a), 0.5);
    }

    #[test]
    fn dropping_the_step_that_made_a_track_removes_it_everywhere() {
        let (mut doc, a, b) = two_tracks();
        let c = doc.add_track(NewTrack::Mono, Some("New".to_owned())); // step 2
        doc.gain(&[b], 0..100, 3.0).unwrap(); // step 3
        doc.drop_step(2, Some(c), &[]).unwrap();
        assert!(doc.track(c).is_none());
        assert!(doc.track(a).is_some());
        assert!(level(&doc, b) > 0.5);
        // Ids stay stable; the next track gets a new id.
        let d = doc.add_track(NewTrack::Mono, None);
        assert!(d > c);
    }

    #[test]
    fn truncating_goes_back_to_before_the_step() {
        let (mut doc, a, b) = two_tracks();
        doc.gain(&[a], 0..100, 6.0).unwrap(); // step 2
        doc.gain(&[b], 0..100, 6.0).unwrap(); // step 3
        doc.drop_step(2, None, &[]).unwrap();
        assert_eq!(level(&doc, a), 0.5);
        assert_eq!(level(&doc, b), 0.5);
        assert_eq!(doc.undo_steps(), 2);
        assert!(doc.redo_label().is_none());
        doc.undo();
        assert!(level(&doc, b) > 0.5);
    }

    #[test]
    fn a_cascade_drops_later_steps_of_the_track_and_bad_input_fails() {
        let (mut doc, a, b) = two_tracks();
        doc.gain(&[a], 0..100, 6.0).unwrap(); // step 2
        doc.gain(&[b], 0..100, -6.0).unwrap(); // step 3
        doc.reverse(&[a], 0..50).unwrap(); // step 4
        assert!(doc.drop_step(2, Some(a), &[1]).is_err());
        assert!(doc.drop_step(2, Some(a), &[9]).is_err());
        assert!(doc.drop_step(0, None, &[]).is_err());
        assert!(doc.drop_step(9, None, &[]).is_err());
        assert!(
            doc.drop_step(3, Some(a), &[]).is_err(),
            "step 3 only changed B"
        );
        doc.drop_step(2, Some(a), &[4]).unwrap();
        assert_eq!(level(&doc, a), 0.5);
        assert!(level(&doc, b) < 0.5);
        // Left: duplicate, gain on B, and the drop.
        assert_eq!(doc.undo_steps(), 3);
    }
}

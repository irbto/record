//! Edits of what a track carries besides its clips: the volume envelope, the
//! pencil, labels, and the effect chain.

use anyhow::{Result, bail};

use super::{EnvelopePoint, Label};
use crate::audio_edit::{Document, Signal, TrackId, chain::TrackEffect};

impl Document {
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
}

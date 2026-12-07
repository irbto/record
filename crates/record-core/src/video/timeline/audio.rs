//! The sound of a timeline: the mixer and the WAV file.

use std::{
    collections::HashMap,
    fs,
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

use anyhow::{Context, Result, bail};

use super::super::sources::{AudioStream, MIX_RATE, MediaKind};
use crate::audio::windows::{ComGuard, MediaFoundationGuard};

use super::{ClipPlan, MAX_FPS, Timeline, audio_index, plan_track};

/// Mixes the audible clips of a timeline, block after block, at 48 kHz
/// stereo. The blocks must follow each other.
pub(super) struct AudioMixer {
    fps: u32,
    plans: Vec<ClipPlan>,
    open: HashMap<usize, AudioStream>,
    block: Vec<f32>,
    mix: Vec<f32>,
}

impl AudioMixer {
    /// Plans the clips of the audible tracks. Pictures give no sound.
    pub(super) fn new(timeline: &Timeline) -> Self {
        let audible = timeline.audible();
        let plans = timeline
            .tracks
            .iter()
            .enumerate()
            .filter(|(index, _)| audible[*index])
            .flat_map(|(index, track)| plan_track(index, track, timeline.fps))
            .filter(|plan| MediaKind::from_path(&plan.clip.source) != Some(MediaKind::Image))
            .collect();
        Self {
            fps: timeline.fps,
            plans,
            open: HashMap::new(),
            block: Vec::new(),
            mix: Vec::new(),
        }
    }

    /// Mixes `count` frames from audio frame `first` into `pcm`.
    ///
    /// # Safety
    ///
    /// COM and Media Foundation must be initialized on the calling thread.
    pub(super) unsafe fn mix(
        &mut self,
        first: u64,
        count: usize,
        pcm: &mut Vec<i16>,
    ) -> Result<()> {
        let last = first + count as u64;
        let rate = f64::from(MIX_RATE);
        self.mix.clear();
        self.mix.resize(count * 2, 0.0);
        for (plan_index, plan) in self.plans.iter().enumerate() {
            let begin = audio_index(plan.start, self.fps).max(first);
            let end = audio_index(plan.end, self.fps).min(last);
            if begin >= end {
                continue;
            }
            let stream = match self.open.entry(plan_index) {
                std::collections::hash_map::Entry::Occupied(entry) => entry.into_mut(),
                std::collections::hash_map::Entry::Vacant(entry) => {
                    // A clip that starts before the block opens part way in.
                    let late = begin as f64 / rate - plan.start / f64::from(self.fps);
                    let at = plan.clip.in_seconds + late.max(0.0) * plan.clip.speed;
                    entry.insert(
                        unsafe { AudioStream::open(&plan.clip.source, at, plan.clip.speed) }
                            .with_context(|| {
                                format!("could not open {}", plan.clip.source.display())
                            })?,
                    )
                }
            };
            let frames = usize::try_from(end - begin)?;
            self.block.resize(frames * 2, 0.0);
            unsafe { stream.pull(&mut self.block)? };
            let offset = usize::try_from(begin - first)?;
            let targets = &mut self.mix.as_chunks_mut::<2>().0[offset..offset + frames];
            for (index, (target, value)) in targets
                .iter_mut()
                .zip(self.block.as_chunks::<2>().0)
                .enumerate()
            {
                let gain = plan.gain((begin + index as u64) as f64 / rate, self.fps) as f32;
                target[0] += value[0] * gain;
                target[1] += value[1] * gain;
            }
        }
        // Clips that ended free their decoders.
        let (plans, fps) = (&self.plans, self.fps);
        self.open
            .retain(|plan_index, _| audio_index(plans[*plan_index].end, fps) > last);
        pcm.clear();
        pcm.extend(
            self.mix
                .iter()
                .map(|value| (value * 32_767.0).round().clamp(-32_768.0, 32_767.0) as i16),
        );
        Ok(())
    }
}

/// Mixes the sound of a timeline from a time on, for at most `seconds`, as
/// interleaved 48 kHz stereo PCM16.
///
/// # Errors
///
/// Fails on a missing or unreadable source, or a cancel.
pub fn render_timeline_audio(
    timeline: &Timeline,
    from_seconds: f64,
    seconds: f64,
    cancel: &AtomicBool,
) -> Result<Vec<i16>> {
    if timeline.fps == 0 || timeline.fps > MAX_FPS {
        bail!("the frame rate must be between 1 and {MAX_FPS}");
    }
    let mixer = AudioMixer::new(timeline);
    let missing: Vec<String> = mixer
        .plans
        .iter()
        .map(|plan| &plan.clip.source)
        .filter(|source| !source.is_file())
        .map(|source| source.display().to_string())
        .collect();
    if !missing.is_empty() {
        bail!("missing sources: {}", missing.join(", "));
    }
    let rate = f64::from(MIX_RATE);
    let first = (from_seconds.max(0.0) * rate).round() as u64;
    let end = audio_index(timeline.frames() as f64, timeline.fps)
        .min(first + (seconds.max(0.0) * rate).round() as u64);
    let _com = ComGuard::new()?;
    let _media_foundation = MediaFoundationGuard::new()?;
    let mut mixer = mixer;
    let mut out = Vec::with_capacity(usize::try_from(end.saturating_sub(first) * 2)?);
    let mut pcm = Vec::new();
    let mut at = first;
    while at < end {
        if cancel.load(Ordering::Relaxed) {
            bail!("the mix was cancelled");
        }
        let count = usize::try_from((end - at).min(u64::from(MIX_RATE / 10)))?;
        unsafe { mixer.mix(at, count, &mut pcm)? };
        out.extend_from_slice(&pcm);
        at += count as u64;
    }
    Ok(out)
}

/// Writes interleaved stereo PCM16 as a WAV file.
///
/// # Errors
///
/// Fails when the file cannot be written.
pub fn write_wav(path: &Path, samples: &[i16], rate: u32) -> Result<()> {
    let data = u32::try_from(samples.len() * 2).context("the sound is too long for a WAV")?;
    let mut bytes = Vec::with_capacity(44 + samples.len() * 2);
    bytes.extend_from_slice(b"RIFF");
    bytes.extend_from_slice(&(36 + data).to_le_bytes());
    bytes.extend_from_slice(b"WAVEfmt ");
    bytes.extend_from_slice(&16_u32.to_le_bytes());
    bytes.extend_from_slice(&1_u16.to_le_bytes());
    bytes.extend_from_slice(&2_u16.to_le_bytes());
    bytes.extend_from_slice(&rate.to_le_bytes());
    bytes.extend_from_slice(&(rate * 4).to_le_bytes());
    bytes.extend_from_slice(&4_u16.to_le_bytes());
    bytes.extend_from_slice(&16_u16.to_le_bytes());
    bytes.extend_from_slice(b"data");
    bytes.extend_from_slice(&data.to_le_bytes());
    for sample in samples {
        bytes.extend_from_slice(&sample.to_le_bytes());
    }
    fs::write(path, bytes).with_context(|| format!("could not write {}", path.display()))
}

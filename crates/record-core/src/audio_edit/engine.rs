//! The mix engine: pulls blocks from each track's segments through its
//! chain, applies the envelope, level, and balance, and mixes to stereo.
//!
//! The same [`Player`] feeds the real-time output, a save, a mixdown, and
//! an analysis, so they all sound the same; only a save may process the
//! tracks of a block on several threads. [`Control`] carries chain changes
//! to a player on the audio thread and reports its position back.

use std::{
    ops::Range,
    sync::{
        Mutex,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
};

use rayon::prelude::*;

use super::{
    EnvelopePoint, Mix, TrackId,
    chain::{Chain, Fresh, TrackEffect, TrackRenderer},
    effects::NoiseProfile,
    envelope_gains,
    live::Processor,
};

/// Frames the player renders at a time.
pub const BLOCK: usize = 4096;

/// One track as it plays.
struct Voice {
    id: TrackId,
    renderer: TrackRenderer,
    factors: [f32; 2],
    envelope: Vec<EnvelopePoint>,
    buffers: Vec<Vec<f32>>,
    gains: Vec<f32>,
}

impl Voice {
    /// Renders the next `frames` frames into the buffers, enveloped.
    fn render(&mut self, start: usize, frames: usize) {
        let mut parts: Vec<&mut [f32]> = self
            .buffers
            .iter_mut()
            .map(|buffer| &mut buffer[..frames])
            .collect();
        self.renderer.render(&mut parts);
        if !self.envelope.is_empty() {
            envelope_gains(&self.envelope, start, &mut self.gains[..frames]);
            for buffer in &mut self.buffers {
                for (sample, gain) in buffer[..frames].iter_mut().zip(&self.gains) {
                    *sample *= gain;
                }
            }
        }
    }
}

/// Plays a mix from a frame to a frame.
pub struct Player {
    rate: u32,
    position: usize,
    end: usize,
    voices: Vec<Voice>,
    parallel: bool,
}

impl std::fmt::Debug for Player {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Player")
            .field("position", &self.position)
            .field("end", &self.end)
            .finish_non_exhaustive()
    }
}

impl Player {
    /// Prepares to play `range` of the mix: every track that sounds, each
    /// through its chain warmed up before the start.
    #[must_use]
    pub fn new(mix: &Mix, range: Range<usize>) -> Self {
        let any_solo = mix.tracks.iter().any(|track| track.solo);
        let voices = mix
            .tracks
            .iter()
            .filter(|track| !track.channels.is_empty())
            .filter_map(|track| {
                let factors = track.mix_factors(any_solo)?;
                let renderer =
                    TrackRenderer::new(track, mix.sample_rate, mix.noise.as_ref(), range.start);
                let channels = renderer.channels();
                Some(Voice {
                    id: track.id,
                    renderer,
                    factors,
                    envelope: track.envelope.clone(),
                    buffers: vec![vec![0.0; BLOCK]; channels],
                    gains: vec![1.0; BLOCK],
                })
            })
            .collect();
        Self {
            rate: mix.sample_rate,
            position: range.start,
            end: range.end,
            voices,
            parallel: false,
        }
    }

    /// Lets one block of the tracks render on several threads (for saving).
    pub const fn set_parallel(&mut self, parallel: bool) {
        self.parallel = parallel;
    }

    /// Frames per second.
    #[must_use]
    pub const fn rate(&self) -> u32 {
        self.rate
    }

    /// The frame of the next output frame.
    #[must_use]
    pub const fn position(&self) -> usize {
        self.position
    }

    /// The frame where playing stops.
    #[must_use]
    pub const fn end(&self) -> usize {
        self.end
    }

    /// Reports whether everything played.
    #[must_use]
    pub const fn finished(&self) -> bool {
        self.position >= self.end
    }

    /// Fills interleaved stereo frames. Past the end it writes silence.
    /// Returns the frames that held audio.
    pub fn fill(&mut self, out: &mut [f32]) -> usize {
        out.fill(0.0);
        let total = out.len() / 2;
        let mut done = 0;
        while done < total {
            let frames = (total - done)
                .min(BLOCK)
                .min(self.end.saturating_sub(self.position));
            if frames == 0 {
                break;
            }
            let start = self.position;
            if self.parallel && self.voices.len() > 1 {
                self.voices
                    .par_iter_mut()
                    .for_each(|voice| voice.render(start, frames));
            } else {
                for voice in &mut self.voices {
                    voice.render(start, frames);
                }
            }
            let block = &mut out[done * 2..(done + frames) * 2];
            for voice in &self.voices {
                let [left, right] = voice.factors;
                match voice.buffers.as_slice() {
                    [mono] => {
                        for (frame, &sample) in
                            block.as_chunks_mut::<2>().0.iter_mut().zip(&mono[..frames])
                        {
                            frame[0] += sample * left;
                            frame[1] += sample * right;
                        }
                    }
                    [first, second, ..] => {
                        for ((frame, &l), &r) in block
                            .as_chunks_mut::<2>()
                            .0
                            .iter_mut()
                            .zip(&first[..frames])
                            .zip(&second[..frames])
                        {
                            frame[0] += l * left;
                            frame[1] += r * right;
                        }
                    }
                    [] => {}
                }
            }
            self.position += frames;
            done += frames;
        }
        done
    }

    /// Changes the chain of one track while it plays; see [`Chain::update`].
    pub fn update(
        &mut self,
        track: TrackId,
        effects: &[TrackEffect],
        fresh: Fresh,
    ) -> Vec<Box<dyn Processor>> {
        match self.voices.iter_mut().find(|voice| voice.id == track) {
            Some(voice) => voice.renderer.update(effects, fresh),
            None => fresh.into_iter().map(|(_, processor)| processor).collect(),
        }
    }
}

/// A chain change for a playing track, with its new processors made away
/// from the audio thread.
pub struct ChainUpdate {
    /// The track.
    pub track: TrackId,
    /// The new chain.
    pub effects: Vec<TrackEffect>,
    /// Processors for effects that the old chain did not have.
    pub fresh: Fresh,
}

impl std::fmt::Debug for ChainUpdate {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ChainUpdate")
            .field("track", &self.track)
            .finish_non_exhaustive()
    }
}

impl ChainUpdate {
    /// Prepares a change from `old` to `new` for a track of `channels` channels.
    #[must_use]
    pub fn new(
        track: TrackId,
        old: &[TrackEffect],
        new: Vec<TrackEffect>,
        channels: usize,
        rate: u32,
        noise: Option<&NoiseProfile>,
    ) -> Self {
        let fresh = Chain::fresh(old, &new, channels, rate, noise);
        Self {
            track,
            effects: new,
            fresh,
        }
    }
}

/// What the audio thread and the rest of the program share while playing.
#[derive(Default)]
pub struct Control {
    /// Asks the audio thread to stop now.
    pub stop: AtomicBool,
    /// Set by the audio thread when it has stopped.
    pub done: AtomicBool,
    /// The frame now heard at the output.
    pub position: AtomicU64,
    /// Times the output ran dry because a block was not ready in time.
    pub underruns: AtomicU64,
    /// The share of the buffer time spent rendering, in thousandths.
    pub load: AtomicU64,
    generation: AtomicU64,
    seen: AtomicU64,
    pending: Mutex<Vec<ChainUpdate>>,
    garbage: Mutex<Vec<Box<dyn Processor>>>,
}

impl std::fmt::Debug for Control {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Control")
            .field("position", &self.position.load(Ordering::Relaxed))
            .finish_non_exhaustive()
    }
}

impl Control {
    /// Queues a chain change for the audio thread.
    pub fn send(&self, update: ChainUpdate) {
        if let Ok(mut pending) = self.pending.lock() {
            pending.push(update);
        }
        self.generation.fetch_add(1, Ordering::Release);
        // Free what the audio thread handed back meanwhile.
        if let Ok(mut garbage) = self.garbage.lock() {
            garbage.clear();
        }
    }

    /// On the audio thread: applies queued chain changes. It never waits;
    /// when the queue is busy it tries again at the next buffer.
    pub fn receive(&self, player: &mut Player) {
        let generation = self.generation.load(Ordering::Acquire);
        if generation == self.seen.load(Ordering::Relaxed) {
            return;
        }
        let Ok(mut pending) = self.pending.try_lock() else {
            return;
        };
        let mut dropped = Vec::new();
        for update in pending.drain(..) {
            dropped.extend(player.update(update.track, &update.effects, update.fresh));
        }
        drop(pending);
        self.seen.store(generation, Ordering::Relaxed);
        if !dropped.is_empty()
            && let Ok(mut garbage) = self.garbage.try_lock()
        {
            garbage.extend(dropped);
        }
    }
}

/// Runs a player into a sink the way the output does, in blocks of
/// `frames`, taking chain changes between blocks. Returns when it ends or
/// when `control.stop` is set. Tests use it with a fake sink.
pub fn pump(player: &mut Player, control: &Control, frames: usize, mut sink: impl FnMut(&[f32])) {
    let mut block = vec![0.0_f32; frames * 2];
    while !player.finished() && !control.stop.load(Ordering::Relaxed) {
        control.receive(player);
        player.fill(&mut block);
        sink(&block);
        control
            .position
            .store(player.position() as u64, Ordering::Relaxed);
    }
    control.done.store(true, Ordering::Release);
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::audio_edit::{
        Decoded, Document,
        chain::Automation,
        dsp::Noise,
        params::{ParamValue, Params},
    };

    fn noise(len: usize, seed: u64) -> Vec<f32> {
        let mut source = Noise::new(seed);
        (0..len).map(|_| (source.sample() * 0.3) as f32).collect()
    }

    fn effect(kind: &str, id: &str) -> TrackEffect {
        TrackEffect::new(
            id.to_owned(),
            true,
            Params::effect(kind, HashMap::new()).unwrap(),
            Automation::default(),
            1.0,
        )
        .unwrap()
    }

    fn document() -> Document {
        let mut doc = Document::new(
            "Test",
            Decoded {
                sample_rate: 48_000,
                channels: vec![noise(48_000, 1), noise(48_000, 2)],
            },
        )
        .unwrap();
        let id = doc.tracks()[0].id;
        doc.set_effects(id, vec![effect("reverb", "r"), effect("echo", "e")], None)
            .unwrap();
        doc
    }

    #[test]
    fn the_player_matches_a_save_for_any_buffer_size() {
        let doc = document();
        let mix = doc.mix();
        let mut saved = Vec::new();
        mix.render(0..48_000, 65_536, |block| {
            saved.extend_from_slice(block);
            Ok(())
        })
        .unwrap();
        let mut player = Player::new(&mix, 0..48_000);
        let control = Control::default();
        let mut played = Vec::new();
        pump(&mut player, &control, 441, |block| {
            played.extend_from_slice(block)
        });
        assert!(played.len() >= saved.len());
        for (a, b) in saved.iter().zip(&played) {
            assert!((a - b).abs() < 1e-6);
        }
        assert!(control.done.load(Ordering::Acquire));
        assert_eq!(control.position.load(Ordering::Relaxed), 48_000);
    }

    #[test]
    fn a_live_change_reaches_the_playing_sound_and_stop_is_immediate() {
        let doc = document();
        let id = doc.tracks()[0].id;
        let mix = doc.mix();
        let mut player = Player::new(&mix, 0..48_000);
        let control = Control::default();
        let mut blocks = 0;
        let mut loud = 0.0_f32;
        pump(&mut player, &control, 480, |block| {
            blocks += 1;
            if blocks == 10 {
                // Silence the track live, keeping the reverb and echo.
                let mut effects = mix.tracks[0].effects.clone();
                let mut mute = effect("amplify", "m");
                mute.params.set("gain", ParamValue::Number(-48.0));
                effects.push(mute);
                control.send(ChainUpdate::new(
                    id,
                    &mix.tracks[0].effects,
                    effects,
                    2,
                    48_000,
                    None,
                ));
            }
            if blocks > 20 {
                loud = block.iter().fold(loud, |m, s| m.max(s.abs()));
            }
            if blocks == 40 {
                control.stop.store(true, Ordering::Relaxed);
            }
        });
        assert_eq!(blocks, 40);
        assert!(loud < 0.02, "{loud}");
    }

    #[test]
    fn processed_peaks_describe_the_track_after_its_chain() {
        let mut doc = document();
        let id = doc.tracks()[0].id;
        let mut quiet = effect("amplify", "q");
        quiet.params.set("gain", ParamValue::Number(-20.0));
        quiet.params.set("allowClip", ParamValue::Bool(true));
        doc.set_effects(id, vec![quiet], Some("Quieter")).unwrap();
        assert_eq!(doc.undo_label(), Some("Quieter"));
        let track = &doc.tracks()[0];
        let raw = track.channels[0].extent(0..48_000);
        let peaks = crate::audio_edit::chain::render_peaks(track, 48_000, None, 0..48_000);
        assert_eq!(peaks[0].len(), 48_000 / crate::audio_edit::chain::PEAK_BIN);
        let high = peaks[0].iter().fold(0.0_f32, |m, bin| m.max(bin[1]));
        assert!((high - raw[1] * 0.1).abs() < 0.002, "{high} vs {}", raw[1]);
    }

    #[test]
    fn live_changes_undo_to_the_chain_before_the_drag() {
        let mut doc = document();
        let id = doc.tracks()[0].id;
        let before = doc.tracks()[0].effects.clone();
        let steps = doc.undo_label().map(str::to_owned);
        for gain in [1.0, 2.0, 3.0] {
            let mut fx = effect("amplify", "drag");
            fx.params.set("gain", ParamValue::Number(gain));
            doc.set_effects_live(id, vec![fx]).unwrap();
        }
        assert_eq!(doc.undo_label().map(str::to_owned), steps);
        let after = doc.tracks()[0].effects.clone();
        doc.set_effects(id, after, None).unwrap();
        assert_eq!(doc.undo_label(), Some("Effects"));
        doc.undo();
        assert_eq!(doc.tracks()[0].effects, before);
    }

    /// Measures real-time cost: 8 stereo tracks, each with EQ, compressor,
    /// reverb, and delay. Run with
    /// `cargo test --release -p record-core chain_cpu -- --ignored --nocapture`.
    #[test]
    #[ignore = "a timing run, not a check"]
    fn chain_cpu() {
        let seconds = 20;
        let len = 48_000 * seconds;
        let mut doc = Document::new(
            "Bench",
            Decoded {
                sample_rate: 48_000,
                channels: vec![noise(len, 1), noise(len, 2)],
            },
        )
        .unwrap();
        let first = doc.tracks()[0].id;
        for _ in 0..7 {
            doc.duplicate(&[first], 0..len).unwrap();
        }
        let ids: Vec<TrackId> = doc.tracks().iter().map(|t| t.id).collect();
        for id in ids {
            let mut eq = effect("parametricEq", "eq");
            eq.params.set("gain1", ParamValue::Number(4.0));
            doc.set_effects(
                id,
                vec![
                    eq,
                    effect("compressor", "c"),
                    effect("reverb", "r"),
                    effect("delay", "d"),
                ],
                None,
            )
            .unwrap();
        }
        let mix = doc.mix();
        let control = Control::default();
        let mut player = Player::new(&mix, 0..len);
        let started = std::time::Instant::now();
        pump(&mut player, &control, 480, |_| {});
        let live = started.elapsed().as_secs_f64();
        println!(
            "live, one thread, 10 ms buffers: {:.1} % of one core for 8 tracks x 4 effects",
            100.0 * live / seconds as f64
        );
        let started = std::time::Instant::now();
        mix.render(0..len, 65_536, |_| Ok(())).unwrap();
        let save = started.elapsed().as_secs_f64();
        println!(
            "save, tracks in parallel: {:.1}x real time",
            seconds as f64 / save
        );
        let started = std::time::Instant::now();
        let chunks: Vec<usize> = (0..len).step_by(480_000).collect();
        mix.tracks.par_iter().for_each(|track| {
            chunks.par_iter().for_each(|&start| {
                let _ = crate::audio_edit::chain::render_peaks(
                    track,
                    48_000,
                    None,
                    start..(start + 480_000).min(len),
                );
            });
        });
        let background = started.elapsed().as_secs_f64();
        println!(
            "background peaks, tracks and 10 s chunks in parallel (with warm-up): {:.1}x real time per track set",
            seconds as f64 / background
        );
    }
}

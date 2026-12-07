//! Live spectral effects: noise reduction, spectral edits, and pitch.

use super::{CELL, Processor, Setup, db, frames};
use crate::audio_edit::{
    chain::ParamView,
    dsp::StftStream,
    effects::spectral_size,
    stretch::{PitchState, Yin, pitch_frame_size},
};

/// A noise estimate by minimum statistics (after Martin): the minimum of
/// the smoothed power of each bin over about 1.5 s, raised for its bias.
struct MinimumStatistics {
    smoothed: Vec<f32>,
    current: Vec<f32>,
    windows: Vec<Vec<f32>>,
    count: usize,
    length: usize,
    filled: usize,
}

impl MinimumStatistics {
    fn new(bins: usize, frames_per_second: f64) -> Self {
        const WINDOWS: usize = 8;
        Self {
            smoothed: vec![0.0; bins],
            current: vec![f32::INFINITY; bins],
            windows: vec![vec![f32::INFINITY; bins]; WINDOWS],
            count: 0,
            length: ((1.5 * frames_per_second) as usize / WINDOWS).max(1),
            filled: 0,
        }
    }

    fn update(&mut self, power: &[f32], estimate: &mut [f32]) {
        for (((smoothed, current), &value), slot) in self
            .smoothed
            .iter_mut()
            .zip(&mut self.current)
            .zip(power)
            .zip(estimate.iter_mut())
        {
            *smoothed = if self.filled == 0 && self.count == 0 {
                value
            } else {
                0.85 * *smoothed + 0.15 * value
            };
            *current = current.min(*smoothed);
            *slot = *current;
        }
        for window in &self.windows[..self.filled] {
            for (slot, &value) in estimate.iter_mut().zip(window) {
                *slot = slot.min(value);
            }
        }
        for slot in estimate.iter_mut() {
            *slot *= 1.5;
        }
        self.count += 1;
        if self.count == self.length {
            self.count = 0;
            self.windows.rotate_right(1);
            self.windows[0].copy_from_slice(&self.current);
            self.current.fill(f32::INFINITY);
            self.filled = (self.filled + 1).min(self.windows.len());
        }
    }
}

/// A spectral gate. With a learned profile, bins that stay below the noise
/// power raised by the sensitivity fall by the reduction; without one, the
/// noise is estimated as it plays. Gains open at once, close over about
/// 150 ms, and are smoothed over neighbouring bins.
pub(super) struct NoiseGate {
    rate: f64,
    size: usize,
    learned: Option<Vec<f32>>,
    use_learned: bool,
    sensitivity: f32,
    floor: f32,
    smooth: usize,
    channels: Vec<NoiseChannel>,
}

struct NoiseChannel {
    stream: StftStream,
    gains: Vec<f32>,
    power: Vec<f32>,
    noise: Vec<f32>,
    logs: Vec<f32>,
    estimate: MinimumStatistics,
}

impl NoiseGate {
    pub(super) fn new(setup: &Setup<'_>) -> Self {
        let size = spectral_size(setup.rate);
        let bins = size / 2 + 1;
        let rate = f64::from(setup.rate);
        let learned = setup
            .noise
            .filter(|profile| profile.rate == setup.rate && profile.size == size)
            .map(|profile| profile.power.clone());
        Self {
            rate,
            size,
            learned,
            use_learned: false,
            sensitivity: 1.0,
            floor: 1.0,
            smooth: 0,
            channels: (0..setup.channels.max(1))
                .map(|_| NoiseChannel {
                    stream: StftStream::new(size),
                    gains: vec![1.0; bins],
                    power: vec![0.0; bins],
                    noise: vec![0.0; bins],
                    logs: vec![0.0; bins + 1],
                    estimate: MinimumStatistics::new(bins, rate / (size / 4) as f64),
                })
                .collect(),
        }
    }
}

impl Processor for NoiseGate {
    fn set(&mut self, p: &ParamView<'_>) {
        self.use_learned = p.text("profile") == "learned" && self.learned.is_some();
        self.sensitivity = 10_f32.powf(p.num("sensitivity") as f32 / 10.0);
        self.floor = db(-p.num("reduce")) as f32;
        self.smooth = p.num("smoothing").round() as usize;
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let hop_seconds = (self.size / 4) as f32 / self.rate as f32;
        let fall = self.floor.max(1e-6).powf(hop_seconds / 0.15);
        let (sensitivity, floor, smooth) = (self.sensitivity, self.floor, self.smooth);
        let learned = self.learned.as_deref().filter(|_| self.use_learned);
        for (channel, state) in channels.iter_mut().zip(&mut self.channels) {
            for sample in channel.iter_mut() {
                let (out, due) = state.stream.push(*sample);
                *sample = out;
                if !due {
                    continue;
                }
                let bins = state.stream.analyze();
                let count = bins.len();
                for (power, bin) in state.power.iter_mut().zip(bins.iter()) {
                    *power = bin.norm_sqr();
                }
                match learned {
                    Some(profile) => state.noise.copy_from_slice(profile),
                    None => state.estimate.update(&state.power, &mut state.noise),
                }
                for index in 0..count {
                    let raw = if state.power[index] > state.noise[index] * sensitivity {
                        1.0
                    } else {
                        floor
                    };
                    state.gains[index] = raw.max(state.gains[index] * fall).min(1.0);
                }
                state.logs[0] = 0.0;
                for index in 0..count {
                    state.logs[index + 1] = state.logs[index] + state.gains[index].max(1e-6).ln();
                }
                for (index, bin) in bins.iter_mut().enumerate() {
                    let (a, b) = (
                        index.saturating_sub(smooth),
                        (index + smooth + 1).min(count),
                    );
                    *bin *= ((state.logs[b] - state.logs[a]) / (b - a) as f32).exp();
                }
                state.stream.synthesize(true);
            }
        }
    }

    fn latency(&self) -> usize {
        self.size
    }

    fn warmup(&self) -> usize {
        self.size + (1.5 * self.rate) as usize
    }
}

/// Spectral delete, EQ, and shelves over a band.
pub(super) struct Spectral {
    id: String,
    rate: f64,
    size: usize,
    low: f64,
    high: f64,
    gain: f32,
    streams: Vec<StftStream>,
}

impl Spectral {
    pub(super) fn new(id: &str, setup: &Setup<'_>) -> Self {
        let size = spectral_size(setup.rate);
        Self {
            id: id.to_owned(),
            rate: f64::from(setup.rate),
            size,
            low: 0.0,
            high: 0.0,
            gain: 1.0,
            streams: (0..setup.channels.max(1))
                .map(|_| StftStream::new(size))
                .collect(),
        }
    }
}

impl Processor for Spectral {
    fn set(&mut self, p: &ParamView<'_>) {
        let (low, high) = (p.num("low"), p.num("high"));
        self.low = low.min(high);
        self.high = low.max(high);
        self.gain = if self.id == "spectralDelete" {
            0.0
        } else {
            db(p.num("gain")) as f32
        };
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let shelves = self.id == "spectralShelves";
        let step = self.rate / self.size as f64;
        for (channel, stream) in channels.iter_mut().zip(&mut self.streams) {
            for sample in channel.iter_mut() {
                let (out, due) = stream.push(*sample);
                *sample = out;
                if due {
                    let bins = stream.analyze();
                    for (index, bin) in bins.iter_mut().enumerate() {
                        let hz = index as f64 * step;
                        if (hz >= self.low && hz <= self.high) != shelves {
                            *bin *= self.gain;
                        }
                    }
                    stream.synthesize(true);
                }
            }
        }
    }

    fn latency(&self) -> usize {
        self.size
    }

    fn warmup(&self) -> usize {
        self.size
    }
}

/// Pitch shift, and pitch correction: YIN finds the pitch of each frame of
/// the first channel, and the shifter moves it part of the way (the
/// strength) to the nearest note of the scale, keeping formants.
pub(super) struct Pitch {
    tune: bool,
    rate: u32,
    size: usize,
    ratio: f32,
    formant: bool,
    key: i32,
    degrees: &'static [i32],
    strength: f64,
    yin: Option<Yin>,
    streams: Vec<(StftStream, PitchState)>,
}

impl Pitch {
    pub(super) fn new(id: &str, setup: &Setup<'_>) -> Self {
        let size = pitch_frame_size(setup.rate);
        let tune = id == "autoTune";
        Self {
            tune,
            rate: setup.rate,
            size,
            ratio: 1.0,
            formant: true,
            key: 0,
            degrees: &[],
            strength: 0.0,
            yin: tune.then(|| Yin::with_span(setup.rate, size)),
            streams: (0..setup.channels.max(1))
                .map(|_| (StftStream::new(size), PitchState::new(size, setup.rate)))
                .collect(),
        }
    }

    /// The ratio that moves the pitch of the frame towards the scale.
    fn correction(&mut self, frame: &[f32]) -> f32 {
        let Some(yin) = self.yin.as_mut() else {
            return 1.0;
        };
        let span = yin.span();
        let start = frame.len().saturating_sub(span) / 2;
        let Some(hz) = yin
            .detect(&frame[start..])
            .filter(|hz| (60.0..1200.0).contains(hz))
        else {
            return 1.0;
        };
        let midi = 69.0 + 12.0 * (f64::from(hz) / 440.0).log2();
        let mut best = midi.round() as i32;
        let mut distance = f64::INFINITY;
        for note in (midi.floor() as i32 - 2)..=(midi.ceil() as i32 + 2) {
            if self.degrees.contains(&(note - self.key).rem_euclid(12)) {
                let gap = (f64::from(note) - midi).abs();
                if gap < distance {
                    distance = gap;
                    best = note;
                }
            }
        }
        2_f64.powf((f64::from(best) - midi) * self.strength / 12.0) as f32
    }
}

impl Processor for Pitch {
    fn set(&mut self, p: &ParamView<'_>) {
        if self.tune {
            const NAMES: [&str; 12] = [
                "C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B",
            ];
            self.key = NAMES
                .iter()
                .position(|name| *name == p.text("key"))
                .unwrap_or(0) as i32;
            self.degrees = match p.text("scale").as_str() {
                "major" => &[0, 2, 4, 5, 7, 9, 11],
                "minor" => &[0, 2, 3, 5, 7, 8, 10],
                _ => &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
            };
            self.strength = p.num("strength") / 100.0;
            self.formant = true;
        } else {
            self.ratio = 2_f32.powf(p.num("semitones") as f32 / 12.0);
            self.formant = p.flag("formant");
        }
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        // Frames fall on the same sample in every channel: the first
        // channel finds the correction, the others use it.
        let mut ratios = [1.0_f32; CELL];
        for (number, channel) in channels.iter_mut().enumerate() {
            for (index, sample) in channel.iter_mut().take(n).enumerate() {
                let (out, due) = self.streams[number].0.push(*sample);
                *sample = out;
                if !due {
                    continue;
                }
                let ratio = if !self.tune {
                    self.ratio
                } else if number == 0 {
                    let frame = self.streams[0].0.input().to_vec();
                    let found = self.correction(&frame);
                    ratios[index] = found;
                    found
                } else {
                    ratios[index]
                };
                let formant = self.formant;
                let (stream, state) = &mut self.streams[number];
                if (ratio - 1.0).abs() > 1e-6 || self.tune {
                    let bins = stream.analyze();
                    state.frame(bins, ratio, formant);
                    stream.synthesize(true);
                } else {
                    stream.synthesize(false);
                }
            }
        }
    }

    fn latency(&self) -> usize {
        self.size
    }

    fn warmup(&self) -> usize {
        self.size * 2 + usize::try_from(self.rate).unwrap_or(0) / 100
    }
}

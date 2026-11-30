//! Streaming processors: every effect that can run in a track's chain,
//! one block at a time, with its state kept between blocks.
//!
//! A processor gets its parameters at the start of each cell of [`CELL`]
//! frames ([`Processor::set`]) and then processes at most one cell
//! ([`Processor::process`]). Values that would click when they jump (gains,
//! mixes, delay times) glide per sample; filter coefficients glide per
//! cell. Processors that look ahead report it as [`Processor::latency`],
//! which the chain takes out.

use std::{collections::VecDeque, f64::consts::PI};

use realfft::num_complex::Complex32;

use super::{
    chain::ParamView,
    dsp::{
        Biquad, DelayLine, Fft, Noise, Pass, StftStream, Svf, Wave, butterworth, smoothing, wave_at,
    },
    effects::{NoiseProfile, curve_filter, spectral_size},
    params::CurvePoint,
    stretch::{PitchState, Yin, pitch_frame_size},
};

/// Frames between two parameter updates.
pub const CELL: usize = 64;

/// The glide of gains, mixes, delay times, and filter settings, in ms.
///
/// Only a de-zipper: long enough to keep a jump from clicking, short
/// enough that a `hold` key still lands as a jump. A value reaches 99 % of
/// a new target within about 9 ms.
pub const DEZIPPER_MS: f64 = 2.0;

/// The effects that run in a chain. The others (fades, tempo, speed,
/// repeat, reverse, truncate silence, normalize, loudness, click removal,
/// clip fix, DC removal, crossfade, learn noise) need the whole selection.
pub const LIVE_EFFECTS: &[&str] = &[
    "amplify",
    "compressor",
    "limiter",
    "pitch",
    "eqCurve",
    "graphicEq",
    "parametricEq",
    "highPass",
    "lowPass",
    "notch",
    "shelf",
    "noiseReduction",
    "gate",
    "echo",
    "delay",
    "reverb",
    "distortion",
    "phaser",
    "flanger",
    "chorus",
    "tremolo",
    "wahwah",
    "vocoder",
    "autoTune",
    "invert",
    "stereoWidth",
    "channelSwap",
    "silence",
    "spectralDelete",
    "spectralEq",
    "spectralShelves",
];

/// Reports whether an effect can run in a chain.
#[must_use]
pub fn is_live(id: &str) -> bool {
    LIVE_EFFECTS.contains(&id)
}

/// What a processor is made for.
#[derive(Clone, Copy, Debug)]
pub struct Setup<'a> {
    /// Frames per second.
    pub rate: u32,
    /// One or two.
    pub channels: usize,
    /// The noise of "Learn Noise Profile".
    pub noise: Option<&'a NoiseProfile>,
}

/// One effect that processes a stream.
pub trait Processor: Send {
    /// Takes the parameters for the next cell.
    fn set(&mut self, params: &ParamView<'_>);
    /// Processes at most [`CELL`] frames in place, one slice per channel.
    fn process(&mut self, channels: &mut [&mut [f32]]);
    /// Frames by which the output trails the input.
    fn latency(&self) -> usize {
        0
    }
    /// Frames of input that bring the state close to where playing from
    /// the start would have left it.
    fn warmup(&self) -> usize {
        0
    }
}

/// A value that glides to its target, per sample.
#[derive(Clone, Copy, Debug)]
pub struct Smooth {
    value: f64,
    target: f64,
    coefficient: f64,
    primed: bool,
}

impl Smooth {
    /// Glides over about `ms` milliseconds.
    #[must_use]
    pub fn new(rate: f64, ms: f64) -> Self {
        Self {
            value: 0.0,
            target: 0.0,
            coefficient: smoothing(rate, ms),
            primed: false,
        }
    }

    /// Sets the target; the first target is taken at once.
    pub const fn to(&mut self, target: f64) {
        if !self.primed {
            self.value = target;
            self.primed = true;
        }
        self.target = target;
    }

    /// The next value.
    #[inline]
    pub fn step(&mut self) -> f64 {
        self.value = self.target + self.coefficient * (self.value - self.target);
        self.value
    }

    /// The next `n` values (at most a cell).
    fn ramp(&mut self, n: usize) -> [f64; CELL] {
        let mut out = [0.0; CELL];
        for slot in out.iter_mut().take(n) {
            *slot = self.step();
        }
        out
    }
}

fn db(value: f64) -> f64 {
    10_f64.powf(value / 20.0)
}

fn frames(channels: &[&mut [f32]]) -> usize {
    channels
        .first()
        .map_or(0, |channel| channel.len())
        .min(CELL)
}

/// A fixed delay of whole samples.
#[derive(Clone, Debug)]
struct Delay {
    buffer: Vec<f32>,
    at: usize,
}

impl Delay {
    fn new(length: usize) -> Self {
        Self {
            buffer: vec![0.0; length],
            at: 0,
        }
    }

    #[inline]
    fn pass(&mut self, sample: f32) -> f32 {
        if self.buffer.is_empty() {
            return sample;
        }
        let out = std::mem::replace(&mut self.buffer[self.at], sample);
        self.at = (self.at + 1) % self.buffer.len();
        out
    }
}

/// Seconds of decay to -60 dB of a loop that repeats every `period`
/// frames with a gain of `feedback`, in frames.
fn ring_out(period: f64, feedback: f64) -> usize {
    if feedback <= 1e-6 {
        return period as usize;
    }
    let repeats = (0.001_f64).ln() / feedback.min(0.999).ln();
    (period * repeats.max(1.0)) as usize
}

/// Makes the processor of an effect and gives it its first parameters.
#[must_use]
pub fn make(setup: &Setup<'_>, params: &ParamView<'_>) -> Box<dyn Processor> {
    let rate = f64::from(setup.rate);
    let channels = setup.channels.max(1);
    let mut processor: Box<dyn Processor> = match params.id() {
        "amplify" | "invert" | "silence" => Box::new(Gain {
            kind: params.id().to_owned(),
            gain: Smooth::new(rate, DEZIPPER_MS),
            clip: false,
        }),
        "stereoWidth" => Box::new(Width(Smooth::new(rate, DEZIPPER_MS))),
        "channelSwap" => Box::new(Swap),
        "graphicEq" | "parametricEq" | "highPass" | "lowPass" | "notch" | "shelf" => {
            Box::new(Filters::new(params.id(), rate, channels))
        }
        "eqCurve" => Box::new(Fir::new(rate, channels)),
        "compressor" => Box::new(Compressor::new(rate, channels)),
        "limiter" => Box::new(Limiter::new(rate, channels)),
        "gate" => Box::new(Gate::new(rate, channels)),
        "echo" => Box::new(Echo::new(rate, channels)),
        "delay" => Box::new(DelayFx::new(rate, channels)),
        "reverb" => Box::new(Reverb::new(rate)),
        "distortion" => Box::new(Distortion::new(rate, channels)),
        "phaser" => Box::new(Phaser::new(rate, channels)),
        "flanger" => Box::new(Flanger::new(rate, channels, false)),
        "chorus" => Box::new(Flanger::new(rate, channels, true)),
        "tremolo" => Box::new(Tremolo::new(rate)),
        "wahwah" => Box::new(Wah::new(rate, channels)),
        "vocoder" => Box::new(Vocoder::new(rate)),
        "noiseReduction" => Box::new(NoiseGate::new(setup)),
        "pitch" | "autoTune" => Box::new(Pitch::new(params.id(), setup)),
        "spectralDelete" | "spectralEq" | "spectralShelves" => {
            Box::new(Spectral::new(params.id(), setup))
        }
        // Not a live effect: pass the sound through.
        _ => Box::new(Gain {
            kind: "bypass".to_owned(),
            gain: Smooth::new(rate, DEZIPPER_MS),
            clip: false,
        }),
    };
    processor.set(params);
    processor
}

// ---------------------------------------------------------------- simple

struct Gain {
    kind: String,
    gain: Smooth,
    clip: bool,
}

impl Processor for Gain {
    fn set(&mut self, p: &ParamView<'_>) {
        let target = match self.kind.as_str() {
            "amplify" => db(p.num("gain")),
            "invert" => -1.0,
            "silence" => 0.0,
            _ => 1.0,
        };
        self.clip = self.kind == "amplify" && !p.flag("allowClip");
        self.gain.to(target);
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let gains = self.gain.ramp(n);
        for channel in channels.iter_mut() {
            for (sample, &gain) in channel.iter_mut().zip(&gains[..n]) {
                *sample = (f64::from(*sample) * gain) as f32;
                if self.clip {
                    *sample = sample.clamp(-1.0, 1.0);
                }
            }
        }
    }
}

struct Width(Smooth);

impl Processor for Width {
    fn set(&mut self, p: &ParamView<'_>) {
        self.0.to(p.num("width") / 100.0);
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let widths = self.0.ramp(n);
        if let [left, right, ..] = channels {
            for ((l, r), &width) in left.iter_mut().zip(right.iter_mut()).zip(&widths[..n]) {
                let (mid, side) = (0.5 * (*l + *r), 0.5 * (*l - *r) * width as f32);
                *l = mid + side;
                *r = mid - side;
            }
        }
    }
}

struct Swap;

impl Processor for Swap {
    fn set(&mut self, _: &ParamView<'_>) {}

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        if let [left, right, ..] = channels {
            for (l, r) in left.iter_mut().zip(right.iter_mut()) {
                std::mem::swap(l, r);
            }
        }
    }
}

// ---------------------------------------------------------------- filters

/// The biquad effects: their parameters glide per cell, and the filters
/// take new coefficients while keeping their state.
struct Filters {
    id: String,
    rate: f64,
    structure: String,
    values: Vec<f64>,
    chains: Vec<Vec<Biquad>>,
    channels: usize,
    gain: Smooth,
}

const GRAPHIC_BANDS: [(&str, f64); 10] = [
    ("b31", 31.25),
    ("b62", 62.5),
    ("b125", 125.0),
    ("b250", 250.0),
    ("b500", 500.0),
    ("b1k", 1000.0),
    ("b2k", 2000.0),
    ("b4k", 4000.0),
    ("b8k", 8000.0),
    ("b16k", 16_000.0),
];

impl Filters {
    fn new(id: &str, rate: f64, channels: usize) -> Self {
        Self {
            id: id.to_owned(),
            rate,
            structure: String::from("\u{0}"),
            values: Vec::new(),
            chains: Vec::new(),
            channels,
            gain: Smooth::new(rate, DEZIPPER_MS),
        }
    }

    /// The shape of the filter (what makes a new cascade) and its numbers.
    fn describe(&self, p: &ParamView<'_>) -> (String, Vec<f64>) {
        match self.id.as_str() {
            "graphicEq" => (
                String::new(),
                GRAPHIC_BANDS.iter().map(|(key, _)| p.num(key)).collect(),
            ),
            "parametricEq" => {
                let (mut shape, mut values) = (String::new(), Vec::new());
                for band in 1..=4 {
                    if p.flag(&format!("on{band}")) {
                        shape.push_str(&p.text(&format!("type{band}")));
                        shape.push(';');
                        values.push(p.num(&format!("freq{band}")));
                        values.push(p.num(&format!("gain{band}")));
                        values.push(p.num(&format!("q{band}")));
                    }
                }
                (shape, values)
            }
            "highPass" | "lowPass" => {
                let order = ((p.num("slope") / 6.0).round() as usize).clamp(1, 8);
                (order.to_string(), vec![p.num("freq")])
            }
            "notch" => (String::new(), vec![p.num("freq"), p.num("q")]),
            _ => (String::new(), vec![p.num("bass"), p.num("treble")]),
        }
    }

    fn design(&self) -> Vec<Biquad> {
        let (rate, v) = (self.rate, &self.values);
        match self.id.as_str() {
            "graphicEq" => GRAPHIC_BANDS
                .iter()
                .zip(v)
                .filter(|((_, hz), _)| *hz < rate * 0.45)
                .map(|((_, hz), &gain)| Biquad::peaking(rate, *hz, std::f64::consts::SQRT_2, gain))
                .collect(),
            "parametricEq" => self
                .structure
                .split(';')
                .filter(|kind| !kind.is_empty())
                .zip(v.chunks(3))
                .map(|(kind, band)| {
                    let (hz, gain, q) = (band[0], band[1], band[2]);
                    match kind {
                        "lowpass" => Biquad::lowpass(rate, hz, q),
                        "highpass" => Biquad::highpass(rate, hz, q),
                        "bandpass" => Biquad::bandpass(rate, hz, q),
                        "notch" => Biquad::notch(rate, hz, q),
                        "lowshelf" => Biquad::lowshelf(rate, hz, q, gain),
                        "highshelf" => Biquad::highshelf(rate, hz, q, gain),
                        _ => Biquad::peaking(rate, hz, q, gain),
                    }
                })
                .collect(),
            "highPass" | "lowPass" => {
                let pass = if self.id == "highPass" {
                    Pass::High
                } else {
                    Pass::Low
                };
                butterworth(pass, rate, v[0], self.structure.parse().unwrap_or(4))
            }
            "notch" => vec![Biquad::notch(rate, v[0], v[1])],
            _ => vec![
                Biquad::lowshelf(rate, 250.0, std::f64::consts::FRAC_1_SQRT_2, v[0]),
                Biquad::highshelf(rate, 4000.0, std::f64::consts::FRAC_1_SQRT_2, v[1]),
            ],
        }
    }
}

impl Processor for Filters {
    fn set(&mut self, p: &ParamView<'_>) {
        let (structure, targets) = self.describe(p);
        if structure != self.structure || targets.len() != self.values.len() {
            self.structure = structure;
            self.values = targets;
            let design = self.design();
            self.chains = vec![design; self.channels];
        } else {
            // Glide per cell over the de-zipper time.
            let k = (-(CELL as f64) / (self.rate * DEZIPPER_MS / 1000.0)).exp();
            let mut moved = false;
            for (value, &target) in self.values.iter_mut().zip(&targets) {
                let mut next = target + k * (*value - target);
                if (next - target).abs() <= 1e-6 * (1.0 + target.abs()) {
                    next = target;
                }
                moved |= next != *value;
                *value = next;
            }
            if moved {
                let design = self.design();
                for chain in &mut self.chains {
                    for (filter, fresh) in chain.iter_mut().zip(&design) {
                        filter.retune(fresh);
                    }
                }
            }
        }
        self.gain.to(if self.id == "shelf" {
            db(p.num("gain"))
        } else {
            1.0
        });
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        for (channel, chain) in channels.iter_mut().zip(&mut self.chains) {
            for filter in chain.iter_mut() {
                filter.run(&mut channel[..n]);
            }
        }
        if self.id == "shelf" {
            let gains = self.gain.ramp(n);
            for channel in channels.iter_mut() {
                for (sample, &gain) in channel.iter_mut().zip(&gains[..n]) {
                    *sample = (f64::from(*sample) * gain) as f32;
                }
            }
        }
    }

    fn warmup(&self) -> usize {
        (self.rate * 0.2) as usize
    }
}

/// The drawn EQ curve: an FIR by frequency sampling, run by uniform
/// overlap-save of one block of the length of the filter. Its delay is the
/// block plus, for linear phase, half the filter.
struct Fir {
    rate: f64,
    key: Option<(Vec<CurvePoint>, bool)>,
    block: usize,
    fft: Fft,
    kernel: Vec<Complex32>,
    spectrum: Vec<Complex32>,
    frame: Vec<f32>,
    latency: usize,
    channels: Vec<FirChannel>,
    count: usize,
}

struct FirChannel {
    input: Vec<f32>,
    output: Vec<f32>,
}

impl Fir {
    fn new(rate: f64, channels: usize) -> Self {
        Self {
            rate,
            key: None,
            block: 0,
            fft: Fft::new(2),
            kernel: Vec::new(),
            spectrum: Vec::new(),
            frame: Vec::new(),
            latency: 0,
            channels: (0..channels)
                .map(|_| FirChannel {
                    input: Vec::new(),
                    output: Vec::new(),
                })
                .collect(),
            count: 0,
        }
    }
}

impl Processor for Fir {
    fn set(&mut self, p: &ParamView<'_>) {
        let key = (p.curve("points"), p.flag("linearPhase"));
        if self.key.as_ref() == Some(&key) {
            return;
        }
        let (taps, delay) = curve_filter(&key.0, self.rate, key.1);
        let block = taps.len().next_power_of_two();
        if block != self.block {
            self.block = block;
            self.fft = Fft::new(block * 2);
            self.spectrum = vec![Complex32::default(); block + 1];
            self.frame = vec![0.0; block * 2];
            for channel in &mut self.channels {
                channel.input = vec![0.0; block * 2];
                channel.output = vec![0.0; block];
            }
            self.count = 0;
        }
        let mut padded = vec![0.0_f32; block * 2];
        padded[..taps.len()].copy_from_slice(&taps);
        self.kernel = vec![Complex32::default(); block + 1];
        self.fft.forward(&mut padded, &mut self.kernel);
        self.latency = block + delay;
        self.key = Some(key);
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let block = self.block;
        let start = self.count;
        for (channel, state) in channels.iter_mut().zip(&mut self.channels) {
            let mut count = start;
            for sample in channel.iter_mut().take(n) {
                state.input[block + count] = *sample;
                *sample = state.output[count];
                count += 1;
                if count == block {
                    self.frame.copy_from_slice(&state.input);
                    self.fft.forward(&mut self.frame, &mut self.spectrum);
                    for (bin, kernel) in self.spectrum.iter_mut().zip(&self.kernel) {
                        *bin *= *kernel;
                    }
                    self.fft.inverse(&mut self.spectrum, &mut self.frame);
                    state.output.copy_from_slice(&self.frame[block..]);
                    state.input.copy_within(block.., 0);
                    count = 0;
                }
            }
        }
        self.count = (start + n) % block.max(1);
    }

    fn latency(&self) -> usize {
        self.latency
    }

    fn warmup(&self) -> usize {
        self.block
    }
}

// ---------------------------------------------------------------- dynamics

/// Lookahead of the compressor, limiter, and gate.
fn lookahead(rate: f64) -> usize {
    ((0.005 * rate) as usize).max(1)
}

fn linked(channels: &[&mut [f32]], index: usize) -> f64 {
    channels
        .iter()
        .filter_map(|channel| channel.get(index))
        .fold(0.0, |level: f64, &s| level.max(f64::from(s.abs())))
}

/// A feed-forward compressor with a 6 dB soft knee and linked channels.
struct Compressor {
    rate: f64,
    threshold: f64,
    slope: f64,
    attack: f64,
    release: f64,
    release_ms: f64,
    makeup: Smooth,
    reduction: f64,
    lines: Vec<Delay>,
}

impl Compressor {
    fn new(rate: f64, channels: usize) -> Self {
        Self {
            rate,
            threshold: 0.0,
            slope: 0.0,
            attack: 0.0,
            release: 0.0,
            release_ms: 0.0,
            makeup: Smooth::new(rate, DEZIPPER_MS),
            reduction: 0.0,
            lines: (0..channels).map(|_| Delay::new(lookahead(rate))).collect(),
        }
    }
}

impl Processor for Compressor {
    fn set(&mut self, p: &ParamView<'_>) {
        self.threshold = p.num("threshold");
        self.slope = 1.0 - 1.0 / p.num("ratio");
        self.attack = smoothing(self.rate, p.num("attack"));
        self.release_ms = p.num("release");
        self.release = smoothing(self.rate, self.release_ms);
        self.makeup.to(p.num("makeup"));
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let knee = 6.0;
        for index in 0..n {
            let level = 20.0 * linked(channels, index).max(1e-10).log10();
            let over = level - self.threshold;
            let target = if 2.0 * over < -knee {
                0.0
            } else if 2.0 * over.abs() <= knee {
                self.slope * (over + knee / 2.0).powi(2) / (2.0 * knee)
            } else {
                self.slope * over
            };
            let coefficient = if target > self.reduction {
                self.attack
            } else {
                self.release
            };
            self.reduction = target + coefficient * (self.reduction - target);
            let gain = db(self.makeup.step() - self.reduction) as f32;
            for (channel, line) in channels.iter_mut().zip(&mut self.lines) {
                channel[index] = line.pass(channel[index]) * gain;
            }
        }
    }

    fn latency(&self) -> usize {
        lookahead(self.rate)
    }

    fn warmup(&self) -> usize {
        (self.release_ms * 5.0 / 1000.0 * self.rate) as usize
    }
}

/// A brick-wall limiter: the gain each frame needs, its minimum over the
/// next 5 ms, a slow release, and a moving average over the 5 ms, applied
/// to the audio delayed by 5 ms.
struct Limiter {
    rate: f64,
    look: usize,
    ceiling: f64,
    release: f64,
    release_ms: f64,
    count: u64,
    queue: VecDeque<(u64, f32)>,
    smoothed: f64,
    average: Vec<f64>,
    sum: f64,
    lines: Vec<Delay>,
}

impl Limiter {
    fn new(rate: f64, channels: usize) -> Self {
        let look = lookahead(rate);
        Self {
            rate,
            look,
            ceiling: 1.0,
            release: 0.0,
            release_ms: 0.0,
            count: 0,
            queue: VecDeque::with_capacity(look + 2),
            smoothed: 1.0,
            average: vec![1.0; look + 1],
            sum: (look + 1) as f64,
            lines: (0..channels).map(|_| Delay::new(look)).collect(),
        }
    }
}

impl Processor for Limiter {
    fn set(&mut self, p: &ParamView<'_>) {
        self.ceiling = db(p.num("ceiling"));
        self.release_ms = p.num("release");
        self.release = smoothing(self.rate, self.release_ms);
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let ceiling = self.ceiling as f32;
        for index in 0..n {
            let level = linked(channels, index);
            let required = if level > self.ceiling {
                (self.ceiling / level) as f32
            } else {
                1.0
            };
            while self.queue.back().is_some_and(|&(_, back)| back >= required) {
                self.queue.pop_back();
            }
            self.queue.push_back((self.count, required));
            let oldest = self.count.saturating_sub(self.look as u64);
            while self.queue.front().is_some_and(|&(at, _)| at < oldest) {
                self.queue.pop_front();
            }
            let minimum = f64::from(self.queue.front().map_or(required, |&(_, value)| value));
            self.smoothed = if minimum < self.smoothed {
                minimum
            } else {
                minimum + self.release * (self.smoothed - minimum)
            };
            let slot = (self.count % self.average.len() as u64) as usize;
            self.sum += self.smoothed - self.average[slot];
            self.average[slot] = self.smoothed;
            let gain = (self.sum / self.average.len() as f64) as f32;
            for (channel, line) in channels.iter_mut().zip(&mut self.lines) {
                channel[index] = (line.pass(channel[index]) * gain).clamp(-ceiling, ceiling);
            }
            self.count += 1;
        }
    }

    fn latency(&self) -> usize {
        self.look
    }

    fn warmup(&self) -> usize {
        (self.release_ms * 5.0 / 1000.0 * self.rate) as usize
    }
}

/// A noise gate with 5 ms of lookahead, an attack ramp, hold, and release.
struct Gate {
    rate: f64,
    threshold: f64,
    floor: f64,
    rise: f64,
    drop: f64,
    hold: usize,
    held: usize,
    gain: f64,
    level: f64,
    fall: f64,
    lines: Vec<Delay>,
}

impl Gate {
    fn new(rate: f64, channels: usize) -> Self {
        Self {
            rate,
            threshold: 0.0,
            floor: 0.0,
            rise: 1.0,
            drop: 1.0,
            hold: 0,
            held: 0,
            gain: -1.0,
            level: 0.0,
            fall: smoothing(rate, 5.0),
            lines: (0..channels).map(|_| Delay::new(lookahead(rate))).collect(),
        }
    }
}

impl Processor for Gate {
    fn set(&mut self, p: &ParamView<'_>) {
        self.threshold = db(p.num("threshold"));
        self.floor = db(p.num("reduce"));
        let attack = (p.num("attack") * self.rate / 1000.0).max(1.0);
        let release = (p.num("release") * self.rate / 1000.0).max(1.0);
        self.rise = (1.0 - self.floor) / attack;
        self.drop = (1.0 - self.floor) / release;
        self.hold = (p.num("hold") * self.rate / 1000.0) as usize;
        if self.gain < 0.0 {
            self.gain = self.floor;
        }
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        for index in 0..n {
            self.level = linked(channels, index).max(self.level * self.fall);
            let target = if self.level > self.threshold {
                self.held = self.hold;
                1.0
            } else if self.held > 0 {
                self.held -= 1;
                1.0
            } else {
                self.floor
            };
            self.gain = if target > self.gain {
                (self.gain + self.rise).min(target)
            } else {
                (self.gain - self.drop).max(target)
            };
            let gain = self.gain as f32;
            for (channel, line) in channels.iter_mut().zip(&mut self.lines) {
                channel[index] = line.pass(channel[index]) * gain;
            }
        }
    }

    fn latency(&self) -> usize {
        lookahead(self.rate)
    }

    fn warmup(&self) -> usize {
        self.hold + ((1.0 - self.floor) / self.drop.max(1e-9)) as usize
    }
}

// ---------------------------------------------------------------- time

/// Echo: each repeat comes back `delay` later at `decay` of its level.
struct Echo {
    rate: f64,
    delay: Smooth,
    decay: Smooth,
    lines: Vec<DelayLine>,
    period: f64,
    feedback: f64,
}

impl Echo {
    fn new(rate: f64, channels: usize) -> Self {
        Self {
            rate,
            delay: Smooth::new(rate, DEZIPPER_MS),
            decay: Smooth::new(rate, DEZIPPER_MS),
            lines: (0..channels)
                .map(|_| DelayLine::new((5.1 * rate) as usize))
                .collect(),
            period: 1.0,
            feedback: 0.0,
        }
    }
}

impl Processor for Echo {
    fn set(&mut self, p: &ParamView<'_>) {
        self.period = (p.num("delay") * self.rate / 1000.0).max(1.0);
        self.feedback = p.num("decay") / 100.0;
        self.delay.to(self.period);
        self.decay.to(self.feedback);
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let delays = self.delay.ramp(n);
        let decays = self.decay.ramp(n);
        for (channel, line) in channels.iter_mut().zip(&mut self.lines) {
            for ((sample, &delay), &decay) in channel.iter_mut().zip(&delays[..n]).zip(&decays) {
                let out = f64::from(*sample) + decay * line.read(delay);
                line.push(out);
                *sample = out as f32;
            }
        }
    }

    fn warmup(&self) -> usize {
        ring_out(self.period, self.feedback)
    }
}

/// A delay with feedback through a low pass (the tone), optionally
/// bouncing between left and right.
struct DelayFx {
    rate: f64,
    time: Smooth,
    feedback: f64,
    mix: Smooth,
    tone: f64,
    ping_pong: bool,
    lines: Vec<DelayLine>,
    filters: Vec<Biquad>,
    period: f64,
}

impl DelayFx {
    fn new(rate: f64, channels: usize) -> Self {
        Self {
            rate,
            time: Smooth::new(rate, DEZIPPER_MS),
            feedback: 0.0,
            mix: Smooth::new(rate, DEZIPPER_MS),
            tone: 8000.0,
            ping_pong: false,
            lines: (0..channels.max(2))
                .map(|_| DelayLine::new((5.1 * rate) as usize))
                .collect(),
            filters: vec![Biquad::first_order(Pass::Low, rate, 8000.0); channels.max(2)],
            period: 1.0,
        }
    }
}

impl Processor for DelayFx {
    fn set(&mut self, p: &ParamView<'_>) {
        self.period = (p.num("time") * self.rate / 1000.0).max(1.0);
        self.time.to(self.period);
        self.feedback = (p.num("feedback") / 100.0).min(0.98);
        self.mix.to(p.num("mix") / 100.0);
        let tone = p.num("tone");
        if (tone - self.tone).abs() > 1e-9 {
            self.tone = tone;
            let fresh = Biquad::first_order(Pass::Low, self.rate, tone);
            for filter in &mut self.filters {
                filter.retune(&fresh);
            }
        }
        self.ping_pong = p.flag("pingPong");
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let times = self.time.ramp(n);
        let mixes = self.mix.ramp(n);
        let feedback = self.feedback;
        let blend = |dry: f64, wet: f64, mix: f64| (dry * (1.0 - mix) + wet * mix) as f32;
        if self.ping_pong
            && let [left, right, ..] = channels
        {
            let (line_l, rest) = self.lines.split_at_mut(1);
            let (tone_l, tone_rest) = self.filters.split_at_mut(1);
            for index in 0..n {
                let (dry_l, dry_r) = (f64::from(left[index]), f64::from(right[index]));
                let wet_l = tone_l[0].tick(line_l[0].read(times[index]));
                let wet_r = tone_rest[0].tick(rest[0].read(times[index]));
                line_l[0].push(0.5 * (dry_l + dry_r) + feedback * wet_r);
                rest[0].push(wet_l);
                left[index] = blend(dry_l, wet_l, mixes[index]);
                right[index] = blend(dry_r, wet_r, mixes[index]);
            }
            return;
        }
        for ((channel, line), filter) in channels
            .iter_mut()
            .zip(&mut self.lines)
            .zip(&mut self.filters)
        {
            for ((sample, &time), &mix) in channel.iter_mut().zip(&times[..n]).zip(&mixes) {
                let dry = f64::from(*sample);
                let wet = filter.tick(line.read(time));
                line.push(dry + feedback * wet);
                *sample = blend(dry, wet, mix);
            }
        }
    }

    fn warmup(&self) -> usize {
        ring_out(self.period, self.feedback)
    }
}

/// One lowpass-feedback comb filter of Freeverb.
struct Comb {
    buffer: Vec<f64>,
    index: usize,
    store: f64,
}

impl Comb {
    #[inline]
    fn tick(&mut self, input: f64, feedback: f64, damp: f64) -> f64 {
        let out = self.buffer[self.index];
        self.store = out * (1.0 - damp) + self.store * damp;
        self.buffer[self.index] = input + self.store * feedback;
        self.index += 1;
        if self.index == self.buffer.len() {
            self.index = 0;
        }
        out
    }
}

/// One Schroeder allpass of Freeverb.
struct Allpass {
    buffer: Vec<f64>,
    index: usize,
}

impl Allpass {
    #[inline]
    fn tick(&mut self, input: f64) -> f64 {
        let delayed = self.buffer[self.index];
        self.buffer[self.index] = input + delayed * 0.5;
        self.index += 1;
        if self.index == self.buffer.len() {
            self.index = 0;
        }
        delayed - input
    }
}

/// Freeverb (Jezar at Dreampoint): eight parallel lowpass-feedback combs
/// and four series allpasses per side, after Schroeder and Moorer.
struct Reverb {
    rate: f64,
    sides: [(Vec<Comb>, Vec<Allpass>); 2],
    feedback: f64,
    damp: f64,
    wet1: Smooth,
    wet2: Smooth,
    wet: Smooth,
    dry: Smooth,
    pre: Smooth,
    pre_line: DelayLine,
}

impl Reverb {
    fn new(rate: f64) -> Self {
        const COMBS: [usize; 8] = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
        const ALLPASSES: [usize; 4] = [556, 441, 341, 225];
        let scale = |len: usize| ((len as f64 * rate / 44_100.0) as usize).max(1);
        let side = |spread: usize| {
            (
                COMBS
                    .iter()
                    .map(|&len| Comb {
                        buffer: vec![0.0; scale(len + spread)],
                        index: 0,
                        store: 0.0,
                    })
                    .collect(),
                ALLPASSES
                    .iter()
                    .map(|&len| Allpass {
                        buffer: vec![0.0; scale(len + spread)],
                        index: 0,
                    })
                    .collect(),
            )
        };
        Self {
            rate,
            sides: [side(0), side(23)],
            feedback: 0.0,
            damp: 0.0,
            wet1: Smooth::new(rate, DEZIPPER_MS),
            wet2: Smooth::new(rate, DEZIPPER_MS),
            wet: Smooth::new(rate, DEZIPPER_MS),
            dry: Smooth::new(rate, DEZIPPER_MS),
            pre: Smooth::new(rate, DEZIPPER_MS),
            pre_line: DelayLine::new((0.21 * rate) as usize),
        }
    }
}

impl Processor for Reverb {
    fn set(&mut self, p: &ParamView<'_>) {
        self.feedback = p.num("roomSize") / 100.0 * 0.28 + 0.7;
        self.damp = p.num("damping") / 100.0 * 0.4;
        let wet = p.num("wet") / 100.0 * 3.0;
        let width = p.num("width") / 100.0;
        self.wet.to(wet);
        self.wet1.to(wet * (width / 2.0 + 0.5));
        self.wet2.to(wet * ((1.0 - width) / 2.0));
        self.dry.to(p.num("dry") / 100.0);
        self.pre
            .to((p.num("preDelay") * self.rate / 1000.0).max(1.0));
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let (feedback, damp) = (self.feedback, self.damp);
        for index in 0..n {
            let left = f64::from(channels[0][index]);
            let right = channels
                .get(1)
                .map_or(left, |channel| f64::from(channel[index]));
            let input = (left + right) * 0.015;
            let pre = self.pre.step();
            self.pre_line.push(input);
            let delayed = self.pre_line.read(pre);
            let mut outs = [0.0_f64; 2];
            for (out, (combs, allpasses)) in outs.iter_mut().zip(&mut self.sides) {
                let mut sum: f64 = combs
                    .iter_mut()
                    .map(|comb| comb.tick(delayed, feedback, damp))
                    .sum();
                for allpass in allpasses.iter_mut() {
                    sum = allpass.tick(sum);
                }
                *out = sum;
            }
            let (wet1, wet2, wet, dry) = (
                self.wet1.step(),
                self.wet2.step(),
                self.wet.step(),
                self.dry.step(),
            );
            if let [l, r, ..] = channels {
                l[index] = (left * dry + outs[0] * wet1 + outs[1] * wet2) as f32;
                r[index] = (right * dry + outs[1] * wet1 + outs[0] * wet2) as f32;
            } else {
                channels[0][index] = (left * dry + 0.5 * (outs[0] + outs[1]) * wet) as f32;
            }
        }
    }

    fn warmup(&self) -> usize {
        // The combs repeat about every 30 ms.
        ring_out(0.03 * self.rate, self.feedback)
    }
}

// ---------------------------------------------------------------- colour

struct Distortion {
    kind: String,
    drive: Smooth,
    mix: Smooth,
    steps: f64,
    dc: Vec<Biquad>,
}

impl Distortion {
    fn new(rate: f64, channels: usize) -> Self {
        Self {
            kind: String::new(),
            drive: Smooth::new(rate, DEZIPPER_MS),
            mix: Smooth::new(rate, DEZIPPER_MS),
            steps: 128.0,
            dc: vec![Biquad::first_order(Pass::High, rate, 10.0); channels],
        }
    }
}

impl Processor for Distortion {
    fn set(&mut self, p: &ParamView<'_>) {
        p.text("type").clone_into(&mut self.kind);
        self.drive.to(db(p.num("drive")));
        self.mix.to(p.num("mix") / 100.0);
        self.steps = 2_f64.powf(p.num("bits").round() - 1.0);
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let drives = self.drive.ramp(n);
        let mixes = self.mix.ramp(n);
        for (channel, dc) in channels.iter_mut().zip(&mut self.dc) {
            for ((sample, &drive), &mix) in channel.iter_mut().zip(&drives[..n]).zip(&mixes) {
                let x = f64::from(*sample);
                let v = x * drive;
                let y = match self.kind.as_str() {
                    "hard" => v.clamp(-1.0, 1.0),
                    "fold" => 1.0 - (((v + 1.0).rem_euclid(4.0)) - 2.0).abs(),
                    "tube" => {
                        let shaped = if v >= 0.0 {
                            1.0 - (-v).exp()
                        } else {
                            -(1.0 - (1.4 * v).exp()) / 1.4
                        };
                        dc.tick(shaped)
                    }
                    "crush" => (v.clamp(-1.0, 1.0) * self.steps).round() / self.steps,
                    _ => v.tanh(),
                };
                *sample = (x * (1.0 - mix) + y * mix) as f32;
            }
        }
    }
}

/// The allpass states, the last output, and the coefficient of one channel.
type PhaserChannel = (Vec<(f64, f64)>, f64, f64);

/// A phaser: first-order allpass stages swept by a sine LFO, with
/// feedback, mixed with the dry signal to make moving notches.
struct Phaser {
    rate: f64,
    stages: usize,
    speed: f64,
    octaves: f64,
    feedback: f64,
    mix: Smooth,
    phase: f64,
    count: u64,
    state: Vec<PhaserChannel>,
}

impl Phaser {
    fn new(rate: f64, channels: usize) -> Self {
        Self {
            rate,
            stages: 0,
            speed: 0.0,
            octaves: 1.0,
            feedback: 0.0,
            mix: Smooth::new(rate, DEZIPPER_MS),
            phase: 0.0,
            count: 0,
            state: vec![(Vec::new(), 0.0, 0.0); channels],
        }
    }
}

impl Processor for Phaser {
    fn set(&mut self, p: &ParamView<'_>) {
        let stages = ((p.num("stages") / 2.0).round() as usize * 2).max(2);
        if stages != self.stages {
            self.stages = stages;
            for (state, _, _) in &mut self.state {
                *state = vec![(0.0, 0.0); stages];
            }
        }
        self.speed = p.num("rate");
        self.octaves = 1.0 + p.num("depth") / 100.0 * 5.0;
        self.feedback = p.num("feedback") / 100.0 * 0.95;
        self.mix.to(p.num("mix") / 100.0);
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let mixes = self.mix.ramp(n);
        let step = self.speed / self.rate;
        for (number, (channel, (state, last, coefficient))) in
            channels.iter_mut().zip(&mut self.state).enumerate()
        {
            let offset = number as f64 * PI / 2.0;
            for (index, (sample, &mix)) in channel.iter_mut().zip(&mixes[..n]).enumerate() {
                if (self.count + index as u64).is_multiple_of(16) {
                    let sweep =
                        0.5 + 0.5 * (2.0 * PI * (self.phase + index as f64 * step) + offset).sin();
                    let hz = (100.0 * 2_f64.powf(self.octaves * sweep)).min(self.rate * 0.45);
                    let k = (PI * hz / self.rate).tan();
                    *coefficient = (k - 1.0) / (k + 1.0);
                }
                let dry = f64::from(*sample);
                let mut x = dry + self.feedback * *last;
                for (x1, y1) in state.iter_mut() {
                    let y = *coefficient * x + *x1 - *coefficient * *y1;
                    *x1 = x;
                    *y1 = y;
                    x = y;
                }
                *last = x;
                *sample = (dry * (1.0 - mix) + x * mix) as f32;
            }
        }
        self.phase = (self.phase + n as f64 * step).fract();
        self.count += n as u64;
    }
}

/// A flanger (one short swept delay with feedback) or a chorus (several
/// longer delays swept at different speeds).
struct Flanger {
    rate: f64,
    chorus: bool,
    base: Smooth,
    depth: Smooth,
    feedback: f64,
    mix: Smooth,
    speed: f64,
    voices: usize,
    phase: f64,
    lines: Vec<DelayLine>,
}

impl Flanger {
    fn new(rate: f64, channels: usize, chorus: bool) -> Self {
        Self {
            rate,
            chorus,
            base: Smooth::new(rate, DEZIPPER_MS),
            depth: Smooth::new(rate, DEZIPPER_MS),
            feedback: 0.0,
            mix: Smooth::new(rate, DEZIPPER_MS),
            speed: 0.0,
            voices: 1,
            phase: 0.0,
            lines: (0..channels)
                .map(|_| DelayLine::new((0.07 * rate) as usize))
                .collect(),
        }
    }
}

impl Processor for Flanger {
    fn set(&mut self, p: &ParamView<'_>) {
        self.base.to((p.num("delay") * self.rate / 1000.0).max(1.0));
        self.speed = p.num("rate");
        self.mix.to(p.num("mix") / 100.0);
        if self.chorus {
            self.depth.to(p.num("depth") / 100.0 * 0.3);
            self.voices = p.num("voices").round().max(1.0) as usize;
            self.feedback = 0.0;
        } else {
            self.depth.to(p.num("depth") / 100.0);
            self.feedback = p.num("feedback") / 100.0 * 0.95;
        }
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let bases = self.base.ramp(n);
        let depths = self.depth.ramp(n);
        let mixes = self.mix.ramp(n);
        let step = self.speed / self.rate;
        let voices = self.voices;
        for (number, (channel, line)) in channels.iter_mut().zip(&mut self.lines).enumerate() {
            for (index, sample) in channel.iter_mut().take(n).enumerate() {
                let t = self.phase + index as f64 * step;
                let dry = f64::from(*sample);
                let (base, depth, mix) = (bases[index], depths[index], mixes[index]);
                let wet = if self.chorus {
                    line.push(dry);
                    let mut sum = 0.0;
                    for voice in 0..voices {
                        let phase = voice as f64 / voices as f64 + number as f64 * 0.25;
                        let speed = 1.0 + 0.13 * voice as f64;
                        let delay = base * (1.0 + depth * (2.0 * PI * (t * speed + phase)).sin());
                        sum += line.read(delay.max(1.0));
                    }
                    sum / voices as f64
                } else {
                    let sweep = 0.5 + 0.5 * (2.0 * PI * t + number as f64 * PI / 2.0).sin();
                    let wet = line.read((base * (1.0 - depth * sweep)).max(1.0));
                    line.push(dry + self.feedback * wet);
                    wet
                };
                *sample = (dry * (1.0 - mix) + wet * mix) as f32;
            }
        }
        self.phase += n as f64 * step;
        if self.phase > 1e6 {
            self.phase = self.phase.fract();
        }
    }
}

struct Tremolo {
    rate: f64,
    shape: String,
    speed: f64,
    depth: Smooth,
    gain: f64,
    smooth: f64,
    phase: f64,
}

impl Tremolo {
    fn new(rate: f64) -> Self {
        Self {
            rate,
            shape: String::new(),
            speed: 0.0,
            depth: Smooth::new(rate, DEZIPPER_MS),
            gain: 1.0,
            smooth: smoothing(rate, 2.0),
            phase: 0.0,
        }
    }
}

impl Processor for Tremolo {
    fn set(&mut self, p: &ParamView<'_>) {
        p.text("wave").clone_into(&mut self.shape);
        self.speed = p.num("rate");
        self.depth.to(p.num("depth") / 100.0);
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let depths = self.depth.ramp(n);
        let mut gains = [0.0_f64; CELL];
        for (gain, &depth) in gains.iter_mut().zip(&depths[..n]) {
            let lfo = match self.shape.as_str() {
                "triangle" => 1.0 - 4.0 * (self.phase - 0.5).abs(),
                "square" => {
                    if self.phase < 0.5 {
                        1.0
                    } else {
                        -1.0
                    }
                }
                _ => (2.0 * PI * self.phase).sin(),
            };
            let target = 1.0 - depth * (1.0 - lfo) / 2.0;
            self.gain = target + self.smooth * (self.gain - target);
            *gain = self.gain;
            self.phase = (self.phase + self.speed / self.rate).fract();
        }
        for channel in channels.iter_mut() {
            for (sample, &gain) in channel.iter_mut().zip(&gains[..n]) {
                *sample = (f64::from(*sample) * gain) as f32;
            }
        }
    }
}

/// A band pass swept by an LFO over two octaves either side of the centre.
struct Wah {
    rate: f64,
    speed: f64,
    depth: Smooth,
    q: f64,
    centre: Smooth,
    phase: f64,
    filters: Vec<Svf>,
}

impl Wah {
    fn new(rate: f64, channels: usize) -> Self {
        Self {
            rate,
            speed: 0.0,
            depth: Smooth::new(rate, DEZIPPER_MS),
            q: 1.0,
            centre: Smooth::new(rate, DEZIPPER_MS),
            phase: 0.0,
            filters: vec![Svf::default(); channels],
        }
    }
}

impl Processor for Wah {
    fn set(&mut self, p: &ParamView<'_>) {
        self.speed = p.num("rate");
        self.depth.to(p.num("depth") / 100.0);
        self.q = p.num("resonance");
        self.centre.to(p.num("freq"));
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let depths = self.depth.ramp(n);
        let centres = self.centre.ramp(n);
        let step = self.speed / self.rate;
        let q = self.q;
        for (number, (channel, filter)) in channels.iter_mut().zip(&mut self.filters).enumerate() {
            let offset = number as f64 * PI / 2.0;
            for (index, sample) in channel.iter_mut().take(n).enumerate() {
                let t = self.phase + index as f64 * step;
                let hz = centres[index]
                    * 2_f64.powf(2.0 * depths[index] * (2.0 * PI * t + offset).sin());
                let out = filter.tick(f64::from(*sample), self.rate, hz.min(self.rate * 0.45), q);
                *sample = (out.band / q.max(0.05)) as f32;
            }
        }
        self.phase = (self.phase + n as f64 * step).fract();
    }
}

/// A channel vocoder: the envelope of each band of the modulator (the
/// first channel) shapes the same band of the carrier. A slow automatic
/// gain keeps the level of the modulator. The result goes to every channel.
struct Vocoder {
    rate: f64,
    carrier: String,
    bands: usize,
    hz: f64,
    mix: Smooth,
    filters: Vec<(Biquad, Biquad, f64)>,
    phase: f64,
    noise: Noise,
    attack: f64,
    release: f64,
    level_in: f64,
    level_out: f64,
    agc: f64,
}

impl Vocoder {
    fn new(rate: f64) -> Self {
        Self {
            rate,
            carrier: String::new(),
            bands: 0,
            hz: 110.0,
            mix: Smooth::new(rate, DEZIPPER_MS),
            filters: Vec::new(),
            phase: 0.0,
            noise: Noise::new(0x5eed),
            attack: smoothing(rate, 5.0),
            release: smoothing(rate, 30.0),
            level_in: 0.0,
            level_out: 0.0,
            agc: smoothing(rate, 300.0),
        }
    }
}

impl Processor for Vocoder {
    fn set(&mut self, p: &ParamView<'_>) {
        p.text("carrier").clone_into(&mut self.carrier);
        self.hz = p.num("carrierHz");
        self.mix.to(p.num("mix") / 100.0);
        let bands = p.num("bands").round().max(2.0) as usize;
        if bands != self.bands {
            self.bands = bands;
            let (low, high) = (80.0_f64, (self.rate * 0.45).min(12_000.0));
            let ratio = (high / low).powf(1.0 / (bands - 1) as f64);
            let q = ratio.sqrt() / (ratio - 1.0);
            self.filters = (0..bands)
                .map(|band| {
                    let hz = low * ratio.powi(band as i32);
                    (
                        Biquad::bandpass(self.rate, hz, q),
                        Biquad::bandpass(self.rate, hz, q),
                        0.0,
                    )
                })
                .collect();
        }
    }

    fn process(&mut self, channels: &mut [&mut [f32]]) {
        let n = frames(channels);
        let mixes = self.mix.ramp(n);
        let dt = self.hz / self.rate;
        for (index, &mix) in mixes.iter().enumerate().take(n) {
            let m = f64::from(channels[0][index]);
            let c = match self.carrier.as_str() {
                "noise" => self.noise.sample() * 0.5,
                "right" if channels.len() > 1 => f64::from(channels[1][index]),
                _ => {
                    let value = 0.5 * wave_at(Wave::Saw, self.phase, dt);
                    self.phase = (self.phase + dt).fract();
                    value
                }
            };
            let mut sum = 0.0;
            for (mod_filter, carrier_filter, envelope) in &mut self.filters {
                let level = mod_filter.tick(m).abs();
                let coefficient = if level > *envelope {
                    self.attack
                } else {
                    self.release
                };
                *envelope = level + coefficient * (*envelope - level);
                sum += carrier_filter.tick(c) * *envelope;
            }
            self.level_in = m * m + self.agc * (self.level_in - m * m);
            self.level_out = sum * sum + self.agc * (self.level_out - sum * sum);
            let gain = if self.level_out > 1e-12 {
                (self.level_in / self.level_out).sqrt().min(1000.0)
            } else {
                0.0
            };
            let out = (m * (1.0 - mix) + sum * gain * mix) as f32;
            for channel in channels.iter_mut() {
                channel[index] = out;
            }
        }
    }

    fn warmup(&self) -> usize {
        (self.rate * 0.6) as usize
    }
}

// ---------------------------------------------------------------- spectral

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
struct NoiseGate {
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
    fn new(setup: &Setup<'_>) -> Self {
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
struct Spectral {
    id: String,
    rate: f64,
    size: usize,
    low: f64,
    high: f64,
    gain: f32,
    streams: Vec<StftStream>,
}

impl Spectral {
    fn new(id: &str, setup: &Setup<'_>) -> Self {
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
struct Pitch {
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
    fn new(id: &str, setup: &Setup<'_>) -> Self {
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

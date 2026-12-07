//! Streaming processors: every effect that can run in a track's chain,
//! one block at a time, with its state kept between blocks.
//!
//! A processor gets its parameters at the start of each cell of [`CELL`]
//! frames ([`Processor::set`]) and then processes at most one cell
//! ([`Processor::process`]). Values that would click when they jump (gains,
//! mixes, delay times) glide per sample; filter coefficients glide per
//! cell. Processors that look ahead report it as [`Processor::latency`],
//! which the chain takes out.

use super::{chain::ParamView, dsp::smoothing, effects::NoiseProfile};

mod colour;
mod dynamics;
mod filters;
mod spectral;
mod time;

use colour::{Distortion, Flanger, Phaser, Tremolo, Vocoder, Wah};
use dynamics::{Compressor, Gate, Limiter};
use filters::{Filters, Fir};
use spectral::{NoiseGate, Pitch, Spectral};
use time::{DelayFx, Echo, Reverb};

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

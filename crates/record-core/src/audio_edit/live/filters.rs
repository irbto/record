//! Live filters and equalizers: the biquad filter bank and the drawn-curve FIR.

use realfft::num_complex::Complex32;

use super::{CELL, DEZIPPER_MS, Processor, Smooth, db, frames};
use crate::audio_edit::{
    chain::ParamView,
    dsp::{Biquad, Fft, Pass, butterworth},
    effects::curve_filter,
    params::CurvePoint,
};

/// The biquad effects: their parameters glide per cell, and the filters
/// take new coefficients while keeping their state.
pub(super) struct Filters {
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
    pub(super) fn new(id: &str, rate: f64, channels: usize) -> Self {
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
pub(super) struct Fir {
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
    pub(super) fn new(rate: f64, channels: usize) -> Self {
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

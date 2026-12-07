//! Live colour effects: distortion, phaser, flanger, tremolo, wah, and vocoder.

use std::f64::consts::PI;

use super::{CELL, DEZIPPER_MS, Processor, Smooth, db, frames};
use crate::audio_edit::{
    chain::ParamView,
    dsp::{Biquad, DelayLine, Noise, Pass, Svf, Wave, smoothing, wave_at},
};

pub(super) struct Distortion {
    kind: String,
    drive: Smooth,
    mix: Smooth,
    steps: f64,
    dc: Vec<Biquad>,
}

impl Distortion {
    pub(super) fn new(rate: f64, channels: usize) -> Self {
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
pub(super) struct Phaser {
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
    pub(super) fn new(rate: f64, channels: usize) -> Self {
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
pub(super) struct Flanger {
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
    pub(super) fn new(rate: f64, channels: usize, chorus: bool) -> Self {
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

pub(super) struct Tremolo {
    rate: f64,
    shape: String,
    speed: f64,
    depth: Smooth,
    gain: f64,
    smooth: f64,
    phase: f64,
}

impl Tremolo {
    pub(super) fn new(rate: f64) -> Self {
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
pub(super) struct Wah {
    rate: f64,
    speed: f64,
    depth: Smooth,
    q: f64,
    centre: Smooth,
    phase: f64,
    filters: Vec<Svf>,
}

impl Wah {
    pub(super) fn new(rate: f64, channels: usize) -> Self {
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
pub(super) struct Vocoder {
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
    pub(super) fn new(rate: f64) -> Self {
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

//! Live time effects: echo, delay, and reverb.

use super::{DEZIPPER_MS, Processor, Smooth, frames, ring_out};
use crate::audio_edit::{
    chain::ParamView,
    dsp::{Biquad, DelayLine, Pass},
};

/// Echo: each repeat comes back `delay` later at `decay` of its level.
pub(super) struct Echo {
    rate: f64,
    delay: Smooth,
    decay: Smooth,
    lines: Vec<DelayLine>,
    period: f64,
    feedback: f64,
}

impl Echo {
    pub(super) fn new(rate: f64, channels: usize) -> Self {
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
pub(super) struct DelayFx {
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
    pub(super) fn new(rate: f64, channels: usize) -> Self {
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
pub(super) struct Reverb {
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
    pub(super) fn new(rate: f64) -> Self {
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

//! Live dynamics: the compressor, the limiter, and the gate.

use std::collections::VecDeque;

use super::{DEZIPPER_MS, Delay, Processor, Smooth, db, frames};
use crate::audio_edit::{chain::ParamView, dsp::smoothing};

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
pub(super) struct Compressor {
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
    pub(super) fn new(rate: f64, channels: usize) -> Self {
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
pub(super) struct Limiter {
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
    pub(super) fn new(rate: f64, channels: usize) -> Self {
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
pub(super) struct Gate {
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
    pub(super) fn new(rate: f64, channels: usize) -> Self {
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

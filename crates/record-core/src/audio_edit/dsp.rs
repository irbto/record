//! Building blocks of the effects: biquads, a state-variable filter,
//! band-limited oscillators, delay lines, short-time Fourier transforms, and
//! FFT convolution.

use std::{f64::consts::PI, sync::Arc};

use realfft::{ComplexToReal, RealFftPlanner, RealToComplex, num_complex::Complex32};

// ---------------------------------------------------------------- biquads

/// A second-order IIR filter in transposed direct form II, after the RBJ
/// Audio EQ Cookbook. State and coefficients are `f64`.
#[derive(Clone, Copy, Debug)]
pub struct Biquad {
    b0: f64,
    b1: f64,
    b2: f64,
    a1: f64,
    a2: f64,
    z1: f64,
    z2: f64,
}

/// What a filter lets through.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Pass {
    /// Below the cutoff.
    Low,
    /// Above the cutoff.
    High,
}

/// Keeps a frequency inside the band a filter can be designed for.
fn safe_hz(rate: f64, hz: f64) -> f64 {
    hz.clamp(1.0, rate * 0.499)
}

impl Biquad {
    /// Normalizes `b` and `a` by `a[0]`.
    #[must_use]
    pub fn new(b: [f64; 3], a: [f64; 3]) -> Self {
        Self {
            b0: b[0] / a[0],
            b1: b[1] / a[0],
            b2: b[2] / a[0],
            a1: a[1] / a[0],
            a2: a[2] / a[0],
            z1: 0.0,
            z2: 0.0,
        }
    }

    fn omega(rate: f64, hz: f64, q: f64) -> (f64, f64) {
        let w0 = 2.0 * PI * safe_hz(rate, hz) / rate;
        (w0.cos(), w0.sin() / (2.0 * q.max(0.01)))
    }

    /// A resonant low pass.
    #[must_use]
    pub fn lowpass(rate: f64, hz: f64, q: f64) -> Self {
        let (cos, alpha) = Self::omega(rate, hz, q);
        Self::new(
            [(1.0 - cos) / 2.0, 1.0 - cos, (1.0 - cos) / 2.0],
            [1.0 + alpha, -2.0 * cos, 1.0 - alpha],
        )
    }

    /// A resonant high pass.
    #[must_use]
    pub fn highpass(rate: f64, hz: f64, q: f64) -> Self {
        let (cos, alpha) = Self::omega(rate, hz, q);
        Self::new(
            [(1.0 + cos) / 2.0, -(1.0 + cos), (1.0 + cos) / 2.0],
            [1.0 + alpha, -2.0 * cos, 1.0 - alpha],
        )
    }

    /// A band pass with a peak gain of 0 dB.
    #[must_use]
    pub fn bandpass(rate: f64, hz: f64, q: f64) -> Self {
        let (cos, alpha) = Self::omega(rate, hz, q);
        Self::new([alpha, 0.0, -alpha], [1.0 + alpha, -2.0 * cos, 1.0 - alpha])
    }

    /// A notch.
    #[must_use]
    pub fn notch(rate: f64, hz: f64, q: f64) -> Self {
        let (cos, alpha) = Self::omega(rate, hz, q);
        Self::new(
            [1.0, -2.0 * cos, 1.0],
            [1.0 + alpha, -2.0 * cos, 1.0 - alpha],
        )
    }

    /// A peaking (bell) filter.
    #[must_use]
    pub fn peaking(rate: f64, hz: f64, q: f64, db: f64) -> Self {
        let (cos, alpha) = Self::omega(rate, hz, q);
        let a = 10_f64.powf(db / 40.0);
        Self::new(
            [1.0 + alpha * a, -2.0 * cos, 1.0 - alpha * a],
            [1.0 + alpha / a, -2.0 * cos, 1.0 - alpha / a],
        )
    }

    /// A low shelf.
    #[must_use]
    pub fn lowshelf(rate: f64, hz: f64, q: f64, db: f64) -> Self {
        let (cos, alpha) = Self::omega(rate, hz, q);
        let a = 10_f64.powf(db / 40.0);
        let root = 2.0 * a.sqrt() * alpha;
        Self::new(
            [
                a * ((a + 1.0) - (a - 1.0) * cos + root),
                2.0 * a * ((a - 1.0) - (a + 1.0) * cos),
                a * ((a + 1.0) - (a - 1.0) * cos - root),
            ],
            [
                (a + 1.0) + (a - 1.0) * cos + root,
                -2.0 * ((a - 1.0) + (a + 1.0) * cos),
                (a + 1.0) + (a - 1.0) * cos - root,
            ],
        )
    }

    /// A high shelf.
    #[must_use]
    pub fn highshelf(rate: f64, hz: f64, q: f64, db: f64) -> Self {
        let (cos, alpha) = Self::omega(rate, hz, q);
        let a = 10_f64.powf(db / 40.0);
        let root = 2.0 * a.sqrt() * alpha;
        Self::new(
            [
                a * ((a + 1.0) + (a - 1.0) * cos + root),
                -2.0 * a * ((a - 1.0) + (a + 1.0) * cos),
                a * ((a + 1.0) + (a - 1.0) * cos - root),
            ],
            [
                (a + 1.0) - (a - 1.0) * cos + root,
                2.0 * ((a - 1.0) - (a + 1.0) * cos),
                (a + 1.0) - (a - 1.0) * cos - root,
            ],
        )
    }

    /// A first-order (6 dB/oct) filter by the bilinear transform.
    #[must_use]
    pub fn first_order(pass: Pass, rate: f64, hz: f64) -> Self {
        let k = (PI * safe_hz(rate, hz) / rate).tan();
        let a1 = (k - 1.0) / (k + 1.0);
        match pass {
            Pass::Low => Self::new([k / (1.0 + k), k / (1.0 + k), 0.0], [1.0, a1, 0.0]),
            Pass::High => Self::new([1.0 / (1.0 + k), -1.0 / (1.0 + k), 0.0], [1.0, a1, 0.0]),
        }
    }

    /// Takes the coefficients of another filter and keeps the state, so a
    /// filter can follow a moving frequency without a click.
    pub const fn retune(&mut self, other: &Self) {
        self.b0 = other.b0;
        self.b1 = other.b1;
        self.b2 = other.b2;
        self.a1 = other.a1;
        self.a2 = other.a2;
    }

    /// Filters one sample.
    #[inline]
    pub fn tick(&mut self, x: f64) -> f64 {
        let y = self.b0 * x + self.z1;
        self.z1 = self.b1 * x - self.a1 * y + self.z2;
        self.z2 = self.b2 * x - self.a2 * y;
        y
    }

    /// Filters samples in place.
    pub fn run(&mut self, samples: &mut [f32]) {
        for sample in samples {
            *sample = self.tick(f64::from(*sample)) as f32;
        }
    }

    /// Returns the gain of the filter at a frequency, in dB.
    #[must_use]
    pub fn response_db(&self, rate: f64, hz: f64) -> f64 {
        let w = 2.0 * PI * hz / rate;
        let (c1, s1, c2, s2) = (w.cos(), w.sin(), (2.0 * w).cos(), (2.0 * w).sin());
        let num_re = self.b0 + self.b1 * c1 + self.b2 * c2;
        let num_im = -(self.b1 * s1 + self.b2 * s2);
        let den_re = 1.0 + self.a1 * c1 + self.a2 * c2;
        let den_im = -(self.a1 * s1 + self.a2 * s2);
        let num = num_re.hypot(num_im);
        let den = den_re.hypot(den_im).max(1e-30);
        20.0 * (num / den).max(1e-30).log10()
    }
}

/// A Butterworth filter of `order` as a cascade of biquads, plus one
/// first-order section for an odd order. 6 dB per octave per order.
#[must_use]
pub fn butterworth(pass: Pass, rate: f64, hz: f64, order: usize) -> Vec<Biquad> {
    let order = order.max(1);
    let mut chain = Vec::new();
    for k in 1..=order / 2 {
        let theta = (2 * k - 1) as f64 * PI / (2 * order) as f64;
        let q = 1.0 / (2.0 * theta.cos());
        chain.push(match pass {
            Pass::Low => Biquad::lowpass(rate, hz, q),
            Pass::High => Biquad::highpass(rate, hz, q),
        });
    }
    if order % 2 == 1 {
        chain.push(Biquad::first_order(pass, rate, hz));
    }
    chain
}

/// Runs samples through each filter of a cascade in turn.
pub fn run_chain(chain: &mut [Biquad], samples: &mut [f32]) {
    for filter in chain {
        filter.run(samples);
    }
}

/// The summed response of a cascade, in dB.
#[must_use]
pub fn chain_response_db(chain: &[Biquad], rate: f64, hz: f64) -> f64 {
    chain
        .iter()
        .map(|filter| filter.response_db(rate, hz))
        .sum()
}

// ---------------------------------------------------------------- SVF

/// A topology-preserving state-variable filter (Zavalishin), stable under
/// fast modulation of its cutoff.
#[derive(Clone, Copy, Debug, Default)]
pub struct Svf {
    ic1: f64,
    ic2: f64,
}

/// The three outputs of a [`Svf`].
#[derive(Clone, Copy, Debug)]
pub struct SvfOut {
    /// Low pass.
    pub low: f64,
    /// Band pass with a peak gain of 1/k.
    pub band: f64,
}

impl Svf {
    /// Filters one sample with a cutoff and a Q.
    #[inline]
    pub fn tick(&mut self, x: f64, rate: f64, hz: f64, q: f64) -> SvfOut {
        let g = (PI * safe_hz(rate, hz) / rate).tan();
        let k = 1.0 / q.max(0.05);
        let a1 = 1.0 / (1.0 + g * (g + k));
        let a2 = g * a1;
        let a3 = g * a2;
        let v3 = x - self.ic2;
        let v1 = a1 * self.ic1 + a2 * v3;
        let v2 = self.ic2 + a2 * self.ic1 + a3 * v3;
        self.ic1 = 2.0 * v1 - self.ic1;
        self.ic2 = 2.0 * v2 - self.ic2;
        SvfOut { low: v2, band: v1 }
    }
}

// ---------------------------------------------------------------- oscillators

/// The shape of an oscillator.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Wave {
    /// A sine.
    Sine,
    /// A band-limited square.
    Square,
    /// A band-limited sawtooth.
    Saw,
    /// A triangle.
    Triangle,
}

impl Wave {
    /// Reads a wave name of the catalogue.
    #[must_use]
    pub fn parse(name: &str) -> Self {
        match name {
            "square" => Self::Square,
            "sawtooth" | "saw" => Self::Saw,
            "triangle" => Self::Triangle,
            _ => Self::Sine,
        }
    }
}

/// The polynomial correction of a step at phase 0 (PolyBLEP).
fn blep(t: f64, dt: f64) -> f64 {
    if t < dt {
        let x = t / dt;
        2.0 * x - x * x - 1.0
    } else if t > 1.0 - dt {
        let x = (t - 1.0) / dt;
        x * x + 2.0 * x + 1.0
    } else {
        0.0
    }
}

/// One sample of a wave at `phase` (0 to 1) that advances by `dt` per sample.
#[must_use]
pub fn wave_at(wave: Wave, phase: f64, dt: f64) -> f64 {
    let dt = dt.abs().clamp(1e-9, 0.5);
    match wave {
        Wave::Sine => (2.0 * PI * phase).sin(),
        Wave::Saw => 2.0 * phase - 1.0 - blep(phase, dt),
        Wave::Square => {
            let naive = if phase < 0.5 { 1.0 } else { -1.0 };
            naive + blep(phase, dt) - blep((phase + 0.5).fract(), dt)
        }
        Wave::Triangle => 1.0 - 4.0 * (phase - 0.5).abs(),
    }
}

/// A small, fast, reproducible noise source (xorshift).
#[derive(Clone, Debug)]
pub struct Noise(u64);

impl Noise {
    /// Seeds the generator.
    #[must_use]
    pub const fn new(seed: u64) -> Self {
        Self(seed | 1)
    }

    /// A uniform sample from -1 to 1.
    #[inline]
    pub fn sample(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as f64 / (1_u64 << 52) as f64 - 1.0
    }
}

// ---------------------------------------------------------------- delays

/// A circular delay line with a fractional, cubic-interpolated read.
#[derive(Clone, Debug)]
pub struct DelayLine {
    buffer: Vec<f64>,
    write: usize,
}

impl DelayLine {
    /// Holds up to `capacity` samples of delay.
    #[must_use]
    pub fn new(capacity: usize) -> Self {
        Self {
            buffer: vec![0.0; capacity.max(4) + 4],
            write: 0,
        }
    }

    /// Writes the next sample.
    #[inline]
    pub fn push(&mut self, x: f64) {
        self.buffer[self.write] = x;
        self.write = (self.write + 1) % self.buffer.len();
    }

    fn at(&self, back: usize) -> f64 {
        let len = self.buffer.len();
        self.buffer[(self.write + len * 2 - 1 - back % len) % len]
    }

    /// Reads the sample `delay` samples ago (1 is the last pushed sample).
    #[inline]
    pub fn read(&self, delay: f64) -> f64 {
        let delay = delay.clamp(1.0, (self.buffer.len() - 3) as f64);
        let whole = delay.floor();
        let t = delay - whole;
        let back = whole as usize - 1;
        let (y0, y1, y2) = (
            if back == 0 {
                self.at(0)
            } else {
                self.at(back - 1)
            },
            self.at(back),
            self.at(back + 1),
        );
        let y3 = self.at(back + 2);
        // Catmull-Rom from y1 (t = 0) to y2 (t = 1).
        let c1 = 0.5 * (y2 - y0);
        let c2 = y0 - 2.5 * y1 + 2.0 * y2 - 0.5 * y3;
        let c3 = 0.5 * (y3 - y0) + 1.5 * (y1 - y2);
        ((c3 * t + c2) * t + c1) * t + y1
    }
}

// ---------------------------------------------------------------- spectra

/// Forward and inverse real FFTs of one size.
#[derive(Clone)]
pub struct Fft {
    /// The size of the transform.
    pub size: usize,
    forward: Arc<dyn RealToComplex<f32>>,
    inverse: Arc<dyn ComplexToReal<f32>>,
}

impl std::fmt::Debug for Fft {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Fft").field("size", &self.size).finish()
    }
}

impl Fft {
    /// Plans transforms of `size` samples.
    #[must_use]
    pub fn new(size: usize) -> Self {
        let mut planner = RealFftPlanner::<f32>::new();
        Self {
            size,
            forward: planner.plan_fft_forward(size),
            inverse: planner.plan_fft_inverse(size),
        }
    }

    /// Transforms `input` (overwritten) into `size / 2 + 1` bins.
    pub fn forward(&self, input: &mut [f32], output: &mut [Complex32]) {
        let _ = self.forward.process(input, output);
    }

    /// Transforms bins back into `size` samples, scaled by `1 / size`.
    pub fn inverse(&self, input: &mut [Complex32], output: &mut [f32]) {
        // The imaginary parts of DC and Nyquist must be zero.
        if let Some(first) = input.first_mut() {
            first.im = 0.0;
        }
        if let Some(last) = input.last_mut() {
            last.im = 0.0;
        }
        let _ = self.inverse.process(input, output);
        let scale = 1.0 / self.size as f32;
        for sample in output {
            *sample *= scale;
        }
    }
}

/// A periodic Hann window.
#[must_use]
pub fn hann(size: usize) -> Vec<f32> {
    (0..size)
        .map(|index| (0.5 - 0.5 * (2.0 * PI * index as f64 / size as f64).cos()) as f32)
        .collect()
}

/// Runs a short-time Fourier transform over the samples with a Hann window
/// and a hop of a quarter of the size, lets `change` modify the bins of
/// each frame, and adds the frames back up. With no change the output is
/// the input.
pub fn stft(
    samples: &[f32],
    size: usize,
    mut change: impl FnMut(usize, &mut [Complex32]),
) -> Vec<f32> {
    let hop = size / 4;
    let fft = Fft::new(size);
    let window = hann(size);
    let len = samples.len();
    let mut out = vec![0.0_f32; len];
    let mut frame = vec![0.0_f32; size];
    let mut bins = vec![Complex32::default(); size / 2 + 1];
    // Frame `m` covers padded samples m*hop .. m*hop+size, where the padded
    // signal starts `size` samples before the input.
    let frames = (len + size).div_ceil(hop) + 1;
    for index in 0..frames {
        let at = index * hop;
        for (offset, slot) in frame.iter_mut().enumerate() {
            let source = (at + offset).checked_sub(size);
            *slot = source
                .and_then(|source| samples.get(source))
                .copied()
                .unwrap_or(0.0)
                * window[offset];
        }
        fft.forward(&mut frame, &mut bins);
        change(index, &mut bins);
        fft.inverse(&mut bins, &mut frame);
        overlap_add(&mut out, &frame, &window, at as i64 - size as i64);
    }
    out
}

/// The sum of the squared Hann windows of frames a quarter apart.
pub const HANN_OVERLAP: f32 = 1.5;

/// A short-time Fourier transform that runs one sample at a time: Hann
/// windows a quarter apart, and a delay of exactly one frame (`size`).
///
/// Each [`StftStream::push`] takes one input sample and gives one output
/// sample. When it reports a frame, the caller may call
/// [`StftStream::analyze`], change the bins, and must call
/// [`StftStream::synthesize`] before the next push.
#[derive(Clone)]
pub struct StftStream {
    size: usize,
    hop: usize,
    fft: Fft,
    window: Vec<f32>,
    input: Vec<f32>,
    output: Vec<f32>,
    frame: Vec<f32>,
    bins: Vec<Complex32>,
    fill: usize,
}

impl std::fmt::Debug for StftStream {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("StftStream")
            .field("size", &self.size)
            .finish_non_exhaustive()
    }
}

impl StftStream {
    /// Prepares frames of `size` samples (a multiple of 4).
    #[must_use]
    pub fn new(size: usize) -> Self {
        Self {
            size,
            hop: size / 4,
            fft: Fft::new(size),
            window: hann(size),
            input: vec![0.0; size],
            output: vec![0.0; size],
            frame: vec![0.0; size],
            bins: vec![Complex32::default(); size / 2 + 1],
            fill: 0,
        }
    }

    /// The frame size, which is also the delay.
    #[must_use]
    pub const fn size(&self) -> usize {
        self.size
    }

    /// Writes one sample and returns the output sample, and whether a frame
    /// is due.
    #[inline]
    pub fn push(&mut self, sample: f32) -> (f32, bool) {
        self.input[self.size - self.hop + self.fill] = sample;
        let out = self.output[self.fill];
        self.fill += 1;
        (out, self.fill == self.hop)
    }

    /// The last `size` input samples, without a window.
    #[must_use]
    pub fn input(&self) -> &[f32] {
        &self.input
    }

    /// Transforms the windowed frame and returns its bins.
    pub fn analyze(&mut self) -> &mut [Complex32] {
        for ((slot, &sample), &weight) in self.frame.iter_mut().zip(&self.input).zip(&self.window) {
            *slot = sample * weight;
        }
        self.fft.forward(&mut self.frame, &mut self.bins);
        &mut self.bins
    }

    /// Transforms the bins back and adds the frame to the output. Without
    /// a call to [`StftStream::analyze`] since the last frame, the bins of
    /// the frame are its unchanged transform.
    pub fn synthesize(&mut self, analyzed: bool) {
        if !analyzed {
            self.analyze();
        }
        self.fft.inverse(&mut self.bins, &mut self.frame);
        let (size, hop) = (self.size, self.hop);
        self.output.copy_within(hop.., 0);
        self.output[size - hop..].fill(0.0);
        for ((slot, &value), &weight) in self.output.iter_mut().zip(&self.frame).zip(&self.window) {
            *slot += value * weight / HANN_OVERLAP;
        }
        self.input.copy_within(hop.., 0);
        self.fill = 0;
    }
}

/// Adds a windowed frame into `out` at `start` (which may be negative),
/// divided by [`HANN_OVERLAP`], so that frames a quarter apart add up to the
/// signal again.
pub fn overlap_add(out: &mut [f32], frame: &[f32], window: &[f32], start: i64) {
    for (offset, (&value, &weight)) in frame.iter().zip(window).enumerate() {
        if let Ok(index) = usize::try_from(start + offset as i64)
            && let Some(slot) = out.get_mut(index)
        {
            *slot += value * weight / HANN_OVERLAP;
        }
    }
}

/// Convolves the samples with an FIR filter by FFT overlap-add and drops
/// the first `delay` samples of the result, so that a linear-phase filter
/// keeps its timing. The output is as long as the input.
#[must_use]
pub fn convolve(samples: &[f32], taps: &[f32], delay: usize) -> Vec<f32> {
    if taps.is_empty() {
        return samples.to_vec();
    }
    let size = (2 * taps.len()).next_power_of_two().max(1024);
    let block = size - taps.len() + 1;
    let fft = Fft::new(size);
    let mut kernel = vec![0.0_f32; size];
    kernel[..taps.len()].copy_from_slice(taps);
    let mut kernel_bins = vec![Complex32::default(); size / 2 + 1];
    fft.forward(&mut kernel, &mut kernel_bins);
    let total = samples.len() + delay;
    let mut out = vec![0.0_f32; total + size];
    let mut frame = vec![0.0_f32; size];
    let mut bins = vec![Complex32::default(); size / 2 + 1];
    let mut start = 0;
    while start < total {
        frame.fill(0.0);
        let end = (start + block).min(samples.len());
        if start < end {
            frame[..end - start].copy_from_slice(&samples[start..end]);
        }
        fft.forward(&mut frame, &mut bins);
        for (bin, kernel) in bins.iter_mut().zip(&kernel_bins) {
            *bin *= *kernel;
        }
        fft.inverse(&mut bins, &mut frame);
        for (slot, &value) in out[start..start + size].iter_mut().zip(&frame) {
            *slot += value;
        }
        start += block;
    }
    out.drain(..delay);
    out.truncate(samples.len());
    out
}

/// Runs `work` over each channel, on its own thread when there are several.
pub fn per_channel<F>(channels: &mut [Vec<f32>], work: F)
where
    F: Fn(usize, &mut Vec<f32>) + Sync,
{
    if channels.len() <= 1 {
        for (index, channel) in channels.iter_mut().enumerate() {
            work(index, channel);
        }
        return;
    }
    std::thread::scope(|scope| {
        for (index, channel) in channels.iter_mut().enumerate() {
            let work = &work;
            scope.spawn(move || work(index, channel));
        }
    });
}

/// Root mean square of samples.
#[must_use]
pub fn rms(samples: &[f32]) -> f64 {
    if samples.is_empty() {
        return 0.0;
    }
    (samples
        .iter()
        .map(|&sample| f64::from(sample) * f64::from(sample))
        .sum::<f64>()
        / samples.len() as f64)
        .sqrt()
}

/// A level in dB of a linear amplitude, with a floor.
#[must_use]
pub fn to_db(level: f64) -> f64 {
    20.0 * level.max(1e-10).log10()
}

/// The coefficient of a one-pole smoother that settles in `ms` milliseconds.
#[must_use]
pub fn smoothing(rate: f64, ms: f64) -> f64 {
    if ms <= 0.0 {
        0.0
    } else {
        (-1.0 / (rate * ms / 1000.0)).exp()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_24_db_high_pass_at_1_khz_cuts_100_hz() {
        let chain = butterworth(Pass::High, 48_000.0, 1000.0, 4);
        assert!(chain_response_db(&chain, 48_000.0, 100.0) < -18.0);
        assert!((chain_response_db(&chain, 48_000.0, 1000.0) + 3.01).abs() < 0.1);
        assert!(chain_response_db(&chain, 48_000.0, 10_000.0).abs() < 0.1);
        // The same in the time domain.
        let mut tone: Vec<f32> = (0..48_000)
            .map(|index| (2.0 * PI * 100.0 * index as f64 / 48_000.0).sin() as f32)
            .collect();
        let mut chain = chain;
        run_chain(&mut chain, &mut tone);
        assert!(to_db(rms(&tone[24_000..])) - to_db(0.5_f64.sqrt()) < -18.0);
    }

    #[test]
    fn rbj_filters_have_their_shapes() {
        let rate = 48_000.0;
        let low = butterworth(Pass::Low, rate, 1000.0, 2);
        assert!(chain_response_db(&low, rate, 4000.0) < -20.0);
        let first = Biquad::first_order(Pass::Low, rate, 1000.0);
        assert!((first.response_db(rate, 8000.0) + 18.0).abs() < 1.5);
        let notch = Biquad::notch(rate, 60.0, 10.0);
        assert!(notch.response_db(rate, 60.0) < -40.0);
        assert!(notch.response_db(rate, 120.0).abs() < 1.0);
        let peak = Biquad::peaking(rate, 1000.0, 1.0, 6.0);
        assert!((peak.response_db(rate, 1000.0) - 6.0).abs() < 0.01);
        let shelf = Biquad::lowshelf(rate, 250.0, 0.707, -10.0);
        assert!((shelf.response_db(rate, 20.0) + 10.0).abs() < 0.3);
        assert!(shelf.response_db(rate, 8000.0).abs() < 0.3);
        let high = Biquad::highshelf(rate, 4000.0, 0.707, 8.0);
        assert!((high.response_db(rate, 20_000.0) - 8.0).abs() < 0.5);
    }

    #[test]
    fn stft_and_convolution_pass_audio_through() {
        let input: Vec<f32> = (0..10_000)
            .map(|index| ((index * 7919) % 200) as f32 / 100.0 - 1.0)
            .collect();
        let out = stft(&input, 1024, |_, _| {});
        assert!(input.iter().zip(&out).all(|(a, b)| (a - b).abs() < 1e-3));
        let mut taps = vec![0.0; 31];
        taps[15] = 1.0;
        let same = convolve(&input, &taps, 15);
        assert!(input.iter().zip(&same).all(|(a, b)| (a - b).abs() < 1e-4));
    }

    #[test]
    fn the_delay_line_reads_back() {
        let mut line = DelayLine::new(100);
        for value in 0..50 {
            line.push(f64::from(value));
        }
        assert!((line.read(1.0) - 49.0).abs() < 1e-9);
        assert!((line.read(10.0) - 40.0).abs() < 1e-9);
        assert!((line.read(10.5) - 39.5).abs() < 1e-9);
    }
}

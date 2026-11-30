//! Time and pitch: a phase vocoder with identity phase locking for tempo,
//! a phase-locked frequency-domain pitch shifter that can keep formants,
//! band-limited resampling through `rubato`, and YIN pitch detection.

use std::f32::consts::PI;

use anyhow::{Result, anyhow};
use realfft::num_complex::Complex32;
use rubato::{
    Async, FixedAsync, Resampler, SincInterpolationParameters, WindowFunction,
    audioadapter::Adapter, audioadapter_buffers::direct::SequentialSliceOfVecs,
};

use super::dsp::{Fft, StftStream, hann, overlap_add};

const TAU: f32 = 2.0 * PI;

/// The FFT size of the vocoders at a sample rate: about 43 ms.
fn frame_size(rate: u32) -> usize {
    if rate > 64_000 { 4096 } else { 2048 }
}

/// Wraps a phase into -π..π.
fn wrap(phase: f32) -> f32 {
    phase - TAU * (phase / TAU).round()
}

/// Finds the local maxima of a magnitude spectrum (over two bins either
/// side) and, for each bin, the peak whose region holds it.
fn peaks(magnitude: &[f32], owner: &mut Vec<usize>) -> Vec<usize> {
    let count = magnitude.len();
    let mut found = Vec::new();
    for index in 0..count {
        let value = magnitude[index];
        let lo = index.saturating_sub(2);
        let hi = (index + 3).min(count);
        if value > 1e-9 && magnitude[lo..hi].iter().all(|&other| other <= value) {
            found.push(index);
        }
    }
    owner.clear();
    owner.resize(count, 0);
    if found.is_empty() {
        for (index, slot) in owner.iter_mut().enumerate() {
            *slot = index;
        }
        return found;
    }
    let mut current = 0;
    for (index, slot) in owner.iter_mut().enumerate() {
        while current + 1 < found.len()
            && index >= usize::midpoint(found[current], found[current + 1])
        {
            current += 1;
        }
        *slot = found[current];
    }
    found
}

/// Changes the length of a signal by `factor` (2 is twice as long) and
/// keeps its pitch, with a phase vocoder and identity phase locking
/// (Laroche and Dolson).
#[must_use]
pub fn time_stretch(samples: &[f32], rate: u32, factor: f64) -> Vec<f32> {
    let out_len = (samples.len() as f64 * factor).round() as usize;
    if samples.is_empty() || out_len == 0 {
        return Vec::new();
    }
    if (factor - 1.0).abs() < 1e-6 {
        return samples.to_vec();
    }
    let size = frame_size(rate);
    let hop = size / 4;
    let bins = size / 2 + 1;
    let fft = Fft::new(size);
    let window = hann(size);
    let mut out = vec![0.0_f32; out_len];
    let mut frame = vec![0.0_f32; size];
    let mut spectrum = vec![Complex32::default(); bins];
    let mut magnitude = vec![0.0_f32; bins];
    let mut phase = vec![0.0_f32; bins];
    let mut last_phase = vec![0.0_f32; bins];
    let mut synth_phase = vec![0.0_f32; bins];
    let mut owner = Vec::new();
    // The first frame is centred half a frame before the output, so that
    // every output sample sits under four frames.
    let frames = (out_len + size).div_ceil(hop) + 1;
    let mut last_at: Option<i64> = None;
    for index in 0..frames {
        // Frame centre in the output and in the input.
        let out_centre = (index * hop) as i64 - (size / 2) as i64;
        let in_centre = (out_centre as f64 / factor).round() as i64;
        for (offset, slot) in frame.iter_mut().enumerate() {
            let source = in_centre - (size / 2) as i64 + offset as i64;
            *slot = usize::try_from(source)
                .ok()
                .and_then(|source| samples.get(source))
                .copied()
                .unwrap_or(0.0)
                * window[offset];
        }
        fft.forward(&mut frame, &mut spectrum);
        for (bin, value) in spectrum.iter().enumerate() {
            magnitude[bin] = value.norm();
            phase[bin] = value.arg();
        }
        match last_at {
            None => synth_phase.copy_from_slice(&phase),
            Some(last) => {
                let analysis_hop = (in_centre - last) as f32;
                let found = peaks(&magnitude, &mut owner);
                for &peak in &found {
                    let omega = TAU * peak as f32 / size as f32;
                    let deviation = wrap(phase[peak] - last_phase[peak] - omega * analysis_hop);
                    let frequency = if analysis_hop.abs() > 0.5 {
                        omega + deviation / analysis_hop
                    } else {
                        omega
                    };
                    synth_phase[peak] = wrap(synth_phase[peak] + frequency * hop as f32);
                }
                if found.is_empty() {
                    for (bin, value) in synth_phase.iter_mut().enumerate() {
                        let omega = TAU * bin as f32 / size as f32;
                        *value = wrap(*value + omega * hop as f32);
                    }
                } else {
                    for bin in 0..bins {
                        let peak = owner[bin];
                        if peak != bin {
                            synth_phase[bin] = synth_phase[peak] + phase[bin] - phase[peak];
                        }
                    }
                }
            }
        }
        last_phase.copy_from_slice(&phase);
        last_at = Some(in_centre);
        for (bin, value) in spectrum.iter_mut().enumerate() {
            *value = Complex32::from_polar(magnitude[bin], synth_phase[bin]);
        }
        fft.inverse(&mut spectrum, &mut frame);
        overlap_add(&mut out, &frame, &window, out_centre - (size / 2) as i64);
    }
    out
}

/// A cepstrally smoothed spectral envelope of a magnitude spectrum.
struct Envelope {
    fft: Fft,
    lifter: usize,
    cepstrum: Vec<f32>,
    bins: Vec<Complex32>,
}

impl Envelope {
    fn new(size: usize, rate: u32) -> Self {
        Self {
            fft: Fft::new(size),
            // Keep quefrencies below about 1.2 ms: the formants, not the
            // harmonics of voices up to about 800 Hz.
            lifter: ((rate as f32 * 0.0012) as usize).clamp(8, size / 4),
            cepstrum: vec![0.0; size],
            bins: vec![Complex32::default(); size / 2 + 1],
        }
    }

    fn of(&mut self, magnitude: &[f32], out: &mut [f32]) {
        for (bin, &value) in self.bins.iter_mut().zip(magnitude) {
            *bin = Complex32::new((value + 1e-9).ln(), 0.0);
        }
        self.fft.inverse(&mut self.bins, &mut self.cepstrum);
        let size = self.cepstrum.len();
        for (index, value) in self.cepstrum.iter_mut().enumerate() {
            let quefrency = index.min(size - index);
            if quefrency > self.lifter {
                *value = 0.0;
            }
        }
        self.fft.forward(&mut self.cepstrum, &mut self.bins);
        for (slot, bin) in out.iter_mut().zip(&self.bins) {
            // The forward transform is unscaled and the inverse scaled, so
            // the round trip gives back the log magnitude.
            *slot = bin.re.exp();
        }
    }
}

/// The per-frame state of the phase-locked pitch shifter of one channel.
pub struct PitchState {
    size: usize,
    hop: usize,
    magnitude: Vec<f32>,
    phase: Vec<f32>,
    last_phase: Vec<f32>,
    synth_phase: Vec<f32>,
    out_magnitude: Vec<f32>,
    out_phase: Vec<f32>,
    envelope: Vec<f32>,
    smoother: Envelope,
    owner: Vec<usize>,
}

impl std::fmt::Debug for PitchState {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PitchState")
            .field("size", &self.size)
            .finish_non_exhaustive()
    }
}

impl PitchState {
    /// Prepares for frames of `size` samples a quarter apart.
    #[must_use]
    pub fn new(size: usize, rate: u32) -> Self {
        let bins = size / 2 + 1;
        Self {
            size,
            hop: size / 4,
            magnitude: vec![0.0; bins],
            phase: vec![0.0; bins],
            last_phase: vec![0.0; bins],
            synth_phase: vec![0.0; bins],
            out_magnitude: vec![0.0; bins],
            out_phase: vec![0.0; bins],
            envelope: vec![1.0; bins],
            smoother: Envelope::new(size, rate),
            owner: Vec::with_capacity(bins),
        }
    }

    /// Shifts the pitch of one frame by `ratio` (2 is an octave up). With
    /// `formant`, the spectral envelope stays in place, so voices keep
    /// their character. Each peak moves with its region to the shifted
    /// frequency; its phase advances at the shifted true frequency, and the
    /// bins of its region keep their phase relation to it.
    pub fn frame(&mut self, spectrum: &mut [Complex32], ratio: f32, formant: bool) {
        let (size, hop) = (self.size, self.hop);
        let bins = spectrum.len();
        for (bin, value) in spectrum.iter().enumerate() {
            self.magnitude[bin] = value.norm();
            self.phase[bin] = value.arg();
        }
        let ratio = ratio.clamp(0.25, 4.0);
        if formant {
            self.smoother.of(&self.magnitude, &mut self.envelope);
        }
        self.out_magnitude.fill(0.0);
        self.out_phase.fill(0.0);
        let found = peaks(&self.magnitude, &mut self.owner);
        let mut start = 0;
        for (number, &peak) in found.iter().enumerate() {
            let end = found
                .get(number + 1)
                .map_or(bins, |&next| usize::midpoint(peak, next));
            let omega = TAU * peak as f32 / size as f32;
            let deviation = wrap(self.phase[peak] - self.last_phase[peak] - omega * hop as f32);
            let true_bin = peak as f32 + deviation * size as f32 / (TAU * hop as f32);
            let shift = (true_bin * ratio - true_bin).round() as i64;
            let target = peak as i64 + shift;
            if target < 0 || target as usize >= bins {
                start = end;
                continue;
            }
            let target = target as usize;
            let frequency = TAU * true_bin * ratio / size as f32;
            let peak_phase = wrap(self.synth_phase[target] + frequency * hop as f32);
            for bin in start..end {
                let to = bin as i64 + shift;
                if to < 0 || to as usize >= bins {
                    continue;
                }
                let to = to as usize;
                let mut value = self.magnitude[bin];
                if formant {
                    value = value / self.envelope[bin].max(1e-9) * self.envelope[to];
                }
                if value > self.out_magnitude[to] {
                    self.out_phase[to] = peak_phase + self.phase[bin] - self.phase[peak];
                }
                self.out_magnitude[to] += value;
            }
            start = end;
        }
        self.last_phase.copy_from_slice(&self.phase);
        self.synth_phase.copy_from_slice(&self.out_phase);
        for (bin, value) in spectrum.iter_mut().enumerate() {
            *value = Complex32::from_polar(self.out_magnitude[bin], self.out_phase[bin]);
        }
    }
}

/// Shifts the pitch by a ratio per frame (2 is an octave up) and keeps the
/// length. Each frame `index` uses `ratios(index)`; a hop is a quarter of
/// [`pitch_frame_size`]. With `formant`, the spectral envelope stays in
/// place so that voices keep their character. The same shifter runs live
/// in a track chain; this runs it over a whole signal and takes out its
/// delay of one frame.
#[must_use]
pub fn pitch_shift(
    samples: &[f32],
    rate: u32,
    ratios: &dyn Fn(usize) -> f32,
    formant: bool,
) -> Vec<f32> {
    let size = frame_size(rate);
    let mut stream = StftStream::new(size);
    let mut state = PitchState::new(size, rate);
    let mut out = Vec::with_capacity(samples.len());
    let mut frame = 0;
    for index in 0..samples.len() + size {
        let (value, due) = stream.push(samples.get(index).copied().unwrap_or(0.0));
        if index >= size {
            out.push(value);
        }
        if due {
            let bins = stream.analyze();
            state.frame(bins, ratios(frame), formant);
            stream.synthesize(true);
            frame += 1;
        }
    }
    out
}

/// The FFT size of [`pitch_shift`] at a rate; its hop is a quarter of it.
#[must_use]
pub fn pitch_frame_size(rate: u32) -> usize {
    frame_size(rate)
}

/// Resamples channels by `ratio` (output rate over input rate) with a
/// windowed-sinc resampler. Each output channel holds about
/// `input * ratio` samples.
///
/// # Errors
///
/// Fails when the ratio is out of range.
pub fn resample(channels: &[Vec<f32>], ratio: f64) -> Result<Vec<Vec<f32>>> {
    let frames = channels.iter().map(Vec::len).max().unwrap_or(0);
    let count = channels.len();
    if count == 0 || frames == 0 {
        return Ok(vec![Vec::new(); count]);
    }
    if (ratio - 1.0).abs() < 1e-9 {
        return Ok(channels.to_vec());
    }
    if !(0.01..=100.0).contains(&ratio) {
        return Err(anyhow!("The speed change is too large"));
    }
    let padded: Vec<Vec<f32>> = channels
        .iter()
        .map(|channel| {
            let mut channel = channel.clone();
            channel.resize(frames, 0.0);
            channel
        })
        .collect();
    let input =
        SequentialSliceOfVecs::new(&padded, count, frames).map_err(|error| anyhow!("{error}"))?;
    let parameters = SincInterpolationParameters::new(128, WindowFunction::BlackmanHarris2);
    let mut resampler =
        Async::<f32>::new_sinc(ratio, 1.0, &parameters, 1024, count, FixedAsync::Input)
            .map_err(|error| anyhow!("{error}"))?;
    let output = resampler
        .process_all(&input, frames, None)
        .map_err(|error| anyhow!("{error}"))?;
    let out_frames = output.frames();
    let wanted = (frames as f64 * ratio).round() as usize;
    let data = output.take_data();
    Ok((0..count)
        .map(|channel| {
            let mut samples: Vec<f32> = (0..out_frames)
                .map(|frame| data[frame * count + channel])
                .collect();
            samples.resize(wanted, 0.0);
            samples
        })
        .collect())
}

/// Detects the fundamental frequency of a frame with YIN (de Cheveigné and
/// Kawahara), computing the difference function through FFTs. Returns the
/// frequency in Hz and the aperiodicity, or `None` for an unvoiced frame.
pub struct Yin {
    rate: f32,
    window: usize,
    fft: Fft,
    a: Vec<f32>,
    b: Vec<f32>,
    fa: Vec<Complex32>,
    fb: Vec<Complex32>,
    difference: Vec<f32>,
}

impl std::fmt::Debug for Yin {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Yin").field("window", &self.window).finish()
    }
}

impl Yin {
    /// Prepares detection down to about 50 Hz at a rate.
    #[must_use]
    pub fn new(rate: u32) -> Self {
        Self::with_span(rate, usize::MAX)
    }

    /// Prepares detection that reads at most `limit` samples (the lowest
    /// pitch it finds rises when the limit is short).
    #[must_use]
    pub fn with_span(rate: u32, limit: usize) -> Self {
        let window = ((rate / 50) as usize)
            .next_power_of_two()
            .min((limit / 2).max(64));
        let size = window * 4;
        Self {
            rate: rate as f32,
            window,
            fft: Fft::new(size),
            a: vec![0.0; size],
            b: vec![0.0; size],
            fa: vec![Complex32::default(); size / 2 + 1],
            fb: vec![Complex32::default(); size / 2 + 1],
            difference: vec![0.0; window],
        }
    }

    /// The samples one detection reads: twice the window.
    #[must_use]
    pub const fn span(&self) -> usize {
        self.window * 2
    }

    /// Detects the pitch of `frame` (at least [`Self::span`] samples).
    pub fn detect(&mut self, frame: &[f32]) -> Option<f32> {
        let window = self.window;
        if frame.len() < window * 2 {
            return None;
        }
        let frame = &frame[..window * 2];
        // r(τ) = Σ_{j<W} x_j x_{j+τ} as a cross-correlation by FFT.
        self.a.fill(0.0);
        self.a[..window].copy_from_slice(&frame[..window]);
        self.b.fill(0.0);
        self.b[..window * 2].copy_from_slice(frame);
        self.fft.forward(&mut self.a, &mut self.fa);
        self.fft.forward(&mut self.b, &mut self.fb);
        for (x, y) in self.fa.iter_mut().zip(&self.fb) {
            *x = x.conj() * y;
        }
        self.fft.inverse(&mut self.fa, &mut self.a);
        let mut prefix = Vec::with_capacity(window * 2 + 1);
        prefix.push(0.0_f64);
        for &sample in frame {
            let last = *prefix.last().unwrap_or(&0.0);
            prefix.push(last + f64::from(sample) * f64::from(sample));
        }
        let energy = |from: usize| (prefix[from + window] - prefix[from]) as f32;
        let e0 = energy(0);
        if e0 < 1e-6 * window as f32 {
            return None;
        }
        for tau in 0..window {
            self.difference[tau] = (e0 + energy(tau) - 2.0 * self.a[tau]).max(0.0);
        }
        // Cumulative mean normalized difference.
        let mut running = 0.0;
        self.difference[0] = 1.0;
        for tau in 1..window {
            running += self.difference[tau];
            self.difference[tau] = if running > 0.0 {
                self.difference[tau] * tau as f32 / running
            } else {
                1.0
            };
        }
        let lowest = (self.rate / 1000.0) as usize;
        let mut tau = lowest.max(2);
        while tau < window - 1 {
            if self.difference[tau] < 0.15 {
                while tau + 1 < window - 1 && self.difference[tau + 1] < self.difference[tau] {
                    tau += 1;
                }
                let (a, b, c) = (
                    self.difference[tau - 1],
                    self.difference[tau],
                    self.difference[tau + 1],
                );
                let curve = a + c - 2.0 * b;
                let offset = if curve.abs() > 1e-9 {
                    (0.5 * (a - c) / curve).clamp(-1.0, 1.0)
                } else {
                    0.0
                };
                return Some(self.rate / (tau as f32 + offset));
            }
            tau += 1;
        }
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(hz: f32, rate: u32, len: usize) -> Vec<f32> {
        (0..len)
            .map(|index| (TAU * hz * index as f32 / rate as f32).sin() * 0.5)
            .collect()
    }

    /// The frequency of a tone by counting rising zero crossings.
    fn frequency(samples: &[f32], rate: u32) -> f32 {
        let crossings = samples
            .windows(2)
            .filter(|pair| pair[0] < 0.0 && pair[1] >= 0.0)
            .count();
        crossings as f32 * rate as f32 / samples.len() as f32
    }

    #[test]
    fn pitch_shift_keeps_the_length_and_moves_the_pitch() {
        let input = sine(440.0, 48_000, 48_000);
        for formant in [false, true] {
            let out = pitch_shift(&input, 48_000, &|_| 2.0, formant);
            assert_eq!(out.len(), input.len());
            let found = frequency(&out[8_000..40_000], 48_000);
            assert!((found - 880.0).abs() < 15.0, "{found} Hz");
        }
    }

    #[test]
    fn tempo_changes_the_length_but_not_the_pitch() {
        let input = sine(440.0, 48_000, 48_000);
        let out = time_stretch(&input, 48_000, 1.5);
        assert_eq!(out.len(), 72_000);
        let found = frequency(&out[8_000..64_000], 48_000);
        assert!((found - 440.0).abs() < 8.0, "{found} Hz");
        assert_eq!(time_stretch(&input, 48_000, 0.5).len(), 24_000);
    }

    #[test]
    fn resampling_changes_the_length() {
        let input = sine(440.0, 48_000, 48_000);
        let out = resample(&[input], 0.5).unwrap();
        assert_eq!(out[0].len(), 24_000);
        let found = frequency(&out[0][2_000..22_000], 48_000);
        assert!((found - 880.0).abs() < 8.0, "{found} Hz");
    }

    #[test]
    fn yin_finds_a_voice_pitch() {
        let mut yin = Yin::new(48_000);
        let tone = sine(220.0, 48_000, yin.span());
        let found = yin.detect(&tone).unwrap();
        assert!((found - 220.0).abs() < 1.0, "{found} Hz");
        assert!(yin.detect(&vec![0.0; yin.span()]).is_none());
    }
}

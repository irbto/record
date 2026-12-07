//! The analysers of the Analyze menu, and loudness after ITU-R BS.1770-4
//! and EBU Tech 3342 (loudness range).

use std::f64::consts::PI;

use anyhow::{Result, bail};
use realfft::num_complex::Complex32;

use super::{
    dsp::{Biquad, Fft, hann, rms, to_db},
    params::Params,
};

/// What an analyser found.
#[derive(Clone, Debug, Default)]
pub struct Analysis {
    /// A title for the dialog.
    pub title: String,
    /// Labelled values.
    pub lines: Vec<(String, String)>,
    /// A curve such as a spectrum: x in Hz, y in dB.
    pub plot: Option<Vec<(f64, f64)>>,
    /// Places in frames, counted from the start of the document.
    pub marks: Option<Vec<usize>>,
}

impl Analysis {
    fn line(&mut self, label: &str, value: String) {
        self.lines.push((label.to_owned(), value));
    }
}

/// What an analyser reads.
#[derive(Clone, Debug)]
pub struct Input {
    /// Frames per second.
    pub rate: u32,
    /// The first frame of the span in the document.
    pub start: usize,
    /// The channels of each selected track over the span.
    pub tracks: Vec<Vec<Vec<f32>>>,
    /// The selected tracks mixed together (the channels of the only track
    /// when one is selected).
    pub mix: Vec<Vec<f32>>,
}

/// Runs one analyser of the catalogue.
///
/// # Errors
///
/// Fails without audio, or for a span too short to measure.
pub fn analyze(params: &Params, input: &Input) -> Result<Analysis> {
    let frames = input.mix.iter().map(Vec::len).max().unwrap_or(0);
    if frames == 0 {
        bail!("Select some audio first");
    }
    let mut analysis = Analysis::default();
    match params.id() {
        "spectrum" => spectrum(params, input, &mut analysis),
        "contrast" => contrast(input, &mut analysis),
        "findClipping" => find_clipping(params, input, &mut analysis),
        "loudnessMeter" => loudness_meter(input, &mut analysis),
        "beatFinder" => beat_finder(params, input, &mut analysis),
        other => bail!("{other} is not an analyser"),
    }
    Ok(analysis)
}

fn mono(channels: &[Vec<f32>]) -> Vec<f32> {
    let len = channels.iter().map(Vec::len).max().unwrap_or(0);
    let share = 1.0 / channels.len().max(1) as f32;
    let mut out = vec![0.0; len];
    for channel in channels {
        for (sum, &sample) in out.iter_mut().zip(channel) {
            *sum += sample * share;
        }
    }
    out
}

/// A Welch average of windowed power spectra, half overlapped, scaled so
/// that a full-scale sine reads 0 dB.
fn spectrum(params: &Params, input: &Input, analysis: &mut Analysis) {
    analysis.title = "Frequency analysis".to_owned();
    let size = (params.num("size") as usize)
        .clamp(256, 65_536)
        .next_power_of_two();
    let window: Vec<f32> = match params.text("window").as_str() {
        "rect" => vec![1.0; size],
        "blackman" => (0..size)
            .map(|n| {
                let x = 2.0 * PI * n as f64 / size as f64;
                (0.42 - 0.5 * x.cos() + 0.08 * (2.0 * x).cos()) as f32
            })
            .collect(),
        _ => hann(size),
    };
    let sum: f64 = window.iter().map(|&w| f64::from(w)).sum();
    let signal = mono(&input.mix);
    let fft = Fft::new(size);
    let mut frame = vec![0.0_f32; size];
    let mut bins = vec![Complex32::default(); size / 2 + 1];
    let mut power = vec![0.0_f64; size / 2 + 1];
    let mut count = 0;
    let mut start = 0;
    loop {
        for (offset, slot) in frame.iter_mut().enumerate() {
            *slot = signal.get(start + offset).copied().unwrap_or(0.0) * window[offset];
        }
        fft.forward(&mut frame, &mut bins);
        for (total, bin) in power.iter_mut().zip(&bins) {
            *total += f64::from(bin.norm_sqr());
        }
        count += 1;
        start += size / 2;
        if start + size > signal.len() {
            break;
        }
    }
    let rate = f64::from(input.rate);
    let scale = (2.0 / sum).powi(2) / f64::from(count);
    let plot: Vec<(f64, f64)> = power
        .iter()
        .enumerate()
        .skip(1)
        .map(|(bin, &value)| {
            let db = 10.0 * (value * scale).max(1e-15).log10();
            (bin as f64 * rate / size as f64, db.max(-150.0))
        })
        .collect();
    if let Some(&(hz, db)) = plot.iter().max_by(|a, b| a.1.total_cmp(&b.1)) {
        analysis.line("Peak", format!("{hz:.0} Hz at {db:.1} dB"));
    }
    analysis.line("Frames averaged", count.to_string());
    analysis.line("Resolution", format!("{:.2} Hz", rate / size as f64));
    analysis.plot = Some(plot);
}

/// RMS level in dB of the power mean of chosen 50 ms windows.
fn windows_db(levels: &[f64]) -> f64 {
    if levels.is_empty() {
        return f64::NEG_INFINITY;
    }
    10.0 * (levels.iter().sum::<f64>() / levels.len() as f64)
        .max(1e-20)
        .log10()
}

/// WCAG 2 contrast (success criterion 1.4.7): speech should stand at least
/// 20 dB above the background. With two tracks the first is the speech and
/// the second the background; with one, the loudest half of the 50 ms
/// windows is the speech and the quietest fifth the background.
fn contrast(input: &Input, analysis: &mut Analysis) {
    analysis.title = "Contrast".to_owned();
    let (foreground, background) = if let [first, second, ..] = input.tracks.as_slice() {
        (to_db(rms(&mono(first))), to_db(rms(&mono(second))))
    } else {
        let signal = mono(&input.mix);
        let step = (input.rate / 20).max(1) as usize;
        let mut powers: Vec<f64> = signal
            .chunks(step)
            .map(|chunk| rms(chunk).powi(2))
            .collect();
        powers.sort_by(f64::total_cmp);
        let count = powers.len();
        let quiet = &powers[..(count / 5).max(1)];
        let loud = &powers[count / 2..];
        (windows_db(loud), windows_db(quiet))
    };
    let difference = foreground - background;
    analysis.line("Foreground", format!("{foreground:.1} dB"));
    analysis.line("Background", format!("{background:.1} dB"));
    analysis.line("Difference", format!("{difference:.1} dB"));
    analysis.line(
        "WCAG 2 (1.4.7)",
        if difference >= 20.0 {
            "Pass: the background is at least 20 dB quieter".to_owned()
        } else {
            "Fail: the background should be at least 20 dB quieter".to_owned()
        },
    );
}

/// Most marks one analysis returns.
const MARK_LIMIT: usize = 10_000;

fn find_clipping(params: &Params, input: &Input, analysis: &mut Analysis) {
    analysis.title = "Clipping".to_owned();
    let run = params.num("run").round().max(1.0) as usize;
    let mut marks = Vec::new();
    let mut runs = 0;
    for track in &input.tracks {
        for channel in track {
            let mut length = 0;
            for (index, &sample) in channel.iter().enumerate() {
                if sample.abs() >= 0.999 {
                    length += 1;
                    if length == run {
                        runs += 1;
                        if marks.len() < MARK_LIMIT {
                            marks.push(input.start + index + 1 - run);
                        }
                    }
                } else {
                    length = 0;
                }
            }
        }
    }
    marks.sort_unstable();
    marks.dedup();
    analysis.line("Clipped runs", runs.to_string());
    analysis.line("Run length", format!("{run} samples or more at full scale"));
    analysis.marks = Some(marks);
}

// ---------------------------------------------------------------- loudness

/// The two K-weighting filters of BS.1770 for a sample rate: a high shelf
/// for the head, and the RLB high pass. Designed for any rate, as
/// libebur128 does.
fn k_weighting(rate: f64) -> [Biquad; 2] {
    let (f0, gain, q) = (
        1_681.974_450_955_53,
        3.999_843_853_973_35,
        0.707_175_236_955_42,
    );
    let k = (PI * f0 / rate).tan();
    let vh = 10_f64.powf(gain / 20.0);
    let vb = vh.powf(0.499_666_774_154_542);
    let a0 = 1.0 + k / q + k * k;
    let shelf = Biquad::new(
        [
            (vh + vb * k / q + k * k) / a0,
            2.0 * (k * k - vh) / a0,
            (vh - vb * k / q + k * k) / a0,
        ],
        [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
    );
    let (f0, q) = (38.135_470_876_024_4, 0.500_327_037_323_877);
    let k = (PI * f0 / rate).tan();
    let a0 = 1.0 + k / q + k * k;
    let high = Biquad::new(
        [1.0, -2.0, 1.0],
        [1.0, 2.0 * (k * k - 1.0) / a0, (1.0 - k / q + k * k) / a0],
    );
    [shelf, high]
}

/// The K-weighted energy of each 100 ms step, summed over channels (all
/// with a weight of 1, as for left and right).
fn step_energies(channels: &[Vec<f32>], rate: u32) -> (Vec<f64>, usize) {
    let step = (rate / 10).max(1) as usize;
    let len = channels.iter().map(Vec::len).max().unwrap_or(0);
    let mut energies = vec![0.0_f64; len.div_ceil(step)];
    for channel in channels {
        let mut filters = k_weighting(f64::from(rate));
        for (index, &sample) in channel.iter().enumerate() {
            let mut y = f64::from(sample);
            for filter in &mut filters {
                y = filter.tick(y);
            }
            energies[index / step] += y * y;
        }
    }
    (energies, step)
}

fn lufs(mean_square: f64) -> f64 {
    -0.691 + 10.0 * mean_square.max(1e-20).log10()
}

/// The mean squares of blocks of `width` steps, one block per step.
fn blocks(energies: &[f64], step: usize, width: usize) -> Vec<f64> {
    if energies.len() < width {
        let total: f64 = energies.iter().sum();
        return vec![total / (energies.len() * step).max(1) as f64];
    }
    energies
        .windows(width)
        .map(|window| window.iter().sum::<f64>() / (width * step) as f64)
        .collect()
}

/// Gated loudness of 400 ms blocks overlapping by 75 %.
fn gated(blocks: &[f64]) -> f64 {
    let absolute: Vec<f64> = blocks
        .iter()
        .copied()
        .filter(|&z| lufs(z) > -70.0)
        .collect();
    if absolute.is_empty() {
        return f64::NEG_INFINITY;
    }
    let relative = lufs(absolute.iter().sum::<f64>() / absolute.len() as f64) - 10.0;
    let kept: Vec<f64> = absolute
        .into_iter()
        .filter(|&z| lufs(z) > relative)
        .collect();
    if kept.is_empty() {
        return f64::NEG_INFINITY;
    }
    lufs(kept.iter().sum::<f64>() / kept.len() as f64)
}

/// The integrated loudness of channels in LUFS (BS.1770-4), or negative
/// infinity for silence.
#[must_use]
pub fn integrated_loudness(channels: &[Vec<f32>], rate: u32) -> f64 {
    let (energies, step) = step_energies(channels, rate);
    gated(&blocks(&energies, step, 4))
}

/// The loudness range in LU (EBU Tech 3342): the spread from the 10th to the
/// 95th percentile of the gated 3 s short-term loudness.
fn loudness_range(energies: &[f64], step: usize) -> f64 {
    let short: Vec<f64> = blocks(energies, step, 30)
        .into_iter()
        .map(lufs)
        .filter(|&value| value > -70.0)
        .collect();
    if short.is_empty() {
        return 0.0;
    }
    let mean = short
        .iter()
        .map(|&l| 10_f64.powf((l + 0.691) / 10.0))
        .sum::<f64>()
        / short.len() as f64;
    let gate = lufs(mean) - 20.0;
    let mut kept: Vec<f64> = short.into_iter().filter(|&l| l > gate).collect();
    if kept.len() < 2 {
        return 0.0;
    }
    kept.sort_by(f64::total_cmp);
    let at = |share: f64| kept[((kept.len() - 1) as f64 * share).round() as usize];
    at(0.95) - at(0.10)
}

/// The true peak by 4x oversampling with a windowed-sinc interpolator.
fn true_peak(channels: &[Vec<f32>]) -> f64 {
    const TAPS: usize = 12;
    const PHASES: usize = 4;
    // Coefficients of each fractional phase, Hann-windowed.
    let kernel: Vec<[f64; TAPS]> = (1..PHASES)
        .map(|phase| {
            let mut taps = [0.0; TAPS];
            for (k, tap) in taps.iter_mut().enumerate() {
                let x = k as f64 - (TAPS / 2) as f64 + 1.0 - phase as f64 / PHASES as f64;
                let sinc = if x.abs() < 1e-12 {
                    1.0
                } else {
                    (PI * x).sin() / (PI * x)
                };
                let w = 0.5 + 0.5 * (PI * x / (TAPS / 2) as f64).cos();
                *tap = sinc * w;
            }
            taps
        })
        .collect();
    let mut peak = 0.0_f64;
    for channel in channels {
        for (index, &sample) in channel.iter().enumerate() {
            peak = peak.max(f64::from(sample.abs()));
            if index + TAPS / 2 >= channel.len() || index + 1 < TAPS / 2 {
                continue;
            }
            let base = index + 1 - TAPS / 2;
            for taps in &kernel {
                let value: f64 = taps
                    .iter()
                    .enumerate()
                    .map(|(k, tap)| tap * f64::from(channel[base + k]))
                    .sum();
                peak = peak.max(value.abs());
            }
        }
    }
    peak
}

fn loudness_meter(input: &Input, analysis: &mut Analysis) {
    analysis.title = "Loudness".to_owned();
    let (energies, step) = step_energies(&input.mix, input.rate);
    let integrated = gated(&blocks(&energies, step, 4));
    let momentary = blocks(&energies, step, 4)
        .into_iter()
        .map(lufs)
        .fold(f64::NEG_INFINITY, f64::max);
    let short = blocks(&energies, step, 30)
        .into_iter()
        .map(lufs)
        .fold(f64::NEG_INFINITY, f64::max);
    let format_lufs = |value: f64| {
        if value.is_finite() {
            format!("{value:.1} LUFS")
        } else {
            "silent".to_owned()
        }
    };
    analysis.line("Integrated", format_lufs(integrated));
    analysis.line(
        "Loudness range",
        format!("{:.1} LU", loudness_range(&energies, step)),
    );
    analysis.line("Momentary max", format_lufs(momentary));
    analysis.line("Short-term max", format_lufs(short));
    analysis.line(
        "True peak",
        format!("{:.1} dBTP", to_db(true_peak(&input.mix))),
    );
    let sample_peak = input
        .mix
        .iter()
        .flatten()
        .fold(0.0_f32, |peak, &s| peak.max(s.abs()));
    analysis.line(
        "Sample peak",
        format!("{:.1} dBFS", to_db(f64::from(sample_peak))),
    );
    let power =
        input.mix.iter().map(|c| rms(c).powi(2)).sum::<f64>() / input.mix.len().max(1) as f64;
    analysis.line("RMS", format!("{:.1} dBFS", to_db(power.sqrt())));
}
/// Finds beats from a spectral-flux onset envelope with adaptive peak
/// picking, and estimates the tempo from its autocorrelation.
fn beat_finder(params: &Params, input: &Input, analysis: &mut Analysis) {
    analysis.title = "Beats".to_owned();
    let signal = mono(&input.mix);
    let size = 2048;
    let hop = 512;
    let fft = Fft::new(size);
    let window = hann(size);
    let mut frame = vec![0.0_f32; size];
    let mut bins = vec![Complex32::default(); size / 2 + 1];
    let mut last = vec![0.0_f32; size / 2 + 1];
    // Frame `m` is centred on sample `m * hop`; the first one hears the
    // start against silence, so a sound right at the start counts.
    let mut flux = Vec::new();
    let mut centre = 0;
    while centre < signal.len() + hop {
        for (offset, slot) in frame.iter_mut().enumerate() {
            *slot = (centre + offset)
                .checked_sub(size / 2)
                .and_then(|at| signal.get(at))
                .copied()
                .unwrap_or(0.0)
                * window[offset];
        }
        fft.forward(&mut frame, &mut bins);
        let mut sum = 0.0_f64;
        for (previous, bin) in last.iter_mut().zip(&bins) {
            let value = (1.0 + 100.0 * bin.norm()).ln();
            sum += f64::from((value - *previous).max(0.0));
            *previous = value;
        }
        flux.push(sum);
        centre += hop;
    }
    // Remove the local mean over about a second.
    let rate = f64::from(input.rate);
    let reach = (rate / hop as f64 / 2.0) as usize;
    let onset: Vec<f64> = (0..flux.len())
        .map(|index| {
            let (a, b) = (
                index.saturating_sub(reach),
                (index + reach + 1).min(flux.len()),
            );
            let mean = flux[a..b].iter().sum::<f64>() / (b - a) as f64;
            (flux[index] - mean).max(0.0)
        })
        .collect();
    // A short triangular smoothing makes the height of an onset independent
    // of where it falls between two frames.
    let smooth: Vec<f64> = (0..onset.len())
        .map(|index| {
            [(0, 3.0), (1, 2.0), (2, 1.0)]
                .iter()
                .map(|&(offset, weight)| {
                    let before = index.checked_sub(offset).map_or(0.0, |at| onset[at]);
                    let after = onset.get(index + offset).copied().unwrap_or(0.0);
                    weight * if offset == 0 { before } else { before + after }
                })
                .sum::<f64>()
                / 9.0
        })
        .collect();
    let mut sorted: Vec<f64> = smooth.iter().copied().filter(|&v| v > 0.0).collect();
    sorted.sort_by(f64::total_cmp);
    let reference = sorted
        .get(((sorted.len() as f64) * 0.95) as usize)
        .or(sorted.last())
        .copied()
        .unwrap_or(0.0);
    let threshold = params.num("threshold") / 100.0 * reference;
    let spacing = (0.1 * rate / hop as f64).ceil() as usize;
    let mut marks: Vec<usize> = Vec::new();
    for (index, &value) in smooth.iter().enumerate() {
        if value <= threshold || value <= 0.0 {
            continue;
        }
        let (a, b) = (
            index.saturating_sub(spacing),
            (index + spacing + 1).min(smooth.len()),
        );
        if smooth[a..b].iter().all(|&other| other <= value)
            && marks.last().is_none_or(|&last| index - last >= spacing)
        {
            marks.push(index);
        }
    }
    // Tempo: the strongest autocorrelation lag between 60 and 200 BPM,
    // weighted towards 120 BPM as listeners are.
    let frames_per_second = rate / hop as f64;
    let lags = (frames_per_second * 60.0 / 200.0) as usize..=(frames_per_second) as usize;
    let tempo = lags
        .filter(|&lag| lag > 0 && lag < smooth.len())
        .map(|lag| {
            let score: f64 = smooth.iter().zip(&smooth[lag..]).map(|(a, b)| a * b).sum();
            let bpm = 60.0 * frames_per_second / lag as f64;
            let prior = (-0.5 * (bpm / 120.0).log2().powi(2)).exp();
            (prior * score / (smooth.len() - lag) as f64, lag)
        })
        .max_by(|a, b| a.0.total_cmp(&b.0))
        .filter(|(score, _)| *score > 0.0)
        .map(|(_, lag)| 60.0 * frames_per_second / lag as f64);
    analysis.line("Beats", marks.len().to_string());
    analysis.line(
        "Tempo",
        tempo.map_or_else(|| "unknown".to_owned(), |bpm| format!("{bpm:.0} BPM")),
    );
    // The flux of an onset peaks about a quarter frame before it.
    analysis.marks = Some(
        marks
            .into_iter()
            .take(MARK_LIMIT)
            .map(|index| input.start + index * hop + size / 4)
            .collect(),
    );
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;

    fn sine(hz: f64, amplitude: f64, rate: u32, seconds: f64) -> Vec<f32> {
        (0..(seconds * f64::from(rate)) as usize)
            .map(|i| (amplitude * (2.0 * PI * hz * i as f64 / f64::from(rate)).sin()) as f32)
            .collect()
    }

    #[test]
    fn a_minus_23_dbfs_stereo_sine_reads_minus_23_lufs() {
        for rate in [44_100, 48_000] {
            let tone = sine(1000.0, 10_f64.powf(-23.0 / 20.0), rate, 20.0);
            let loudness = integrated_loudness(&[tone.clone(), tone], rate);
            assert!((loudness + 23.0).abs() < 0.5, "{loudness} LUFS at {rate}");
        }
        assert!(integrated_loudness(&[vec![0.0; 48_000]], 48_000).is_infinite());
    }

    #[test]
    fn analysers_report() {
        let rate = 48_000;
        let mut tone = sine(1000.0, 1.2, rate, 1.0);
        for sample in &mut tone {
            *sample = sample.clamp(-1.0, 1.0);
        }
        let input = Input {
            rate,
            start: 100,
            tracks: vec![vec![tone.clone()]],
            mix: vec![tone],
        };
        let run =
            |id: &str| analyze(&Params::analyzer(id, HashMap::new()).unwrap(), &input).unwrap();
        let spectrum = run("spectrum");
        let plot = spectrum.plot.unwrap();
        let top = plot.iter().max_by(|a, b| a.1.total_cmp(&b.1)).unwrap();
        assert!((top.0 - 1000.0).abs() < 15.0);
        let clipping = run("findClipping");
        assert!(clipping.marks.unwrap().len() > 100);
        let meter = run("loudnessMeter");
        assert!(meter.lines.iter().any(|(label, _)| label == "True peak"));
        assert_eq!(run("contrast").lines.len(), 4);
        // Clicks every half second make beats at 120 BPM.
        let mut clicks = vec![0.0_f32; rate as usize * 8];
        for beat in 0..16 {
            for offset in 0..200 {
                clicks[beat * 24_000 + offset] = if offset % 2 == 0 { 0.8 } else { -0.8 };
            }
        }
        let beats = analyze(
            &Params::analyzer("beatFinder", HashMap::new()).unwrap(),
            &Input {
                rate,
                start: 0,
                tracks: vec![vec![clicks.clone()]],
                mix: vec![clicks],
            },
        )
        .unwrap();
        let marks = beats.marks.unwrap();
        assert_eq!(marks.len(), 16, "{marks:?}");
        for (beat, &mark) in marks.iter().enumerate() {
            assert!(mark.abs_diff(beat * 24_000) < 1024, "{marks:?}");
        }
        let tempo: f64 = beats.lines[1].1.trim_end_matches(" BPM").parse().unwrap();
        assert!((tempo - 120.0).abs() < 3.0, "{tempo}");
    }
}

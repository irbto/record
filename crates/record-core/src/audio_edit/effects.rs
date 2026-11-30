//! The effects of the Effect menu.
//!
//! [`apply`] takes the selected range of each selected track as plain
//! channels and returns the new channels, which may be longer or shorter
//! (tempo, speed, repeat, truncate silence). Each effect follows a standard
//! algorithm: RBJ biquads and Butterworth cascades for the filters, an FIR
//! by frequency sampling for the drawn EQ curve, a spectral gate for noise
//! reduction, Freeverb for the reverb, a phase vocoder for tempo and pitch,
//! and a windowed-sinc resampler for speed.

use std::f64::consts::PI;

use anyhow::{Result, bail};
use realfft::num_complex::Complex32;

use super::{
    analyze::integrated_loudness,
    chain::run_offline,
    dsp::{Biquad, Fft, Noise, Wave, hann, per_channel, smoothing, stft, wave_at},
    live,
    params::{CurvePoint, ParamValue, Params},
    stretch::{resample, time_stretch},
};

/// The FFT size of the spectral tools and noise reduction at a rate.
pub(super) fn spectral_size(rate: u32) -> usize {
    if rate > 64_000 { 4096 } else { 2048 }
}

/// The noise that noise reduction removes: the mean power of each bin.
#[derive(Clone, Debug)]
pub struct NoiseProfile {
    /// The sample rate it was learned at.
    pub rate: u32,
    /// The FFT size it was learned with.
    pub size: usize,
    /// Mean power per bin.
    pub power: Vec<f32>,
}

/// What an effect needs besides its channels.
#[derive(Clone, Copy, Debug)]
pub struct Context<'a> {
    /// Frames per second.
    pub rate: u32,
    /// The profile of "Learn Noise Profile".
    pub noise: Option<&'a NoiseProfile>,
    /// The track under the first selected one, mixed to mono, for the vocoder.
    pub carrier: Option<&'a [f32]>,
}

/// What an effect made.
#[derive(Debug)]
pub enum Output {
    /// The new channels of each track, in the order they came.
    Tracks(Vec<Vec<Vec<f32>>>),
    /// A noise profile to keep.
    Profile(NoiseProfile),
}

/// The name of an effect for the undo history.
#[must_use]
pub fn effect_name(id: &str) -> &'static str {
    match id {
        "amplify" => "Amplify",
        "normalize" => "Normalize",
        "loudness" => "Loudness Normalization",
        "compressor" => "Compressor",
        "limiter" => "Limiter",
        "fadeIn" => "Fade In",
        "fadeOut" => "Fade Out",
        "adjustableFade" => "Adjustable Fade",
        "crossfadeClips" => "Crossfade Tracks",
        "pitch" => "Change Pitch",
        "tempo" => "Change Tempo",
        "speed" => "Change Speed and Pitch",
        "eqCurve" => "Filter Curve EQ",
        "graphicEq" => "Graphic EQ",
        "parametricEq" => "Parametric EQ",
        "highPass" => "High-Pass Filter",
        "lowPass" => "Low-Pass Filter",
        "notch" => "Notch Filter",
        "shelf" => "Bass and Treble",
        "noiseReduction" => "Noise Reduction",
        "learnNoise" => "Learn Noise Profile",
        "clickRemoval" => "Click Removal",
        "gate" => "Noise Gate",
        "declip" => "Clip Fix",
        "dcRemove" => "Remove DC Offset",
        "truncateSilence" => "Truncate Silence",
        "echo" => "Echo",
        "delay" => "Delay",
        "reverb" => "Reverb",
        "distortion" => "Distortion",
        "phaser" => "Phaser",
        "flanger" => "Flanger",
        "chorus" => "Chorus",
        "tremolo" => "Tremolo",
        "wahwah" => "Wahwah",
        "vocoder" => "Vocoder",
        "autoTune" => "Pitch Correct",
        "invert" => "Invert",
        "reverse" => "Reverse",
        "repeat" => "Repeat",
        "stereoWidth" => "Stereo Width",
        "channelSwap" => "Swap Channels",
        "silence" => "Silence",
        "spectralDelete" => "Spectral Delete",
        "spectralEq" => "Spectral Edit Parametric EQ",
        "spectralShelves" => "Spectral Edit Shelves",
        _ => "Effect",
    }
}

/// Reports whether an effect may change the length of what it edits.
#[must_use]
pub fn changes_length(id: &str) -> bool {
    matches!(id, "tempo" | "speed" | "repeat" | "truncateSilence")
}

/// Applies one effect to the channels of each selected track.
///
/// `band`, from a spectral selection, limits the change to a frequency
/// band: the spectral tools edit that band, and any other effect that keeps
/// the length only changes the audio inside it.
///
/// # Errors
///
/// Fails when the effect cannot run on this audio, such as a vocoder
/// without a carrier.
pub fn apply(
    params: &Params,
    band: Option<(f64, f64)>,
    tracks: Vec<Vec<Vec<f32>>>,
    context: &Context<'_>,
) -> Result<Output> {
    let id = params.id();
    let rate = f64::from(context.rate);
    match id {
        "learnNoise" => {
            let channels: Vec<&[f32]> = tracks
                .iter()
                .flat_map(|track| track.iter().map(Vec::as_slice))
                .collect();
            return Ok(Output::Profile(learn_profile(
                &channels,
                context.rate,
                false,
            )?));
        }
        "crossfadeClips" => return Ok(Output::Tracks(crossfade(params, tracks)?)),
        "truncateSilence" => return Ok(Output::Tracks(truncate_silence(params, rate, tracks))),
        _ => {}
    }
    let spectral = id.starts_with("spectral");
    let mut out = Vec::with_capacity(tracks.len());
    for channels in tracks {
        let original =
            (band.is_some() && !spectral && !changes_length(id)).then(|| channels.clone());
        let mut changed = apply_one(params, band, channels, context)?;
        if let (Some(original), Some((low, high))) = (original, band) {
            for (after, before) in changed.iter_mut().zip(&original) {
                limit_to_band(after, before, context.rate, low, high);
            }
        }
        out.push(changed);
    }
    Ok(Output::Tracks(out))
}

/// Keeps only the part of a change inside a frequency band.
fn limit_to_band(after: &mut [f32], before: &[f32], rate: u32, low: f64, high: f64) {
    if after.len() != before.len() {
        return;
    }
    let difference: Vec<f32> = after.iter().zip(before).map(|(a, b)| a - b).collect();
    let size = spectral_size(rate);
    let masked = stft(&difference, size, |_, bins| {
        for (index, bin) in bins.iter_mut().enumerate() {
            let hz = index as f64 * f64::from(rate) / size as f64;
            if hz < low || hz > high {
                *bin = Complex32::default();
            }
        }
    });
    for ((slot, &original), change) in after.iter_mut().zip(before).zip(masked) {
        *slot = original + change;
    }
}

fn peak(channels: &[Vec<f32>]) -> f32 {
    channels
        .iter()
        .flat_map(|channel| channel.iter())
        .fold(0.0, |peak: f32, &sample| peak.max(sample.abs()))
}

fn db_gain(db: f64) -> f64 {
    10_f64.powf(db / 20.0)
}

fn scale(channels: &mut [Vec<f32>], gain: f32) {
    for sample in channels.iter_mut().flat_map(|channel| channel.iter_mut()) {
        *sample *= gain;
    }
}

fn len_of(channels: &[Vec<f32>]) -> usize {
    channels.iter().map(Vec::len).max().unwrap_or(0)
}

/// Mixes dry and wet by a share of wet from 0 to 1.
fn blend(dry: f64, wet: f64, mix: f64) -> f32 {
    (dry * (1.0 - mix) + wet * mix) as f32
}

fn apply_one(
    params: &Params,
    band: Option<(f64, f64)>,
    mut channels: Vec<Vec<f32>>,
    context: &Context<'_>,
) -> Result<Vec<Vec<f32>>> {
    let rate = f64::from(context.rate);
    let p = params;
    // A live effect runs the same streaming processor as a track chain, so
    // an edit and the chain sound the same. A vocoder on the next track
    // needs that track, which only an edit has.
    if live::is_live(p.id()) && !(p.id() == "vocoder" && p.text("carrier") == "track") {
        let mut params = p.clone();
        let mut learned = None;
        match p.id() {
            "amplify" if !p.flag("allowClip") => {
                let peak = f64::from(peak(&channels));
                if peak > 0.0 {
                    let limit = -20.0 * peak.log10();
                    params.set("gain", ParamValue::Number(p.num("gain").min(limit)));
                }
            }
            "noiseReduction" => {
                if p.text("profile") == "learned" {
                    if context.noise.is_none() {
                        bail!(
                            "Learn a noise profile first: select only noise and choose Learn Noise Profile"
                        );
                    }
                } else {
                    let views: Vec<&[f32]> = channels.iter().map(Vec::as_slice).collect();
                    learned = Some(learn_profile(&views, context.rate, true)?);
                    params.set("profile", ParamValue::Text("learned".to_owned()));
                }
            }
            "spectralDelete" | "spectralEq" | "spectralShelves" => {
                if let Some((low, high)) = band {
                    params.set("low", ParamValue::Number(low));
                    params.set("high", ParamValue::Number(high));
                }
            }
            _ => {}
        }
        let noise = learned.as_ref().or(context.noise);
        return Ok(run_offline(&params, channels, context.rate, noise));
    }
    match p.id() {
        "normalize" => normalize(&mut channels, p),
        "loudness" => {
            let measured = integrated_loudness(&channels, context.rate);
            if measured.is_finite() {
                scale(&mut channels, db_gain(p.num("lufs") - measured) as f32);
            }
        }
        "fadeIn" | "fadeOut" => {
            let shape = p.text("curve");
            let rising = p.id() == "fadeIn";
            for channel in &mut channels {
                let count = channel.len();
                for (index, sample) in channel.iter_mut().enumerate() {
                    let step = if rising { index } else { count - 1 - index };
                    *sample *= fade_gain(&shape, step as f64 / count as f64) as f32;
                }
            }
        }
        "adjustableFade" => {
            let (from, to) = (p.num("from") / 100.0, p.num("to") / 100.0);
            let power = 4_f64.powf(-p.num("shape") / 100.0);
            for channel in &mut channels {
                let count = channel.len().max(2) - 1;
                for (index, sample) in channel.iter_mut().enumerate() {
                    let t = (index as f64 / count as f64).powf(power);
                    *sample *= (from + (to - from) * t) as f32;
                }
            }
        }
        "tempo" => {
            let factor = 1.0 / (1.0 + p.num("percent") / 100.0);
            per_channel(&mut channels, |_, channel| {
                *channel = time_stretch(channel, context.rate, factor);
            });
        }
        "speed" => {
            let factor = 1.0 / (1.0 + p.num("percent") / 100.0);
            channels = resample(&channels, factor)?;
        }
        "clickRemoval" => {
            let threshold = (p.num("threshold") / 20.0).max(2.0);
            let width = (p.num("width") * rate / 1000.0).max(1.0) as usize;
            per_channel(&mut channels, |_, channel| {
                remove_clicks(channel, threshold, width);
            });
        }
        "declip" => {
            let threshold = (p.num("threshold") / 100.0) as f32;
            let gain = db_gain(p.num("reduce")) as f32;
            per_channel(&mut channels, |_, channel| declip(channel, threshold, gain));
        }
        "dcRemove" => {
            for channel in &mut channels {
                remove_dc(channel);
            }
        }
        "vocoder" => vocoder(&mut channels, p, context)?,
        "reverse" => {
            for channel in &mut channels {
                channel.reverse();
            }
        }
        "repeat" => {
            let copies = p.num("count").round() as usize + 1;
            for channel in &mut channels {
                *channel = channel.repeat(copies);
            }
        }
        other => bail!("{other} is not an effect"),
    }
    Ok(channels)
}

/// The gain of a fade shape at `t` from 0 (silent) to 1 (full).
fn fade_gain(shape: &str, t: f64) -> f64 {
    let t = t.clamp(0.0, 1.0);
    match shape {
        "linear" => t,
        "exponential" => {
            if t <= 0.0 {
                0.0
            } else {
                db_gain(-60.0 * (1.0 - t))
            }
        }
        "sCurve" => 0.5 - 0.5 * (PI * t).cos(),
        _ => (t * PI / 2.0).sin(),
    }
}

fn remove_dc(channel: &mut [f32]) {
    if channel.is_empty() {
        return;
    }
    let mean = channel.iter().map(|&sample| f64::from(sample)).sum::<f64>() / channel.len() as f64;
    for sample in channel {
        *sample -= mean as f32;
    }
}

fn normalize(channels: &mut [Vec<f32>], p: &Params) {
    if p.flag("removeDc") {
        for channel in channels.iter_mut() {
            remove_dc(channel);
        }
    }
    let target = db_gain(p.num("peak")) as f32;
    if p.flag("independent") {
        for channel in channels.iter_mut() {
            let peak = channel.iter().fold(0.0_f32, |peak, &s| peak.max(s.abs()));
            if peak > 0.0 {
                for sample in channel.iter_mut() {
                    *sample *= target / peak;
                }
            }
        }
    } else {
        let peak = peak(channels);
        if peak > 0.0 {
            scale(channels, target / peak);
        }
    }
}
/// Evaluates the cubic through four points at `x`.
fn lagrange(points: [(f64, f64); 4], x: f64) -> f64 {
    let mut sum = 0.0;
    for (i, &(xi, yi)) in points.iter().enumerate() {
        let mut term = yi;
        for (j, &(xj, _)) in points.iter().enumerate() {
            if i != j {
                term *= (x - xj) / (xi - xj);
            }
        }
        sum += term;
    }
    sum
}

/// Rebuilds runs of samples at or above `threshold` of the peak with the
/// cubic through two good samples on each side, then applies `gain`.
fn declip(channel: &mut [f32], threshold: f32, gain: f32) {
    let len = channel.len();
    let peak = channel.iter().fold(0.0_f32, |peak, &s| peak.max(s.abs()));
    if peak <= 0.0 {
        return;
    }
    let level = threshold * peak;
    let mut index = 2;
    while index + 2 < len {
        if channel[index].abs() < level {
            index += 1;
            continue;
        }
        let start = index;
        let sign = channel[index].signum();
        while index < len && channel[index].abs() >= level && channel[index].signum() == sign {
            index += 1;
        }
        let end = index;
        if end - start < 2 || end + 2 > len {
            continue;
        }
        let at = |i: usize| (i as f64, f64::from(channel[i]));
        let points = [at(start - 2), at(start - 1), at(end), at(end + 1)];
        for (i, sample) in channel.iter_mut().enumerate().take(end).skip(start) {
            let rebuilt = lagrange(points, i as f64) as f32;
            if rebuilt.abs() > sample.abs() && rebuilt.signum() == sign {
                *sample = rebuilt;
            }
        }
    }
    for sample in channel {
        *sample *= gain;
    }
}

/// Finds short spikes in the second difference that stand far above the
/// local level, and replaces them with a cubic from the samples around.
fn remove_clicks(channel: &mut [f32], threshold: f64, width: usize) {
    let len = channel.len();
    if len < 16 {
        return;
    }
    let residual = |channel: &[f32], index: usize| {
        if index < 2 {
            0.0
        } else {
            f64::from(channel[index]) - 2.0 * f64::from(channel[index - 1])
                + f64::from(channel[index - 2])
        }
    };
    // The level of the residual per block; a sample compares with the
    // blocks around it.
    const BLOCK: usize = 2048;
    let blocks = len.div_ceil(BLOCK);
    let mut energy = vec![0.0_f64; blocks];
    for index in 0..len {
        energy[index / BLOCK] += residual(channel, index).powi(2);
    }
    let local = |index: usize| {
        let block = index / BLOCK;
        let (a, b) = (block.saturating_sub(1), (block + 2).min(blocks));
        let count = (b * BLOCK).min(len) - a * BLOCK;
        (energy[a..b].iter().sum::<f64>() / count as f64).sqrt()
    };
    let flagged = |channel: &[f32], index: usize| {
        let level = local(index);
        level > 0.0 && residual(channel, index).abs() > threshold * level
    };
    let mut index = 0;
    while index < len {
        if !flagged(channel, index) {
            index += 1;
            continue;
        }
        let start = index;
        let mut end = index + 1;
        let mut look = end;
        while look < len && look < end + 8 {
            if flagged(channel, look) {
                end = look + 1;
            }
            look += 1;
        }
        index = end;
        // The second difference flags two samples after the click starts.
        let (a, b) = (start.saturating_sub(3), (end + 1).min(len));
        if b - a > width + 4 || a < 2 || b + 2 > len {
            continue;
        }
        let at = |i: usize| (i as f64, f64::from(channel[i]));
        let points = [at(a - 2), at(a - 1), at(b), at(b + 1)];
        for (i, sample) in channel.iter_mut().enumerate().take(b).skip(a) {
            *sample = lagrange(points, i as f64) as f32;
        }
    }
}

/// Removes long silences of all channels together, keeping `keep` seconds.
fn truncate_silence(p: &Params, rate: f64, tracks: Vec<Vec<Vec<f32>>>) -> Vec<Vec<Vec<f32>>> {
    let threshold = db_gain(p.num("threshold")) as f32;
    let minimum = (p.num("minimum") * rate) as usize;
    let keep = ((p.num("keep") * rate) as usize).min(minimum);
    let len = tracks.iter().map(|track| len_of(track)).max().unwrap_or(0);
    let silent = |index: usize| {
        tracks.iter().all(|track| {
            track.iter().all(|channel| {
                channel
                    .get(index)
                    .is_none_or(|sample| sample.abs() < threshold)
            })
        })
    };
    // Ranges to remove.
    let mut remove = Vec::new();
    let mut index = 0;
    while index < len {
        if !silent(index) {
            index += 1;
            continue;
        }
        let start = index;
        while index < len && silent(index) {
            index += 1;
        }
        if index - start >= minimum.max(1) && index - start > keep {
            let head = keep / 2;
            remove.push(start + head..index - (keep - head));
        }
    }
    tracks
        .into_iter()
        .map(|track| {
            track
                .into_iter()
                .map(|channel| {
                    let mut kept = Vec::with_capacity(channel.len());
                    let mut from = 0;
                    for range in &remove {
                        let a = range.start.min(channel.len());
                        kept.extend_from_slice(&channel[from.min(a)..a]);
                        from = range.end;
                    }
                    if from < channel.len() {
                        kept.extend_from_slice(&channel[from..]);
                    }
                    kept
                })
                .collect()
        })
        .collect()
}

/// Fades the first track out and the others in, over the whole range.
fn crossfade(p: &Params, mut tracks: Vec<Vec<Vec<f32>>>) -> Result<Vec<Vec<Vec<f32>>>> {
    if tracks.len() < 2 {
        bail!("Select at least two tracks to crossfade");
    }
    let shape = if p.text("curve") == "linear" {
        "linear"
    } else {
        "equalPower"
    };
    for (order, track) in tracks.iter_mut().enumerate() {
        for channel in track {
            let count = channel.len();
            for (index, sample) in channel.iter_mut().enumerate() {
                let step = if order == 0 { count - 1 - index } else { index };
                *sample *= fade_gain(shape, step as f64 / count as f64) as f32;
            }
        }
    }
    Ok(tracks)
}

/// Designs the FIR of a drawn EQ curve by frequency sampling: the curve,
/// interpolated in dB over log frequency, sampled on an FFT grid, turned
/// into an impulse, and windowed. A linear-phase filter is symmetric; a
/// minimum-phase one comes from the folded cepstrum. Returns the taps and
/// the delay to take back.
pub(super) fn curve_filter(
    points: &[CurvePoint],
    rate: f64,
    linear_phase: bool,
) -> (Vec<f32>, usize) {
    let taps = (((rate * 0.17) as usize) | 1).clamp(255, 32_767);
    let size = (taps * 2).next_power_of_two();
    let bins = size / 2 + 1;
    let gain_at = |hz: f64| -> f64 {
        let first = points[0];
        let last = points[points.len() - 1];
        let db = if hz <= first.hz {
            first.db
        } else if hz >= last.hz {
            last.db
        } else {
            let after = points
                .partition_point(|point| point.hz <= hz)
                .min(points.len() - 1);
            let (a, b) = (points[after - 1], points[after]);
            let t = (hz.ln() - a.hz.ln()) / (b.hz.ln() - a.hz.ln()).max(1e-12);
            a.db + (b.db - a.db) * t
        };
        db_gain(db)
    };
    let magnitude: Vec<f64> = (0..bins)
        .map(|bin| gain_at((bin as f64 * rate / size as f64).max(1.0)))
        .collect();
    let fft = Fft::new(size);
    let mut spectrum: Vec<Complex32> = vec![Complex32::default(); bins];
    let mut impulse = vec![0.0_f32; size];
    let blackman = |n: usize, count: usize| {
        let x = 2.0 * PI * n as f64 / (count - 1) as f64;
        0.42 - 0.5 * x.cos() + 0.08 * (2.0 * x).cos()
    };
    if linear_phase {
        for (slot, &value) in spectrum.iter_mut().zip(&magnitude) {
            *slot = Complex32::new(value as f32, 0.0);
        }
        fft.inverse(&mut spectrum, &mut impulse);
        let half = taps / 2;
        let out = (0..taps)
            .map(|n| {
                let source = (n + size - half) % size;
                (f64::from(impulse[source]) * blackman(n, taps)) as f32
            })
            .collect();
        (out, half)
    } else {
        for (slot, &value) in spectrum.iter_mut().zip(&magnitude) {
            *slot = Complex32::new(value.max(1e-6).ln() as f32, 0.0);
        }
        let mut cepstrum = vec![0.0_f32; size];
        fft.inverse(&mut spectrum, &mut cepstrum);
        for (index, value) in cepstrum.iter_mut().enumerate() {
            if index > 0 && index < size / 2 {
                *value *= 2.0;
            } else if index > size / 2 {
                *value = 0.0;
            }
        }
        fft.forward(&mut cepstrum, &mut spectrum);
        for value in &mut spectrum {
            *value = value.exp();
        }
        fft.inverse(&mut spectrum, &mut impulse);
        let out = (0..taps)
            .map(|n| (f64::from(impulse[n]) * blackman(n + taps, 2 * taps + 1)) as f32)
            .collect();
        (out, 0)
    }
}

/// Learns the mean power spectrum of noise. With `quietest`, only the
/// quietest tenth of the frames counts.
fn learn_profile(channels: &[&[f32]], rate: u32, quietest: bool) -> Result<NoiseProfile> {
    let size = spectral_size(rate);
    let hop = size / 4;
    let len = channels
        .iter()
        .map(|channel| channel.len())
        .max()
        .unwrap_or(0);
    if len < size / 2 {
        bail!("Select at least {} ms of noise", size * 500 / rate as usize);
    }
    let starts: Vec<usize> = (0..len.saturating_sub(size).max(1)).step_by(hop).collect();
    let chosen: Vec<usize> = if quietest {
        let mut energies: Vec<(f64, usize)> = starts
            .iter()
            .map(|&start| {
                let energy = channels
                    .iter()
                    .map(|channel| {
                        let end = (start + size).min(channel.len());
                        channel
                            .get(start..end)
                            .unwrap_or(&[])
                            .iter()
                            .map(|&s| f64::from(s) * f64::from(s))
                            .sum::<f64>()
                    })
                    .sum::<f64>();
                (energy, start)
            })
            .collect();
        energies.sort_by(|a, b| a.0.total_cmp(&b.0));
        let count = (energies.len() / 10).max(4).min(energies.len());
        energies[..count].iter().map(|&(_, start)| start).collect()
    } else {
        starts
    };
    let fft = Fft::new(size);
    let window = hann(size);
    let mut frame = vec![0.0_f32; size];
    let mut bins = vec![Complex32::default(); size / 2 + 1];
    let mut power = vec![0.0_f64; size / 2 + 1];
    let mut frames = 0;
    for &start in &chosen {
        for channel in channels {
            for (offset, slot) in frame.iter_mut().enumerate() {
                *slot = channel.get(start + offset).copied().unwrap_or(0.0) * window[offset];
            }
            fft.forward(&mut frame, &mut bins);
            for (sum, bin) in power.iter_mut().zip(&bins) {
                *sum += f64::from(bin.norm_sqr());
            }
            frames += 1;
        }
    }
    Ok(NoiseProfile {
        rate,
        size,
        power: power
            .iter()
            .map(|&sum| (sum / f64::from(frames.max(1))) as f32)
            .collect(),
    })
}

/// A channel vocoder: the modulator (left or mono) is split into
/// log-spaced bands; the envelope of each band shapes the same band of the
/// carrier. The result goes to every channel.
fn vocoder(channels: &mut [Vec<f32>], p: &Params, context: &Context<'_>) -> Result<()> {
    let rate = f64::from(context.rate);
    let Some(modulator) = channels.first().cloned() else {
        return Ok(());
    };
    let len = modulator.len();
    let carrier: Vec<f32> = match p.text("carrier").as_str() {
        "noise" => {
            let mut noise = Noise::new(0x5eed);
            (0..len).map(|_| noise.sample() as f32 * 0.5).collect()
        }
        "right" => match channels.get(1) {
            Some(right) => right.clone(),
            None => bail!("A right-channel carrier needs a stereo track"),
        },
        "track" => match context.carrier {
            Some(carrier) => {
                let mut carrier = carrier.to_vec();
                carrier.resize(len, 0.0);
                carrier
            }
            None => bail!("A track carrier needs another track under the selected one"),
        },
        _ => {
            let hz = p.num("carrierHz");
            let dt = hz / rate;
            (0..len)
                .map(|index| (0.5 * wave_at(Wave::Saw, (index as f64 * dt).fract(), dt)) as f32)
                .collect()
        }
    };
    let bands = p.num("bands").round().max(2.0) as usize;
    let (low, high) = (80.0_f64, (rate * 0.45).min(12_000.0));
    let ratio = (high / low).powf(1.0 / (bands - 1) as f64);
    let q = ratio.sqrt() / (ratio - 1.0);
    let mut filters: Vec<(Biquad, Biquad, f64)> = (0..bands)
        .map(|band| {
            let hz = low * ratio.powi(band as i32);
            (
                Biquad::bandpass(rate, hz, q),
                Biquad::bandpass(rate, hz, q),
                0.0,
            )
        })
        .collect();
    let attack = smoothing(rate, 5.0);
    let release = smoothing(rate, 30.0);
    let mut out = vec![0.0_f32; len];
    for index in 0..len {
        let (m, c) = (f64::from(modulator[index]), f64::from(carrier[index]));
        let mut sum = 0.0;
        for (mod_filter, carrier_filter, envelope) in &mut filters {
            let level = mod_filter.tick(m).abs();
            let coefficient = if level > *envelope { attack } else { release };
            *envelope = level + coefficient * (*envelope - level);
            sum += carrier_filter.tick(c) * *envelope;
        }
        out[index] = sum as f32;
    }
    let (want, have) = (super::dsp::rms(&modulator), super::dsp::rms(&out));
    let gain = if have > 1e-9 {
        (want / have) as f32
    } else {
        0.0
    };
    let mix = p.num("mix") / 100.0;
    for channel in channels.iter_mut() {
        for (index, sample) in channel.iter_mut().enumerate() {
            let wet = out.get(index).copied().unwrap_or(0.0) * gain;
            *sample = blend(
                f64::from(modulator.get(index).copied().unwrap_or(0.0)),
                f64::from(wet),
                mix,
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::audio_edit::{dsp::rms, params::ParamValue};

    const RATE: u32 = 48_000;

    fn context() -> Context<'static> {
        Context {
            rate: RATE,
            noise: None,
            carrier: None,
        }
    }

    fn run(id: &str, values: &[(&str, ParamValue)], channels: Vec<Vec<f32>>) -> Vec<Vec<f32>> {
        let mut params = Params::effect(id, HashMap::new()).unwrap();
        for (key, value) in values {
            params.set(key, value.clone());
        }
        match apply(&params, None, vec![channels], &context()).unwrap() {
            Output::Tracks(mut tracks) => tracks.remove(0),
            Output::Profile(_) => panic!("no audio"),
        }
    }

    fn sine(hz: f64, amplitude: f64, len: usize) -> Vec<f32> {
        (0..len)
            .map(|i| (amplitude * (2.0 * PI * hz * i as f64 / f64::from(RATE)).sin()) as f32)
            .collect()
    }

    fn white(len: usize, amplitude: f64, seed: u64) -> Vec<f32> {
        let mut noise = Noise::new(seed);
        (0..len)
            .map(|_| (noise.sample() * amplitude) as f32)
            .collect()
    }

    #[test]
    fn every_effect_of_the_catalogue_runs() {
        let ids = [
            "amplify",
            "normalize",
            "loudness",
            "compressor",
            "limiter",
            "fadeIn",
            "fadeOut",
            "adjustableFade",
            "pitch",
            "tempo",
            "speed",
            "eqCurve",
            "graphicEq",
            "parametricEq",
            "highPass",
            "lowPass",
            "notch",
            "shelf",
            "noiseReduction",
            "clickRemoval",
            "gate",
            "declip",
            "dcRemove",
            "truncateSilence",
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
            "reverse",
            "repeat",
            "stereoWidth",
            "channelSwap",
            "silence",
            "spectralDelete",
            "spectralEq",
            "spectralShelves",
        ];
        let input = sine(220.0, 0.5, 9600);
        for id in ids {
            let out = run(id, &[], vec![input.clone(), input.clone()]);
            assert_eq!(out.len(), 2, "{id}");
            assert!(out.iter().flatten().all(|s| s.is_finite()), "{id}");
        }
        let out = run(
            "repeat",
            &[("count", ParamValue::Number(2.0))],
            vec![input.clone()],
        );
        assert_eq!(out[0].len(), 3 * input.len());
    }

    /// Times heavy effects on ten minutes of stereo. Run with
    /// `cargo test --release -p record-core effect_timing -- --ignored --nocapture`.
    #[test]
    #[ignore = "a timing run, not a check"]
    fn effect_timing() {
        let len = RATE as usize * 600;
        let channels = vec![white(len, 0.3, 1), white(len, 0.3, 2)];
        for id in [
            "reverb",
            "noiseReduction",
            "compressor",
            "limiter",
            "highPass",
            "eqCurve",
            "pitch",
            "tempo",
            "speed",
        ] {
            let started = std::time::Instant::now();
            let _ = run(
                id,
                &[
                    ("semitones", ParamValue::Number(3.0)),
                    ("percent", ParamValue::Number(10.0)),
                ],
                channels.clone(),
            );
            println!("{id}: {:.2} s", started.elapsed().as_secs_f64());
        }
    }

    #[test]
    fn noise_reduction_lowers_the_noise_floor() {
        let len = RATE as usize * 3;
        let noise = white(len, 0.05, 7);
        let tone = sine(1000.0, 0.5, len);
        // The first second is noise only; the rest holds a tone as well.
        let input: Vec<f32> = (0..len)
            .map(|i| noise[i] + if i >= RATE as usize { tone[i] } else { 0.0 })
            .collect();
        let profile = learn_profile(&[&input[..RATE as usize]], RATE, false).unwrap();
        let mut params = Params::effect("noiseReduction", HashMap::new()).unwrap();
        params.set("profile", ParamValue::Text("learned".to_owned()));
        let context = Context {
            noise: Some(&profile),
            ..context()
        };
        let Output::Tracks(out) =
            apply(&params, None, vec![vec![input.clone()]], &context).unwrap()
        else {
            panic!("no audio");
        };
        let out = &out[0][0];
        let before = rms(&input[4800..43_200]);
        let after = rms(&out[4800..43_200]);
        assert!(
            20.0 * (after / before).log10() < -8.0,
            "{before} -> {after}"
        );
        // The tone stays.
        let tone_after = rms(&out[60_000..130_000]);
        assert!(tone_after > 0.3, "{tone_after}");
    }

    #[test]
    fn length_effects_change_the_length() {
        let input = sine(440.0, 0.5, 48_000);
        let faster = run(
            "tempo",
            &[("percent", ParamValue::Number(100.0))],
            vec![input.clone()],
        );
        assert_eq!(faster[0].len(), 24_000);
        let slower = run(
            "speed",
            &[("percent", ParamValue::Number(-50.0))],
            vec![input.clone()],
        );
        assert_eq!(slower[0].len(), 96_000);
        let shifted = run(
            "pitch",
            &[("semitones", ParamValue::Number(-5.0))],
            vec![input.clone()],
        );
        assert_eq!(shifted[0].len(), input.len());
        let mut gappy = input.clone();
        gappy.extend(vec![0.0; 96_000]);
        gappy.extend(input.iter().copied());
        let truncated = run("truncateSilence", &[], vec![gappy]);
        // The zero crossings at the edges of the gap count as silence too.
        let expected = 96_000 + (0.3 * f64::from(RATE)) as usize;
        assert!(
            truncated[0].len().abs_diff(expected) <= 2,
            "{}",
            truncated[0].len()
        );
    }

    #[test]
    fn the_limiter_holds_the_ceiling_and_the_curve_eq_cuts() {
        let loud = sine(100.0, 2.0, 48_000);
        let out = run("limiter", &[], vec![loud]);
        let ceiling = db_gain(-1.0) as f32;
        assert!(out[0].iter().all(|s| s.abs() <= ceiling + 1e-6));
        assert!(out[0][24_000..].iter().fold(0.0_f32, |m, s| m.max(s.abs())) > 0.85);
        let curve = vec![
            CurvePoint { hz: 20.0, db: 0.0 },
            CurvePoint {
                hz: 2000.0,
                db: 0.0,
            },
            CurvePoint {
                hz: 4000.0,
                db: -40.0,
            },
            CurvePoint {
                hz: 20_000.0,
                db: -40.0,
            },
        ];
        for linear in [true, false] {
            let mut params = Params::effect("eqCurve", HashMap::new()).unwrap();
            params.set("points", ParamValue::Curve(curve.clone()));
            params.set("linearPhase", ParamValue::Bool(linear));
            let input = vec![sine(8000.0, 0.5, 48_000), sine(500.0, 0.5, 48_000)];
            let Output::Tracks(out) = apply(&params, None, vec![input], &context()).unwrap() else {
                panic!("no audio");
            };
            let high = rms(&out[0][0][10_000..40_000]);
            let low = rms(&out[0][1][10_000..40_000]);
            assert!(20.0 * (high / 0.353_553).log10() < -30.0, "{high}");
            assert!((20.0 * (low / 0.353_553).log10()).abs() < 0.5, "{low}");
        }
    }

    #[test]
    fn clicks_and_clips_are_repaired() {
        let mut input = sine(300.0, 0.3, 48_000);
        let clean = input.clone();
        input[20_000] += 0.8;
        input[20_001] -= 0.6;
        let out = run("clickRemoval", &[], vec![input]);
        assert!((out[0][20_000] - clean[20_000]).abs() < 0.05);
        let clipped: Vec<f32> = sine(300.0, 1.5, 4800)
            .iter()
            .map(|s| s.clamp(-1.0, 1.0))
            .collect();
        let fixed = run("declip", &[], vec![clipped]);
        assert!(fixed[0].iter().fold(0.0_f32, |m, s| m.max(s.abs())) > 1.2);
    }
}

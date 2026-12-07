//! Gain, fade, and pan arithmetic, the linear resampler, and the mixdown of
//! a document to interleaved stereo and WAV.

use std::{
    f32::consts::FRAC_PI_2,
    fs::File,
    io::{BufWriter, Write},
    ops::Range,
    path::{Path, PathBuf},
    sync::atomic::{AtomicU64, Ordering},
};

use anyhow::{Context, Result};

use super::{RENDER_CHUNK_FRAMES, Track, effects, engine};

/// The shape of a fade.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum FadeCurve {
    /// The level changes in a straight line.
    Linear,
    /// The level follows a quarter sine, so the power stays even in a crossfade.
    EqualPower,
}

/// Converts decibels to a linear factor.
#[must_use]
pub fn db_to_gain(db: f32) -> f32 {
    10_f32.powf(db / 20.0)
}

/// Multiplies every sample by the gain of `db` decibels.
pub fn apply_gain(samples: &mut [f32], db: f32) {
    let gain = db_to_gain(db);
    for sample in samples {
        *sample *= gain;
    }
}

/// Fades the samples in (from silence) or out (to silence).
pub fn apply_fade(samples: &mut [f32], curve: FadeCurve, fade_in: bool) {
    let count = samples.len();
    if count == 0 {
        return;
    }
    for (index, sample) in samples.iter_mut().enumerate() {
        let step = if fade_in { index } else { count - 1 - index };
        let t = step as f32 / count as f32;
        let gain = match curve {
            FadeCurve::Linear => t,
            FadeCurve::EqualPower => (t * FRAC_PI_2).sin(),
        };
        *sample *= gain;
    }
}

/// Returns the factor that takes a peak to `target_db` dBFS, or `None` for
/// silence.
#[must_use]
pub fn normalize_gain(peak: f32, target_db: f32) -> Option<f32> {
    (peak > 0.0 && peak.is_finite()).then(|| db_to_gain(target_db) / peak)
}

/// Splits left and right into mid (`(L+R)/2`, the centre) and side
/// (`(L-R)/2`, the width). `L = M + S` and `R = M - S` rebuild them.
#[must_use]
pub fn mid_side(left: &[f32], right: &[f32]) -> (Vec<f32>, Vec<f32>) {
    let count = left.len().max(right.len());
    let at = |channel: &[f32], index: usize| channel.get(index).copied().unwrap_or(0.0);
    (0..count)
        .map(|index| {
            let (l, r) = (at(left, index), at(right, index));
            (0.5 * (l + r), 0.5 * (l - r))
        })
        .unzip()
}

/// Returns the left and right factors of a balance control from -1 to 1.
#[must_use]
pub fn balance(pan: f32) -> [f32; 2] {
    let pan = pan.clamp(-1.0, 1.0);
    [(1.0 - pan).min(1.0), (1.0 + pan).min(1.0)]
}

/// Converts one sample to 16-bit PCM.
#[must_use]
pub fn to_pcm16(sample: f32) -> i16 {
    (sample.clamp(-1.0, 1.0) * 32_767.0).round() as i16
}

/// A streaming linear resampler for interleaved stereo.
#[derive(Debug)]
pub struct LinearResampler {
    /// Source frames per output frame.
    step: f64,
    /// Position of the next output frame, counted from the carried frame.
    position: f64,
    /// The last frame of the previous block.
    carry: Option<[f32; 2]>,
}

impl LinearResampler {
    /// Prepares a conversion between two rates.
    #[must_use]
    pub fn new(from_rate: u32, to_rate: u32) -> Self {
        Self {
            step: f64::from(from_rate.max(1)) / f64::from(to_rate.max(1)),
            position: 0.0,
            carry: None,
        }
    }

    /// Converts one block of interleaved stereo frames.
    pub fn process(&mut self, input: &[f32]) -> Vec<f32> {
        let mut frames: Vec<[f32; 2]> = Vec::with_capacity(input.len() / 2 + 1);
        frames.extend(self.carry);
        frames.extend(input.as_chunks::<2>().0.iter().copied());
        let mut output = Vec::new();
        if frames.is_empty() {
            return output;
        }
        while self.position + 1.0 < frames.len() as f64 {
            let index = self.position.floor() as usize;
            let fraction = (self.position - index as f64) as f32;
            let (a, b) = (frames[index], frames[index + 1]);
            output.push(a[0] + (b[0] - a[0]) * fraction);
            output.push(a[1] + (b[1] - a[1]) * fraction);
            self.position += self.step;
        }
        self.position -= (frames.len() - 1) as f64;
        self.carry = frames.last().copied();
        output
    }
}

/// The tracks of a document at one moment, for a mixdown on another thread.
#[derive(Clone, Debug)]
pub struct Mix {
    /// Frames per second.
    pub sample_rate: u32,
    /// Every track with its mix settings.
    pub tracks: Vec<Track>,
    /// The learned noise profile, for noise reduction in chains.
    pub noise: Option<effects::NoiseProfile>,
}

impl Mix {
    /// Returns the length of the longest track.
    #[must_use]
    pub fn frames(&self) -> usize {
        self.tracks.iter().map(Track::frames).max().unwrap_or(0)
    }

    /// Renders the range as interleaved stereo, `chunk` frames at a time,
    /// and hands each block to `sink`. Samples are not clipped.
    ///
    /// Each track runs through its effect chain (on several threads at
    /// once), then its envelope, level, and balance, exactly as playback
    /// does.
    ///
    /// # Errors
    ///
    /// Passes on the first error of `sink`.
    pub fn render(
        &self,
        range: Range<usize>,
        chunk: usize,
        mut sink: impl FnMut(&[f32]) -> Result<()>,
    ) -> Result<()> {
        let chunk = chunk.max(1);
        let mut player = engine::Player::new(self, range.clone());
        player.set_parallel(true);
        let mut block = vec![0.0_f32; chunk * 2];
        while !player.finished() {
            let frames = chunk.min(player.end() - player.position());
            player.fill(&mut block[..frames * 2]);
            sink(&block[..frames * 2])?;
        }
        Ok(())
    }

    /// Writes the range as a 16-bit stereo WAV file.
    ///
    /// # Errors
    ///
    /// Fails when the file cannot be written or is larger than WAV allows.
    pub fn write_wav(&self, path: &Path, range: Range<usize>) -> Result<()> {
        let frames = range.end.saturating_sub(range.start);
        let data_bytes = u32::try_from(frames as u64 * 4)
            .ok()
            .filter(|bytes| *bytes <= u32::MAX - 36)
            .context("The audio is too long for a WAV file")?;
        let file =
            File::create(path).with_context(|| format!("could not create {}", path.display()))?;
        let mut out = BufWriter::with_capacity(1 << 20, file);
        out.write_all(&wav_header(self.sample_rate, data_bytes))?;
        let mut bytes = Vec::with_capacity(RENDER_CHUNK_FRAMES * 4);
        self.render(range, RENDER_CHUNK_FRAMES, |block| {
            bytes.clear();
            for &sample in block {
                bytes.extend_from_slice(&to_pcm16(sample).to_le_bytes());
            }
            out.write_all(&bytes)?;
            Ok(())
        })?;
        out.flush()?;
        Ok(())
    }
}

/// Counts temporary files, so that each name is new.
static TEMPORARY: AtomicU64 = AtomicU64::new(0);

/// Returns a new path in the temporary folder for a file of the editor.
#[must_use]
pub fn temporary_path(extension: &str) -> PathBuf {
    let count = TEMPORARY.fetch_add(1, Ordering::Relaxed);
    std::env::temp_dir().join(format!(
        "record-audio-edit-{}-{count}.{extension}",
        std::process::id()
    ))
}

/// Returns the 44-byte header of a 16-bit stereo PCM WAV file.
#[must_use]
pub fn wav_header(sample_rate: u32, data_bytes: u32) -> [u8; 44] {
    let mut header = [0_u8; 44];
    let mut put = |at: usize, bytes: &[u8]| header[at..at + bytes.len()].copy_from_slice(bytes);
    put(0, b"RIFF");
    put(4, &(36 + data_bytes).to_le_bytes());
    put(8, b"WAVEfmt ");
    put(16, &16_u32.to_le_bytes());
    put(20, &1_u16.to_le_bytes());
    put(22, &2_u16.to_le_bytes());
    put(24, &sample_rate.to_le_bytes());
    put(28, &(sample_rate * 4).to_le_bytes());
    put(32, &4_u16.to_le_bytes());
    put(34, &16_u16.to_le_bytes());
    put(36, b"data");
    put(40, &data_bytes.to_le_bytes());
    header
}

/// Stand-in for systems without Media Foundation.
#[cfg(not(windows))]
pub fn decode_file(path: &Path) -> Result<Decoded> {
    bail!("{} cannot be decoded on this system", path.display())
}

/// Stand-in for systems without Media Foundation.
#[cfg(not(windows))]
pub fn write_mp3(_mix: &Mix, path: &Path, _bitrate: u32) -> Result<u64> {
    bail!("{} cannot be encoded on this system", path.display())
}

#[cfg(test)]
mod tests {
    use super::{
        super::testing::{close, mono, stereo},
        *,
    };
    use crate::audio_edit::{Document, TrackChange};

    #[test]
    fn gain_scales_by_decibels() {
        let mut values = vec![0.5, -0.25, 0.0];
        apply_gain(&mut values, 20.0 * 2_f32.log10());
        assert!(close(values[0], 1.0) && close(values[1], -0.5) && values[2] == 0.0);
        assert!(close(db_to_gain(-6.0), 0.501_187));
    }

    #[test]
    fn fades_start_and_end_silent() {
        for curve in [FadeCurve::Linear, FadeCurve::EqualPower] {
            let mut rising = vec![1.0; 100];
            apply_fade(&mut rising, curve, true);
            assert_eq!(rising[0], 0.0);
            assert!(rising.windows(2).all(|pair| pair[0] <= pair[1]));
            assert!(rising[99] > 0.95);
            let mut falling = vec![1.0; 100];
            apply_fade(&mut falling, curve, false);
            assert_eq!(falling[99], 0.0);
            assert!(close(falling[0], rising[99]));
        }
        let mut linear = vec![1.0; 4];
        apply_fade(&mut linear, FadeCurve::Linear, true);
        assert_eq!(linear, [0.0, 0.25, 0.5, 0.75]);
        let mut power = vec![1.0; 2];
        apply_fade(&mut power, FadeCurve::EqualPower, true);
        assert!(close(power[1], std::f32::consts::FRAC_1_SQRT_2));
    }

    #[test]
    fn mid_side_rebuilds_left_and_right() {
        let (left, right) = (vec![1.0, 0.5, -0.2], vec![1.0, -0.5, 0.4]);
        let (mid, side) = mid_side(&left, &right);
        assert_eq!(mid, [1.0, 0.0, 0.1]);
        assert_eq!(side, [0.0, 0.5, -0.3]);
        for index in 0..3 {
            assert!(close(mid[index] + side[index], left[index]));
            assert!(close(mid[index] - side[index], right[index]));
        }
    }

    #[test]
    fn mixdown_applies_mute_solo_gain_and_pan() {
        let mut document = mono(vec![0.5; 4]);
        let first = document.tracks()[0].id;
        let second = document.duplicate(&[first], 0..4).unwrap()[0];
        document
            .set_track(
                first,
                TrackChange {
                    pan: Some(-1.0),
                    ..TrackChange::default()
                },
            )
            .unwrap();
        let render = |document: &Document| {
            let mut out = Vec::new();
            document
                .mix()
                .render(0..2, 1, |block| {
                    out.extend_from_slice(block);
                    Ok(())
                })
                .unwrap();
            out
        };
        assert_eq!(render(&document), [1.0, 0.5, 1.0, 0.5]);
        document
            .set_track(
                second,
                TrackChange {
                    solo: Some(true),
                    gain_db: Some(-120.0),
                    ..TrackChange::default()
                },
            )
            .unwrap();
        // The gain is clamped to -60 dB.
        assert!(render(&document)[0] < 0.001 && render(&document)[0] > 0.0);
        document
            .set_track(
                second,
                TrackChange {
                    mute: Some(true),
                    ..TrackChange::default()
                },
            )
            .unwrap();
        assert_eq!(render(&document), [0.0; 4]);
    }

    #[test]
    fn resampler_keeps_the_length_and_shape() {
        let mut same = LinearResampler::new(48_000, 48_000);
        let input: Vec<f32> = (0..20).map(|value| value as f32).collect();
        let mut out = same.process(&input[..10]);
        out.extend(same.process(&input[10..]));
        assert_eq!(out[..18], input[..18]);
        let mut half = LinearResampler::new(96_000, 48_000);
        let frames: Vec<f32> = (0..2_000).flat_map(|value| [value as f32, 0.0]).collect();
        let mut output = Vec::new();
        for block in frames.chunks(300) {
            output.extend(half.process(block));
        }
        assert!((output.len() / 2).abs_diff(1_000) <= 1);
        assert!(close(output[2 * 10], 20.0));
    }

    #[test]
    fn wav_header_describes_the_data() {
        let header = wav_header(44_100, 400);
        assert_eq!(&header[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(header[4..8].try_into().unwrap()), 436);
        assert_eq!(
            u32::from_le_bytes(header[24..28].try_into().unwrap()),
            44_100
        );
        assert_eq!(u32::from_le_bytes(header[40..44].try_into().unwrap()), 400);
        assert_eq!(to_pcm16(2.0), 32_767);
        assert_eq!(to_pcm16(-1.0), -32_767);
    }

    #[test]
    fn a_written_wav_holds_the_mixdown() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("mix.wav");
        let document = stereo(vec![0.5; 10], vec![-0.5; 10]);
        document.mix().write_wav(&path, 2..6).unwrap();
        let bytes = std::fs::read(&path).unwrap();
        assert_eq!(bytes.len(), 44 + 16);
        assert_eq!(i16::from_le_bytes([bytes[44], bytes[45]]), 16_384);
        assert_eq!(i16::from_le_bytes([bytes[46], bytes[47]]), -16_384);
    }
}

//! Conversion of the endpoint mix format to stereo PCM16, with stateful
//! linear sample rate conversion.

use std::ptr;

use anyhow::{Result, bail};
use windows::Win32::Media::{
    Audio::{WAVE_FORMAT_PCM, WAVEFORMATEX, WAVEFORMATEXTENSIBLE},
    KernelStreaming::{
        KSDATAFORMAT_SUBTYPE_PCM, SPEAKER_BACK_CENTER, SPEAKER_BACK_LEFT, SPEAKER_BACK_RIGHT,
        SPEAKER_FRONT_CENTER, SPEAKER_FRONT_LEFT, SPEAKER_FRONT_LEFT_OF_CENTER,
        SPEAKER_FRONT_RIGHT, SPEAKER_FRONT_RIGHT_OF_CENTER, SPEAKER_LOW_FREQUENCY,
        SPEAKER_SIDE_LEFT, SPEAKER_SIDE_RIGHT, SPEAKER_TOP_BACK_CENTER, SPEAKER_TOP_BACK_LEFT,
        SPEAKER_TOP_BACK_RIGHT, SPEAKER_TOP_CENTER, SPEAKER_TOP_FRONT_CENTER,
        SPEAKER_TOP_FRONT_LEFT, SPEAKER_TOP_FRONT_RIGHT, WAVE_FORMAT_EXTENSIBLE,
    },
    Multimedia::{KSDATAFORMAT_SUBTYPE_IEEE_FLOAT, WAVE_FORMAT_IEEE_FLOAT},
};

#[derive(Clone, Copy, Debug)]
/// Describes the endpoint sample layout and its stereo mix matrix.
pub(crate) struct SourceFormat {
    /// Contains the number of interleaved source channels.
    pub(crate) channels: usize,
    /// Contains source frames per second.
    pub(crate) sample_rate: u32,
    /// Contains bytes between adjacent source frames.
    pub(crate) block_align: usize,
    /// Contains bits reserved for each source sample.
    container_bits: u16,
    /// Contains meaningful bits in each integer sample.
    valid_bits: u16,
    /// Reports whether samples use IEEE floating-point data.
    float: bool,
    /// Contains each source channel gain for the left output.
    mix_left: [f32; 32],
    /// Contains each source channel gain for the right output.
    mix_right: [f32; 32],
}

impl SourceFormat {
    /// Validates a WASAPI format and creates its stereo mix matrix.
    ///
    /// # Safety
    ///
    /// `pointer` must identify a valid `WAVEFORMATEX`. If its tag is extensible,
    /// it must identify a complete `WAVEFORMATEXTENSIBLE` value.
    pub(crate) unsafe fn from_wave(pointer: *const WAVEFORMATEX) -> Result<Self> {
        let wave = unsafe { pointer.read_unaligned() };
        let mut format = Self {
            channels: usize::from(wave.nChannels),
            sample_rate: wave.nSamplesPerSec,
            block_align: usize::from(wave.nBlockAlign),
            container_bits: wave.wBitsPerSample,
            valid_bits: wave.wBitsPerSample,
            float: false,
            mix_left: [0.0; 32],
            mix_right: [0.0; 32],
        };
        if format.channels == 0
            || format.channels > 32
            || format.sample_rate == 0
            || format.block_align == 0
            || format.container_bits == 0
        {
            bail!("the default playback device returned an invalid audio format");
        }

        let mut channel_mask = 0;
        match u32::from(wave.wFormatTag) {
            WAVE_FORMAT_EXTENSIBLE => {
                if wave.cbSize < 22 {
                    bail!("the playback device returned a truncated extensible audio format");
                }
                let extended = unsafe { pointer.cast::<WAVEFORMATEXTENSIBLE>().read_unaligned() };
                let valid_bits = unsafe { extended.Samples.wValidBitsPerSample };
                let sub_format = unsafe { ptr::addr_of!(extended.SubFormat).read_unaligned() };
                format.valid_bits = if valid_bits == 0 {
                    format.container_bits
                } else {
                    valid_bits
                };
                channel_mask = extended.dwChannelMask;
                if sub_format == KSDATAFORMAT_SUBTYPE_IEEE_FLOAT {
                    format.float = true;
                } else if sub_format != KSDATAFORMAT_SUBTYPE_PCM {
                    bail!("the playback device uses an unsupported audio subtype");
                }
            }
            WAVE_FORMAT_IEEE_FLOAT => format.float = true,
            WAVE_FORMAT_PCM => {}
            tag => bail!("unsupported Windows playback format tag: 0x{tag:04X}"),
        }
        if format.valid_bits == 0 || format.valid_bits > format.container_bits {
            bail!("the playback device returned invalid sample bit depth");
        }
        if format.float && !matches!(format.container_bits, 32 | 64) {
            bail!(
                "unsupported floating-point sample width: {}",
                format.container_bits
            );
        }
        if !format.float && !matches!(format.container_bits, 8 | 16 | 24 | 32) {
            bail!("unsupported PCM sample width: {}", format.container_bits);
        }
        let packed_frame_bytes = format.channels * usize::from(format.container_bits.div_ceil(8));
        if format.block_align < packed_frame_bytes {
            bail!("the playback device returned an invalid frame alignment");
        }

        format.build_mix_matrix(channel_mask);
        Ok(format)
    }

    /// Builds normalized left and right gains from a Windows speaker mask.
    fn build_mix_matrix(&mut self, channel_mask: u32) {
        if self.channels == 1 {
            self.mix_left[0] = 1.0;
            self.mix_right[0] = 1.0;
        } else if channel_mask != 0 {
            let mut remaining = channel_mask;
            for channel in 0..self.channels {
                let speaker = remaining & remaining.wrapping_neg();
                let (left, right) = speaker_coefficients(speaker, channel);
                self.mix_left[channel] = left;
                self.mix_right[channel] = right;
                remaining &= !speaker;
            }
        } else {
            self.mix_left[0] = 1.0;
            self.mix_right[1] = 1.0;
            for channel in 2..self.channels {
                if channel.is_multiple_of(2) {
                    self.mix_left[channel] = 0.5;
                } else {
                    self.mix_right[channel] = 0.5;
                }
            }
        }
        let left_energy = self.mix_left[..self.channels]
            .iter()
            .map(|value| value * value)
            .sum::<f32>()
            .sqrt()
            .max(1.0);
        let right_energy = self.mix_right[..self.channels]
            .iter()
            .map(|value| value * value)
            .sum::<f32>()
            .sqrt()
            .max(1.0);
        for channel in 0..self.channels {
            self.mix_left[channel] /= left_energy;
            self.mix_right[channel] /= right_energy;
        }
    }

    /// Decodes and mixes one source frame, or returns silence for a silent packet.
    fn mix_frame(&self, bytes: Option<&[u8]>, frame: usize, silent: bool) -> (f32, f32) {
        if silent {
            return (0.0, 0.0);
        }
        let Some(bytes) = bytes else {
            return (0.0, 0.0);
        };
        let frame_start = frame * self.block_align;
        let bytes_per_sample = usize::from(self.container_bits / 8);
        let mut left = 0.0;
        let mut right = 0.0;
        for channel in 0..self.channels {
            let start = frame_start + channel * bytes_per_sample;
            let value = self.read_sample(&bytes[start..start + bytes_per_sample]);
            left += value * self.mix_left[channel];
            right += value * self.mix_right[channel];
        }
        (left.clamp(-1.0, 1.0), right.clamp(-1.0, 1.0))
    }

    /// Decodes one integer or floating-point source sample.
    fn read_sample(&self, bytes: &[u8]) -> f32 {
        if self.float {
            return match self.container_bits {
                32 => finite_f32(f32::from_le_bytes(bytes.try_into().unwrap())),
                64 => finite_f64(f64::from_le_bytes(bytes.try_into().unwrap())),
                _ => 0.0,
            };
        }
        match self.container_bits {
            8 => (f32::from(bytes[0]) - 128.0) / 128.0,
            16 => {
                let mut value = i16::from_le_bytes(bytes.try_into().unwrap()) as i32;
                value >>= 16 - self.valid_bits;
                value as f32 / (1_u64 << (self.valid_bits - 1)) as f32
            }
            24 => {
                let mut value =
                    i32::from(bytes[0]) | (i32::from(bytes[1]) << 8) | (i32::from(bytes[2]) << 16);
                if value & 0x0080_0000 != 0 {
                    value |= !0x00FF_FFFF;
                }
                value >>= 24 - self.valid_bits;
                value as f32 / (1_u64 << (self.valid_bits - 1)) as f32
            }
            32 => {
                let mut value = i32::from_le_bytes(bytes.try_into().unwrap());
                value >>= 32 - self.valid_bits;
                value as f64 as f32 / (1_u64 << (self.valid_bits - 1)) as f32
            }
            _ => 0.0,
        }
    }
}

/// Clamps one 32-bit float and converts invalid data to silence.
fn finite_f32(value: f32) -> f32 {
    if value.is_finite() {
        value.clamp(-1.0, 1.0)
    } else {
        0.0
    }
}

/// Clamps one 64-bit float and converts invalid data to silence.
fn finite_f64(value: f64) -> f32 {
    if value.is_finite() {
        value.clamp(-1.0, 1.0) as f32
    } else {
        0.0
    }
}

/// Returns left and right gains for one Windows speaker position.
fn speaker_coefficients(speaker: u32, channel: usize) -> (f32, f32) {
    const SURROUND_GAIN: f32 = std::f32::consts::FRAC_1_SQRT_2;
    match speaker {
        SPEAKER_FRONT_LEFT => (1.0, 0.0),
        SPEAKER_FRONT_RIGHT => (0.0, 1.0),
        SPEAKER_FRONT_CENTER => (SURROUND_GAIN, SURROUND_GAIN),
        SPEAKER_LOW_FREQUENCY => (0.30, 0.30),
        SPEAKER_BACK_LEFT
        | SPEAKER_SIDE_LEFT
        | SPEAKER_FRONT_LEFT_OF_CENTER
        | SPEAKER_TOP_FRONT_LEFT
        | SPEAKER_TOP_BACK_LEFT => (SURROUND_GAIN, 0.0),
        SPEAKER_BACK_RIGHT
        | SPEAKER_SIDE_RIGHT
        | SPEAKER_FRONT_RIGHT_OF_CENTER
        | SPEAKER_TOP_FRONT_RIGHT
        | SPEAKER_TOP_BACK_RIGHT => (0.0, SURROUND_GAIN),
        SPEAKER_BACK_CENTER
        | SPEAKER_TOP_CENTER
        | SPEAKER_TOP_FRONT_CENTER
        | SPEAKER_TOP_BACK_CENTER => (0.50, 0.50),
        0 if channel.is_multiple_of(2) => (0.5, 0.0),
        0 => (0.0, 0.5),
        _ => (0.35, 0.35),
    }
}

/// Converts source packets to stateful stereo PCM16 at the MP3 rate.
pub(crate) struct Converter {
    /// Contains the source decoder and stereo matrix.
    source: SourceFormat,
    /// Contains target frames per second.
    target_rate: u32,
    /// Contains the next fractional position on the source timeline.
    next_position: f64,
    /// Contains source frames processed before the current block.
    total_source_frames: u64,
    /// Contains the last frame from the previous block for interpolation.
    previous: Option<(f32, f32)>,
}

#[derive(Default)]
/// Contains one converted block for the writer and terminal.
pub(crate) struct ConvertedBlock {
    /// Contains interleaved stereo PCM16 for Media Foundation.
    pub(crate) pcm: Vec<i16>,
    /// Contains normalized left samples for visualization.
    pub(crate) left: Vec<f32>,
    /// Contains normalized right samples for visualization.
    pub(crate) right: Vec<f32>,
}

impl Converter {
    /// Creates an empty converter on a continuous source timeline.
    pub(crate) const fn new(source: SourceFormat, target_rate: u32) -> Self {
        Self {
            source,
            target_rate,
            next_position: 0.0,
            total_source_frames: 0,
            previous: None,
        }
    }

    /// Decodes and resamples one source block without resetting interpolation.
    pub(crate) fn process(
        &mut self,
        bytes: Option<&[u8]>,
        frames: usize,
        silent: bool,
    ) -> ConvertedBlock {
        let mut output = ConvertedBlock::default();
        if frames == 0 {
            return output;
        }
        let base = self.total_source_frames;
        let last = (base + frames as u64 - 1) as f64;
        let step = f64::from(self.source.sample_rate) / f64::from(self.target_rate);
        while self.next_position <= last + f64::EPSILON {
            let integer_position = self.next_position.floor() as u64;
            let fraction = (self.next_position - integer_position as f64) as f32;
            let (left_a, right_a, left_b, right_b) = if integer_position < base {
                let Some((left_a, right_a)) = self.previous else {
                    break;
                };
                let (left_b, right_b) = self.source.mix_frame(bytes, 0, silent);
                (left_a, right_a, left_b, right_b)
            } else {
                let local = (integer_position - base) as usize;
                let (left_a, right_a) = self.source.mix_frame(bytes, local, silent);
                if local + 1 < frames {
                    let (left_b, right_b) = self.source.mix_frame(bytes, local + 1, silent);
                    (left_a, right_a, left_b, right_b)
                } else {
                    if fraction > 1.0e-7 {
                        break;
                    }
                    (left_a, right_a, left_a, right_a)
                }
            };
            let left = (left_b - left_a).mul_add(fraction, left_a).clamp(-1.0, 1.0);
            let right = (right_b - right_a)
                .mul_add(fraction, right_a)
                .clamp(-1.0, 1.0);
            output.left.push(left);
            output.right.push(right);
            output.pcm.push(float_to_i16(left));
            output.pcm.push(float_to_i16(right));
            self.next_position += step;
        }
        self.previous = Some(self.source.mix_frame(bytes, frames - 1, silent));
        self.total_source_frames += frames as u64;
        output
    }

    /// Emits the final interpolation positions after capture stops.
    pub(crate) fn flush(&mut self) -> ConvertedBlock {
        let mut output = ConvertedBlock::default();
        let Some((left, right)) = self.previous else {
            return output;
        };
        let step = f64::from(self.source.sample_rate) / f64::from(self.target_rate);
        while self.next_position < self.total_source_frames as f64 && output.left.len() < 16 {
            output.left.push(left);
            output.right.push(right);
            output.pcm.push(float_to_i16(left));
            output.pcm.push(float_to_i16(right));
            self.next_position += step;
        }
        output
    }
}

/// Converts one normalized finite sample to signed PCM16.
fn float_to_i16(value: f32) -> i16 {
    let value = if value.is_finite() {
        value.clamp(-1.0, 1.0)
    } else {
        0.0
    };
    if value <= -1.0 {
        i16::MIN
    } else {
        (value * f32::from(i16::MAX)).round() as i16
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn stereo_format(rate: u32) -> SourceFormat {
        SourceFormat {
            channels: 2,
            sample_rate: rate,
            block_align: 4,
            container_bits: 16,
            valid_bits: 16,
            float: false,
            mix_left: {
                let mut mix = [0.0; 32];
                mix[0] = 1.0;
                mix
            },
            mix_right: {
                let mut mix = [0.0; 32];
                mix[1] = 1.0;
                mix
            },
        }
    }

    fn mono_format(container_bits: u16, valid_bits: u16, float: bool) -> SourceFormat {
        let mut format = SourceFormat {
            channels: 1,
            sample_rate: 48_000,
            block_align: usize::from(container_bits / 8),
            container_bits,
            valid_bits,
            float,
            mix_left: [0.0; 32],
            mix_right: [0.0; 32],
        };
        format.build_mix_matrix(0);
        format
    }

    #[test]
    fn converts_stereo_pcm() {
        let source = stereo_format(48_000);
        let bytes = [0xFF, 0x7F, 0x00, 0x80];
        assert_eq!(
            source.mix_frame(Some(&bytes), 0, false),
            (32767.0 / 32768.0, -1.0)
        );
    }

    #[test]
    fn converts_unsigned_eight_bit_pcm() {
        let source = mono_format(8, 8, false);
        assert_eq!(source.read_sample(&[0]), -1.0);
        assert_eq!(source.read_sample(&[128]), 0.0);
        assert_eq!(source.read_sample(&[255]), 127.0 / 128.0);
    }

    #[test]
    fn converts_signed_twenty_four_bit_pcm() {
        let source = mono_format(24, 24, false);
        assert_eq!(source.read_sample(&[0, 0, 0x80]), -1.0);
        assert_eq!(
            source.read_sample(&[0xFF, 0xFF, 0x7F]),
            8_388_607.0 / 8_388_608.0
        );
    }

    #[test]
    fn honors_valid_bits_in_a_wider_pcm_container() {
        let source = mono_format(32, 24, false);
        assert_eq!(source.read_sample(&[0, 0, 0, 0x80]), -1.0);
        assert!((source.read_sample(&[0, 0xFF, 0xFF, 0x7F]) - 1.0).abs() < 0.000_001);
    }

    #[test]
    fn clamps_float_samples_and_replaces_nonfinite_values() {
        let float32 = mono_format(32, 32, true);
        assert_eq!(float32.read_sample(&2.0_f32.to_le_bytes()), 1.0);
        assert_eq!(float32.read_sample(&f32::NAN.to_le_bytes()), 0.0);
        let float64 = mono_format(64, 64, true);
        assert_eq!(float64.read_sample(&(-2.0_f64).to_le_bytes()), -1.0);
        assert_eq!(float64.read_sample(&f64::INFINITY.to_le_bytes()), 0.0);
    }

    #[test]
    fn mono_audio_is_sent_to_both_channels() {
        let source = mono_format(16, 16, false);
        assert_eq!(
            source.mix_frame(Some(&0x4000_i16.to_le_bytes()), 0, false),
            (0.5, 0.5)
        );
    }

    #[test]
    fn silent_and_missing_packets_produce_stereo_silence() {
        let source = stereo_format(48_000);
        assert_eq!(source.mix_frame(None, 0, true), (0.0, 0.0));
        assert_eq!(source.mix_frame(None, 0, false), (0.0, 0.0));
    }

    #[test]
    fn surround_center_has_equal_stereo_coefficients() {
        let (left, right) = speaker_coefficients(SPEAKER_FRONT_CENTER, 2);
        assert_eq!(left, right);
        assert_eq!(left, std::f32::consts::FRAC_1_SQRT_2);
    }

    #[test]
    fn resamples_without_losing_channel_order() {
        let mut converter = Converter::new(stereo_format(48_000), 48_000);
        let bytes = [0x00, 0x40, 0x00, 0xC0, 0x00, 0x20, 0x00, 0xE0];
        let block = converter.process(Some(&bytes), 2, false);
        assert_eq!(block.left, vec![0.5, 0.25]);
        assert_eq!(block.right, vec![-0.5, -0.25]);
    }

    #[test]
    fn resampling_is_contiguous_across_input_blocks() {
        let mut converter = Converter::new(stereo_format(48_000), 48_000);
        let first = converter.process(Some(&[0, 0x10, 0, 0x20]), 1, false);
        let second = converter.process(Some(&[0, 0x30, 0, 0x40]), 1, false);
        assert_eq!(first.left, vec![0.125]);
        assert_eq!(second.left, vec![0.375]);
        assert_eq!(first.right, vec![0.25]);
        assert_eq!(second.right, vec![0.5]);
    }

    #[test]
    fn upsampling_flushes_the_last_interpolated_frame() {
        let mut converter = Converter::new(stereo_format(24_000), 48_000);
        let block = converter.process(Some(&[0, 0, 0, 0, 0, 0x40, 0, 0x40]), 2, false);
        let flushed = converter.flush();
        assert_eq!(block.left.len() + flushed.left.len(), 4);
        assert_eq!(flushed.left.last(), Some(&0.5));
    }

    #[test]
    fn an_empty_source_block_does_not_advance_the_converter() {
        let mut converter = Converter::new(stereo_format(48_000), 48_000);
        let block = converter.process(None, 0, true);
        assert!(block.pcm.is_empty());
        assert_eq!(converter.total_source_frames, 0);
    }

    #[test]
    fn pcm_conversion_covers_full_scale_and_nonfinite_values() {
        assert_eq!(float_to_i16(-1.0), i16::MIN);
        assert_eq!(float_to_i16(1.0), i16::MAX);
        assert_eq!(float_to_i16(0.0), 0);
        assert_eq!(float_to_i16(f32::NAN), 0);
        assert_eq!(float_to_i16(f32::INFINITY), 0);
    }

    /// Builds the extensible mix format that a mono microphone reports.
    fn mono_microphone_wave(rate: u32) -> WAVEFORMATEXTENSIBLE {
        let mut wave = WAVEFORMATEXTENSIBLE::default();
        wave.Format.wFormatTag = WAVE_FORMAT_EXTENSIBLE as u16;
        wave.Format.nChannels = 1;
        wave.Format.nSamplesPerSec = rate;
        wave.Format.wBitsPerSample = 32;
        wave.Format.nBlockAlign = 4;
        wave.Format.nAvgBytesPerSec = rate * 4;
        wave.Format.cbSize = 22;
        wave.Samples.wValidBitsPerSample = 32;
        wave.dwChannelMask = SPEAKER_FRONT_CENTER;
        wave.SubFormat = KSDATAFORMAT_SUBTYPE_IEEE_FLOAT;
        wave
    }

    #[test]
    fn a_mono_microphone_format_is_up_mixed_to_equal_stereo() {
        let wave = mono_microphone_wave(44_100);
        let source = unsafe { SourceFormat::from_wave((&raw const wave).cast()) }.unwrap();
        assert_eq!(source.channels, 1);
        assert_eq!(source.block_align, 4);
        let samples = [0.5_f32, -0.25, 1.0, 0.0];
        let bytes: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
        let mut converter = Converter::new(source, 44_100);
        let block = converter.process(Some(&bytes), samples.len(), false);
        assert_eq!(block.left, block.right);
        assert_eq!(block.left, vec![0.5, -0.25, 1.0, 0.0]);
        // The PCM for the MP3 writer is interleaved stereo: each frame twice.
        assert_eq!(block.pcm.len(), samples.len() * 2);
        for frame in block.pcm.chunks(2) {
            assert_eq!(frame[0], frame[1]);
        }
    }

    #[test]
    fn a_resampled_mono_microphone_stays_balanced() {
        let wave = mono_microphone_wave(16_000);
        let source = unsafe { SourceFormat::from_wave((&raw const wave).cast()) }.unwrap();
        let bytes: Vec<u8> = (0..160)
            .flat_map(|index| ((index as f32) / 160.0).to_le_bytes())
            .collect();
        let mut converter = Converter::new(source, 48_000);
        let mut block = converter.process(Some(&bytes), 160, false);
        let rest = converter.flush();
        block.left.extend(rest.left);
        block.right.extend(rest.right);
        assert!(block.left.len() >= 470, "{} frames", block.left.len());
        assert_eq!(block.left, block.right);
    }
}

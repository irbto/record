//! Decoding and MP3 encoding of audio documents through Media Foundation.

use std::{
    fs::{self, File},
    io::{BufWriter, Write},
    os::windows::ffi::OsStrExt,
    path::Path,
    ptr,
};

use anyhow::{Context, Result, bail};
use windows::{
    Win32::Media::MediaFoundation::{
        IMFSourceReader, MF_MT_AUDIO_AVG_BYTES_PER_SECOND, MF_MT_AUDIO_BITS_PER_SAMPLE,
        MF_MT_AUDIO_BLOCK_ALIGNMENT, MF_MT_AUDIO_NUM_CHANNELS, MF_MT_AUDIO_SAMPLES_PER_SECOND,
        MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE, MF_SOURCE_READER_ALL_STREAMS,
        MF_SOURCE_READER_FIRST_AUDIO_STREAM, MF_SOURCE_READERF_ENDOFSTREAM, MFAudioFormat_Float,
        MFAudioFormat_PCM, MFCreateAttributes, MFCreateMediaType, MFCreateSourceReaderFromURL,
        MFMediaType_Audio,
    },
    core::PCWSTR,
};

use super::{Decoded, LinearResampler, Mix, RENDER_CHUNK_FRAMES, temporary_path, to_pcm16};
use crate::audio::{
    trim_pcm_clip,
    windows::{ComGuard, MediaFoundationGuard},
};

/// Longest audio that the editor opens, in seconds.
const LONGEST_SECONDS: u64 = 3 * 60 * 60;

/// The sample format that the decoder delivers.
#[derive(Clone, Copy, PartialEq, Eq)]
enum SampleFormat {
    Float,
    Pcm16,
}

/// Decodes the first audio stream of an MP3, WAV, M4A, or any other file
/// that Media Foundation reads into float channels.
///
/// More than two channels keep only the first two.
///
/// # Errors
///
/// Fails when the file has no audio, cannot be decoded, or is longer than
/// three hours.
pub fn decode_file(path: &Path) -> Result<Decoded> {
    let _com = ComGuard::new()?;
    let _media_foundation = MediaFoundationGuard::new()?;
    let (reader, sample_rate, channels, format) = unsafe { open_reader(path)? };
    let kept = channels.min(2);
    let limit = LONGEST_SECONDS * u64::from(sample_rate);
    let mut decoded: Vec<Vec<f32>> = vec![Vec::new(); kept];
    loop {
        let mut flags = 0_u32;
        let mut sample = None;
        unsafe {
            reader.ReadSample(
                MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32,
                0,
                None,
                Some(&mut flags),
                None,
                Some(&mut sample),
            )?;
        }
        if let Some(sample) = sample {
            let buffer = unsafe { sample.ConvertToContiguousBuffer()? };
            let mut data = ptr::null_mut::<u8>();
            let mut length = 0_u32;
            unsafe { buffer.Lock(&mut data, None, Some(&mut length))? };
            let bytes = unsafe { std::slice::from_raw_parts(data, length as usize) };
            match format {
                SampleFormat::Float => {
                    for frame in bytes.chunks_exact(4 * channels) {
                        for (channel, out) in decoded.iter_mut().enumerate() {
                            let at = channel * 4;
                            out.push(f32::from_le_bytes([
                                frame[at],
                                frame[at + 1],
                                frame[at + 2],
                                frame[at + 3],
                            ]));
                        }
                    }
                }
                SampleFormat::Pcm16 => {
                    for frame in bytes.chunks_exact(2 * channels) {
                        for (channel, out) in decoded.iter_mut().enumerate() {
                            let at = channel * 2;
                            out.push(
                                f32::from(i16::from_le_bytes([frame[at], frame[at + 1]]))
                                    / 32_768.0,
                            );
                        }
                    }
                }
            }
            unsafe { buffer.Unlock()? };
            if decoded[0].len() as u64 > limit {
                bail!("{} is longer than three hours", path.display());
            }
        }
        if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
            break;
        }
    }
    if decoded[0].is_empty() {
        bail!("{} holds no audio", path.display());
    }
    // Media Foundation can stop channels at slightly different lengths.
    let frames = decoded.iter().map(Vec::len).min().unwrap_or(0);
    for channel in &mut decoded {
        channel.truncate(frames);
        channel.shrink_to_fit();
    }
    Ok(Decoded {
        sample_rate,
        channels: decoded,
    })
}

/// Opens the first audio stream and asks for float samples, or 16-bit PCM
/// when the decoder cannot give float.
///
/// # Safety
///
/// COM and Media Foundation must be initialized on the current thread.
unsafe fn open_reader(path: &Path) -> Result<(IMFSourceReader, u32, usize, SampleFormat)> {
    let absolute = std::path::absolute(path)
        .with_context(|| format!("could not resolve {}", path.display()))?;
    let wide: Vec<u16> = absolute.as_os_str().encode_wide().chain(Some(0)).collect();
    let mut attributes = None;
    unsafe { MFCreateAttributes(&mut attributes, 1)? };
    let attributes = attributes.context("could not create Media Foundation attributes")?;
    let reader = unsafe { MFCreateSourceReaderFromURL(PCWSTR(wide.as_ptr()), &attributes) }
        .with_context(|| format!("could not open {}", path.display()))?;
    let stream = MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32;
    unsafe {
        reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)?;
        reader.SetStreamSelection(stream, true)?;
    }
    let native = unsafe { reader.GetNativeMediaType(stream, 0) }
        .with_context(|| format!("{} has no audio stream", path.display()))?;
    let sample_rate = unsafe { native.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND) }
        .context("the audio stream has no sample rate")?;
    let channels = unsafe { native.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS) }
        .context("the audio stream has no channel count")?;
    if sample_rate == 0 || channels == 0 || channels > 32 {
        bail!("{} has an unusable audio format", path.display());
    }
    for (format, subtype, bits) in [
        (SampleFormat::Float, MFAudioFormat_Float, 32),
        (SampleFormat::Pcm16, MFAudioFormat_PCM, 16),
    ] {
        let block = channels * bits / 8;
        let output = unsafe { MFCreateMediaType()? };
        let chosen = unsafe {
            output.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
            output.SetGUID(&MF_MT_SUBTYPE, &subtype)?;
            output.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, channels)?;
            output.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, sample_rate)?;
            output.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, bits)?;
            output.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, block)?;
            output.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, block * sample_rate)?;
            reader.SetCurrentMediaType(stream, None, &output)
        };
        if chosen.is_ok() {
            return Ok((reader, sample_rate, channels as usize, format));
        }
    }
    bail!("{} cannot be decoded to PCM", path.display())
}

/// Encodes the whole mixdown as a stereo MP3 at `path`, over an existing
/// file or as a new one. Returns the number of frames written.
///
/// Rates other than 44.1 and 48 kHz are converted to 48 kHz first, because
/// the encoder of Windows takes only those.
///
/// # Errors
///
/// Fails when the encoder or the file system fails.
pub fn write_mp3(mix: &Mix, path: &Path, bitrate: u32) -> Result<u64> {
    let frames = mix.frames();
    if frames == 0 {
        bail!("There is no audio to save");
    }
    let rate = if matches!(mix.sample_rate, 44_100 | 48_000) {
        mix.sample_rate
    } else {
        48_000
    };
    let pcm = temporary_path("pcm");
    let result = (|| -> Result<u64> {
        let mut out = BufWriter::with_capacity(1 << 20, File::create(&pcm)?);
        let mut resampler =
            (rate != mix.sample_rate).then(|| LinearResampler::new(mix.sample_rate, rate));
        let mut written = 0_u64;
        let mut bytes = Vec::with_capacity(RENDER_CHUNK_FRAMES * 4);
        mix.render(0..frames, RENDER_CHUNK_FRAMES, |block| {
            let converted;
            let block = match &mut resampler {
                Some(resampler) => {
                    converted = resampler.process(block);
                    &converted[..]
                }
                None => block,
            };
            bytes.clear();
            for &sample in block {
                bytes.extend_from_slice(&to_pcm16(sample).to_le_bytes());
            }
            out.write_all(&bytes)?;
            written += (block.len() / 2) as u64;
            Ok(())
        })?;
        out.flush()?;
        drop(out);
        if written == 0 {
            bail!("There is no audio to save");
        }
        // The clip encoder replaces a file, so a new file starts empty.
        let created = !path.exists();
        if created {
            File::create(path).with_context(|| format!("could not create {}", path.display()))?;
        }
        let encoded = trim_pcm_clip(&pcm, path, rate, bitrate, 0, written);
        if encoded.is_err() && created {
            let _ = fs::remove_file(path);
        }
        encoded
    })();
    let _ = fs::remove_file(&pcm);
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::audio_edit::Document;

    fn tone(seconds: f32, rate: u32) -> Decoded {
        let frames = (seconds * rate as f32) as usize;
        let wave = |hz: f32| -> Vec<f32> {
            (0..frames)
                .map(|index| 0.5 * (std::f32::consts::TAU * hz * index as f32 / rate as f32).sin())
                .collect()
        };
        Decoded {
            sample_rate: rate,
            channels: vec![wave(440.0), wave(660.0)],
        }
    }

    #[test]
    fn a_wav_and_an_mp3_decode_back() {
        let folder = tempfile::tempdir().unwrap();
        let document = Document::new("Tone", tone(1.0, 44_100)).unwrap();
        let mix = document.mix();

        let wav = folder.path().join("tone.wav");
        mix.write_wav(&wav, 0..mix.frames()).unwrap();
        let decoded = decode_file(&wav).unwrap();
        assert_eq!(decoded.sample_rate, 44_100);
        assert_eq!(decoded.channels.len(), 2);
        assert_eq!(decoded.channels[0].len(), 44_100);
        assert!((decoded.channels[0][100] - mix_sample(&document, 100)).abs() < 1e-3);

        let mp3 = folder.path().join("tone.mp3");
        let frames = write_mp3(&mix, &mp3, 192_000).unwrap();
        assert_eq!(frames, 44_100);
        let decoded = decode_file(&mp3).unwrap();
        assert_eq!(decoded.channels.len(), 2);
        // The encoder adds some priming and padding frames.
        let length = decoded.channels[0].len();
        assert!((44_100..44_100 + 4_096).contains(&length), "{length}");
        let peak = decoded.channels[0]
            .iter()
            .fold(0.0_f32, |peak, sample| peak.max(sample.abs()));
        assert!((0.4..0.6).contains(&peak), "{peak}");

        // Saving over the file replaces it; an odd rate is converted.
        let odd = Document::new("Odd", tone(0.5, 22_050)).unwrap();
        write_mp3(&odd.mix(), &mp3, 192_000).unwrap();
        let decoded = decode_file(&mp3).unwrap();
        assert_eq!(decoded.sample_rate, 48_000);
        assert!(decoded.channels[0].len() >= 24_000);
        let leftovers: Vec<_> = std::fs::read_dir(folder.path())
            .unwrap()
            .map(|entry| entry.unwrap().file_name())
            .collect();
        assert_eq!(leftovers.len(), 2, "{leftovers:?}");
    }

    fn mix_sample(document: &Document, index: usize) -> f32 {
        let signal = &document.tracks()[0].channels[0];
        f32::from(crate::audio_edit::to_pcm16(
            signal.read(index..index + 1)[0],
        )) / 32_768.0
    }
}

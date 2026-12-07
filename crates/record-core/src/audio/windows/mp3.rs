//! MP3 encoding through the Media Foundation sink writer, and trimming a
//! cached PCM clip into a new MP3.

use std::{
    fs::{self, File},
    io::{Read, Seek, SeekFrom},
    mem,
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    ptr,
};

use anyhow::{Context, Result, anyhow, bail};
use windows::{
    Win32::{
        Media::MediaFoundation::{
            IMFAttributes, IMFByteStream, IMFCollection, IMFMediaType, IMFSinkWriter,
            MF_ACCESSMODE_WRITE, MF_FILEFLAGS_NONE, MF_MT_ALL_SAMPLES_INDEPENDENT,
            MF_MT_AUDIO_AVG_BYTES_PER_SECOND, MF_MT_AUDIO_BITS_PER_SAMPLE,
            MF_MT_AUDIO_BLOCK_ALIGNMENT, MF_MT_AUDIO_NUM_CHANNELS, MF_MT_AUDIO_SAMPLES_PER_SECOND,
            MF_MT_FIXED_SIZE_SAMPLES, MF_MT_MAJOR_TYPE, MF_MT_SAMPLE_SIZE, MF_MT_SUBTYPE,
            MF_OPENMODE_DELETE_IF_EXIST, MF_OPENMODE_FAIL_IF_EXIST, MFAudioFormat_MP3,
            MFAudioFormat_PCM, MFCreateFile, MFCreateMediaType, MFCreateMemoryBuffer,
            MFCreateSample, MFCreateSinkWriterFromURL, MFMediaType_Audio,
            MFSampleExtension_Discontinuity, MFT_ENUM_FLAG_ALL,
            MFTranscodeGetAudioOutputAvailableTypes,
        },
        Storage::FileSystem::{REPLACEFILE_WRITE_THROUGH, ReplaceFileW},
    },
    core::{Interface, PCWSTR},
};

use super::device::{ComGuard, MediaFoundationGuard};
use crate::audio::{SavedFile, SavedFileKind};

/// Frames read from a temporary PCM clip in one trim operation.
const FILE_ENCODE_CHUNK_FRAMES: usize = 8_192;

/// Encodes one PCM range and replaces the named clip after finalization.
pub(crate) fn trim_pcm_clip(
    pcm_path: &Path,
    mp3_path: &Path,
    sample_rate: u32,
    bitrate: u32,
    start_frame: u64,
    end_frame: u64,
) -> Result<u64> {
    if start_frame >= end_frame || sample_rate == 0 {
        bail!("the clip trim range is empty");
    }
    let mut source = File::open(pcm_path)
        .with_context(|| format!("could not open clip source {}", pcm_path.display()))?;
    let source_bytes = source.metadata()?.len();
    if !source_bytes.is_multiple_of(4) {
        bail!("the temporary clip source has an invalid byte length");
    }
    let source_frames = source_bytes / 4;
    if end_frame > source_frames {
        bail!("the clip source has {source_frames} frames, but the trim ends at {end_frame}");
    }

    let temporary = trim_temporary_path(mp3_path)?;
    let result = (|| -> Result<u64> {
        let _com = ComGuard::new()?;
        let _mf = MediaFoundationGuard::new()?;
        source.seek(SeekFrom::Start(start_frame.saturating_mul(4)))?;
        let mut writer = unsafe {
            Mp3Writer::open(&temporary, sample_rate, bitrate, false)
                .context("could not open the MP3 encoder for clip trimming")?
        };
        let mut remaining = end_frame - start_frame;
        let mut bytes = vec![0_u8; FILE_ENCODE_CHUNK_FRAMES * 4];
        while remaining > 0 {
            let frames = usize::try_from(remaining)
                .unwrap_or(usize::MAX)
                .min(FILE_ENCODE_CHUNK_FRAMES);
            let byte_count = frames * 4;
            source
                .read_exact(&mut bytes[..byte_count])
                .context("the temporary clip source ended during trimming")?;
            let samples = bytes[..byte_count]
                .as_chunks::<2>()
                .0
                .iter()
                .map(|sample| i16::from_le_bytes([sample[0], sample[1]]))
                .collect::<Vec<_>>();
            writer.write(&samples)?;
            remaining -= frames as u64;
        }
        let saved = writer.close(SavedFileKind::Clip)?;
        replace_file(mp3_path, &saved.path)?;
        Ok(saved.frames)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

/// Selects an unused hidden MP3 path beside the clip.
fn trim_temporary_path(output: &Path) -> Result<PathBuf> {
    let parent = output.parent().unwrap_or_else(|| Path::new("."));
    let stem = output
        .file_stem()
        .and_then(|stem| stem.to_str())
        .unwrap_or("clip");
    for suffix in 1..10_000 {
        let candidate = parent.join(format!(
            ".{stem}.record-trim-{}-{suffix}.mp3",
            std::process::id()
        ));
        if !candidate.exists() {
            return Ok(candidate);
        }
    }
    bail!("could not choose a temporary clip file name")
}

/// Replaces a clip with a fully finalized temporary file in one Windows call.
fn replace_file(destination: &Path, replacement: &Path) -> Result<()> {
    let destination = destination
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    let replacement = replacement
        .as_os_str()
        .encode_wide()
        .chain(Some(0))
        .collect::<Vec<_>>();
    unsafe {
        ReplaceFileW(
            PCWSTR(destination.as_ptr()),
            PCWSTR(replacement.as_ptr()),
            PCWSTR::null(),
            REPLACEFILE_WRITE_THROUGH,
            None,
            None,
        )
    }
    .context("Windows could not replace the clip with its trimmed file")
}

/// Owns one Media Foundation sink writer and its output stream.
pub(super) struct Mp3Writer {
    /// Contains the sink writer until finalization.
    writer: Option<IMFSinkWriter>,
    /// Contains the byte stream until finalization.
    byte_stream: Option<IMFByteStream>,
    /// Contains the path to remove after an incomplete encode.
    output: PathBuf,
    /// Identifies the fixed MP3 stream in the sink.
    stream_index: u32,
    /// Contains the selected output sample rate.
    pub(super) sample_rate: u32,
    /// Contains the selected output bit rate.
    pub(super) bitrate: u32,
    /// Contains frames already submitted to the sink.
    pub(super) frames: u64,
    /// Reports whether Media Foundation finalized the file.
    finalized: bool,
}

impl Mp3Writer {
    /// Selects an MP3 profile and opens the built-in sink.
    ///
    /// # Safety
    ///
    /// COM and Media Foundation must be active on the current thread.
    pub(super) unsafe fn open(
        path: &Path,
        source_rate: u32,
        requested_bitrate: u32,
        replace: bool,
    ) -> Result<Self> {
        let (output_type, sample_rate, bitrate) =
            unsafe { select_mp3_type(source_rate, requested_bitrate) }?;
        let wide_path = path
            .as_os_str()
            .encode_wide()
            .chain(Some(0))
            .collect::<Vec<_>>();
        let open_mode = if replace {
            MF_OPENMODE_DELETE_IF_EXIST
        } else {
            MF_OPENMODE_FAIL_IF_EXIST
        };
        let byte_stream = unsafe {
            MFCreateFile(
                MF_ACCESSMODE_WRITE,
                open_mode,
                MF_FILEFLAGS_NONE,
                PCWSTR(wide_path.as_ptr()),
            )
        }
        .with_context(|| format!("could not create {}", path.display()))?;
        // Let the sink writer create and configure the built-in MP3 sink. The
        // MP3 sink has a fixed stream, so constructing it manually and then
        // calling AddStream fails with MF_E_STREAMSINKS_FIXED.
        let setup = (|| -> Result<(IMFSinkWriter, u32)> {
            let writer = unsafe {
                MFCreateSinkWriterFromURL(
                    PCWSTR(wide_path.as_ptr()),
                    &byte_stream,
                    None::<&IMFAttributes>,
                )
            }?;
            let stream_index = unsafe { writer.AddStream(&output_type) }?;
            let input_type = unsafe { pcm_input_type(sample_rate) }?;
            unsafe {
                writer.SetInputMediaType(stream_index, &input_type, None::<&IMFAttributes>)?;
                writer.BeginWriting()?;
            }
            Ok((writer, stream_index))
        })();
        let (writer, stream_index) = match setup {
            Ok(setup) => setup,
            Err(error) => {
                let _ = unsafe { byte_stream.Close() };
                drop(byte_stream);
                let _ = fs::remove_file(path);
                return Err(error);
            }
        };
        Ok(Self {
            writer: Some(writer),
            byte_stream: Some(byte_stream),
            output: path.to_path_buf(),
            stream_index,
            sample_rate,
            bitrate,
            frames: 0,
            finalized: false,
        })
    }

    /// Submits one timestamped interleaved PCM16 block.
    pub(super) fn write(&mut self, samples: &[i16]) -> Result<()> {
        if samples.is_empty() {
            return Ok(());
        }
        if !samples.len().is_multiple_of(2) {
            bail!("internal encoder error: stereo sample block has an odd length");
        }
        let frames = (samples.len() / 2) as u64;
        let byte_count = u32::try_from(mem::size_of_val(samples))?;
        unsafe {
            let buffer = MFCreateMemoryBuffer(byte_count)?;
            let mut destination = ptr::null_mut();
            buffer.Lock(&raw mut destination, None, None)?;
            ptr::copy_nonoverlapping(
                samples.as_ptr().cast::<u8>(),
                destination,
                byte_count as usize,
            );
            buffer.Unlock()?;
            buffer.SetCurrentLength(byte_count)?;

            let sample = MFCreateSample()?;
            sample.AddBuffer(&buffer)?;
            let start = media_time(self.frames, self.sample_rate);
            let end = media_time(self.frames + frames, self.sample_rate);
            sample.SetSampleTime(start)?;
            sample.SetSampleDuration(end - start)?;
            if self.frames == 0 {
                sample.SetUINT32(&MFSampleExtension_Discontinuity, 1)?;
            }
            self.writer
                .as_ref()
                .ok_or_else(|| anyhow!("MP3 writer was already closed"))?
                .WriteSample(self.stream_index, &sample)?;
        }
        self.frames += frames;
        Ok(())
    }

    /// Finalizes the sink and returns metadata for the closed file.
    pub(super) fn close(mut self, kind: SavedFileKind) -> Result<SavedFile> {
        if !self.finalized {
            unsafe {
                self.writer
                    .as_ref()
                    .ok_or_else(|| anyhow!("MP3 writer was already closed"))?
                    .Finalize()
                    .context("Windows could not finalize the MP3")?;
            }
            self.finalized = true;
        }
        self.writer.take();
        if let Some(stream) = self.byte_stream.take() {
            // Finalize can close the sink-owned stream before this explicit close.
            let _ = unsafe { stream.Close() };
        }
        Ok(SavedFile {
            path: self.output.clone(),
            kind,
            sample_rate: self.sample_rate,
            bitrate: self.bitrate,
            frames: self.frames,
            edit_source: None,
        })
    }
}

impl Drop for Mp3Writer {
    fn drop(&mut self) {
        self.writer.take();
        if let Some(stream) = self.byte_stream.take() {
            let _ = unsafe { stream.Close() };
        }
        if !self.finalized {
            let _ = fs::remove_file(&self.output);
        }
    }
}

/// Converts frames to Media Foundation 100-nanosecond time units.
pub(super) const fn media_time(frames: u64, sample_rate: u32) -> i64 {
    ((frames * 10_000_000) / sample_rate as u64) as i64
}

/// Selects the closest native stereo MP3 profile at or below the request.
///
/// # Safety
///
/// Media Foundation must be active on the current thread.
pub(super) unsafe fn select_mp3_type(
    source_rate: u32,
    requested_bitrate: u32,
) -> Result<(IMFMediaType, u32, u32)> {
    let desired_rate = if source_rate.abs_diff(44_100) < source_rate.abs_diff(48_000) {
        44_100
    } else {
        48_000
    };
    let collection: IMFCollection = unsafe {
        MFTranscodeGetAudioOutputAvailableTypes(
            &MFAudioFormat_MP3,
            MFT_ENUM_FLAG_ALL.0 as u32,
            None::<&IMFAttributes>,
        )
    }
    .context("Windows has no available MP3 encoder")?;
    let count = unsafe { collection.GetElementCount() }?;
    let mut best: Option<(i64, IMFMediaType, u32, u32)> = None;

    for index in 0..count {
        let unknown = unsafe { collection.GetElement(index) }?;
        let Ok(media_type) = unknown.cast::<IMFMediaType>() else {
            continue;
        };
        let Ok(channels) = (unsafe { media_type.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS) }) else {
            continue;
        };
        let Ok(rate) = (unsafe { media_type.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND) }) else {
            continue;
        };
        let Ok(bytes_per_second) =
            (unsafe { media_type.GetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND) })
        else {
            continue;
        };
        let bitrate = bytes_per_second.saturating_mul(8);
        if channels != 2 || !(32_000..=48_000).contains(&rate) || bitrate > requested_bitrate {
            continue;
        }
        let mut score = i64::from(bitrate) * 100_000;
        if rate == desired_rate {
            score += 10_000;
        } else if rate == 48_000 {
            score += 5_000;
        }
        score -= i64::from(rate.abs_diff(desired_rate));
        if best
            .as_ref()
            .is_none_or(|(best_score, ..)| score > *best_score)
        {
            best = Some((score, media_type, rate, bitrate));
        }
    }

    best.map(|(_, media_type, rate, bitrate)| (media_type, rate, bitrate))
        .ok_or_else(|| {
            anyhow!("Windows has no stereo MP3 profile at or below {requested_bitrate} bps")
        })
}

/// Creates the stereo PCM16 input type for the sink writer.
///
/// # Safety
///
/// Media Foundation must be active on the current thread.
unsafe fn pcm_input_type(sample_rate: u32) -> Result<IMFMediaType> {
    let media_type = unsafe { MFCreateMediaType() }?;
    unsafe {
        media_type.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
        media_type.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
        media_type.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, 2)?;
        media_type.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, sample_rate)?;
        media_type.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
        media_type.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, 4)?;
        media_type.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, sample_rate * 4)?;
        media_type.SetUINT32(&MF_MT_ALL_SAMPLES_INDEPENDENT, 1)?;
        media_type.SetUINT32(&MF_MT_FIXED_SIZE_SAMPLES, 1)?;
        media_type.SetUINT32(&MF_MT_SAMPLE_SIZE, 4)?;
    }
    Ok(media_type)
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn media_times_are_contiguous() {
        assert_eq!(media_time(48_000, 48_000), 10_000_000);
        assert_eq!(media_time(96_000, 48_000), 20_000_000);
        assert_eq!(media_time(44_100, 44_100), 10_000_000);
    }

    #[test]
    fn trim_temporary_names_do_not_replace_an_existing_candidate() {
        let directory = tempdir().unwrap();
        let output = directory.path().join("clip.mp3");
        let first = trim_temporary_path(&output).unwrap();
        fs::write(&first, []).unwrap();
        let second = trim_temporary_path(&output).unwrap();
        assert_ne!(first, second);
        assert_eq!(second.parent(), Some(directory.path()));
    }
}

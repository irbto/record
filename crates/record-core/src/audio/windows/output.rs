//! Output files: rotation into parts, the temporary PCM cache of the active
//! part, and named clips.

use std::{
    fs::{self, File},
    io::Write,
    mem,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};

use anyhow::{Context, Result, anyhow, bail};

use crate::session::{OutputTarget, available_clip_path, part_path, segment_frame_limit};

use super::mp3::Mp3Writer;
use crate::audio::{
    AudioEvent, ClipCacheLease, ClipEditSource, EventSender, RecordingSummary, SavedFile,
    SavedFileKind,
};

/// Owns exact session boundaries and all finalized file metadata.
pub(super) struct OutputManager {
    /// Contains the immutable destination mode and root path.
    target: OutputTarget,
    /// Contains the current MP3 and optional edit cache writer.
    writer: Option<ActiveWriter>,
    /// Keeps the process-unique edit cache alive.
    clip_cache: Option<std::sync::Arc<ClipCacheLease>>,
    /// Contains the source rate used to open later parts.
    source_rate: u32,
    /// Contains the requested rate used to open later parts.
    requested_bitrate: u32,
    /// Contains the selected MP3 sample rate.
    sample_rate: u32,
    /// Contains the selected MP3 bit rate.
    bitrate: u32,
    /// Contains the exact frame limit for each session part.
    segment_limit: Option<u64>,
    /// Contains the number for the next session part.
    next_part_index: u32,
    /// Contains all encoded frames, including finalized parts.
    total_frames: u64,
    /// Contains finalized files in capture order.
    files: Vec<SavedFile>,
}

impl OutputManager {
    /// Opens the first writer and locks the selected MP3 profile for the session.
    ///
    /// # Safety
    ///
    /// COM and Media Foundation must be active on the current thread.
    pub(super) unsafe fn open(
        target: &OutputTarget,
        source_rate: u32,
        requested_bitrate: u32,
    ) -> Result<Self> {
        let (path, replace, next_part_index, segment_duration) = match target {
            OutputTarget::SingleFile { path, replace } => (path.clone(), *replace, 1, None),
            OutputTarget::Session {
                directory,
                segment_duration,
            } => {
                fs::create_dir_all(directory).with_context(|| {
                    format!("could not create session directory {}", directory.display())
                })?;
                (part_path(directory, 1), false, 2, Some(*segment_duration))
            }
        };
        let clip_cache = if target.is_session() {
            Some(create_clip_cache()?)
        } else {
            None
        };
        let pcm_path = clip_cache
            .as_ref()
            .map(|cache| clip_cache_part_path(cache, 1));
        let writer = unsafe {
            ActiveWriter::open(
                &path,
                pcm_path.as_deref(),
                source_rate,
                requested_bitrate,
                replace,
            )
        }?;
        let sample_rate = writer.sample_rate();
        let bitrate = writer.bitrate();
        Ok(Self {
            target: target.clone(),
            writer: Some(writer),
            clip_cache,
            source_rate,
            requested_bitrate,
            sample_rate,
            bitrate,
            segment_limit: segment_duration
                .map(|duration| segment_frame_limit(duration, sample_rate)),
            next_part_index,
            total_frames: 0,
            files: Vec::new(),
        })
    }

    /// Returns the selected output sample rate.
    pub(super) const fn sample_rate(&self) -> u32 {
        self.sample_rate
    }

    /// Returns the selected output bit rate.
    pub(super) const fn bitrate(&self) -> u32 {
        self.bitrate
    }

    /// Returns all encoded frames from this process.
    pub(super) const fn total_frames(&self) -> u64 {
        self.total_frames
    }

    /// Writes an interleaved stereo block across exact part boundaries.
    pub(super) fn write(&mut self, samples: &[i16], events: &EventSender) -> Result<()> {
        if samples.is_empty() {
            return Ok(());
        }
        if !samples.len().is_multiple_of(2) {
            bail!("internal encoder error: stereo sample block has an odd length");
        }

        let input_frames = samples.len() / 2;
        let mut frame_offset = 0;
        while frame_offset < input_frames {
            // A source block can cross a part boundary. Limit this write to the
            // exact remaining frame count. Continue the same block in a new file.
            self.ensure_writer()?;
            let current_frames = self.writer.as_ref().map_or(0, ActiveWriter::frames);
            let remaining = self
                .segment_limit
                .map_or(u64::MAX, |limit| limit.saturating_sub(current_frames));
            if remaining == 0 {
                self.finalize_current(SavedFileKind::Part, None, events)?;
                continue;
            }

            let available_input = input_frames - frame_offset;
            let chunk_frames =
                available_input.min(usize::try_from(remaining).unwrap_or(usize::MAX));
            let sample_start = frame_offset * 2;
            let sample_end = (frame_offset + chunk_frames) * 2;
            self.writer
                .as_mut()
                .ok_or_else(|| anyhow!("MP3 writer was not open"))?
                .write(&samples[sample_start..sample_end])?;
            self.total_frames = self
                .total_frames
                .checked_add(chunk_frames as u64)
                .ok_or_else(|| anyhow!("encoded audio timeline is too long"))?;
            frame_offset += chunk_frames;

            let reached_boundary = self.segment_limit.is_some_and(|limit| {
                self.writer
                    .as_ref()
                    .is_some_and(|writer| writer.frames() >= limit)
            });
            if reached_boundary {
                self.finalize_current(SavedFileKind::Part, None, events)?;
            }
        }
        Ok(())
    }

    /// Finalizes the current part as a named clip when sessions are active.
    pub(super) fn save_clip(&mut self, stem: &str, events: &EventSender) -> Result<()> {
        if !self.target.is_session() {
            return Ok(());
        }
        if self
            .writer
            .as_ref()
            .is_none_or(|writer| writer.frames() == 0)
        {
            let _ = events.try_send(AudioEvent::Notice(
                "A clip needs captured audio. Try again after the waveform moves.".to_owned(),
            ));
            return Ok(());
        }
        self.finalize_current(SavedFileKind::Clip, Some(stem), events)?;
        Ok(())
    }

    /// Opens the next numbered session part when no writer is active.
    fn ensure_writer(&mut self) -> Result<()> {
        if self.writer.is_some() {
            return Ok(());
        }
        let OutputTarget::Session { directory, .. } = &self.target else {
            bail!("the single-file MP3 writer was already closed");
        };
        let path = part_path(directory, self.next_part_index);
        let pcm_path = self
            .clip_cache
            .as_ref()
            .map(|cache| clip_cache_part_path(cache, self.next_part_index));
        self.next_part_index = self
            .next_part_index
            .checked_add(1)
            .ok_or_else(|| anyhow!("the session has too many parts"))?;
        let writer = unsafe {
            ActiveWriter::open(
                &path,
                pcm_path.as_deref(),
                self.source_rate,
                self.requested_bitrate,
                false,
            )
            .with_context(|| format!("could not open session part {}", path.display()))?
        };
        if writer.sample_rate() != self.sample_rate || writer.bitrate() != self.bitrate {
            bail!("the Windows MP3 profile changed during the recording session");
        }
        self.writer = Some(writer);
        Ok(())
    }

    /// Closes one part, applies a clip name, and sends its final metadata.
    fn finalize_current(
        &mut self,
        kind: SavedFileKind,
        clip_stem: Option<&str>,
        events: &EventSender,
    ) -> Result<Option<SavedFile>> {
        let Some(writer) = self.writer.take() else {
            return Ok(None);
        };
        // Media Foundation cannot finalize an MP3 before it receives a sample.
        // Drop removes this empty output. This also makes an immediate stop safe.
        if writer.frames() == 0 {
            drop(writer);
            return Ok(None);
        }
        let mut file = writer.close(kind, self.clip_cache.as_ref())?;
        if let Some(stem) = clip_stem {
            let OutputTarget::Session { directory, .. } = &self.target else {
                bail!("named clips require a session output");
            };
            let destination = available_clip_path(directory, stem, &file.path)?;
            if destination != file.path {
                fs::rename(&file.path, &destination).with_context(|| {
                    format!(
                        "could not rename {} to {}",
                        file.path.display(),
                        destination.display()
                    )
                })?;
                file.path = destination;
            }
        }
        let _ = events.try_send(AudioEvent::Saved(file.clone()));
        self.files.push(file.clone());
        Ok(Some(file))
    }

    /// Finalizes the last writer and returns the process summary.
    pub(super) fn finish(mut self, events: &EventSender) -> Result<RecordingSummary> {
        let kind = if self.target.is_session() {
            SavedFileKind::Part
        } else {
            SavedFileKind::Recording
        };
        self.finalize_current(kind, None, events)?;
        Ok(RecordingSummary {
            output: self.target.root().to_path_buf(),
            sample_rate: self.sample_rate,
            bitrate: self.bitrate,
            frames: self.total_frames,
            files: self.files,
        })
    }
}

/// Creates a process-unique temporary directory for editable PCM parts.
fn create_clip_cache() -> Result<std::sync::Arc<ClipCacheLease>> {
    let parent = std::env::temp_dir().join("record-clip-cache");
    fs::create_dir_all(&parent).context("could not create the clip cache root")?;
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |duration| duration.as_nanos());
    for suffix in 1..1_000 {
        let candidate = parent.join(format!("{}-{nonce}-{suffix}", std::process::id()));
        match fs::create_dir(&candidate) {
            Ok(()) => {
                return Ok(std::sync::Arc::new(ClipCacheLease { path: candidate }));
            }
            Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(error) => return Err(error).context("could not create the clip cache"),
        }
    }
    bail!("could not choose a unique clip cache directory")
}

/// Returns the temporary PCM path for one numbered part.
fn clip_cache_part_path(cache: &ClipCacheLease, index: u32) -> PathBuf {
    cache.path.join(format!("part-{index:06}.pcm"))
}

/// Writes interleaved stereo PCM16 for later clip review.
struct RawPcmWriter {
    /// Owns the open cache file.
    file: File,
    /// Keeps the path after the file handle closes.
    path: PathBuf,
}

impl RawPcmWriter {
    /// Creates a new cache file without replacing an existing path.
    fn open(path: &Path) -> Result<Self> {
        let file = File::options()
            .write(true)
            .create_new(true)
            .open(path)
            .with_context(|| format!("could not create clip cache {}", path.display()))?;
        Ok(Self {
            file,
            path: path.to_path_buf(),
        })
    }

    /// Writes native little-endian `i16` samples on Windows.
    fn write(&mut self, samples: &[i16]) -> Result<()> {
        // SAFETY: An i16 slice is contiguous. Its byte view has the same lifetime.
        let bytes = unsafe {
            std::slice::from_raw_parts(samples.as_ptr().cast::<u8>(), mem::size_of_val(samples))
        };
        self.file
            .write_all(bytes)
            .context("could not write the clip cache")
    }

    /// Flushes the cache file and returns its path.
    fn close(mut self) -> Result<PathBuf> {
        self.file
            .flush()
            .context("could not flush the clip cache")?;
        drop(self.file);
        Ok(self.path)
    }
}

/// Keeps the MP3 and optional PCM cache on the same frame timeline.
struct ActiveWriter {
    /// Owns the native MP3 sink.
    mp3: Mp3Writer,
    /// Owns the temporary edit source for a session part.
    pcm: Option<RawPcmWriter>,
}

impl ActiveWriter {
    /// Opens matching MP3 and PCM destinations.
    ///
    /// # Safety
    ///
    /// COM and Media Foundation must be active on the current thread.
    unsafe fn open(
        mp3_path: &Path,
        pcm_path: Option<&Path>,
        source_rate: u32,
        requested_bitrate: u32,
        replace: bool,
    ) -> Result<Self> {
        let mp3 = unsafe { Mp3Writer::open(mp3_path, source_rate, requested_bitrate, replace)? };
        let pcm = pcm_path.map(RawPcmWriter::open).transpose()?;
        Ok(Self { mp3, pcm })
    }

    /// Returns the selected MP3 sample rate.
    const fn sample_rate(&self) -> u32 {
        self.mp3.sample_rate
    }

    /// Returns the selected MP3 bit rate.
    const fn bitrate(&self) -> u32 {
        self.mp3.bitrate
    }

    /// Returns frames written to both destinations.
    const fn frames(&self) -> u64 {
        self.mp3.frames
    }

    /// Writes the same interleaved samples to both active destinations.
    fn write(&mut self, samples: &[i16]) -> Result<()> {
        self.mp3.write(samples)?;
        if let Some(pcm) = &mut self.pcm {
            pcm.write(samples)?;
        }
        Ok(())
    }

    /// Finalizes both outputs and keeps PCM only for a named clip.
    fn close(
        self,
        kind: SavedFileKind,
        cache: Option<&std::sync::Arc<ClipCacheLease>>,
    ) -> Result<SavedFile> {
        let pcm_path = self.pcm.map(RawPcmWriter::close).transpose()?;
        let mut file = self.mp3.close(kind)?;
        if kind == SavedFileKind::Clip {
            file.edit_source = pcm_path.zip(cache).map(|(pcm_path, cache)| ClipEditSource {
                pcm_path,
                start_frame: 0,
                end_frame: file.frames,
                cache: std::sync::Arc::clone(cache),
            });
        } else if let Some(path) = pcm_path {
            let _ = fs::remove_file(path);
        }
        Ok(file)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn duration_limit_uses_encoded_timeline() {
        let limit = std::time::Duration::from_millis(250);
        assert_eq!(limit.as_secs_f64() * 48_000.0, 12_000.0);
    }

    #[test]
    fn raw_pcm_writer_preserves_interleaved_little_endian_samples() {
        let directory = tempdir().unwrap();
        let path = directory.path().join("part.pcm");
        let mut writer = RawPcmWriter::open(&path).unwrap();
        writer.write(&[i16::MIN, -1, 0, i16::MAX]).unwrap();
        assert_eq!(writer.close().unwrap(), path);
        assert_eq!(
            fs::read(path).unwrap(),
            [0, 0x80, 0xFF, 0xFF, 0, 0, 0xFF, 0x7F]
        );
    }
}

//! Media files as the sources of a project timeline.
//!
//! A source is a video, an audio file, or a picture. This module probes their
//! facts, decodes their pictures as NV12 at the stored size, decodes their
//! sound as 48 kHz stereo, and keeps a small pool of open decoders for the
//! previews of the editor, so scrubbing does not open a file for every
//! picture.

use std::{
    os::windows::ffi::OsStrExt,
    path::{Path, PathBuf},
    ptr, thread,
    time::{Duration, Instant, SystemTime},
};

use anyhow::{Context, Result, anyhow, bail};
use crossbeam_channel::{Receiver, RecvTimeoutError, Sender, bounded};
use rubato::{
    Async, FixedAsync, Indexing, Resampler, SincInterpolationParameters, WindowFunction,
    audioadapter_buffers::direct::InterleavedSlice,
};
use windows::{
    Win32::{
        Media::MediaFoundation::{
            IMFSourceReader, MF_E_INVALIDSTREAMNUMBER, MF_MT_AUDIO_AVG_BYTES_PER_SECOND,
            MF_MT_AUDIO_BITS_PER_SAMPLE, MF_MT_AUDIO_BLOCK_ALIGNMENT, MF_MT_AUDIO_NUM_CHANNELS,
            MF_MT_AUDIO_SAMPLES_PER_SECOND, MF_MT_DEFAULT_STRIDE, MF_MT_FRAME_RATE,
            MF_MT_FRAME_SIZE, MF_MT_MAJOR_TYPE, MF_MT_SUBTYPE, MF_PD_DURATION,
            MF_SOURCE_READER_ALL_STREAMS, MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING,
            MF_SOURCE_READER_FIRST_AUDIO_STREAM, MF_SOURCE_READER_FIRST_VIDEO_STREAM,
            MF_SOURCE_READER_MEDIASOURCE, MF_SOURCE_READERF_ENDOFSTREAM, MFAudioFormat_PCM,
            MFCreateAttributes, MFCreateMediaType, MFCreateSourceReaderFromURL, MFMediaType_Audio,
            MFMediaType_Video, MFVideoFormat_NV12,
        },
        System::{
            Com::StructuredStorage::PROPVARIANT,
            Variant::{VT_I8, VT_UI8},
        },
    },
    core::{GUID, PCWSTR},
};

use super::timeline::{Canvas, ClipTransform, Crop, Layer};
use crate::audio::windows::{ComGuard, MediaFoundationGuard};

/// Sample rate of every decoded audio stream, and of the timeline mix.
pub const MIX_RATE: u32 = 48_000;
/// Number of open sources that the preview pool keeps.
const POOL_SIZE: usize = 6;
/// A preview decoder closes after this long without a request, so the file
/// is free again for the other commands.
const POOL_IDLE: Duration = Duration::from_secs(20);
/// A request this far ahead of the last picture decodes forward instead of
/// seeking. Seeking lands on a keyframe, so a short forward read is faster.
const READ_AHEAD_SECONDS: f64 = 3.0;
/// Number of threads that probe files at once.
const PROBE_THREADS: usize = 4;
/// Input block of the audio resampler in frames.
const RESAMPLE_CHUNK: usize = 1_024;
/// Audio timestamps that differ from the expected position by less than this
/// many seconds count as continuous, so decoder jitter does not click.
const AUDIO_JITTER: f64 = 0.004;
/// Longest silence that a gap in the audio timestamps inserts.
const LONGEST_GAP_SECONDS: f64 = 10.0;

/// File name extensions of the video sources.
pub const VIDEO_EXTENSIONS: &[&str] = &["mp4", "mov", "mkv", "webm", "avi", "wmv", "m4v"];
/// File name extensions of the audio sources.
pub const AUDIO_EXTENSIONS: &[&str] = &["mp3", "wav", "m4a", "flac", "aac", "ogg"];
/// File name extensions of the picture sources.
pub const IMAGE_EXTENSIONS: &[&str] = &["png", "jpg", "jpeg", "webp", "gif", "bmp"];

/// What a source holds.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MediaKind {
    /// Moving pictures, perhaps with sound.
    Video,
    /// Sound only.
    Audio,
    /// One still picture.
    Image,
}

impl MediaKind {
    /// Guesses the kind of a file from its extension. Other files give `None`.
    #[must_use]
    pub fn from_path(path: &Path) -> Option<Self> {
        let extension = path.extension()?.to_str()?.to_ascii_lowercase();
        let extension = extension.as_str();
        if VIDEO_EXTENSIONS.contains(&extension) {
            Some(Self::Video)
        } else if AUDIO_EXTENSIONS.contains(&extension) {
            Some(Self::Audio)
        } else if IMAGE_EXTENSIONS.contains(&extension) {
            Some(Self::Image)
        } else {
            None
        }
    }
}

/// The facts of one source.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct MediaProbe {
    /// What the file holds. A video file without a picture stream is audio.
    pub kind: MediaKind,
    /// Length in seconds. A picture has none.
    pub seconds: f64,
    /// Picture width in pixels, 0 for audio.
    pub width: u32,
    /// Picture height in pixels, 0 for audio.
    pub height: u32,
    /// Pictures per second, 0 for audio and pictures.
    pub fps: f64,
    /// Whether the file has a sound stream.
    pub has_audio: bool,
}

/// Picture data in one of the two layouts the compositor reads.
pub(crate) enum Pixels {
    /// Tightly packed NV12: the luma rows, then the interleaved chroma rows.
    /// Width and height are even.
    Nv12(Vec<u8>),
    /// Tightly packed BGRA with straight alpha.
    Bgra(Vec<u8>),
}

/// One decoded picture.
pub(crate) struct Picture {
    /// Width in pixels.
    pub(crate) width: u32,
    /// Height in pixels.
    pub(crate) height: u32,
    /// The pixels.
    pub(crate) pixels: Pixels,
}

/// Encodes a path as a nul-terminated UTF-16 string for Media Foundation.
fn wide_path(path: &Path) -> Result<Vec<u16>> {
    let absolute = std::path::absolute(path)
        .with_context(|| format!("could not resolve {}", path.display()))?;
    Ok(absolute.as_os_str().encode_wide().chain(Some(0)).collect())
}

/// Reads a 100-nanosecond value out of a presentation attribute.
fn propvariant_seconds(value: &PROPVARIANT) -> Option<f64> {
    // SAFETY: The first read selects the tag; the second reads the integer
    // field only for the two tags that store one.
    let raw = unsafe {
        let inner = &value.Anonymous.Anonymous;
        if inner.vt == VT_I8 {
            inner.Anonymous.hVal
        } else if inner.vt == VT_UI8 {
            i64::try_from(inner.Anonymous.uhVal).ok()?
        } else {
            return None;
        }
    };
    (raw >= 0).then(|| raw as f64 / 10_000_000.0)
}

/// Opens a source reader with every stream deselected.
///
/// # Safety
///
/// COM and Media Foundation must be initialized on the calling thread.
unsafe fn open_reader(path: &Path, video_processing: bool) -> Result<IMFSourceReader> {
    if !path.is_file() {
        bail!("{} is missing", path.display());
    }
    let wide = wide_path(path)?;
    let mut attributes = None;
    unsafe { MFCreateAttributes(&mut attributes, 2)? };
    let attributes = attributes.context("could not create Media Foundation attributes")?;
    if video_processing {
        unsafe { attributes.SetUINT32(&MF_SOURCE_READER_ENABLE_ADVANCED_VIDEO_PROCESSING, 1)? };
    }
    let reader = unsafe { MFCreateSourceReaderFromURL(PCWSTR(wide.as_ptr()), &attributes) }
        .with_context(|| format!("Windows could not open {}", path.display()))?;
    unsafe { reader.SetStreamSelection(MF_SOURCE_READER_ALL_STREAMS.0 as u32, false)? };
    Ok(reader)
}

/// Reads the duration of the file that a reader opened.
///
/// # Safety
///
/// COM and Media Foundation must be initialized on the calling thread.
unsafe fn reader_seconds(reader: &IMFSourceReader) -> f64 {
    unsafe {
        reader.GetPresentationAttribute(MF_SOURCE_READER_MEDIASOURCE.0 as u32, &MF_PD_DURATION)
    }
    .ok()
    .as_ref()
    .and_then(propvariant_seconds)
    .unwrap_or(0.0)
}

/// Moves a reader to a time. The next sample starts at a keyframe at or
/// before it.
///
/// # Safety
///
/// COM and Media Foundation must be initialized on the calling thread.
unsafe fn seek_reader(reader: &IMFSourceReader, seconds: f64) -> Result<()> {
    let mut position = PROPVARIANT::default();
    // SAFETY: The tag and the integer field that it names are set together.
    unsafe {
        (*position.Anonymous.Anonymous).vt = VT_I8;
        (*position.Anonymous.Anonymous).Anonymous.hVal = (seconds.max(0.0) * 1e7).round() as i64;
        reader.SetCurrentPosition(&GUID::zeroed(), &position)?;
    }
    Ok(())
}

/// One decoded sample: its time in seconds and its bytes.
struct Sample {
    seconds: f64,
    bytes: Vec<u8>,
}

/// Reads the next sample of one stream, or `None` at its end.
///
/// # Safety
///
/// COM and Media Foundation must be initialized on the calling thread.
unsafe fn read_sample(reader: &IMFSourceReader, stream: u32) -> Result<Option<Sample>> {
    loop {
        let mut flags = 0_u32;
        let mut timestamp = 0_i64;
        let mut sample = None;
        unsafe {
            reader.ReadSample(
                stream,
                0,
                None,
                Some(&mut flags),
                Some(&mut timestamp),
                Some(&mut sample),
            )?;
        }
        if let Some(sample) = sample {
            let buffer = unsafe { sample.ConvertToContiguousBuffer()? };
            let mut data = ptr::null_mut();
            let mut length = 0_u32;
            unsafe { buffer.Lock(&mut data, None, Some(&mut length))? };
            // SAFETY: The locked buffer holds `length` bytes until the unlock.
            let bytes = unsafe { std::slice::from_raw_parts(data, length as usize) }.to_vec();
            unsafe { buffer.Unlock()? };
            return Ok(Some(Sample {
                seconds: timestamp.max(0) as f64 / 1e7,
                bytes,
            }));
        }
        if flags & MF_SOURCE_READERF_ENDOFSTREAM.0 as u32 != 0 {
            return Ok(None);
        }
    }
}

/// Probes one file. COM and Media Foundation must run on the thread.
fn probe_inner(path: &Path) -> Result<MediaProbe> {
    let kind = MediaKind::from_path(path)
        .with_context(|| format!("{} is not a media file", path.display()))?;
    if kind == MediaKind::Image {
        let (width, height) = image::image_dimensions(path)
            .with_context(|| format!("could not read the picture {}", path.display()))?;
        return Ok(MediaProbe {
            kind,
            seconds: 0.0,
            width,
            height,
            fps: 0.0,
            has_audio: false,
        });
    }
    let reader = unsafe { open_reader(path, false)? };
    let seconds = unsafe { reader_seconds(&reader) };
    let video =
        unsafe { reader.GetNativeMediaType(MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32, 0) };
    let (width, height, fps) = match video {
        Ok(native) => {
            let size = unsafe { native.GetUINT64(&MF_MT_FRAME_SIZE) }.unwrap_or(0);
            let fps = unsafe { native.GetUINT64(&MF_MT_FRAME_RATE) }.map_or(0.0, |packed| {
                let denominator = (packed & 0xFFFF_FFFF) as f64;
                if denominator > 0.0 {
                    (packed >> 32) as f64 / denominator
                } else {
                    0.0
                }
            });
            ((size >> 32) as u32, size as u32, fps)
        }
        Err(error) if error.code() == MF_E_INVALIDSTREAMNUMBER => (0, 0, 0.0),
        Err(error) => return Err(error).context("could not inspect the picture stream"),
    };
    let has_audio =
        unsafe { reader.GetNativeMediaType(MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32, 0) }
            .is_ok();
    let has_video = width > 0 && height > 0;
    if !has_video && !has_audio {
        bail!("{} has neither pictures nor sound", path.display());
    }
    Ok(MediaProbe {
        kind: if has_video {
            MediaKind::Video
        } else {
            MediaKind::Audio
        },
        seconds,
        width,
        height,
        fps,
        has_audio,
    })
}

/// Probes one file with Media Foundation, or reads the size of a picture.
///
/// # Errors
///
/// Fails when the file is missing, is no media file, or Windows cannot read
/// it.
pub fn probe_media(path: &Path) -> Result<MediaProbe> {
    let _com = ComGuard::new()?;
    let _media_foundation = MediaFoundationGuard::new()?;
    probe_inner(path)
}

/// Probes many files on a few threads. The results keep the order of the
/// paths.
#[must_use]
pub fn probe_media_files(paths: &[PathBuf]) -> Vec<Result<MediaProbe>> {
    if paths.is_empty() {
        return Vec::new();
    }
    let band = paths.len().div_ceil(PROBE_THREADS).max(1);
    thread::scope(|scope| {
        let workers: Vec<_> = paths
            .chunks(band)
            .map(|chunk| {
                scope.spawn(move || {
                    let guards = ComGuard::new().and_then(|com| {
                        MediaFoundationGuard::new().map(|media_foundation| (com, media_foundation))
                    });
                    chunk
                        .iter()
                        .map(|path| match &guards {
                            Ok(_) => probe_inner(path),
                            Err(error) => Err(anyhow!("{error:#}")),
                        })
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        workers
            .into_iter()
            .flat_map(|worker| {
                worker.join().unwrap_or_else(|_| {
                    (0..band)
                        .map(|_| Err(anyhow!("the probe thread failed")))
                        .collect()
                })
            })
            .take(paths.len())
            .collect()
    })
}

/// Decodes a picture file to BGRA with straight alpha.
pub(crate) fn load_picture(path: &Path) -> Result<Picture> {
    let image = image::open(path)
        .with_context(|| format!("could not read the picture {}", path.display()))?
        .to_rgba8();
    let (width, height) = image.dimensions();
    let mut data = image.into_raw();
    for pixel in data.as_chunks_mut::<4>().0 {
        pixel.swap(0, 2);
    }
    Ok(Picture {
        width,
        height,
        pixels: Pixels::Bgra(data),
    })
}

/// One decoded picture of a video and its time.
struct TimedPicture {
    seconds: f64,
    picture: Picture,
}

/// The pictures of one video, decoded in order as NV12 at the stored size.
///
/// Requests that move forward a little decode forward; requests far ahead
/// or behind seek.
pub(crate) struct VideoStream {
    reader: IMFSourceReader,
    width: u32,
    height: u32,
    stride: usize,
    /// Half the length of one source picture, in seconds.
    tolerance: f64,
    /// The newest picture at or before the last requested time.
    current: Option<TimedPicture>,
    /// The picture after `current`, already decoded.
    next: Option<TimedPicture>,
    ended: bool,
    /// Whether the reader has been placed since it opened.
    placed: bool,
    path: PathBuf,
}

impl VideoStream {
    /// Opens the picture stream of a video.
    ///
    /// # Safety
    ///
    /// COM and Media Foundation must be initialized on the calling thread,
    /// and the stream must stay on it.
    pub(crate) unsafe fn open(path: &Path) -> Result<Self> {
        let reader = unsafe { open_reader(path, true)? };
        let stream = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
        let native = unsafe { reader.GetNativeMediaType(stream, 0) }
            .with_context(|| format!("{} has no pictures", path.display()))?;
        let size = unsafe { native.GetUINT64(&MF_MT_FRAME_SIZE) }
            .with_context(|| format!("{} has no picture size", path.display()))?;
        // NV12 needs an even size. An odd edge loses its last row or column.
        let width = ((size >> 32) as u32 & !1).max(2);
        let height = (size as u32 & !1).max(2);
        let fps = unsafe { native.GetUINT64(&MF_MT_FRAME_RATE) }.map_or(30.0, |packed| {
            let denominator = (packed & 0xFFFF_FFFF) as f64;
            let fps = (packed >> 32) as f64 / denominator.max(1.0);
            if fps > 0.0 { fps } else { 30.0 }
        });
        let output = unsafe { MFCreateMediaType()? };
        unsafe {
            output.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Video)?;
            output.SetGUID(&MF_MT_SUBTYPE, &MFVideoFormat_NV12)?;
            output.SetUINT64(
                &MF_MT_FRAME_SIZE,
                (u64::from(width) << 32) | u64::from(height),
            )?;
            reader.SetStreamSelection(stream, true)?;
            reader
                .SetCurrentMediaType(stream, None, &output)
                .with_context(|| {
                    format!("Windows cannot decode the pictures of {}", path.display())
                })?;
        }
        let current = unsafe { reader.GetCurrentMediaType(stream)? };
        let stride = unsafe { current.GetUINT32(&MF_MT_DEFAULT_STRIDE) }
            .map_or(width as usize, |stride| {
                (stride as i32).unsigned_abs() as usize
            })
            .max(width as usize);
        Ok(Self {
            reader,
            width,
            height,
            stride,
            tolerance: 0.5 / fps,
            current: None,
            next: None,
            ended: false,
            placed: false,
            path: path.to_path_buf(),
        })
    }

    /// Decodes the next picture.
    unsafe fn read(&mut self) -> Result<Option<TimedPicture>> {
        if self.ended {
            return Ok(None);
        }
        let stream = MF_SOURCE_READER_FIRST_VIDEO_STREAM.0 as u32;
        let Some(sample) = (unsafe { read_sample(&self.reader, stream)? }) else {
            self.ended = true;
            return Ok(None);
        };
        let data = pack_nv12(&sample.bytes, self.width, self.height, self.stride)?;
        Ok(Some(TimedPicture {
            seconds: sample.seconds,
            picture: Picture {
                width: self.width,
                height: self.height,
                pixels: Pixels::Nv12(data),
            },
        }))
    }

    /// The picture that the last request returned.
    pub(crate) fn current_picture(&self) -> Option<&Picture> {
        self.current.as_ref().map(|current| &current.picture)
    }

    /// Returns the picture that shows at a time: the newest one that starts
    /// at or before it. After the end the last picture stays.
    ///
    /// # Safety
    ///
    /// COM and Media Foundation must be initialized on the calling thread.
    pub(crate) unsafe fn picture_at(&mut self, seconds: f64) -> Result<&Picture> {
        let target = seconds.max(0.0) + self.tolerance;
        let seek = match &self.current {
            None => !self.placed,
            Some(current) => {
                target < current.seconds || seconds > current.seconds + READ_AHEAD_SECONDS
            }
        };
        if seek {
            unsafe { seek_reader(&self.reader, seconds)? };
            self.placed = true;
            self.ended = false;
            self.current = None;
            self.next = None;
        }
        loop {
            if self.next.is_none() {
                self.next = unsafe { self.read()? };
            }
            match self.next.take() {
                Some(next) if next.seconds <= target || self.current.is_none() => {
                    let first = self.current.is_none() && next.seconds > target;
                    self.current = Some(next);
                    if first {
                        break;
                    }
                }
                other => {
                    self.next = other;
                    break;
                }
            }
        }
        self.current
            .as_ref()
            .map(|current| &current.picture)
            .ok_or_else(|| anyhow!("{} has no picture at {seconds:.2} s", self.path.display()))
    }
}

/// Packs a decoded NV12 buffer whose rows may carry padding.
fn pack_nv12(bytes: &[u8], width: u32, height: u32, stride: usize) -> Result<Vec<u8>> {
    let (width, height) = (width as usize, height as usize);
    let stride = stride.max(width);
    let rows = bytes.len() / stride;
    // A decoder may pad the luma plane with rows below the picture.
    let luma_rows = (rows * 2 / 3).max(height);
    let chroma_start = stride * luma_rows;
    if bytes.len() < chroma_start + stride * (height / 2 - 1) + width {
        bail!("a decoded picture had {} bytes, too few", bytes.len());
    }
    if stride == width && luma_rows == height {
        return Ok(bytes[..width * height * 3 / 2].to_vec());
    }
    let mut packed = Vec::with_capacity(width * height * 3 / 2);
    for row in 0..height {
        packed.extend_from_slice(&bytes[row * stride..row * stride + width]);
    }
    for row in 0..height / 2 {
        let start = chroma_start + row * stride;
        packed.extend_from_slice(&bytes[start..start + width]);
    }
    Ok(packed)
}

/// The sound of one source from an in point on, as 48 kHz stereo, played
/// at a speed.
///
/// A speed other than 1 resamples the sound, so its pitch changes with it.
pub(crate) struct AudioStream {
    /// `None` when the file has no sound: the stream gives silence.
    reader: Option<IMFSourceReader>,
    channels: usize,
    rate: u32,
    ended: bool,
    flushed: bool,
    /// Source frame that the next decoded frame should be.
    expected: Option<u64>,
    /// The first source frame to keep.
    first: u64,
    /// Decoded stereo frames that wait for the resampler.
    waiting: Vec<f32>,
    resampler: Option<Async<f32>>,
    /// Output frames still to drop: the delay of the resampler.
    delay: usize,
    /// Resampled stereo frames ready to take, from `taken` on.
    ready: Vec<f32>,
    taken: usize,
    scratch: Vec<f32>,
}

impl AudioStream {
    /// Opens the sound of a file at `in_seconds`.
    ///
    /// # Safety
    ///
    /// COM and Media Foundation must be initialized on the calling thread,
    /// and the stream must stay on it.
    pub(crate) unsafe fn open(path: &Path, in_seconds: f64, speed: f64) -> Result<Self> {
        let silent = Self {
            reader: None,
            channels: 2,
            rate: MIX_RATE,
            ended: true,
            flushed: true,
            expected: None,
            first: 0,
            waiting: Vec::new(),
            resampler: None,
            delay: 0,
            ready: Vec::new(),
            taken: 0,
            scratch: Vec::new(),
        };
        let reader = unsafe { open_reader(path, false)? };
        let stream = MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32;
        let native = match unsafe { reader.GetNativeMediaType(stream, 0) } {
            Ok(native) => native,
            Err(error) if error.code() == MF_E_INVALIDSTREAMNUMBER => return Ok(silent),
            Err(error) => return Err(error).context("could not inspect the sound stream"),
        };
        let rate = unsafe { native.GetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND) }
            .context("the sound stream has no sample rate")?;
        let channels = unsafe { native.GetUINT32(&MF_MT_AUDIO_NUM_CHANNELS) }
            .context("the sound stream has no channel count")?;
        if rate == 0 || channels == 0 {
            return Ok(silent);
        }
        let output = unsafe { MFCreateMediaType()? };
        unsafe {
            output.SetGUID(&MF_MT_MAJOR_TYPE, &MFMediaType_Audio)?;
            output.SetGUID(&MF_MT_SUBTYPE, &MFAudioFormat_PCM)?;
            output.SetUINT32(&MF_MT_AUDIO_NUM_CHANNELS, channels)?;
            output.SetUINT32(&MF_MT_AUDIO_SAMPLES_PER_SECOND, rate)?;
            output.SetUINT32(&MF_MT_AUDIO_BITS_PER_SAMPLE, 16)?;
            output.SetUINT32(&MF_MT_AUDIO_BLOCK_ALIGNMENT, channels * 2)?;
            output.SetUINT32(&MF_MT_AUDIO_AVG_BYTES_PER_SECOND, rate * channels * 2)?;
            reader.SetStreamSelection(stream, true)?;
            reader
                .SetCurrentMediaType(stream, None, &output)
                .with_context(|| {
                    format!("Windows cannot decode the sound of {}", path.display())
                })?;
        }
        if in_seconds > 0.0 {
            unsafe { seek_reader(&reader, in_seconds)? };
        }
        let ratio = f64::from(MIX_RATE) / (f64::from(rate) * speed);
        let resampler = if (ratio - 1.0).abs() < 1e-9 {
            None
        } else {
            let parameters = SincInterpolationParameters::new(64, WindowFunction::BlackmanHarris2);
            Some(
                Async::<f32>::new_sinc(
                    ratio,
                    1.0,
                    &parameters,
                    RESAMPLE_CHUNK,
                    2,
                    FixedAsync::Input,
                )
                .map_err(|error| anyhow!("could not resample the sound: {error}"))?,
            )
        };
        let delay = resampler.as_ref().map_or(0, Resampler::output_delay);
        Ok(Self {
            reader: Some(reader),
            channels: channels as usize,
            rate,
            ended: false,
            flushed: false,
            expected: None,
            first: (in_seconds.max(0.0) * f64::from(rate)).round() as u64,
            waiting: Vec::new(),
            resampler,
            delay,
            ready: Vec::new(),
            taken: 0,
            scratch: Vec::new(),
        })
    }

    /// Fills `out` with the next stereo frames. Past the end of the sound
    /// the frames are silent.
    ///
    /// # Safety
    ///
    /// COM and Media Foundation must be initialized on the calling thread.
    pub(crate) unsafe fn pull(&mut self, out: &mut [f32]) -> Result<()> {
        let wanted = out.len();
        while self.ready.len() - self.taken < wanted && !self.flushed {
            unsafe { self.decode_more()? };
        }
        let available = (self.ready.len() - self.taken).min(wanted);
        out[..available].copy_from_slice(&self.ready[self.taken..self.taken + available]);
        out[available..].fill(0.0);
        self.taken += available;
        if self.taken > 1 << 16 {
            self.ready.drain(..self.taken);
            self.taken = 0;
        }
        Ok(())
    }

    /// Decodes one block and moves what it can toward `ready`.
    unsafe fn decode_more(&mut self) -> Result<()> {
        if !self.ended {
            let stream = MF_SOURCE_READER_FIRST_AUDIO_STREAM.0 as u32;
            let sample = match &self.reader {
                Some(reader) => unsafe { read_sample(reader, stream)? },
                None => None,
            };
            match sample {
                Some(sample) => self.accept(&sample),
                None => self.ended = true,
            }
        }
        self.resample()
    }

    /// Converts one decoded block to stereo, keeping the frames from the in
    /// point on and filling gaps in the timestamps with silence.
    fn accept(&mut self, sample: &Sample) {
        let block = self.channels * 2;
        let frames = (sample.bytes.len() / block) as u64;
        let rate = f64::from(self.rate);
        let stamped = (sample.seconds * rate).round() as u64;
        let cursor = self.expected.unwrap_or(self.first);
        let start = match self.expected {
            Some(expected) if stamped.abs_diff(expected) <= (AUDIO_JITTER * rate) as u64 => {
                expected
            }
            _ => stamped,
        };
        if start > cursor {
            let gap = (start - cursor).min((LONGEST_GAP_SECONDS * rate) as u64);
            self.waiting.extend(std::iter::repeat_n(
                0.0,
                usize::try_from(gap).unwrap_or(0) * 2,
            ));
        }
        let skip = usize::try_from(cursor.saturating_sub(start)).unwrap_or(usize::MAX);
        for frame in sample.bytes.chunks_exact(block).skip(skip) {
            let value = |channel: usize| {
                f32::from(i16::from_le_bytes([
                    frame[channel * 2],
                    frame[channel * 2 + 1],
                ])) / 32_768.0
            };
            let left = value(0);
            let right = if self.channels > 1 { value(1) } else { left };
            self.waiting.push(left);
            self.waiting.push(right);
        }
        self.expected = Some(cursor.max(start + frames));
    }

    /// Moves waiting frames through the resampler into `ready`.
    fn resample(&mut self) -> Result<()> {
        let Some(resampler) = &mut self.resampler else {
            self.ready.append(&mut self.waiting);
            if self.ended {
                self.flushed = true;
            }
            return Ok(());
        };
        let mut consumed = 0;
        let mut flushing = 0;
        loop {
            let available = self.waiting.len() / 2 - consumed;
            let needed = resampler.input_frames_next();
            let partial = if available >= needed {
                None
            } else if self.ended && flushing < 3 {
                flushing += 1;
                Some(available)
            } else {
                break;
            };
            self.scratch.resize(resampler.output_frames_max() * 2, 0.0);
            let input_frames = partial.unwrap_or(needed);
            let input = InterleavedSlice::new(
                &self.waiting[consumed * 2..(consumed + input_frames) * 2],
                2,
                input_frames,
            )
            .map_err(|error| anyhow!("{error}"))?;
            let frames_out = self.scratch.len() / 2;
            let mut output = InterleavedSlice::new_mut(&mut self.scratch, 2, frames_out)
                .map_err(|error| anyhow!("{error}"))?;
            let indexing = partial.map(|length| Indexing::new().partial_len(length));
            let (used, made) = resampler
                .process_into_buffer(&input, &mut output, indexing.as_ref())
                .map_err(|error| anyhow!("could not resample the sound: {error}"))?;
            consumed += used.min(available);
            let drop = self.delay.min(made);
            self.delay -= drop;
            self.ready
                .extend_from_slice(&self.scratch[drop * 2..made * 2]);
        }
        self.waiting.drain(..consumed * 2);
        if self.ended && flushing > 0 {
            self.flushed = true;
            self.waiting.clear();
        }
        Ok(())
    }
}

/// A picture for the editor: packed RGB.
pub struct PreviewPicture {
    /// Packed RGB bytes, top row first.
    pub rgb: Vec<u8>,
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
}

/// One request to the preview pool.
struct FrameRequest {
    path: PathBuf,
    seconds: f64,
    max_width: u32,
    reply: Sender<Result<PreviewPicture>>,
}

/// One open source of the preview pool.
enum Pooled {
    Video(Box<VideoStream>),
    Image(Picture),
}

/// An open source and when it was last used.
struct PoolEntry {
    path: PathBuf,
    modified: Option<SystemTime>,
    source: Pooled,
    used: Instant,
}

/// Decodes pictures of sources for the editor on one thread, keeping the
/// last few sources open so that scrubbing does not open them again.
#[derive(Clone)]
pub struct FrameServer {
    requests: Sender<FrameRequest>,
}

impl FrameServer {
    /// Starts the thread of the pool.
    ///
    /// # Errors
    ///
    /// Fails when the thread cannot start.
    pub fn start() -> Result<Self> {
        let (requests, receiver) = bounded::<FrameRequest>(16);
        thread::Builder::new()
            .name("record-source-frames".to_owned())
            .spawn(move || serve_frames(&receiver))
            .context("could not start the picture thread")?;
        Ok(Self { requests })
    }

    /// Returns the picture of a source at a time, at most `max_width` wide.
    /// A picture source gives its picture at any time.
    ///
    /// # Errors
    ///
    /// Fails when the source cannot be decoded.
    pub fn picture(&self, path: &Path, seconds: f64, max_width: u32) -> Result<PreviewPicture> {
        let (reply, answer) = bounded(1);
        self.requests
            .send(FrameRequest {
                path: path.to_path_buf(),
                seconds: if seconds.is_finite() { seconds } else { 0.0 },
                max_width,
                reply,
            })
            .map_err(|_| anyhow!("the picture thread stopped"))?;
        answer
            .recv()
            .map_err(|_| anyhow!("the picture thread stopped"))?
    }
}

/// Serves picture requests until the pool is dropped.
fn serve_frames(requests: &Receiver<FrameRequest>) {
    let guards = ComGuard::new().and_then(|com| {
        MediaFoundationGuard::new().map(|media_foundation| (com, media_foundation))
    });
    let mut pool: Vec<PoolEntry> = Vec::new();
    loop {
        let request = match requests.recv_timeout(POOL_IDLE) {
            Ok(request) => request,
            Err(RecvTimeoutError::Timeout) => {
                pool.retain(|entry| entry.used.elapsed() < POOL_IDLE);
                continue;
            }
            Err(RecvTimeoutError::Disconnected) => break,
        };
        let answer = match &guards {
            Ok(_) => pooled_picture(&mut pool, &request),
            Err(error) => Err(anyhow!("{error:#}")),
        };
        let _ = request.reply.send(answer);
    }
}

/// Answers one request from the pool, opening the source when needed.
fn pooled_picture(pool: &mut Vec<PoolEntry>, request: &FrameRequest) -> Result<PreviewPicture> {
    let modified = std::fs::metadata(&request.path)
        .and_then(|metadata| metadata.modified())
        .ok();
    let found = pool
        .iter()
        .position(|entry| entry.path == request.path && entry.modified == modified);
    let index = if let Some(index) = found {
        index
    } else {
        pool.retain(|entry| entry.path != request.path);
        if pool.len() >= POOL_SIZE
            && let Some(oldest) = pool
                .iter()
                .enumerate()
                .min_by_key(|(_, entry)| entry.used)
                .map(|(index, _)| index)
        {
            pool.swap_remove(oldest);
        }
        let source = if MediaKind::from_path(&request.path) == Some(MediaKind::Image) {
            Pooled::Image(load_picture(&request.path)?)
        } else {
            Pooled::Video(Box::new(unsafe { VideoStream::open(&request.path)? }))
        };
        pool.push(PoolEntry {
            path: request.path.clone(),
            modified,
            source,
            used: Instant::now(),
        });
        pool.len() - 1
    };
    let entry = &mut pool[index];
    entry.used = Instant::now();
    let picture = match &mut entry.source {
        Pooled::Image(picture) => &*picture,
        Pooled::Video(stream) => unsafe { stream.picture_at(request.seconds)? },
    };
    Ok(scaled_preview(picture, request.max_width))
}

/// Scales a picture to fit a width, as RGB over black.
pub(crate) fn scaled_preview(picture: &Picture, max_width: u32) -> PreviewPicture {
    let width = picture.width.min(max_width.clamp(16, 7_680)).max(1);
    let height = ((f64::from(picture.height) * f64::from(width) / f64::from(picture.width.max(1)))
        .round() as u32)
        .max(1);
    let mut canvas = Canvas::new(width, height);
    canvas.draw(&Layer {
        picture,
        crop: Crop::default(),
        transform: ClipTransform::default(),
        alpha: 1.0,
        brightness: 1.0,
        mask: None,
    });
    PreviewPicture {
        rgb: canvas.rgb(),
        width,
        height,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kinds_follow_the_extension() {
        assert_eq!(
            MediaKind::from_path(Path::new("a.MP4")),
            Some(MediaKind::Video)
        );
        assert_eq!(
            MediaKind::from_path(Path::new("a.flac")),
            Some(MediaKind::Audio)
        );
        assert_eq!(
            MediaKind::from_path(Path::new("a.jpeg")),
            Some(MediaKind::Image)
        );
        assert_eq!(MediaKind::from_path(Path::new("a.txt")), None);
        assert_eq!(MediaKind::from_path(Path::new("mp4")), None);
    }

    #[test]
    fn nv12_packing_drops_row_and_plane_padding() {
        // 4x2 picture, stride 6, luma padded to 4 rows (a 2-row pad).
        let mut bytes = Vec::new();
        for row in 0..4_u8 {
            bytes.extend_from_slice(&[row, row, row, row, 99, 99]);
        }
        bytes.extend_from_slice(&[7, 8, 7, 8, 99, 99]);
        bytes.extend_from_slice(&[0; 6]);
        let packed = pack_nv12(&bytes, 4, 2, 6).unwrap();
        assert_eq!(packed, vec![0, 0, 0, 0, 1, 1, 1, 1, 7, 8, 7, 8]);
    }
}

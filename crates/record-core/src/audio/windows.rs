//! Native Windows loopback capture, conversion, rotation, and MP3 encoding.
//!
//! The backend opens the default render endpoint in shared loopback mode, or
//! a chosen endpoint: a render endpoint in loopback, a capture endpoint
//! (microphone, line in) in ordinary shared capture. It converts the endpoint mix to stereo PCM16, performs stateful linear sample
//! rate conversion, and writes MP3 samples through Media Foundation. One audio
//! thread owns every COM audio object for its full lifetime.
//!
//! `OutputManager` splits encoded frames at exact integer boundaries. A session
//! writer also stores temporary stereo PCM for the active part. Automatic parts
//! discard that cache. Named clips lease their source until the TUI closes them.
//! Trimming writes a separate MP3 and uses `ReplaceFileW` only after finalization.
//!
//! Visualization uses `try_send` and reserves event capacity for state changes.
//! WASAPI buffers are always released before a packet error is returned.

use anyhow::{Result, bail};

mod convert;
mod device;
mod mp3;
mod output;
mod session;

pub(crate) use convert::{Converter, SourceFormat};
pub use device::list_devices;
pub(crate) use device::{
    ComGuard, MediaFoundationGuard, MixFormat, default_audio_client, open_audio_client,
    stream_flags,
};
use mp3::select_mp3_type;
pub(crate) use mp3::trim_pcm_clip;
pub use session::{record, record_mix};

/// Checks the default playback endpoint and native MP3 encoder.
pub fn check_support() -> Result<()> {
    let _com = ComGuard::new()?;
    let _mf = MediaFoundationGuard::new()?;
    let (audio_client, mix_format) = default_audio_client()?;
    let source = unsafe { SourceFormat::from_wave(mix_format.0) }?;
    let (_, rate, bitrate) = unsafe { select_mp3_type(source.sample_rate, 320_000) }?;
    if rate == 0 || bitrate == 0 {
        bail!("the Windows MP3 encoder returned an invalid output format");
    }
    drop(audio_client);
    Ok(())
}

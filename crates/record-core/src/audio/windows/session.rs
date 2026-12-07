//! The recording session: the capture loop of one endpoint, the mix of
//! several sources, and the events they send.

use std::{path::Path, ptr, sync::atomic::Ordering};

use anyhow::{Context, Result, bail};
use windows::{
    Win32::{
        Foundation::{CloseHandle, GetLastError, HANDLE, WAIT_FAILED, WAIT_OBJECT_0, WAIT_TIMEOUT},
        Media::Audio::{
            AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_SHAREMODE_SHARED,
            IAudioCaptureClient, IAudioClient,
        },
        System::Threading::{
            AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW,
            WaitForSingleObject,
        },
    },
    core::{Error as WindowsError, HRESULT, w},
};

use crate::session::{OutputTarget, segment_frame_limit};

use super::{
    convert::{ConvertedBlock, Converter, SourceFormat},
    device::{ComGuard, MediaFoundationGuard, device_error, open_audio_client, stream_flags},
    output::OutputManager,
};
use crate::audio::{AudioCommand, AudioEvent, EventSender, RecordConfig, RecordingSummary};

/// Maximum frames in one visualization event.
const UI_CHUNK_FRAMES: usize = 1_024;
/// Channel slots that visualization events cannot use.
const STATE_EVENT_RESERVE: usize = 8;
/// Maximum device-position gap that becomes inserted silence.
const MAX_GAP_SECONDS: u64 = 5;

/// Captures system audio until a stop condition and finalizes every open MP3.
pub fn record(config: RecordConfig, events: &EventSender) -> Result<RecordingSummary> {
    record_inner(&config, events)
}

/// Records a mix of sources until a stop condition. The main mix goes to
/// the target as [`record`] writes it; sources that ask for their own track
/// also go to WAV files beside it.
pub fn record_mix(
    config: RecordConfig,
    plan: &crate::audio::mixer::MixPlan,
    live: crate::audio::MixLive,
    events: &EventSender,
) -> Result<crate::audio::MixedRecording> {
    let _com = ComGuard::new()?;
    let _mf = MediaFoundationGuard::new()?;
    let mut outputs = unsafe {
        OutputManager::open(
            &config.target,
            crate::audio::mixer::SESSION_RATE,
            config.bitrate,
        )
        .context("could not open the native Windows MP3 encoder")?
    };
    let rate = outputs.sample_rate();
    let tracks = match &config.target {
        OutputTarget::Session { directory, .. } => (directory.clone(), "track".to_owned()),
        OutputTarget::SingleFile { path, .. } => (
            path.parent().map(Path::to_path_buf).unwrap_or_default(),
            path.file_stem().map_or_else(
                || "track".to_owned(),
                |stem| stem.to_string_lossy().into_owned(),
            ),
        ),
    };
    let notices: crate::audio::NoticeSink = {
        let events = events.clone();
        std::sync::Arc::new(move |text| {
            let _ = events.try_send(AudioEvent::Notice(text));
        })
    };
    let runner = crate::audio::MixRunner::start(
        plan,
        crate::audio::MixOptions {
            rate,
            controls: live.controls,
            meters: live.meters,
            notices: Some(notices),
            tracks: Some(tracks),
            paused: std::sync::Arc::clone(&config.paused),
            deliver: true,
        },
    )?;
    let _ = events.try_send(AudioEvent::Started {
        sample_rate: rate,
        bitrate: outputs.bitrate(),
        channels: 2,
    });
    let duration_frames = config
        .duration
        .map(|duration| segment_frame_limit(duration, rate));
    let write = |outputs: &mut OutputManager, block: crate::audio::mixer::MixBlock| -> Result<()> {
        let pcm = block.pcm();
        outputs.write(&pcm, events)?;
        let frames = outputs.total_frames();
        send_samples(
            events,
            ConvertedBlock {
                pcm,
                left: block.left,
                right: block.right,
            },
            frames,
        );
        Ok(())
    };
    while !config.stop.load(Ordering::Relaxed) {
        process_commands(&config, &mut outputs, events)?;
        if duration_frames.is_some_and(|limit| outputs.total_frames() >= limit) {
            break;
        }
        match runner
            .blocks()
            .recv_timeout(std::time::Duration::from_millis(50))
        {
            Ok(block) => write(&mut outputs, block)?,
            Err(crossbeam_channel::RecvTimeoutError::Timeout) => {}
            Err(crossbeam_channel::RecvTimeoutError::Disconnected) => break,
        }
    }
    let _ = events.try_send(AudioEvent::Finalizing);
    let tracks = runner.finish(|block| write(&mut outputs, block))?;
    process_commands(&config, &mut outputs, events)?;
    let summary = outputs.finish(events)?;
    Ok(crate::audio::MixedRecording { summary, tracks })
}

/// Owns COM, Media Foundation, WASAPI, and the packet-processing loop.
fn record_inner(config: &RecordConfig, events: &EventSender) -> Result<RecordingSummary> {
    let _com = ComGuard::new()?;
    let _mf = MediaFoundationGuard::new()?;
    let (audio_client, mix_format, loopback) = open_audio_client(config.device.as_deref())?;
    let source = unsafe { SourceFormat::from_wave(mix_format.0) }?;
    let mut outputs = unsafe {
        OutputManager::open(&config.target, source.sample_rate, config.bitrate)
            .context("could not open the native Windows MP3 encoder")?
    };
    let mut converter = Converter::new(source, outputs.sample_rate());
    let event = OwnedHandle(unsafe { CreateEventW(None, false, false, None) }?);

    unsafe {
        audio_client
            .Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                stream_flags(loopback),
                0,
                0,
                mix_format.0,
                None,
            )
            .map_err(device_error)?;
        audio_client.SetEventHandle(event.0)?;
    }
    let capture_client: IAudioCaptureClient = unsafe { audio_client.GetService() }?;
    let mut task_index = 0;
    let mmcss = unsafe { AvSetMmThreadCharacteristicsW(w!("Audio"), &mut task_index) }.ok();
    unsafe { audio_client.Start() }?;
    let _capture_guard = CaptureGuard {
        client: &audio_client,
        mmcss,
    };

    let _ = events.try_send(AudioEvent::Started {
        sample_rate: outputs.sample_rate(),
        bitrate: outputs.bitrate(),
        channels: 2,
    });

    let mut expected_position = None;
    let max_gap = u64::from(source.sample_rate) * MAX_GAP_SECONDS;
    let duration_frames = config
        .duration
        .map(|duration| segment_frame_limit(duration, outputs.sample_rate()));

    // Set when the endpoint goes away (unplugged or disabled). The audio so
    // far is still saved, then the recording fails with a clear message.
    let mut lost = false;
    'capture: while !config.stop.load(Ordering::Relaxed) {
        process_commands(config, &mut outputs, events)?;
        if duration_frames.is_some_and(|limit| outputs.total_frames() >= limit) {
            break;
        }
        let wait = unsafe { WaitForSingleObject(event.0, 50) };
        if wait == WAIT_TIMEOUT {
            // A removed endpoint signals no more events, so ask it directly.
            if next_packet_size(&capture_client)?.is_none() {
                lost = true;
                break;
            }
            continue;
        }
        if wait == WAIT_FAILED {
            let error =
                WindowsError::from_hresult(HRESULT::from_win32(unsafe { GetLastError().0 }));
            return Err(error).context("waiting for system audio");
        }
        if wait != WAIT_OBJECT_0 {
            bail!(
                "Windows returned an unexpected audio wait result: {}",
                wait.0
            );
        }

        loop {
            let Some(packet_frames) = next_packet_size(&capture_client)? else {
                lost = true;
                break 'capture;
            };
            if packet_frames == 0 {
                break;
            }
            let mut data = ptr::null_mut();
            let mut frames = 0;
            let mut flags = 0;
            let mut device_position = 0;
            let mut qpc_position = 0;
            let buffer = unsafe {
                capture_client.GetBuffer(
                    &raw mut data,
                    &raw mut frames,
                    &raw mut flags,
                    Some(&raw mut device_position),
                    Some(&raw mut qpc_position),
                )
            };
            match buffer {
                Ok(()) => {}
                Err(error) if error.code() == AUDCLNT_E_DEVICE_INVALIDATED => {
                    lost = true;
                    break 'capture;
                }
                Err(error) => return Err(error.into()),
            }

            // Save processing errors until ReleaseBuffer runs. WASAPI requires
            // exactly one release for each successful GetBuffer call.
            let packet_result = (|| -> Result<()> {
                if !config.paused.load(Ordering::Relaxed) {
                    if let Some(expected) = expected_position {
                        let gap = device_position.saturating_sub(expected);
                        if gap > 0 && gap <= max_gap {
                            process_source_frames(
                                &mut converter,
                                &mut outputs,
                                events,
                                None,
                                gap as usize,
                                true,
                            )?;
                        }
                    }
                    let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0;
                    let bytes = if silent {
                        None
                    } else {
                        let byte_len = frames as usize * source.block_align;
                        Some(unsafe { std::slice::from_raw_parts(data, byte_len) })
                    };
                    process_source_frames(
                        &mut converter,
                        &mut outputs,
                        events,
                        bytes,
                        frames as usize,
                        silent,
                    )?;
                }
                Ok(())
            })();

            unsafe { capture_client.ReleaseBuffer(frames) }?;
            expected_position = Some(device_position + u64::from(frames));
            packet_result?;
            if config.stop.load(Ordering::Relaxed) {
                break;
            }
        }
    }

    let _ = events.try_send(AudioEvent::Finalizing);
    let flushed = converter.flush();
    if !flushed.pcm.is_empty() {
        outputs.write(&flushed.pcm, events)?;
        send_samples(events, flushed, outputs.total_frames());
    }
    process_commands(config, &mut outputs, events)?;
    let summary = outputs.finish(events)?;
    if lost {
        bail!(
            "the audio device was disconnected or disabled; the audio recorded until then was saved"
        );
    }
    Ok(summary)
}

/// Asks WASAPI for the next packet. `None` means the endpoint went away.
fn next_packet_size(capture_client: &IAudioCaptureClient) -> Result<Option<u32>> {
    match unsafe { capture_client.GetNextPacketSize() } {
        Ok(frames) => Ok(Some(frames)),
        Err(error) if error.code() == AUDCLNT_E_DEVICE_INVALIDATED => Ok(None),
        Err(error) => Err(error.into()),
    }
}

/// Applies all pending low-frequency commands between capture waits.
fn process_commands(
    config: &RecordConfig,
    outputs: &mut OutputManager,
    events: &EventSender,
) -> Result<()> {
    for command in config.commands.try_iter() {
        match command {
            AudioCommand::SaveClip(stem) => outputs.save_clip(&stem, events)?,
        }
    }
    Ok(())
}

/// Converts one source block, writes it, and offers bounded display samples.
fn process_source_frames(
    converter: &mut Converter,
    outputs: &mut OutputManager,
    events: &EventSender,
    bytes: Option<&[u8]>,
    frames: usize,
    silent: bool,
) -> Result<()> {
    let converted = converter.process(bytes, frames, silent);
    if converted.pcm.is_empty() {
        return Ok(());
    }
    outputs.write(&converted.pcm, events)?;
    send_samples(events, converted, outputs.total_frames());
    Ok(())
}

/// Sends small display blocks while it preserves capacity for state events.
fn send_samples(events: &EventSender, converted: ConvertedBlock, frames: u64) {
    for (index, (left, right)) in converted
        .left
        .chunks(UI_CHUNK_FRAMES)
        .zip(converted.right.chunks(UI_CHUNK_FRAMES))
        .enumerate()
    {
        if !has_visual_event_capacity(events) {
            break;
        }
        let chunk_end = ((index + 1) * UI_CHUNK_FRAMES).min(converted.left.len());
        let chunk_frames = (converted.left.len() - chunk_end) as u64;
        let _ = events.try_send(AudioEvent::Samples {
            left: left.to_vec(),
            right: right.to_vec(),
            encoded_frames: frames.saturating_sub(chunk_frames),
        });
    }
}

/// Reports whether another display event can keep the state-event reserve free.
fn has_visual_event_capacity(events: &EventSender) -> bool {
    events
        .capacity()
        .is_none_or(|capacity| events.len() < capacity.saturating_sub(STATE_EVENT_RESERVE).max(1))
}

/// Owns one Windows kernel handle.
struct OwnedHandle(HANDLE);

impl Drop for OwnedHandle {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

/// Stops WASAPI and leaves MMCSS when capture exits for any reason.
struct CaptureGuard<'a> {
    /// Borrows the active client until the guard stops it.
    client: &'a IAudioClient,
    /// Contains the MMCSS registration handle when registration succeeded.
    mmcss: Option<HANDLE>,
}

impl Drop for CaptureGuard<'_> {
    fn drop(&mut self) {
        let _ = unsafe { self.client.Stop() };
        if let Some(handle) = self.mmcss {
            let _ = unsafe { AvRevertMmThreadCharacteristics(handle) };
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crossbeam_channel::bounded;

    #[test]
    fn visualization_events_leave_room_for_state_events() {
        let (events, _receiver) = bounded(10);
        assert!(has_visual_event_capacity(&events));
        events.send(AudioEvent::Finalizing).unwrap();
        assert!(has_visual_event_capacity(&events));
        events.send(AudioEvent::Finalizing).unwrap();
        assert!(!has_visual_event_capacity(&events));
    }
}

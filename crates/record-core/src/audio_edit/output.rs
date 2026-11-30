//! Real-time playback of the audio editor through a WASAPI shared-mode
//! render stream: event driven, 10 ms buffers, on a thread registered with
//! MMCSS as "Pro Audio". Windows converts the document rate to the device
//! rate when they differ.

use std::{
    sync::{Arc, atomic::Ordering},
    thread::JoinHandle,
    time::{Duration, Instant},
};

use anyhow::{Context as _, Result, anyhow};
use windows::{
    Win32::{
        Foundation::{CloseHandle, HANDLE},
        Media::{
            Audio::{
                AUDCLNT_SHAREMODE_SHARED, AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM,
                AUDCLNT_STREAMFLAGS_EVENTCALLBACK, AUDCLNT_STREAMFLAGS_NOPERSIST,
                AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY, IAudioClock, IAudioRenderClient,
                WAVEFORMATEX,
            },
            Multimedia::WAVE_FORMAT_IEEE_FLOAT,
        },
        System::Threading::{
            AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW,
            WaitForSingleObject,
        },
    },
    core::w,
};

use super::engine::{Control, Player};
use crate::audio::windows::{ComGuard, default_audio_client};

/// The buffer the stream asks for, in 100 ns units: 10 ms.
const BUFFER_100NS: i64 = 100_000;

/// Closes a kernel handle when dropped.
struct Event(HANDLE);

impl Drop for Event {
    fn drop(&mut self) {
        let _ = unsafe { CloseHandle(self.0) };
    }
}

/// Starts playing on the default output device. Returns once the stream
/// runs, or with the reason it could not start. The thread ends when the
/// player reaches its end (and the device played it) or `control.stop` is
/// set; it then sets `control.done`.
///
/// # Errors
///
/// Fails when no output device is available or the stream cannot start.
pub fn start(player: Player, control: Arc<Control>) -> Result<JoinHandle<()>> {
    let (ready, started) = crossbeam_channel::bounded::<Result<()>>(1);
    let handle = std::thread::Builder::new()
        .name("audio-editor-output".to_owned())
        .spawn(move || {
            let result = run(player, &control, &ready);
            if let Err(error) = result {
                let _ = ready.try_send(Err(error));
            }
            control.done.store(true, Ordering::Release);
        })
        .context("could not start the playback thread")?;
    match started.recv_timeout(Duration::from_secs(5)) {
        Ok(Ok(())) => Ok(handle),
        Ok(Err(error)) => Err(error),
        Err(_) => Err(anyhow!("the playback device did not start")),
    }
}

fn run(
    mut player: Player,
    control: &Control,
    ready: &crossbeam_channel::Sender<Result<()>>,
) -> Result<()> {
    let _com = ComGuard::new()?;
    let (client, _mix_format) = default_audio_client()?;
    let rate = player.rate();
    let format = WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_IEEE_FLOAT as u16,
        nChannels: 2,
        nSamplesPerSec: rate,
        nAvgBytesPerSec: rate * 8,
        nBlockAlign: 8,
        wBitsPerSample: 32,
        cbSize: 0,
    };
    let event = Event(unsafe { CreateEventW(None, false, false, None) }?);
    let flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK
        | AUDCLNT_STREAMFLAGS_NOPERSIST
        | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM
        | AUDCLNT_STREAMFLAGS_SRC_DEFAULT_QUALITY;
    unsafe {
        client
            .Initialize(
                AUDCLNT_SHAREMODE_SHARED,
                flags,
                BUFFER_100NS,
                0,
                &raw const format,
                None,
            )
            .context("could not open the playback stream")?;
        client.SetEventHandle(event.0)?;
    }
    let size = unsafe { client.GetBufferSize() }?;
    let render: IAudioRenderClient = unsafe { client.GetService() }?;
    let clock: IAudioClock = unsafe { client.GetService() }?;
    let frequency = unsafe { clock.GetFrequency() }?.max(1);
    let first = player.position() as f64;
    let write = |player: &mut Player, frames: u32| -> Result<()> {
        if frames == 0 {
            return Ok(());
        }
        let data = unsafe { render.GetBuffer(frames) }?;
        // SAFETY: WASAPI hands out `frames` frames of two f32 samples.
        let out =
            unsafe { std::slice::from_raw_parts_mut(data.cast::<f32>(), frames as usize * 2) };
        player.fill(out);
        unsafe { render.ReleaseBuffer(frames, 0) }?;
        Ok(())
    };
    control.receive(&mut player);
    write(&mut player, size)?;
    let mut task = 0;
    let mmcss = unsafe { AvSetMmThreadCharacteristicsW(w!("Pro Audio"), &mut task) }.ok();
    unsafe { client.Start() }?;
    let _ = ready.try_send(Ok(()));
    let result = (|| -> Result<()> {
        while !control.stop.load(Ordering::Relaxed) {
            unsafe { WaitForSingleObject(event.0, 200) };
            if control.stop.load(Ordering::Relaxed) {
                break;
            }
            let padding = unsafe { client.GetCurrentPadding() }?;
            let mut position = 0_u64;
            unsafe { clock.GetPosition(&raw mut position, None) }?;
            let heard = first + position as f64 / frequency as f64 * f64::from(rate);
            control.position.store(heard as u64, Ordering::Relaxed);
            if player.finished() {
                if padding == 0 {
                    break;
                }
                continue;
            }
            if padding == 0 {
                control.underruns.fetch_add(1, Ordering::Relaxed);
            }
            let available = size - padding;
            let started = Instant::now();
            control.receive(&mut player);
            write(&mut player, available)?;
            if available > 0 {
                let budget = f64::from(available) / f64::from(rate);
                let load = started.elapsed().as_secs_f64() / budget;
                control
                    .load
                    .store((load * 1000.0) as u64, Ordering::Relaxed);
            }
        }
        Ok(())
    })();
    unsafe {
        let _ = client.Stop();
        let _ = client.Reset();
        if let Some(handle) = mmcss {
            let _ = AvRevertMmThreadCharacteristics(handle);
        }
    }
    result
}

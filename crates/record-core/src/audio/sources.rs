//! Windows capture of mix sources, the mix clock, and the list of programs
//! that play sound.
//!
//! Every source has its own thread with its own COM apartment and WASAPI
//! stream: a playback device in loopback, a microphone, or one program
//! through per-process loopback (`VAD\Process_Loopback`, Windows 10 2004,
//! build 19041, or later). Each thread converts its sound with the shared
//! [`Converter`] to stereo at the session rate and pushes it into its ring.
//! A clock thread mixes on the system timer; see [`super::mixer`] for how
//! rings keep sources in sync.

use std::{
    collections::{HashMap, HashSet},
    ffi::c_void,
    path::{Path, PathBuf},
    ptr,
    sync::{
        Arc, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, anyhow, bail};
use crossbeam_channel::{Receiver, Sender, bounded, unbounded};
use windows::{
    Win32::{
        Foundation::{CloseHandle, HANDLE, HWND, LPARAM, S_OK, WAIT_OBJECT_0},
        Media::{
            Audio::{
                AUDCLNT_BUFFERFLAGS_SILENT, AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_SHAREMODE_SHARED,
                AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                AUDCLNT_STREAMFLAGS_LOOPBACK, AUDIOCLIENT_ACTIVATION_PARAMS,
                AUDIOCLIENT_ACTIVATION_PARAMS_0, AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
                AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS, ActivateAudioInterfaceAsync,
                AudioSessionStateActive, DEVICE_STATE_ACTIVE,
                IActivateAudioInterfaceAsyncOperation, IActivateAudioInterfaceCompletionHandler,
                IActivateAudioInterfaceCompletionHandler_Impl, IAudioCaptureClient, IAudioClient,
                IAudioSessionControl2, IAudioSessionManager2, IMMDeviceEnumerator,
                MMDeviceEnumerator, PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE,
                PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE,
                VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK, WAVEFORMATEX, eCapture, eConsole, eRender,
            },
            Multimedia::WAVE_FORMAT_IEEE_FLOAT,
        },
        Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW},
        System::{
            Com::{BLOB, CLSCTX_ALL, CoCreateInstance, StructuredStorage::PROPVARIANT},
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, PROCESSENTRY32W, Process32FirstW, Process32NextW,
                TH32CS_SNAPPROCESS,
            },
            SystemInformation::OSVERSIONINFOW,
            Threading::{
                AvRevertMmThreadCharacteristics, AvSetMmThreadCharacteristicsW, CreateEventW,
                OpenProcess, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION,
                QueryFullProcessImageNameW, WaitForSingleObject,
            },
            Variant::VT_BLOB,
        },
        UI::WindowsAndMessaging::{
            EnumWindows, GW_OWNER, GetWindow, GetWindowTextW, GetWindowThreadProcessId,
            IsWindowVisible,
        },
    },
    core::{BOOL, HRESULT, IUnknown, Interface, PCWSTR, PWSTR, Ref, implement, w},
};

use super::{
    mixer::{
        AudioApp, MeterSink, MixBlock, MixControls, MixPlan, Mixer, RING_TARGET_MS, SharedRing,
        SourceKind, SourceRing, TrackFile, WavWriter, file_stem, frames_in,
    },
    windows::{ComGuard, Converter, MixFormat, SourceFormat, open_audio_client, stream_flags},
};

/// First Windows build with per-process loopback (Windows 10 2004).
pub const PROCESS_LOOPBACK_BUILD: u32 = 19_041;
/// Time between two ticks of the mix clock.
const CLOCK_TICK: Duration = Duration::from_millis(10);
/// Meter windows each second.
const METERS_PER_SECOND: u32 = 30;
/// Longest wait for every source to open.
const OPEN_WAIT: Duration = Duration::from_secs(5);
/// Buffer of a per-process loopback stream in 100 ns units (20 ms).
const PROCESS_BUFFER: i64 = 200_000;

/// Receives short messages about sources that failed or went away.
pub type NoticeSink = Arc<dyn Fn(String) + Send + Sync>;

/// Returns the Windows build number, such as 22631.
#[must_use]
pub fn os_build() -> u32 {
    windows_core::link!("ntdll.dll" "system" fn RtlGetVersion(info: *mut OSVERSIONINFOW) -> i32);
    let mut info = OSVERSIONINFOW {
        dwOSVersionInfoSize: std::mem::size_of::<OSVERSIONINFOW>() as u32,
        ..OSVERSIONINFOW::default()
    };
    // SAFETY: The structure is sized and owned by this frame.
    if unsafe { RtlGetVersion(&raw mut info) } == 0 {
        info.dwBuildNumber
    } else {
        0
    }
}

/// Fails with a clear message when this Windows cannot capture one program.
pub fn check_app_capture() -> Result<()> {
    let build = os_build();
    if build < PROCESS_LOOPBACK_BUILD {
        bail!(
            "capturing one application needs Windows 10 version 2004 (build {PROCESS_LOOPBACK_BUILD}) or later; this is build {build}"
        );
    }
    Ok(())
}

/// What the mix clock does with its output.
pub struct MixOptions {
    /// Session rate of the mix.
    pub rate: u32,
    /// Live levels; the interface changes them while the mix runs.
    pub controls: MixControls,
    /// Receives meters about 30 times each second.
    pub meters: Option<MeterSink>,
    /// Receives messages about sources that fail.
    pub notices: Option<NoticeSink>,
    /// Folder and file name prefix of own-track files. `None` writes none.
    pub tracks: Option<(PathBuf, String)>,
    /// While true the mix is dropped instead of delivered or written.
    pub paused: Arc<AtomicBool>,
    /// Sends mixed blocks to [`MixRunner::blocks`]. A monitor sets false.
    pub deliver: bool,
}

/// A running mix: one capture thread per source and one clock thread.
pub struct MixRunner {
    /// Mixed blocks in time order.
    blocks: Receiver<MixBlock>,
    /// Stops every thread.
    stop: Arc<AtomicBool>,
    /// The clock thread; it returns the own-track files.
    clock: Option<JoinHandle<Result<Vec<TrackFile>>>>,
    /// The capture threads.
    captures: Vec<JoinHandle<()>>,
}

/// A source with its program resolved to a process.
#[derive(Clone, Debug)]
struct Resolved {
    /// Source name for messages.
    name: String,
    /// What it captures.
    kind: SourceKind,
    /// Endpoint id for a device.
    target: Option<String>,
    /// Process of a program source.
    pid: Option<u32>,
}

impl MixRunner {
    /// Opens every source and starts mixing. A source that cannot open plays
    /// silence and is reported through `notices`; when no source opens at
    /// all, the start fails.
    pub fn start(plan: &MixPlan, options: MixOptions) -> Result<Self> {
        if plan.sources.is_empty() {
            bail!("the mix has no sources; add one in the mixer");
        }
        let notice = |text: String| {
            if let Some(notices) = &options.notices {
                notices(text);
            }
        };
        let stop = Arc::new(AtomicBool::new(false));
        let rate = options.rate;
        let mut rings = Vec::new();
        let mut captures = Vec::new();
        let mut waiting = Vec::new();
        let mut failures = Vec::new();
        for source in &plan.sources {
            let ring = SourceRing::shared(rate);
            rings.push(Arc::clone(&ring));
            let resolved = match resolve(source.kind, source.target.as_deref(), &source.name) {
                Ok(resolved) => resolved,
                Err(error) => {
                    failures.push(format!("{}: {error:#}", source.name));
                    continue;
                }
            };
            let (ready, opened) = bounded(1);
            let stop = Arc::clone(&stop);
            let notices = options.notices.clone();
            let name = source.name.clone();
            let handle = thread::Builder::new()
                .name(format!("mix source {}", source.id))
                .spawn(move || capture_thread(&resolved, rate, &ring, &stop, &ready, notices))
                .context("could not start an audio source thread")?;
            captures.push(handle);
            waiting.push((name, opened));
        }
        let deadline = Instant::now() + OPEN_WAIT;
        let mut opened_any = false;
        for (name, opened) in waiting {
            let left = deadline.saturating_duration_since(Instant::now());
            match opened.recv_timeout(left) {
                Ok(Ok(())) => opened_any = true,
                Ok(Err(error)) => failures.push(format!("{name}: {error:#}")),
                Err(_) => failures.push(format!("{name}: the device did not answer")),
            }
        }
        if !opened_any {
            stop.store(true, Ordering::Relaxed);
            for capture in captures {
                let _ = capture.join();
            }
            bail!("no audio source could start. {}", failures.join("; "));
        }
        for failure in failures {
            notice(format!("Recording silence for {failure}"));
        }

        let mut writers = Vec::new();
        let mut used = HashSet::new();
        for source in &plan.sources {
            let writer = match (&options.tracks, source.own_track) {
                (Some((folder, prefix)), true) => {
                    let path = track_path(folder, prefix, &source.name, &mut used);
                    match WavWriter::create(&path, rate) {
                        Ok(writer) => Some(writer),
                        Err(error) => {
                            notice(format!("{}: no own track: {error:#}", source.name));
                            None
                        }
                    }
                }
                _ => None,
            };
            writers.push(writer);
        }

        let (sender, blocks) = unbounded();
        let ids: Vec<String> = plan
            .sources
            .iter()
            .map(|source| source.id.clone())
            .collect();
        let names: Vec<String> = plan
            .sources
            .iter()
            .map(|source| source.name.clone())
            .collect();
        let clock_stop = Arc::clone(&stop);
        let clock = thread::Builder::new()
            .name("mix clock".to_owned())
            .spawn(move || {
                run_clock(
                    &ids,
                    &names,
                    &rings,
                    writers,
                    &options,
                    options.deliver.then_some(sender),
                    &clock_stop,
                )
            })
            .context("could not start the mix clock")?;
        Ok(Self {
            blocks,
            stop,
            clock: Some(clock),
            captures,
        })
    }

    /// Mixed blocks in time order.
    #[must_use]
    pub const fn blocks(&self) -> &Receiver<MixBlock> {
        &self.blocks
    }

    /// Stops every source, hands the last blocks to `sink`, and returns
    /// the finished own-track files.
    pub fn finish(
        mut self,
        mut sink: impl FnMut(MixBlock) -> Result<()>,
    ) -> Result<Vec<TrackFile>> {
        self.stop.store(true, Ordering::Relaxed);
        let tracks = self.clock.take().map_or_else(
            || Ok(Vec::new()),
            |clock| {
                clock
                    .join()
                    .map_err(|_| anyhow!("the mix clock stopped unexpectedly"))?
            },
        );
        for block in self.blocks.try_iter() {
            sink(block)?;
        }
        for capture in self.captures.drain(..) {
            let _ = capture.join();
        }
        tracks
    }
}

impl Drop for MixRunner {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        if let Some(clock) = self.clock.take() {
            let _ = clock.join();
        }
        for capture in self.captures.drain(..) {
            let _ = capture.join();
        }
    }
}

/// Chooses a new own-track file name in the folder.
fn track_path(folder: &Path, prefix: &str, name: &str, used: &mut HashSet<PathBuf>) -> PathBuf {
    let stem = file_stem(name);
    for index in 1..1_000 {
        let file = if index == 1 {
            format!("{prefix}-{stem}.wav")
        } else {
            format!("{prefix}-{stem}-{index}.wav")
        };
        let path = folder.join(file);
        if !path.exists() && used.insert(path.clone()) {
            return path;
        }
    }
    folder.join(format!("{prefix}-{stem}-{}.wav", std::process::id()))
}

/// The clock thread: pulls every ring on the system timer, mixes, writes
/// own tracks, and delivers the sum.
fn run_clock(
    ids: &[String],
    names: &[String],
    rings: &[SharedRing],
    mut writers: Vec<Option<WavWriter>>,
    options: &MixOptions,
    sender: Option<Sender<MixBlock>>,
    stop: &AtomicBool,
) -> Result<Vec<TrackFile>> {
    let rate = options.rate;
    let mut mixer = Mixer::with_rate(ids.to_vec(), rate);
    // No generation yet: the first tick takes every chain.
    let mut effects_seen = u64::MAX;
    let mut inputs = vec![Vec::new(); rings.len()];
    let started = Instant::now();
    let mut mixed = 0_u64;
    // The first ring target of output is the time sources need to prime.
    // Dropping it keeps the mix on time against a video clock.
    let mut skip = frames_in(RING_TARGET_MS, rate);
    let meter_frames = u64::from(rate / METERS_PER_SECOND).max(1);
    let largest = frames_in(500, rate) as u64;
    while !stop.load(Ordering::Relaxed) {
        thread::sleep(CLOCK_TICK);
        let due_total = (started.elapsed().as_secs_f64() * f64::from(rate)) as u64;
        let mut due = due_total.saturating_sub(mixed);
        mixed = due_total;
        if due > largest {
            // The thread was held up (a suspended machine): skip the time.
            due = largest;
        }
        if due == 0 {
            continue;
        }
        let frames = due as usize;
        for (ring, input) in rings.iter().zip(inputs.iter_mut()) {
            ring.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .pull(frames, input);
        }
        // Insert effects change seldom; the chains rebuild only after a change
        // and keep the state of every effect that stays.
        if let Some((generation, lists)) = options.controls.effects_since(effects_seen, ids) {
            effects_seen = generation;
            for (index, list) in lists.iter().enumerate() {
                mixer.set_effects(index, list);
            }
        }
        let levels = options.controls.levels(ids);
        let mut block = mixer.mix(&inputs, &levels, frames);
        if mixer.meter_frames() >= meter_frames {
            let meters = mixer.take_meters();
            if let Some(sink) = &options.meters {
                sink(&meters);
            }
        }
        if options.paused.load(Ordering::Relaxed) {
            continue;
        }
        if skip > 0 {
            let cut = skip.min(block.frames());
            skip -= cut;
            block.left.drain(..cut);
            block.right.drain(..cut);
            for track in &mut block.sources {
                track.drain(..cut);
            }
            if block.frames() == 0 {
                continue;
            }
        }
        for (index, (writer, track)) in writers.iter_mut().zip(&block.sources).enumerate() {
            if let Some(active) = writer
                && let Err(error) = active.write(track)
            {
                if let Some(notices) = &options.notices {
                    notices(format!("{}: own track stopped: {error:#}", names[index]));
                }
                *writer = None;
            }
        }
        if let Some(sender) = &sender {
            block.sources.clear();
            if sender.send(block).is_err() {
                break;
            }
        }
    }
    let mut tracks = Vec::new();
    for (index, writer) in writers.into_iter().enumerate() {
        if let Some(writer) = writer {
            let (path, frames) = writer.finish(rate)?;
            tracks.push(TrackFile {
                source_id: ids[index].clone(),
                name: names[index].clone(),
                path,
                frames,
            });
        }
    }
    Ok(tracks)
}

/// Resolves a program source to its process at record start.
fn resolve(kind: SourceKind, target: Option<&str>, name: &str) -> Result<Resolved> {
    let pid = if kind.is_process() {
        check_app_capture()?;
        let exe = target.ok_or_else(|| anyhow!("no application was chosen"))?;
        let pid = find_app_process(exe)?;
        if pid.is_none() && kind == SourceKind::App {
            bail!("{exe} is not running");
        }
        pid
    } else {
        None
    };
    Ok(Resolved {
        name: name.to_owned(),
        kind,
        target: target.map(str::to_owned),
        pid,
    })
}

/// One open, started WASAPI capture stream.
struct OpenStream {
    /// The client; stopped on drop.
    client: IAudioClient,
    /// Reads packets.
    capture: IAudioCaptureClient,
    /// Signalled when a packet is ready.
    event: HANDLE,
    /// Decodes the stream format.
    format: SourceFormat,
    /// MMCSS registration of the thread.
    mmcss: Option<HANDLE>,
}

impl Drop for OpenStream {
    fn drop(&mut self) {
        let _ = unsafe { self.client.Stop() };
        if let Some(handle) = self.mmcss {
            let _ = unsafe { AvRevertMmThreadCharacteristics(handle) };
        }
        let _ = unsafe { CloseHandle(self.event) };
    }
}

/// Runs one source until the mix stops.
fn capture_thread(
    source: &Resolved,
    rate: u32,
    ring: &SharedRing,
    stop: &AtomicBool,
    ready: &Sender<Result<()>>,
    notices: Option<NoticeSink>,
) {
    let _com = match ComGuard::new() {
        Ok(com) => com,
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };
    let stream = match open_stream(source, rate) {
        Ok(stream) => stream,
        Err(error) => {
            let _ = ready.send(Err(error));
            return;
        }
    };
    let _ = ready.send(Ok(()));
    if let Err(error) = pump(&stream, rate, ring, stop)
        && let Some(notices) = notices
    {
        notices(format!("{} stopped: {error:#}", source.name));
    }
}

/// Opens and starts the stream of one source.
fn open_stream(source: &Resolved, rate: u32) -> Result<OpenStream> {
    let (client, format, flags, buffer, mix) = match (source.kind, source.pid) {
        (SourceKind::App, Some(pid)) => process_client(pid, true, rate)?,
        (SourceKind::ExceptApp, Some(pid)) => process_client(pid, false, rate)?,
        (SourceKind::Input, None) if source.target.is_none() => {
            let (client, mix) = default_capture_client()?;
            let format = unsafe { SourceFormat::from_wave(mix.0) }?;
            (client, format, stream_flags(false), 0, Some(mix))
        }
        // An output device; "everything except" a program that is not
        // running is the whole default output.
        _ => {
            let (client, mix, loopback) = open_audio_client(source.target.as_deref())?;
            let format = unsafe { SourceFormat::from_wave(mix.0) }?;
            (client, format, stream_flags(loopback), 0, Some(mix))
        }
    };
    let wave = match &mix {
        Some(mix) => mix.0.cast_const(),
        None => ptr::null(),
    };
    let own_wave = float_stereo(rate);
    let wave = if wave.is_null() {
        &raw const own_wave
    } else {
        wave
    };
    let event = unsafe { CreateEventW(None, false, false, None) }?;
    let started = (|| -> Result<(IAudioCaptureClient, Option<HANDLE>)> {
        unsafe {
            client
                .Initialize(AUDCLNT_SHAREMODE_SHARED, flags, buffer, 0, wave, None)
                .map_err(|error| {
                    if error.code() == AUDCLNT_E_DEVICE_INVALIDATED {
                        anyhow!("the device was disconnected or disabled")
                    } else {
                        anyhow::Error::new(error).context("could not open the stream")
                    }
                })?;
            client.SetEventHandle(event)?;
        }
        let capture: IAudioCaptureClient = unsafe { client.GetService() }?;
        let mut task = 0;
        let mmcss = unsafe { AvSetMmThreadCharacteristicsW(w!("Audio"), &raw mut task) }.ok();
        unsafe { client.Start() }?;
        Ok((capture, mmcss))
    })();
    match started {
        Ok((capture, mmcss)) => Ok(OpenStream {
            client,
            capture,
            event,
            format,
            mmcss,
        }),
        Err(error) => {
            let _ = unsafe { CloseHandle(event) };
            Err(error)
        }
    }
}

/// Moves packets from WASAPI into the ring until the mix stops.
fn pump(stream: &OpenStream, rate: u32, ring: &SharedRing, stop: &AtomicBool) -> Result<()> {
    let mut converter = Converter::new(stream.format, rate);
    while !stop.load(Ordering::Relaxed) {
        let wait = unsafe { WaitForSingleObject(stream.event, 50) };
        if wait != WAIT_OBJECT_0 {
            // A removed endpoint stops signalling; ask it directly.
            match unsafe { stream.capture.GetNextPacketSize() } {
                Ok(_) => continue,
                Err(error) if error.code() == AUDCLNT_E_DEVICE_INVALIDATED => {
                    bail!("the device was disconnected or disabled")
                }
                Err(error) => return Err(error.into()),
            }
        }
        loop {
            let packet = match unsafe { stream.capture.GetNextPacketSize() } {
                Ok(packet) => packet,
                Err(error) if error.code() == AUDCLNT_E_DEVICE_INVALIDATED => {
                    bail!("the device was disconnected or disabled")
                }
                Err(error) => return Err(error.into()),
            };
            if packet == 0 {
                break;
            }
            let mut data = ptr::null_mut();
            let mut frames = 0;
            let mut flags = 0;
            unsafe {
                stream.capture.GetBuffer(
                    &raw mut data,
                    &raw mut frames,
                    &raw mut flags,
                    None,
                    None,
                )?;
            }
            let silent = flags & AUDCLNT_BUFFERFLAGS_SILENT.0 as u32 != 0 || data.is_null();
            let bytes = if silent {
                None
            } else {
                Some(unsafe {
                    std::slice::from_raw_parts(data, frames as usize * stream.format.block_align)
                })
            };
            let converted = converter.process(bytes, frames as usize, silent);
            unsafe { stream.capture.ReleaseBuffer(frames) }?;
            ring.lock()
                .unwrap_or_else(PoisonError::into_inner)
                .push(&converted.left, &converted.right);
        }
    }
    Ok(())
}

/// A 32-bit float stereo format at a rate, for per-process loopback.
fn float_stereo(rate: u32) -> WAVEFORMATEX {
    WAVEFORMATEX {
        wFormatTag: WAVE_FORMAT_IEEE_FLOAT as u16,
        nChannels: 2,
        nSamplesPerSec: rate,
        nAvgBytesPerSec: rate * 8,
        nBlockAlign: 8,
        wBitsPerSample: 32,
        cbSize: 0,
    }
}

/// The client type of [`open_stream`]: client, format, flags, buffer, and
/// the mix format it borrows.
type ClientParts = (IAudioClient, SourceFormat, u32, i64, Option<MixFormat>);

/// Opens the default microphone.
fn default_capture_client() -> Result<(IAudioClient, MixFormat)> {
    let enumerator: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }?;
    let endpoint = unsafe { enumerator.GetDefaultAudioEndpoint(eCapture, eConsole) }
        .context("no default microphone is available")?;
    let client: IAudioClient = unsafe { endpoint.Activate(CLSCTX_ALL, None) }?;
    let format = unsafe { client.GetMixFormat() }?;
    if format.is_null() {
        bail!("Windows returned an empty audio mix format");
    }
    Ok((client, MixFormat(format)))
}

/// Signals a channel when an asynchronous activation completes.
#[implement(IActivateAudioInterfaceCompletionHandler)]
struct Activation {
    /// Receives one message when the activation is done.
    done: Sender<()>,
}

impl IActivateAudioInterfaceCompletionHandler_Impl for Activation_Impl {
    fn ActivateCompleted(
        &self,
        _operation: Ref<IActivateAudioInterfaceAsyncOperation>,
    ) -> windows_core::Result<()> {
        let _ = self.done.try_send(());
        Ok(())
    }
}

/// Activates per-process loopback of a process tree, or of everything but it.
fn process_client(pid: u32, include: bool, rate: u32) -> Result<ClientParts> {
    check_app_capture()?;
    let params = AUDIOCLIENT_ACTIVATION_PARAMS {
        ActivationType: AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK,
        Anonymous: AUDIOCLIENT_ACTIVATION_PARAMS_0 {
            ProcessLoopbackParams: AUDIOCLIENT_PROCESS_LOOPBACK_PARAMS {
                TargetProcessId: pid,
                ProcessLoopbackMode: if include {
                    PROCESS_LOOPBACK_MODE_INCLUDE_TARGET_PROCESS_TREE
                } else {
                    PROCESS_LOOPBACK_MODE_EXCLUDE_TARGET_PROCESS_TREE
                },
            },
        },
    };
    // `PROPVARIANT` clears itself on drop, which would free the borrowed
    // blob; `ManuallyDrop` keeps it from doing so.
    let mut variant = std::mem::ManuallyDrop::new(PROPVARIANT::default());
    // SAFETY: The variant borrows `params` as a blob for the call below and
    // is never cleared, so nothing frees the borrowed memory.
    unsafe {
        let inner = &mut variant.Anonymous.Anonymous;
        inner.vt = VT_BLOB;
        inner.Anonymous.blob = BLOB {
            cbSize: std::mem::size_of::<AUDIOCLIENT_ACTIVATION_PARAMS>() as u32,
            pBlobData: (&raw const params).cast_mut().cast::<u8>(),
        };
    }
    let (done, finished) = bounded(1);
    let handler: IActivateAudioInterfaceCompletionHandler = Activation { done }.into();
    let operation = unsafe {
        ActivateAudioInterfaceAsync(
            VIRTUAL_AUDIO_DEVICE_PROCESS_LOOPBACK,
            &IAudioClient::IID,
            Some(&raw const *variant),
            &handler,
        )
    }
    .context("Windows refused application audio capture")?;
    finished
        .recv_timeout(OPEN_WAIT)
        .map_err(|_| anyhow!("Windows did not open application audio capture in time"))?;
    let mut result = HRESULT(0);
    let mut unknown: Option<IUnknown> = None;
    unsafe { operation.GetActivateResult(&raw mut result, &raw mut unknown) }?;
    result
        .ok()
        .context("Windows could not open application audio capture")?;
    let client: IAudioClient = unknown
        .ok_or_else(|| anyhow!("Windows returned no audio client"))?
        .cast()?;
    let own = float_stereo(rate);
    let format = unsafe { SourceFormat::from_wave(&raw const own) }?;
    let flags = AUDCLNT_STREAMFLAGS_LOOPBACK
        | AUDCLNT_STREAMFLAGS_EVENTCALLBACK
        | AUDCLNT_STREAMFLAGS_AUTOCONVERTPCM;
    Ok((client, format, flags, PROCESS_BUFFER, None))
}

/// One running process.
#[derive(Clone, Debug)]
pub(crate) struct ProcessEntry {
    /// Parent process id.
    pub(crate) parent: u32,
    /// Executable file name.
    pub(crate) exe: String,
}

/// Lists every running process.
pub(crate) fn processes() -> HashMap<u32, ProcessEntry> {
    let mut map = HashMap::new();
    let Ok(snapshot) = (unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) }) else {
        return map;
    };
    let mut entry = PROCESSENTRY32W {
        dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
        ..PROCESSENTRY32W::default()
    };
    let mut more = unsafe { Process32FirstW(snapshot, &raw mut entry) }.is_ok();
    while more {
        let length = entry
            .szExeFile
            .iter()
            .position(|unit| *unit == 0)
            .unwrap_or(entry.szExeFile.len());
        map.insert(
            entry.th32ProcessID,
            ProcessEntry {
                parent: entry.th32ParentProcessID,
                exe: String::from_utf16_lossy(&entry.szExeFile[..length]),
            },
        );
        more = unsafe { Process32NextW(snapshot, &raw mut entry) }.is_ok();
    }
    let _ = unsafe { CloseHandle(snapshot) };
    map
}

/// The top process of a program: walks up while the parent has the same file.
fn root_of(pid: u32, map: &HashMap<u32, ProcessEntry>) -> u32 {
    let mut current = pid;
    for _ in 0..64 {
        let Some(entry) = map.get(&current) else {
            break;
        };
        match map.get(&entry.parent) {
            Some(parent)
                if parent.exe.eq_ignore_ascii_case(&entry.exe) && entry.parent != current =>
            {
                current = entry.parent;
            }
            _ => break,
        }
    }
    current
}

/// Audio sessions on every active playback device: process id and whether
/// it plays now. Runs on the calling thread, which must be in COM.
fn sessions() -> Result<HashMap<u32, bool>> {
    let enumerator: IMMDeviceEnumerator =
        unsafe { CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL) }?;
    let collection = unsafe { enumerator.EnumAudioEndpoints(eRender, DEVICE_STATE_ACTIVE) }?;
    let mut found = HashMap::new();
    for index in 0..unsafe { collection.GetCount() }? {
        let Ok(endpoint) = (unsafe { collection.Item(index) }) else {
            continue;
        };
        let Ok(manager) = (unsafe { endpoint.Activate::<IAudioSessionManager2>(CLSCTX_ALL, None) })
        else {
            continue;
        };
        let Ok(list) = (unsafe { manager.GetSessionEnumerator() }) else {
            continue;
        };
        for session in 0..unsafe { list.GetCount() }.unwrap_or(0) {
            let Ok(control) = (unsafe { list.GetSession(session) }) else {
                continue;
            };
            let Ok(control2) = control.cast::<IAudioSessionControl2>() else {
                continue;
            };
            if unsafe { control2.IsSystemSoundsSession() } == S_OK {
                continue;
            }
            let Ok(pid) = (unsafe { control2.GetProcessId() }) else {
                continue;
            };
            if pid == 0 {
                continue;
            }
            let playing =
                unsafe { control.GetState() }.is_ok_and(|state| state == AudioSessionStateActive);
            *found.entry(pid).or_insert(false) |= playing;
        }
    }
    Ok(found)
}

/// Finds the process to capture for an executable name: the top process of
/// the program that plays now, else of one with a session, else any.
fn find_app_process(exe: &str) -> Result<Option<u32>> {
    let map = processes();
    let sessions = sessions().unwrap_or_default();
    let matches = |pid: &u32| {
        map.get(pid)
            .is_some_and(|entry| entry.exe.eq_ignore_ascii_case(exe))
    };
    let mut best: Option<(u8, u32)> = None;
    for (pid, playing) in &sessions {
        if matches(pid) {
            let rank = if *playing { 2 } else { 1 };
            if best.is_none_or(|(old, _)| rank > old) {
                best = Some((rank, root_of(*pid, &map)));
            }
        }
    }
    if let Some((_, pid)) = best {
        return Ok(Some(pid));
    }
    Ok(map
        .keys()
        .filter(|pid| matches(pid))
        .map(|pid| root_of(*pid, &map))
        .min())
}

/// Lists the programs with an audio session, playing ones first.
pub fn list_apps() -> Result<Vec<AudioApp>> {
    thread::scope(|scope| {
        scope
            .spawn(|| {
                let _com = ComGuard::new()?;
                let sessions = sessions()?;
                let map = processes();
                let titles = window_titles();
                let mut apps: Vec<AudioApp> = Vec::new();
                for (pid, playing) in sessions {
                    let exe = map.get(&pid).map_or_else(
                        || {
                            image_path(pid).and_then(|path| {
                                path.file_name()
                                    .map(|name| name.to_string_lossy().into_owned())
                            })
                        },
                        |entry| Some(entry.exe.clone()),
                    );
                    let Some(exe) = exe else {
                        continue;
                    };
                    if let Some(app) = apps
                        .iter_mut()
                        .find(|app| app.exe.eq_ignore_ascii_case(&exe))
                    {
                        app.playing |= playing;
                        continue;
                    }
                    let root = root_of(pid, &map);
                    let name = image_path(pid)
                        .and_then(|path| file_description(&path))
                        .unwrap_or_else(|| exe_stem(&exe));
                    let title = titles
                        .iter()
                        .find(|(owner, _)| {
                            map.get(owner)
                                .is_some_and(|entry| entry.exe.eq_ignore_ascii_case(&exe))
                        })
                        .map(|(_, title)| title.clone());
                    apps.push(AudioApp {
                        pid: root,
                        name,
                        exe,
                        playing,
                        title,
                    });
                }
                apps.sort_by(|a, b| {
                    b.playing
                        .cmp(&a.playing)
                        .then_with(|| a.name.to_lowercase().cmp(&b.name.to_lowercase()))
                });
                Ok(apps)
            })
            .join()
            .map_err(|_| anyhow!("the application scan stopped unexpectedly"))?
    })
}

/// A file name without `.exe`, for a program with no description.
fn exe_stem(exe: &str) -> String {
    let stem = exe
        .strip_suffix(".exe")
        .or_else(|| exe.strip_suffix(".EXE"))
        .unwrap_or(exe);
    let mut characters = stem.chars();
    characters.next().map_or_else(String::new, |first| {
        first.to_uppercase().chain(characters).collect()
    })
}

/// The full path of a process image.
fn image_path(pid: u32) -> Option<PathBuf> {
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) }.ok()?;
    let mut buffer = vec![0_u16; 1_024];
    let mut size = buffer.len() as u32;
    let result = unsafe {
        QueryFullProcessImageNameW(
            process,
            PROCESS_NAME_WIN32,
            PWSTR(buffer.as_mut_ptr()),
            &raw mut size,
        )
    };
    let _ = unsafe { CloseHandle(process) };
    result.ok()?;
    Some(PathBuf::from(String::from_utf16_lossy(
        &buffer[..size as usize],
    )))
}

/// The `FileDescription` of an executable, such as "Google Chrome".
fn file_description(path: &Path) -> Option<String> {
    let wide: Vec<u16> = path.as_os_str().encode_wide_null();
    let size = unsafe { GetFileVersionInfoSizeW(PCWSTR(wide.as_ptr()), None) };
    if size == 0 {
        return None;
    }
    let mut data = vec![0_u8; size as usize];
    unsafe { GetFileVersionInfoW(PCWSTR(wide.as_ptr()), None, size, data.as_mut_ptr().cast()) }
        .ok()?;
    let mut pointer: *mut c_void = ptr::null_mut();
    let mut length = 0_u32;
    let translation: Vec<u16> = "\\VarFileInfo\\Translation"
        .encode_utf16()
        .chain(Some(0))
        .collect();
    let found = unsafe {
        VerQueryValueW(
            data.as_ptr().cast(),
            PCWSTR(translation.as_ptr()),
            &raw mut pointer,
            &raw mut length,
        )
    };
    let mut candidates = Vec::new();
    if found.as_bool() && length >= 4 && !pointer.is_null() {
        let pair = unsafe { pointer.cast::<[u16; 2]>().read_unaligned() };
        candidates.push(format!("{:04x}{:04x}", pair[0], pair[1]));
    }
    candidates.extend(["040904b0".to_owned(), "040904e4".to_owned()]);
    for language in candidates {
        let key: Vec<u16> = format!("\\StringFileInfo\\{language}\\FileDescription")
            .encode_utf16()
            .chain(Some(0))
            .collect();
        let mut text: *mut c_void = ptr::null_mut();
        let mut units = 0_u32;
        let found = unsafe {
            VerQueryValueW(
                data.as_ptr().cast(),
                PCWSTR(key.as_ptr()),
                &raw mut text,
                &raw mut units,
            )
        };
        if found.as_bool() && units > 1 && !text.is_null() {
            let slice = unsafe { std::slice::from_raw_parts(text.cast::<u16>(), units as usize) };
            let end = slice
                .iter()
                .position(|unit| *unit == 0)
                .unwrap_or(slice.len());
            let description = String::from_utf16_lossy(&slice[..end]).trim().to_owned();
            if !description.is_empty() {
                return Some(description);
            }
        }
    }
    None
}

/// Adds a terminating zero to a wide path.
trait EncodeWideNull {
    /// The path as UTF-16 with a zero at the end.
    fn encode_wide_null(&self) -> Vec<u16>;
}

impl EncodeWideNull for std::ffi::OsStr {
    fn encode_wide_null(&self) -> Vec<u16> {
        use std::os::windows::ffi::OsStrExt;
        self.encode_wide().chain(Some(0)).collect()
    }
}

/// Titles of visible top-level windows with the process that owns each.
fn window_titles() -> Vec<(u32, String)> {
    unsafe extern "system" fn visit(window: HWND, data: LPARAM) -> BOOL {
        // SAFETY: `data` is the vector passed to EnumWindows below, alive
        // for the whole enumeration.
        let titles = unsafe { &mut *(data.0 as *mut Vec<(u32, String)>) };
        if unsafe { IsWindowVisible(window) }.as_bool()
            && !unsafe { GetWindow(window, GW_OWNER) }.is_ok_and(|owner| !owner.0.is_null())
        {
            let mut buffer = [0_u16; 256];
            let length = unsafe { GetWindowTextW(window, &mut buffer) };
            if length > 0 {
                let mut pid = 0;
                unsafe { GetWindowThreadProcessId(window, Some(&raw mut pid)) };
                titles.push((pid, String::from_utf16_lossy(&buffer[..length as usize])));
            }
        }
        true.into()
    }
    let mut titles: Vec<(u32, String)> = Vec::new();
    let _ = unsafe { EnumWindows(Some(visit), LPARAM(&raw mut titles as isize)) };
    titles
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_windows_build_is_known() {
        assert!(os_build() >= 10_240, "build {}", os_build());
    }

    #[test]
    fn the_process_loopback_format_is_float_stereo() {
        let wave = float_stereo(48_000);
        let format = unsafe { SourceFormat::from_wave(&raw const wave) }.unwrap();
        assert_eq!(format.channels, 2);
        assert_eq!(format.sample_rate, 48_000);
        assert_eq!(format.block_align, 8);
    }

    #[test]
    fn a_resampled_source_reaches_the_ring_at_the_session_rate() {
        // A 44.1 kHz mono float source: one second becomes one second at 48 kHz,
        // the same on both sides.
        let wave = WAVEFORMATEX {
            wFormatTag: WAVE_FORMAT_IEEE_FLOAT as u16,
            nChannels: 1,
            nSamplesPerSec: 44_100,
            nAvgBytesPerSec: 44_100 * 4,
            nBlockAlign: 4,
            wBitsPerSample: 32,
            cbSize: 0,
        };
        let format = unsafe { SourceFormat::from_wave(&raw const wave) }.unwrap();
        let mut converter = Converter::new(format, 48_000);
        let bytes: Vec<u8> = (0..44_100)
            .flat_map(|index| (((index % 100) as f32 / 100.0) - 0.5).to_le_bytes())
            .collect();
        let mut frames = 0;
        for chunk in bytes.chunks(441 * 4) {
            let block = converter.process(Some(chunk), chunk.len() / 4, false);
            assert_eq!(block.left, block.right, "mono is up-mixed to both sides");
            frames += block.left.len();
        }
        frames += converter.flush().left.len();
        assert!((47_990..=48_010).contains(&frames), "{frames} frames");
    }

    #[test]
    fn track_names_do_not_collide() {
        let directory = tempfile::tempdir().unwrap();
        let mut used = HashSet::new();
        let first = track_path(directory.path(), "take", "Mic", &mut used);
        let second = track_path(directory.path(), "take", "Mic", &mut used);
        assert_ne!(first, second);
        assert!(first.ends_with("take-mic.wav"));
    }

    #[test]
    fn executable_stems_read_as_names() {
        assert_eq!(exe_stem("spotify.exe"), "Spotify");
        assert_eq!(exe_stem("Discord.EXE"), "Discord");
    }

    #[test]
    #[ignore = "lists the real programs and devices of this machine"]
    fn lists_applications_and_devices() {
        let apps = list_apps().unwrap();
        for app in &apps {
            println!(
                "{:>6} {:<28} {:<24} playing={} title={:?}",
                app.pid, app.name, app.exe, app.playing, app.title
            );
        }
        for device in crate::audio::list_devices().unwrap() {
            println!("{:?} {} {}", device.kind, device.name, device.id);
        }
        println!(
            "build {} app capture: {:?}",
            os_build(),
            check_app_capture()
        );
    }

    #[test]
    #[ignore = "records two seconds from the real default devices"]
    fn mixes_real_sources_for_two_seconds() {
        use crate::audio::mixer::{MixSource, SourceLevel};
        use windows::Win32::{
            Foundation::FILETIME,
            System::Threading::{GetCurrentProcess, GetProcessTimes},
        };
        let source = |id: &str, kind, target: Option<&str>| MixSource {
            id: id.into(),
            kind,
            target: target.map(str::to_owned),
            name: id.into(),
            level: SourceLevel::default(),
            own_track: true,
            effects: Vec::new(),
        };
        // Set RECORD_TEST_APP to an executable that has an audio session.
        let app = std::env::var("RECORD_TEST_APP").unwrap_or_else(|_| "firefox.exe".into());
        let only = std::env::var("RECORD_TEST_ONLY").unwrap_or_default();
        let plan = MixPlan {
            sources: vec![
                source("desktop", SourceKind::Output, None),
                source("mic", SourceKind::Input, None),
                source("app", SourceKind::App, Some(&app)),
                source("except", SourceKind::ExceptApp, Some(&app)),
            ]
            .into_iter()
            .filter(|source| only.is_empty() || only.split(',').any(|id| id == source.id))
            .collect(),
        };
        let expected = plan.sources.len();
        let cpu = || {
            let (mut a, mut b, mut kernel, mut user) = (
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
                FILETIME::default(),
            );
            unsafe {
                GetProcessTimes(
                    GetCurrentProcess(),
                    &raw mut a,
                    &raw mut b,
                    &raw mut kernel,
                    &raw mut user,
                )
            }
            .unwrap();
            let time =
                |t: FILETIME| (u64::from(t.dwHighDateTime) << 32) | u64::from(t.dwLowDateTime);
            Duration::from_nanos((time(kernel) + time(user)) * 100)
        };
        let cpu_before = cpu();
        let wall = Instant::now();
        let directory = tempfile::tempdir().unwrap();
        let runner = MixRunner::start(
            &plan,
            MixOptions {
                rate: 48_000,
                controls: MixControls::from_plan(&plan),
                meters: None,
                notices: Some(Arc::new(|text| println!("notice: {text}"))),
                tracks: Some((directory.path().to_path_buf(), "test".into())),
                paused: Arc::new(AtomicBool::new(false)),
                deliver: true,
            },
        )
        .unwrap();
        thread::sleep(Duration::from_secs(2));
        let mut frames = 0;
        let tracks = runner
            .finish(|block| {
                frames += block.frames();
                Ok(())
            })
            .unwrap();
        let used = cpu() - cpu_before;
        println!(
            "mixed {frames} frames, tracks {tracks:?}; CPU {:?} over {:?} = {:.2}% of one core",
            used,
            wall.elapsed(),
            used.as_secs_f64() / wall.elapsed().as_secs_f64() * 100.0
        );
        assert!(frames > 80_000);
        assert_eq!(tracks.len(), expected);
    }
}

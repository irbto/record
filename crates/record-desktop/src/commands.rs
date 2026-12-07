//! The commands that the interface calls and the events it receives.
//!
//! Every command runs away from the window thread, so a slow disk or a slow
//! registry query never freezes the window.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex, MutexGuard,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread,
    time::{Duration, Instant, SystemTime},
};

use record_core::{
    audio::DeviceKind,
    glance::glance,
    screenshot::{
        CaptureMode, MonitorChoice, copy_file_to_clipboard, edit_saved_image,
        events::{CaptureHub, HubEvent, HubRequest, HubSettings},
        format::{ImageFormat, is_image_file, jpeg, viewable_bytes},
        history::list_history,
        hotkeys::{Chord, HotkeyId, conflict, hotkey_states},
        hub::Hub,
        saved::{
            SavedSettings, autostart_enabled, parse_countdown, parse_sdr_white, parse_seconds,
            set_autostart_line,
        },
        upload::{
            PRESETS, Preset, import_sxcu, list_destinations, read_setting, set_default_destination,
            write_setting,
        },
    },
    shell,
    video::{OverlayPatches, PATCH_SLOTS, VideoOverlay, VideoPatch, enumerate_monitors},
};
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow, ipc::Response};

use crate::{
    editing::EditState,
    engines::{VIDEO_BITRATE, VideoScene, default_folder},
    files::{FILE_LIMIT, file_entry, recent_files, session_within, within},
    payload::{
        AudioDevice, Destination, FileEntry, HotkeyInfo, Mode, Monitor, ShotUpdate, Snapshot,
        file_name,
    },
    recording::{self, Recordings},
    tray::Activity,
};

/// Event that carries the updates of an audio recording.
pub(crate) const SOUND_EVENT: &str = "sound";
/// Event that carries the updates of a video recording.
pub(crate) const VIDEO_EVENT: &str = "video";
/// Event that carries the reports of the screenshot engine.
const SHOTS_EVENT: &str = "shots";
/// Event that carries the state of every global hotkey.
const HOTKEYS_EVENT: &str = "hotkeys";
/// Event that tells the interface that the window waits for a file.
const CLOSING_EVENT: &str = "closing";
/// Label of the only window.
pub(crate) const MAIN_WINDOW: &str = "main";
/// Time that Windows needs to move a minimized window off the screen.
pub(crate) const MINIMIZE_TIME: Duration = Duration::from_millis(300);
/// Longest wait for the capture thread to register changed hotkeys.
const HOTKEY_WAIT: Duration = Duration::from_millis(500);
/// Settings file that holds the JSON text of the interface.
const UI_SETTING: &str = "desktop-ui.json";
/// Largest size of the JSON text of the interface in bytes.
const UI_SETTING_LIMIT: usize = 64 * 1_024;
/// Longest edge of the live monitor preview in pixels.
const PREVIEW_EDGE: u32 = 1_280;
/// JPEG quality of the live monitor preview.
const PREVIEW_QUALITY: u8 = 80;
/// Settings file that holds the close-to-tray switch.
const TRAY_SETTING: &str = "desktop-close-to-tray.txt";
/// Settings file that holds the endpoint id of the audio recorder's
/// device. Empty or missing means the default playback device.
const AUDIO_DEVICE_SETTING: &str = "desktop-audio-device.txt";
/// Argument that starts the program without showing its window.
pub const HIDDEN_ARGUMENT: &str = "--hidden";
/// Argument that asks the running program to save its work and exit.
pub const QUIT_ARGUMENT: &str = "--quit";

/// Everything the commands share.
pub struct AppState {
    /// Screenshot choices, shared with the capture thread.
    pub(crate) settings: Arc<HubSettings>,
    /// The capture thread, or the reason it did not start.
    hub: Result<Hub, String>,
    /// The recordings that run now.
    pub(crate) running: Mutex<Recordings>,
    /// The program exits when every running recording has saved its file.
    pub(crate) closing: AtomicBool,
    /// The region selector is open.
    pub(crate) selecting: AtomicBool,
    /// The close button hides the window and the program stays in the tray.
    close_to_tray: AtomicBool,
    /// Reports whether the tray starts at sign-in.
    autostart: AtomicBool,
    /// Registration result of each global hotkey.
    hotkeys: Mutex<[bool; 5]>,
    /// Number of hotkey reports from the capture thread so far.
    hotkey_reports: AtomicU64,
    /// Reports whether auto capture runs now.
    auto_active: AtomicBool,
    /// Label of the window that moved out of the way of a capture and must
    /// come back.
    restore: Mutex<Option<String>>,
    /// Overlay and bit rate of the next video recordings.
    pub(crate) video_scene: Mutex<VideoScene>,
    /// Endpoint id of the audio recorder's device. `None` is the default
    /// playback device in loopback.
    pub(crate) audio_device: Mutex<Option<String>>,
}

/// Locks a mutex and keeps its value after a panic on another thread.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl AppState {
    /// Loads the stored choices and starts the screenshot engine.
    #[must_use]
    pub fn start() -> Self {
        let settings = Arc::new(HubSettings::from_saved(&SavedSettings::load()));
        let hub =
            Hub::start_with_video(Arc::clone(&settings)).map_err(|error| format!("{error:#}"));
        Self {
            settings,
            hub,
            running: Mutex::new(Recordings::default()),
            closing: AtomicBool::new(false),
            selecting: AtomicBool::new(false),
            close_to_tray: AtomicBool::new(
                read_setting(TRAY_SETTING).is_none_or(|text| text.trim() != "false"),
            ),
            autostart: AtomicBool::new(autostart_enabled()),
            hotkeys: Mutex::new([false; 5]),
            hotkey_reports: AtomicU64::new(0),
            auto_active: AtomicBool::new(false),
            restore: Mutex::new(None),
            video_scene: Mutex::new(VideoScene::default()),
            audio_device: Mutex::new(stored_audio_device(read_setting(AUDIO_DEVICE_SETTING))),
        }
    }

    /// Returns the folders whose files the interface may open. The flag
    /// marks the folder whose files may lie one folder deeper.
    pub(crate) fn folders(&self) -> [(PathBuf, bool); 3] {
        [
            (self.settings.options().directory, false),
            (default_folder(Mode::Audio), true),
            (default_folder(Mode::Video), false),
        ]
    }

    /// Returns the pause switch of the running audio recording.
    ///
    /// The clip preview holds the audio recording with it, because the
    /// recording would capture the clip again.
    #[must_use]
    pub fn pause_switch(&self) -> Option<Arc<AtomicBool>> {
        lock(&self.running).audio_pause()
    }

    /// Reports which modes record now.
    #[must_use]
    pub fn activity(&self) -> Activity {
        lock(&self.running).activity()
    }

    /// Collects the state of every global hotkey for the interface.
    fn hotkey_infos(&self) -> Vec<HotkeyInfo> {
        hotkey_states(&self.settings.hotkeys(), *lock(&self.hotkeys))
            .into_iter()
            .map(|state| HotkeyInfo {
                id: state.id.name().to_owned(),
                label: state.id.label().to_owned(),
                keys: state.keys,
                enabled: state.enabled,
                registered: state.registered,
            })
            .collect()
    }

    /// Stores the hotkeys and asks the capture thread to register them.
    ///
    /// The call waits a moment for the result, so the returned state already
    /// tells which hotkeys Windows gave. A `hotkeys` event follows in any
    /// case.
    fn apply_hotkeys(&self) -> Result<Snapshot, String> {
        self.settings.store()?;
        if let Ok(hub) = &self.hub {
            let before = self.hotkey_reports.load(Ordering::Relaxed);
            hub.request(HubRequest::ReloadHotkeys);
            let started = Instant::now();
            while self.hotkey_reports.load(Ordering::Relaxed) == before
                && started.elapsed() < HOTKEY_WAIT
            {
                thread::sleep(Duration::from_millis(10));
            }
        }
        Ok(self.snapshot())
    }

    /// Returns the folder that holds the files of one mode.
    fn folder(&self, mode: Mode) -> PathBuf {
        match mode {
            Mode::Screenshot => self.settings.options().directory,
            Mode::Audio | Mode::Video => default_folder(mode),
        }
    }

    /// Checks a path from the interface against the listed folders.
    pub fn listed(&self, path: &str) -> Result<PathBuf, String> {
        within(&self.folders(), Path::new(path))
    }

    /// Stores the screenshot choices and returns the new state.
    fn stored(&self) -> Result<Snapshot, String> {
        self.settings.store()?;
        Ok(self.snapshot())
    }

    /// Collects every screenshot choice for the interface.
    fn snapshot(&self) -> Snapshot {
        let options = self.settings.options();
        let mut destinations: Vec<Destination> = PRESETS
            .iter()
            .map(|preset| {
                let ready = preset.ready();
                Destination {
                    id: preset.id.to_owned(),
                    name: preset.name.to_owned(),
                    note: if ready && preset.key_label.is_some() {
                        "ready".to_owned()
                    } else {
                        preset.note.to_owned()
                    },
                    key_label: preset.key_label.filter(|_| !ready).map(str::to_owned),
                    key_source: preset.key_source.to_owned(),
                }
            })
            .collect();
        destinations.extend(list_destinations().into_iter().map(|name| Destination {
            id: name.clone(),
            name,
            note: "custom uploader".to_owned(),
            key_label: None,
            key_source: String::new(),
        }));
        Snapshot {
            copy: self.settings.copy.load(Ordering::Relaxed),
            save: self.settings.save.load(Ordering::Relaxed),
            upload: self.settings.upload.load(Ordering::Relaxed),
            destination: self
                .settings
                .active_uploader()
                .map(|uploader| uploader.name),
            destinations,
            folder: options.directory.display().to_string(),
            format: options.format.name().to_owned(),
            formats: ImageFormat::ALL
                .iter()
                .map(|format| format.name().to_owned())
                .collect(),
            close_to_tray: self.close_to_tray(),
            audio_folder: default_folder(Mode::Audio).display().to_string(),
            video_folder: default_folder(Mode::Video).display().to_string(),
            delay_seconds: options.delay.as_secs_f32(),
            interval_seconds: options.auto_interval.as_secs_f32(),
            primary_monitor: options.monitor == MonitorChoice::Primary,
            sdr_white_nits: options.sdr_white_nits,
            autostart: self.autostart.load(Ordering::Relaxed),
            hotkeys: self.hotkey_infos(),
            countdown_seconds: self.settings.countdown_seconds.load(Ordering::Relaxed),
            running: lock(&self.running).modes(),
            auto_active: self.auto_active.load(Ordering::Relaxed),
            engine_error: self.hub.as_ref().err().cloned(),
            version: env!("CARGO_PKG_VERSION").to_owned(),
            audio_device: lock(&self.audio_device).clone(),
        }
    }

    /// Reports whether the close button hides the window to the tray.
    #[must_use]
    pub fn close_to_tray(&self) -> bool {
        self.close_to_tray.load(Ordering::Relaxed)
    }

    /// Asks every running recording to save its file before the program
    /// exits.
    ///
    /// Returns `false` when nothing records, so the program can exit at once.
    /// Otherwise the program exits when the last recording has ended.
    pub fn hold_window(&self) -> bool {
        let running = lock(&self.running);
        let held = running.stop_all();
        if held {
            self.closing.store(true, Ordering::Relaxed);
        }
        held
    }
}

/// Forwards the reports of the screenshot engine to the interface.
pub fn forward_captures(app: &AppHandle) {
    let state = app.state::<AppState>();
    let Ok(hub) = &state.hub else {
        return;
    };
    let events = hub.events().clone();
    let app = app.clone();
    let spawned = thread::Builder::new()
        .name("captures".to_owned())
        .spawn(move || {
            for event in events {
                let state = app.state::<AppState>();
                let update = match event {
                    // The report of every hotkey follows this one.
                    HubEvent::Ready(_) => continue,
                    HubEvent::Hotkeys(states) => {
                        let mut registered = [false; 5];
                        for hotkey in &states {
                            registered[hotkey.id.index()] = hotkey.registered;
                        }
                        *lock(&state.hotkeys) = registered;
                        state.hotkey_reports.fetch_add(1, Ordering::Relaxed);
                        let _ = app.emit(HOTKEYS_EVENT, state.hotkey_infos());
                        continue;
                    }
                    HubEvent::VideoHotkey(id) => {
                        recording::video_hotkey(&app, id);
                        continue;
                    }
                    HubEvent::Capturing => ShotUpdate::Capturing,
                    HubEvent::Finished(summary) => ShotUpdate::Finished {
                        file: summary.output.as_deref().map(file_name),
                        path: summary
                            .output
                            .as_deref()
                            .map(|path| path.display().to_string()),
                        width: summary.width,
                        height: summary.height,
                        url: summary.uploaded.map(|uploaded| uploaded.url),
                        copied: summary.copied,
                        hdr_nits: summary.hdr.then_some(summary.sdr_white_nits),
                        error: summary
                            .upload_error
                            .map(|error| format!("Upload failed: {error}"))
                            .or(summary
                                .clipboard_error
                                .map(|error| format!("Clipboard failed: {error}"))),
                    },
                    HubEvent::Cancelled => ShotUpdate::Cancelled,
                    HubEvent::Failed(error) => ShotUpdate::Failed { error },
                    HubEvent::Auto(active) => {
                        state.auto_active.store(active, Ordering::Relaxed);
                        ShotUpdate::Auto { active }
                    }
                    // Only the tray menu sends this, and this program has none.
                    HubEvent::QuitRequested => continue,
                };
                let ended = matches!(
                    update,
                    ShotUpdate::Finished { .. } | ShotUpdate::Cancelled | ShotUpdate::Failed { .. }
                );
                if ended
                    && let Some(label) = lock(&state.restore).take()
                    && let Some(window) = app.get_webview_window(&label)
                {
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
                let _ = app.emit(SHOTS_EVENT, update);
            }
        });
    // Without this thread the captures still work. Only their reports are lost.
    drop(spawned);
}

/// Returns every screenshot choice and setting.
#[tauri::command(async)]
pub fn snapshot(state: State<'_, AppState>) -> Snapshot {
    state.snapshot()
}

/// Turns one switch on or off.
#[tauri::command(async)]
pub fn set_flag(state: State<'_, AppState>, name: &str, value: bool) -> Result<Snapshot, String> {
    let settings = &state.settings;
    match name {
        "copy" | "save" => {
            let (changed, other) = if name == "copy" {
                (&settings.copy, &settings.save)
            } else {
                (&settings.save, &settings.copy)
            };
            changed.store(value, Ordering::Relaxed);
            // An image always goes somewhere.
            if !value {
                other.store(true, Ordering::Relaxed);
            }
        }
        "upload" => {
            if value && settings.active_uploader().is_none() {
                return Err("Choose an upload destination first".to_owned());
            }
            settings.upload.store(value, Ordering::Relaxed);
        }
        "primaryMonitor" => {
            lock(&settings.options).monitor = if value {
                MonitorChoice::Primary
            } else {
                MonitorChoice::Pointer
            };
        }
        "autostart" => {
            // The sign-in entry starts this program in the tray.
            let line = if value {
                let program = std::env::current_exe()
                    .map_err(|error| format!("could not find this program: {error}"))?;
                Some(format!("\"{}\" {HIDDEN_ARGUMENT}", program.display()))
            } else {
                None
            };
            set_autostart_line(line.as_deref())?;
            state.autostart.store(value, Ordering::Relaxed);
        }
        "closeToTray" => {
            write_setting(TRAY_SETTING, if value { "true" } else { "false" })?;
            state.close_to_tray.store(value, Ordering::Relaxed);
        }
        _ => return Err(format!("{name} is not a switch")),
    }
    state.stored()
}

/// Changes one setting from its text form.
#[tauri::command(async)]
pub fn set_setting(
    state: State<'_, AppState>,
    name: &str,
    value: &str,
) -> Result<Snapshot, String> {
    let value = value.trim();
    let settings = &state.settings;
    match name {
        "folder" => {
            if value.is_empty() {
                return Err("Enter a folder path".to_owned());
            }
            fs::create_dir_all(value).map_err(|error| format!("could not use {value}: {error}"))?;
            lock(&settings.options).directory = PathBuf::from(value);
        }
        "delaySeconds" => {
            lock(&settings.options).delay = Duration::from_secs_f32(parse_seconds(value)?);
        }
        "intervalSeconds" => {
            lock(&settings.options).auto_interval = Duration::from_secs_f32(parse_seconds(value)?);
        }
        "sdrWhiteNits" => lock(&settings.options).sdr_white_nits = parse_sdr_white(value)?,
        "countdownSeconds" => settings
            .countdown_seconds
            .store(parse_countdown(value)?, Ordering::Relaxed),
        "format" => {
            lock(&settings.options).format = ImageFormat::parse(value)
                .ok_or_else(|| format!("{value} is not an image format"))?;
        }
        _ => return Err(format!("{name} is not a setting")),
    }
    state.stored()
}

/// Finds a global hotkey by the name that the interface uses.
fn hotkey_id(id: &str) -> Result<HotkeyId, String> {
    HotkeyId::parse(id).ok_or_else(|| format!("{id} is not a hotkey"))
}

/// Refuses a chord that another enabled hotkey already uses.
fn check_conflict(state: &AppState, id: HotkeyId, chord: Chord) -> Result<(), String> {
    match conflict(&state.settings.hotkeys(), id, chord) {
        Some(other) => Err(format!(
            "{} already uses {}",
            other.label(),
            chord.to_text()
        )),
        None => Ok(()),
    }
}

/// Changes the keys of one global hotkey from text such as `Ctrl+Shift+F8`.
#[tauri::command(async)]
pub fn set_hotkey(state: State<'_, AppState>, id: &str, keys: &str) -> Result<Snapshot, String> {
    let id = hotkey_id(id)?;
    let chord = Chord::parse(keys)?;
    if state.settings.hotkeys()[id.index()].enabled {
        check_conflict(&state, id, chord)?;
    }
    lock(&state.settings.hotkeys)[id.index()].chord = chord;
    state.apply_hotkeys()
}

/// Turns one global hotkey on or off.
#[tauri::command(async)]
pub fn set_hotkey_enabled(
    state: State<'_, AppState>,
    id: &str,
    enabled: bool,
) -> Result<Snapshot, String> {
    let id = hotkey_id(id)?;
    if enabled {
        check_conflict(&state, id, state.settings.hotkeys()[id.index()].chord)?;
    }
    lock(&state.settings.hotkeys)[id.index()].enabled = enabled;
    state.apply_hotkeys()
}

/// Makes a destination active and stores it. No destination turns uploads off.
#[tauri::command(async)]
pub fn select_destination(
    state: State<'_, AppState>,
    id: Option<&str>,
) -> Result<Snapshot, String> {
    match id {
        Some(id) => {
            state.settings.select_destination(id)?;
            set_default_destination(Some(id))?;
        }
        None => state.settings.upload.store(false, Ordering::Relaxed),
    }
    state.stored()
}

/// Stores the key of a built-in destination and makes it active.
#[tauri::command(async)]
pub fn save_key(state: State<'_, AppState>, id: &str, key: &str) -> Result<Snapshot, String> {
    let preset = Preset::find(id).ok_or_else(|| format!("{id} is not a built-in destination"))?;
    preset.save_key(key)?;
    select_destination(state, Some(preset.id))
}

/// Copies a `.sxcu` file into the uploaders folder and makes it active.
#[tauri::command(async)]
pub fn import_uploader(state: State<'_, AppState>, path: &str) -> Result<Snapshot, String> {
    let path = path.trim().trim_matches('"');
    if path.is_empty() {
        return Err("Enter the path of a .sxcu file".to_owned());
    }
    let name = import_sxcu(Path::new(path))?;
    select_destination(state, Some(&name))
}

/// Starts one screenshot. A delayed one waits for the stored delay first.
///
/// The window minimizes first, so it is not in its own picture and the
/// window below it is the active one. It returns when the capture ends.
#[tauri::command(async)]
pub fn capture(
    window: WebviewWindow,
    state: State<'_, AppState>,
    mode: &str,
    delayed: bool,
) -> Result<(), String> {
    let hub = state.hub.as_ref().map_err(Clone::clone)?;
    let mode = match mode {
        "region" => CaptureMode::Region,
        "fullscreen" => CaptureMode::Fullscreen,
        "window" => CaptureMode::Window,
        "monitor" => CaptureMode::Monitor,
        "last" => CaptureMode::LastRegion,
        _ => return Err(format!("{mode} is not a capture mode")),
    };
    if window.minimize().is_ok() {
        *lock(&state.restore) = Some(window.label().to_owned());
        thread::sleep(MINIMIZE_TIME);
    }
    hub.request(if delayed {
        HubRequest::Delayed(mode)
    } else {
        HubRequest::Capture(mode)
    });
    Ok(())
}

/// Opens one saved screenshot in the annotation overlay.
///
/// The window minimizes first and returns when the overlay closes. The
/// result arrives as a `shots` event, like a capture.
#[tauri::command(async)]
pub fn edit_screenshot(
    app: AppHandle,
    window: WebviewWindow,
    state: State<'_, AppState>,
    path: &str,
) -> Result<(), String> {
    let file = state.listed(path)?;
    if !is_image_file(&file) {
        return Err(format!("{} is not a screenshot", file_name(&file)));
    }
    let monitor = state.settings.options().monitor;
    let copy = state.settings.copy.load(Ordering::Relaxed);
    let minimized = window.minimize().is_ok();
    // The overlay owns a window, so it needs a thread of its own.
    thread::Builder::new()
        .name("screenshot-edit".to_owned())
        .spawn(move || {
            let _ = app.emit(SHOTS_EVENT, ShotUpdate::Capturing);
            if minimized {
                thread::sleep(MINIMIZE_TIME);
            }
            let update = match edit_saved_image(&file, monitor, copy) {
                Ok(Some(summary)) => ShotUpdate::Finished {
                    file: summary.output.as_deref().map(file_name),
                    path: summary
                        .output
                        .as_deref()
                        .map(|path| path.display().to_string()),
                    width: summary.width,
                    height: summary.height,
                    url: None,
                    copied: summary.copied,
                    hdr_nits: None,
                    error: summary
                        .clipboard_error
                        .map(|error| format!("Clipboard failed: {error}")),
                },
                Ok(None) => ShotUpdate::Cancelled,
                Err(error) => ShotUpdate::Failed {
                    error: format!("{error:#}"),
                },
            };
            if minimized {
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
            let _ = app.emit(SHOTS_EVENT, update);
        })
        .map(drop)
        .map_err(|error| format!("could not start the editor: {error}"))
}

/// Starts or stops auto capture.
#[tauri::command(async)]
pub fn toggle_auto(state: State<'_, AppState>) -> Result<(), String> {
    state
        .hub
        .as_ref()
        .map_err(Clone::clone)?
        .request(HubRequest::ToggleAuto);
    Ok(())
}

/// Lists the attached monitors for the video source list.
#[tauri::command(async)]
pub fn monitors() -> Result<Vec<Monitor>, String> {
    let monitors = enumerate_monitors().map_err(|error| format!("{error:#}"))?;
    Ok(monitors
        .into_iter()
        .map(|monitor| Monitor {
            index: monitor.index,
            width: monitor.width,
            height: monitor.height,
            primary: monitor.primary,
            left: monitor.left,
            top: monitor.top,
        })
        .collect())
}

/// Returns a small JPEG picture of one area of the desktop.
///
/// The interface asks for it a few times each second while the screen
/// capture screen is open. It shows the monitor before, during, and after a
/// recording, also when nothing on the monitor moves.
#[tauri::command(async)]
pub fn monitor_preview(left: i32, top: i32, width: u32, height: u32) -> Result<Response, String> {
    let picture =
        glance(left, top, width, height, PREVIEW_EDGE).map_err(|error| format!("{error:#}"))?;
    jpeg(&picture.rgb, picture.width, picture.height, PREVIEW_QUALITY)
        .map(Response::new)
        .map_err(|error| format!("{error:#}"))
}

/// Lists the saved files of one mode, newest first.
#[tauri::command(async)]
pub fn files(state: State<'_, AppState>, mode: Mode) -> Vec<FileEntry> {
    let now = SystemTime::now();
    if mode != Mode::Screenshot {
        // The parts and clips of an audio session lie in their own folder.
        return recent_files(
            &state.folder(mode),
            mode.extension(),
            mode == Mode::Audio,
            now,
        );
    }
    // Screenshots come in several formats.
    list_history(&state.folder(mode))
        .into_iter()
        .take(FILE_LIMIT)
        .map(|entry| {
            let size = fs::metadata(&entry.path).map_or(0, |metadata| metadata.len());
            file_entry(entry.name, &entry.path, entry.modified, size, now)
        })
        .collect()
}

/// Returns the bytes of one saved screenshot in a form the window can show.
#[tauri::command(async)]
pub fn picture(state: State<'_, AppState>, path: &str) -> Result<Response, String> {
    let file = state.listed(path)?;
    if !is_image_file(&file) {
        return Err(format!("{} is not a screenshot", file_name(&file)));
    }
    viewable_bytes(&file)
        .map(Response::new)
        .map_err(|error| format!("{error:#}"))
}

/// Shows one saved file in the file explorer.
///
/// The path may also be the folder of an audio session.
#[tauri::command(async)]
pub fn reveal(state: State<'_, AppState>, path: &str) -> Result<(), String> {
    let target = state.listed(path).or_else(|refusal| {
        session_within(&state.folders(), Path::new(path)).map_err(|_| refusal)
    })?;
    shell::reveal(&target).map_err(|error| format!("{error:#}"))
}

/// Opens one saved file with the program that Windows uses for it.
#[tauri::command(async)]
pub fn open_file(state: State<'_, AppState>, path: &str) -> Result<(), String> {
    let file = state.listed(path)?;
    shell::open(&file).map_err(|error| format!("{error:#}"))
}

/// Opens the folder that holds the files of one mode.
#[tauri::command(async)]
pub fn open_folder(state: State<'_, AppState>, mode: Mode) -> Result<(), String> {
    let folder = state.folder(mode);
    fs::create_dir_all(&folder)
        .map_err(|error| format!("could not create {}: {error}", folder.display()))?;
    shell::open(&folder).map_err(|error| format!("{error:#}"))
}

/// Moves one saved file to the Recycle Bin.
#[tauri::command(async)]
pub fn delete_file(
    state: State<'_, AppState>,
    edits: State<'_, EditState>,
    path: &str,
) -> Result<(), String> {
    let file = state.listed(path)?;
    shell::recycle(&file).map_err(|error| format!("{error:#}"))?;
    edits.forget_video(&file);
    Ok(())
}

/// Returns a small PNG picture of one saved file, at most `edge` pixels in
/// each direction.
///
/// Windows gives the picture that the file explorer shows for the file.
#[tauri::command(async)]
pub fn thumbnail(state: State<'_, AppState>, path: &str, edge: u32) -> Result<Response, String> {
    let file = state.listed(path)?;
    shell::thumbnail_png(&file, edge)
        .map(Response::new)
        .map_err(|error| format!("{error:#}"))
}

/// Returns the JSON text that the interface stored, or `{}`.
#[tauri::command(async)]
pub fn ui_settings() -> String {
    read_setting(UI_SETTING)
        .filter(|text| !text.trim().is_empty())
        .unwrap_or_else(|| "{}".to_owned())
}

/// Stores the JSON text of the interface. The program does not read it.
#[tauri::command(async)]
pub fn set_ui_settings(json: &str) -> Result<(), String> {
    if json.len() > UI_SETTING_LIMIT {
        return Err(format!(
            "The interface settings are larger than {} KB",
            UI_SETTING_LIMIT / 1_024
        ));
    }
    write_setting(UI_SETTING, json)
}

/// Reads the stored device id: blank text means the default device.
fn stored_audio_device(text: Option<String>) -> Option<String> {
    text.map(|text| text.trim().to_owned())
        .filter(|id| !id.is_empty())
}

/// Lists the audio devices the recorder can take sound from. Each call
/// scans again, so devices plugged in since show up.
#[tauri::command(async)]
pub fn audio_devices() -> Result<Vec<AudioDevice>, String> {
    let devices = record_core::audio::list_devices().map_err(|error| format!("{error:#}"))?;
    Ok(devices
        .into_iter()
        .map(|device| AudioDevice {
            id: device.id,
            name: device.name,
            kind: match device.kind {
                DeviceKind::Output => "output",
                DeviceKind::Input => "input",
            },
            is_default: device.is_default,
            channels: device.channels,
            sample_rate: device.sample_rate,
        })
        .collect())
}

/// Chooses the device of the next audio recordings and stores the choice.
/// `None` is the default playback device in loopback.
#[tauri::command(async)]
pub fn set_audio_device(
    app: AppHandle,
    state: State<'_, AppState>,
    mixer: State<'_, crate::mixer::MixerState>,
    id: Option<String>,
) -> Result<(), String> {
    let id = stored_audio_device(id);
    if let Some(id) = &id {
        let devices = record_core::audio::list_devices().map_err(|error| format!("{error:#}"))?;
        if !devices.iter().any(|device| &device.id == id) {
            return Err("That audio device is not connected".to_owned());
        }
    }
    write_setting(AUDIO_DEVICE_SETTING, id.as_deref().unwrap_or(""))?;
    // The one-device choice is a mix of that one device.
    crate::mixer::use_device(&app, &mixer, id.clone())?;
    *lock(&state.audio_device) = id;
    Ok(())
}

/// Places one saved screenshot on the clipboard.
#[tauri::command(async)]
pub fn copy_picture(state: State<'_, AppState>, path: &str) -> Result<(), String> {
    let file = state.listed(path)?;
    copy_file_to_clipboard(&file).map_err(|error| format!("{error:#}"))
}

/// Largest picture that the image editor may save, in pixels.
const SAVE_PIXEL_LIMIT: u64 = 16_384 * 16_384;

/// Writes the picture of the image editor and returns the path it went to.
///
/// The body holds packed RGB pixels. The headers name the listed screenshot
/// (`path`, percent-encoded), the size (`width`, `height`), and whether the
/// picture replaces the file or goes to a new `-edited` copy beside it
/// (`copy`: `1` or `0`). The picture keeps the format of the file.
#[tauri::command(async)]
pub fn save_picture(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<String, String> {
    let tauri::ipc::InvokeBody::Raw(rgb) = request.body() else {
        return Err("The picture arrived without its pixels".to_owned());
    };
    let header = |name: &str| {
        request
            .headers()
            .get(name)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| format!("The picture arrived without its {name}"))
    };
    let path = percent_decode(header("path")?)?;
    let number = |name: &str| {
        header(name)?
            .parse::<u32>()
            .map_err(|_| format!("The {name} of the picture is not a number"))
    };
    let (width, height) = (number("width")?, number("height")?);
    let copy = header("copy")? == "1";
    let pixels = u64::from(width) * u64::from(height);
    if width == 0 || height == 0 || pixels > SAVE_PIXEL_LIMIT {
        return Err(format!("A picture of {width} by {height} cannot be saved"));
    }
    if rgb.len() as u64 != pixels * 3 {
        return Err("The picture has the wrong number of pixels".to_owned());
    }
    let file = state.listed(&path)?;
    let format = ImageFormat::from_path(&file)
        .ok_or_else(|| format!("{} is not a screenshot", file_name(&file)))?;
    let target = if copy {
        edited_copy(&file, format)
    } else {
        file
    };
    let bytes = format
        .encode(rgb.clone(), width, height)
        .map_err(|error| format!("{error:#}"))?;
    // A partial file never takes the place of the old one.
    let partial = target.with_extension(format!("{}.part", format.extension()));
    fs::write(&partial, bytes)
        .and_then(|()| fs::rename(&partial, &target))
        .map_err(|error| {
            let _ = fs::remove_file(&partial);
            format!("Could not write {}: {error}", file_name(&target))
        })?;
    Ok(target.display().to_string())
}

/// Largest overlay PNG that `set_video_scene` accepts, in bytes.
const SCENE_BYTE_LIMIT: usize = 64 * 1024 * 1024;
/// Longest side of an overlay that `set_video_scene` accepts, in pixels.
const SCENE_SIDE_LIMIT: u32 = 8_192;
/// Bit rates that `set_video_scene` accepts, in bits per second.
const SCENE_BITRATES: std::ops::RangeInclusive<u32> = 2_000_000..=100_000_000;

/// Sets the overlay and bit rate of the video recordings that start next.
///
/// The body holds the overlay as PNG bytes, drawn over the recorded area and
/// stretched to it; an empty body records without overlay. The optional
/// `bitrate` header gives the H.264 bit rate in bits per second, clamped to
/// 2 to 100 Mbit/s; without it the default rate applies. A recording that
/// runs already keeps its scene.
#[tauri::command(async)]
pub fn set_video_scene(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<(), String> {
    let tauri::ipc::InvokeBody::Raw(png) = request.body() else {
        return Err("The scene arrived without its picture bytes".to_owned());
    };
    if png.len() > SCENE_BYTE_LIMIT {
        return Err("The scene picture is larger than 64 MB".to_owned());
    }
    let bitrate = match request.headers().get("bitrate") {
        None => VIDEO_BITRATE,
        Some(value) => value
            .to_str()
            .ok()
            .and_then(|text| text.trim().parse::<u64>().ok())
            .ok_or_else(|| "The bit rate of the scene is not a number".to_owned())?
            .clamp(
                u64::from(*SCENE_BITRATES.start()),
                u64::from(*SCENE_BITRATES.end()),
            ) as u32,
    };
    let overlay = scene_overlay(png)?.map(Arc::new);
    let slots = scene_slots(&request)?;
    *lock(&state.video_scene) = VideoScene {
        overlay,
        patches: slots,
        bitrate,
        // The pointer choice comes with each start; see `start_recording`.
        capture_cursor: true,
    };
    Ok(())
}

/// Decodes the still picture of a scene; none for an empty body.
pub(crate) fn scene_overlay(png: &[u8]) -> Result<Option<VideoOverlay>, String> {
    if png.is_empty() {
        return Ok(None);
    }
    if png.len() > SCENE_BYTE_LIMIT {
        return Err("The scene picture is larger than 64 MB".to_owned());
    }
    // The size comes from the PNG header, so an oversized picture is
    // refused before it is decoded.
    let side = |at: usize| {
        png.get(at..at + 4)
            .and_then(|bytes| bytes.try_into().ok())
            .map(u32::from_be_bytes)
    };
    let (width, height) = match (png.get(12..16), side(16), side(20)) {
        (Some(b"IHDR"), Some(width), Some(height)) => (width, height),
        _ => return Err("The scene picture is not a PNG".to_owned()),
    };
    if width > SCENE_SIDE_LIMIT || height > SCENE_SIDE_LIMIT {
        return Err(format!(
            "A scene of {width} by {height} is larger than {SCENE_SIDE_LIMIT} pixels a side"
        ));
    }
    VideoOverlay::from_png(png)
        .map(Some)
        .map_err(|error| format!("{error:#}"))
}

/// Live layers get fresh patch slots, as many as the `dynamic` header
/// says; a scene without them gets none, so its frames cost nothing extra.
pub(crate) fn scene_slots(
    request: &tauri::ipc::Request<'_>,
) -> Result<Option<Arc<OverlayPatches>>, String> {
    Ok(match header_number(request, "dynamic")? {
        None | Some(0) => None,
        Some(count) => Some(Arc::new(OverlayPatches::new(
            usize::try_from(count)
                .unwrap_or(PATCH_SLOTS)
                .min(PATCH_SLOTS),
        ))),
    })
}

/// Reads a whole number from a request header, or `None` without the header.
pub(crate) fn header_number(
    request: &tauri::ipc::Request<'_>,
    name: &str,
) -> Result<Option<u64>, String> {
    request
        .headers()
        .get(name)
        .map(|value| {
            value
                .to_str()
                .ok()
                .and_then(|text| text.trim().parse::<u64>().ok())
                .ok_or_else(|| format!("The {name} header is not a whole number"))
        })
        .transpose()
}

/// Largest live patch that `update_video_overlay` accepts, in bytes.
const PATCH_BYTE_LIMIT: usize = 8_192 * 8_192 * 4;

/// Replaces one live rectangle of the scene while a video recording runs.
///
/// The body holds straight-alpha RGBA pixels, row by row, of `width` ×
/// `height`; an empty body clears the slot. Headers: `slot` (0 to 7, below
/// the `dynamic` count that `set_video_scene` got), `seq` (rises with every
/// update of a slot; an older one is ignored), `x`, `y`, `width`, `height`,
/// and `frame-width`, `frame-height`, the size of the recorded area that the
/// place is measured in. Returns whether the patch was taken. The capture
/// thread picks it up at its next frame without waiting for this call.
#[tauri::command(async)]
pub fn update_video_overlay(
    state: State<'_, AppState>,
    request: tauri::ipc::Request<'_>,
) -> Result<bool, String> {
    let tauri::ipc::InvokeBody::Raw(rgba) = request.body() else {
        return Err("The patch arrived without its pixel bytes".to_owned());
    };
    if rgba.len() > PATCH_BYTE_LIMIT {
        return Err("The patch is larger than 256 MB".to_owned());
    }
    let Some(slots) = lock(&state.video_scene).patches.clone() else {
        return Err("The scene has no live layers".to_owned());
    };
    let need = |name: &str| -> Result<u32, String> {
        header_number(&request, name)?
            .and_then(|number| u32::try_from(number).ok())
            .ok_or_else(|| format!("The patch has no {name} header"))
    };
    let slot = need("slot")? as usize;
    let sequence = header_number(&request, "seq")?.ok_or("The patch has no seq header")?;
    let patch = if rgba.is_empty() {
        None
    } else {
        Some(
            VideoPatch::new(
                need("frame-width")?,
                need("frame-height")?,
                need("x")?,
                need("y")?,
                need("width")?,
                need("height")?,
                rgba.clone(),
            )
            .map_err(|error| format!("{error:#}"))?,
        )
    };
    slots
        .publish(slot, sequence, patch)
        .map_err(|error| format!("{error:#}"))
}

/// Returns the first free `name-edited.ext` (or `name-edited-2.ext`, …)
/// beside a file.
fn edited_copy(file: &Path, format: ImageFormat) -> PathBuf {
    let stem = file.file_stem().map_or_else(
        || "screenshot".to_owned(),
        |stem| stem.to_string_lossy().into_owned(),
    );
    let extension = file.extension().map_or_else(
        || format.extension().to_owned(),
        |ext| ext.to_string_lossy().into_owned(),
    );
    let folder = file.parent().unwrap_or_else(|| Path::new("."));
    (1..)
        .map(|count| {
            let suffix = if count == 1 {
                String::new()
            } else {
                format!("-{count}")
            };
            folder.join(format!("{stem}-edited{suffix}.{extension}"))
        })
        .find(|candidate| !candidate.exists())
        .unwrap_or_else(|| folder.join(format!("{stem}-edited.{extension}")))
}

/// Reverses `encodeURIComponent`.
fn percent_decode(text: &str) -> Result<String, String> {
    let refusal = || "The path of the picture is not readable".to_owned();
    let mut bytes = Vec::with_capacity(text.len());
    let mut rest = text.bytes();
    while let Some(byte) = rest.next() {
        if byte == b'%' {
            let high = rest.next().ok_or_else(refusal)?;
            let low = rest.next().ok_or_else(refusal)?;
            let pair = [high, low];
            let hex = std::str::from_utf8(&pair).map_err(|_| refusal())?;
            bytes.push(u8::from_str_radix(hex, 16).map_err(|_| refusal())?);
        } else {
            bytes.push(byte);
        }
    }
    String::from_utf8(bytes).map_err(|_| refusal())
}

/// Shows the window and brings it to the front.
pub fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
    }
}

/// Ends the program. A running recording saves its file first.
pub fn request_quit(app: &AppHandle) {
    if app.state::<AppState>().hold_window() {
        let _ = app.emit(CLOSING_EVENT, ());
    } else {
        app.exit(0);
    }
}

/// Starts one screenshot from the tray menu. The window stays as it is.
pub fn capture_from_tray(app: &AppHandle, mode: CaptureMode) {
    if let Ok(hub) = &app.state::<AppState>().hub {
        hub.request(HubRequest::Capture(mode));
    }
}

/// Ends the program. The File menu calls this.
#[tauri::command(async)]
pub fn quit(app: AppHandle) {
    request_quit(&app);
}

/// Closes the window as the close button of a title bar does.
///
/// The window event of the program decides what a close means: it hides the
/// window to the tray, or it ends the program.
#[tauri::command(async)]
pub fn close_window(window: WebviewWindow) -> Result<(), String> {
    window
        .close()
        .map_err(|error| format!("could not close the window: {error}"))
}

/// Minimizes the window. The title bar of the interface calls this.
#[tauri::command(async)]
pub fn minimize(window: WebviewWindow) -> Result<(), String> {
    window
        .minimize()
        .map_err(|error| format!("could not minimize the window: {error}"))
}

/// Maximizes the window, or restores it. Returns the new state.
#[tauri::command(async)]
pub fn toggle_maximize(window: WebviewWindow) -> Result<bool, String> {
    let maximized = window.is_maximized().unwrap_or(false);
    let changed = if maximized {
        window.unmaximize()
    } else {
        window.maximize()
    };
    changed
        .map(|()| !maximized)
        .map_err(|error| format!("could not resize the window: {error}"))
}

/// Reports whether the window fills the screen.
#[tauri::command(async)]
pub fn is_maximized(window: WebviewWindow) -> bool {
    window.is_maximized().unwrap_or(false)
}

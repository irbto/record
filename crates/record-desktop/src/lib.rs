//! The desktop program of `record`: audio, video, and screenshots in one
//! window.
//!
//! The window has no system frame. The interface draws the title bar with
//! the menus and the window buttons. The window shows a web interface from
//! `ui/dist`. This crate connects that
//! interface to the engines of `record-core`: [`commands`] holds what the
//! interface can ask for, [`recording`] starts and stops the recordings,
//! [`engines`] runs them, [`editing`] cuts clips and edits finished videos,
//! and [`payload`] defines every value that crosses the boundary.
//!
//! One copy of the program runs at a time. It keeps an icon in the tray, so
//! the global hotkeys work while the window is hidden. The icon shows what
//! the program records, and [`tray`] draws it. A second start shows the
//! window of the first copy, and `--quit` asks the first copy to exit.

pub mod audio_editing;
pub mod audio_live;
pub mod browser_source;
pub mod commands;
pub mod editing;
pub mod engines;
pub mod files;
pub mod mixer;
pub mod payload;
pub mod recording;
pub mod scenes;
pub mod screens;
pub mod split_out;
pub mod startup;
pub mod timeline;
pub mod tray;

use record_core::screenshot::CaptureMode;
use tauri::{
    App, AppHandle, Manager, WindowEvent, Wry,
    image::Image,
    menu::{MenuBuilder, MenuItem, MenuItemBuilder},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
};

use crate::{
    commands::{AppState, HIDDEN_ARGUMENT, QUIT_ARGUMENT},
    editing::EditState,
};

/// Identifier of the tray icon.
const TRAY_ID: &str = "record";

/// The tray menu entries that change with the recording state.
struct TrayEntries {
    /// Starts or stops the audio recording.
    audio: MenuItem<Wry>,
    /// Starts a video recording of a region.
    region: MenuItem<Wry>,
    /// Starts a video recording of the monitor under the pointer.
    fullscreen: MenuItem<Wry>,
    /// Saves the video recording.
    stop_video: MenuItem<Wry>,
}

/// Shows the recording state in the tray: the icon, its tooltip, and the
/// menu entries.
///
/// The recording code calls this after each start and each end. Before the
/// tray exists the call does nothing.
pub fn refresh_tray(app: &AppHandle) {
    let Some(state) = app.try_state::<AppState>() else {
        return;
    };
    let activity = state.activity();
    if let Some(icon) = app.tray_by_id(TRAY_ID) {
        let picture = tray::picture(TRAY_PICTURE, TRAY_EDGE, activity);
        let _ = icon.set_icon(Some(Image::new_owned(picture, TRAY_EDGE, TRAY_EDGE)));
        let _ = icon.set_tooltip(Some(tray::tooltip(activity)));
    }
    if let Some(entries) = app.try_state::<TrayEntries>() {
        let _ = entries.audio.set_text(tray::audio_label(activity));
        let _ = entries.region.set_enabled(!activity.video);
        let _ = entries.fullscreen.set_enabled(!activity.video);
        let _ = entries.stop_video.set_enabled(activity.video);
    }
}

/// Edge of the tray picture in pixels.
const TRAY_EDGE: u32 = 32;
/// The tray picture as packed RGBA bytes.
const TRAY_PICTURE: &[u8] = include_bytes!("../icons/tray-32.rgba");

/// Reports whether an argument list holds one argument.
fn has_argument(arguments: &[String], wanted: &str) -> bool {
    arguments.iter().skip(1).any(|argument| argument == wanted)
}

/// Adds the tray icon and its menu.
fn add_tray(app: &App) -> tauri::Result<()> {
    let item = |id: &str, label: &str| MenuItemBuilder::with_id(id, label).build(app);
    let entries = TrayEntries {
        audio: item("audio", tray::audio_label(tray::Activity::default()))?,
        region: item("videoRegion", "Record region")?,
        fullscreen: item("videoFullscreen", "Record fullscreen")?,
        stop_video: item("stopVideo", "Stop video recording")?,
    };
    entries.stop_video.set_enabled(false)?;
    let menu = MenuBuilder::new(app)
        .item(&item("open", "Open record")?)
        .separator()
        .item(&item("region", "Capture region")?)
        .item(&item("fullscreen", "Capture fullscreen")?)
        .item(&item("window", "Capture active window")?)
        .separator()
        .item(&entries.audio)
        .item(&entries.region)
        .item(&entries.fullscreen)
        .item(&entries.stop_video)
        .separator()
        .item(&item("quit", "Quit")?)
        .build()?;
    app.manage(entries);
    TrayIconBuilder::with_id(TRAY_ID)
        .icon(Image::new(TRAY_PICTURE, TRAY_EDGE, TRAY_EDGE))
        .tooltip("record")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app: &AppHandle, event| match event.id().as_ref() {
            "open" => commands::show_window(app),
            "region" => commands::capture_from_tray(app, CaptureMode::Region),
            "fullscreen" => commands::capture_from_tray(app, CaptureMode::Fullscreen),
            "window" => commands::capture_from_tray(app, CaptureMode::Window),
            "quit" => commands::request_quit(app),
            entry => recording::tray_action(app, entry),
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                commands::show_window(tray.app_handle());
            }
        })
        .build(app)?;
    Ok(())
}

/// The WebView2 arguments of the program's own windows. Every window of one
/// WebView2 profile must start with the same arguments. Next to the Tauri
/// defaults they turn off the Edge services that the program never uses,
/// and that WebView2 would otherwise start.
pub const WINDOW_BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,AutofillServerCommunication,msEdgeShoppingAssistant,msEdgeCollections,msEdgeTranslate,Translate,MediaRouter,OptimizationHints --disable-component-update --disable-domain-reliability --disable-sync --no-default-browser-check --no-first-run";

/// Creates the main window from its configuration, hidden.
fn create_main_window(app: &App) -> tauri::Result<()> {
    let Some(config) = app
        .config()
        .app
        .windows
        .iter()
        .find(|window| window.label == commands::MAIN_WINDOW)
        .cloned()
    else {
        return Ok(());
    };
    tauri::WebviewWindowBuilder::from_config(app.handle(), &config)?
        .additional_browser_args(WINDOW_BROWSER_ARGS)
        .visible(false)
        .build()?;
    Ok(())
}

/// Opens the window and runs until the user quits.
///
/// # Panics
///
/// Panics when the window system cannot start, because nothing can run then.
pub fn run() {
    startup::mark("rust_main");
    let arguments: Vec<String> = std::env::args().collect();
    let mut builder = tauri::Builder::default();
    // A traced start is a measurement: it may run beside an installed copy.
    if !startup::enabled() {
        // This runs in the first copy when a second copy starts.
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, arguments, _| {
            if has_argument(&arguments, QUIT_ARGUMENT) {
                commands::request_quit(app);
            } else {
                commands::show_window(app);
            }
        }));
    }
    builder
        .on_page_load(|webview, payload| {
            if webview.label() == commands::MAIN_WINDOW {
                startup::mark(match payload.event() {
                    tauri::webview::PageLoadEvent::Started => "page_started",
                    tauri::webview::PageLoadEvent::Finished => "page_finished",
                });
            }
        })
        .setup(move |app| {
            startup::mark("setup_start");
            // Nothing runs, so there is nothing to quit.
            if has_argument(&arguments, QUIT_ARGUMENT) {
                app.handle().exit(0);
                return Ok(());
            }
            // The settings, the capture thread and its hotkeys load while
            // WebView2 starts. The page cannot call a command before setup
            // ends, so every state is in place before it is asked for.
            let states = std::thread::spawn(|| {
                (
                    AppState::start(),
                    timeline::TimelineState::load(),
                    mixer::MixerState::load(),
                )
            });
            create_main_window(app)?;
            startup::mark("webview_created");
            let (state, timeline, mixer) = states
                .join()
                .map_err(|_| "the startup thread of the program stopped")?;
            app.manage(state);
            app.manage(EditState::default());
            app.manage(timeline);
            app.manage(browser_source::BrowserSources::default());
            app.manage(mixer);
            app.manage(screens::WindowRoutes::default());
            app.manage(scenes::SceneState::default());
            commands::forward_captures(app.handle());
            add_tray(app)?;
            // The window shows with its first painted frame, so it never
            // shows an empty page; a late page still shows it in time.
            if !has_argument(&arguments, HIDDEN_ARGUMENT) {
                startup::show_on_first_paint(app.handle());
            }
            startup::mark("setup_done");
            Ok(())
        })
        // A camera source asks for the camera. The program's own window gets
        // it without the WebView2 prompt, since the user chose the camera in
        // the program; Windows still applies its camera privacy setting.
        // Every other page and every other kind keeps the default.
        .on_permission_request(|webview, kind| {
            use tauri::webview::{PermissionKind, PermissionResponse};
            let own = webview.label() == commands::MAIN_WINDOW
                || screens::is_screen_window(webview.label());
            if own && kind == PermissionKind::Camera {
                PermissionResponse::Allow
            } else {
                PermissionResponse::Default
            }
        })
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                screens::forget_window(window.app_handle(), window.label());
                return;
            }
            let WindowEvent::CloseRequested { api, .. } = event else {
                return;
            };
            // A screen window just closes. A recording it started keeps
            // running, and the activity panel of any window can stop it.
            // Only the main window hides to the tray or ends the program.
            if window.label() != commands::MAIN_WINDOW {
                return;
            }
            let Some(state) = window.try_state::<AppState>() else {
                return;
            };
            if state.close_to_tray() {
                // The program stays in the tray and keeps its hotkeys.
                api.prevent_close();
                let _ = window.hide();
            } else {
                // The program ends, with its screen windows. Every recording
                // that runs must close its file first; the program exits
                // when the last file is saved.
                api.prevent_close();
                commands::request_quit(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            startup::startup_mark,
            commands::snapshot,
            commands::set_flag,
            commands::set_setting,
            commands::select_destination,
            commands::save_key,
            commands::import_uploader,
            commands::capture,
            commands::toggle_auto,
            commands::edit_screenshot,
            commands::monitors,
            commands::monitor_preview,
            commands::set_hotkey,
            commands::set_hotkey_enabled,
            recording::start_recording,
            recording::stop_recording,
            recording::discard_recording,
            recording::set_paused,
            recording::select_region,
            commands::files,
            commands::picture,
            commands::reveal,
            commands::open_file,
            commands::open_folder,
            commands::delete_file,
            commands::thumbnail,
            commands::ui_settings,
            commands::set_ui_settings,
            commands::audio_devices,
            commands::set_audio_device,
            mixer::audio_apps,
            mixer::get_audio_mix,
            mixer::set_audio_mix,
            mixer::set_audio_source_level,
            mixer::set_audio_source_effects,
            mixer::set_audio_monitor,
            commands::copy_picture,
            commands::save_picture,
            commands::set_video_scene,
            scenes::switch_video_scene,
            scenes::cache_video_scene,
            scenes::arrange_video_scenes,
            scenes::set_scene_hotkeys,
            commands::update_video_overlay,
            browser_source::browser_source_open,
            browser_source::browser_source_frame,
            browser_source::browser_source_reload,
            browser_source::browser_source_close,
            commands::quit,
            commands::close_window,
            commands::minimize,
            commands::toggle_maximize,
            commands::is_maximized,
            screens::open_screen_window,
            screens::set_window_route,
            screens::focus_window,
            editing::save_clip,
            editing::clip_waveform,
            editing::play_clip,
            editing::stop_clip,
            editing::trim_audio_clip,
            editing::open_video_editor,
            editing::close_video_editor,
            editing::editor_frame,
            editing::editor_waveform,
            editing::export_video,
            audio_editing::audio_doc_open,
            audio_editing::audio_doc_close,
            audio_editing::audio_doc_info,
            audio_editing::audio_doc_edit,
            audio_editing::audio_doc_peaks,
            audio_editing::audio_doc_play,
            audio_editing::audio_doc_stop,
            audio_editing::audio_doc_save,
            audio_editing::audio_doc_save_as,
            audio_editing::audio_doc_preview,
            audio_editing::audio_doc_analyze,
            audio_editing::audio_doc_drop_step,
            audio_live::audio_doc_live_effects,
            audio_live::audio_doc_processed_peaks,
            audio_live::audio_doc_position,
            timeline::pick_media_folder,
            timeline::pick_media_files,
            timeline::media_folders,
            timeline::list_media,
            timeline::probe_media,
            timeline::split_import,
            split_out::split_sources,
            timeline::source_frame,
            timeline::source_waveform,
            timeline::save_project,
            timeline::open_project,
            timeline::list_projects,
            timeline::export_timeline,
            timeline::cancel_export,
            timeline::play_timeline_audio,
            timeline::stop_timeline_audio,
        ])
        .run(tauri::generate_context!())
        .expect("the desktop program could not start");
}

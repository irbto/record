//! Windows of their own for the screens of the program.
//!
//! The main window holds Home. Audio, video, and screenshots can each open
//! in a window of their own, labelled `screen-audio`, `screen-video`, and
//! `screen-screenshot`. Every window shows the same interface at another
//! route, and every window gets every event of the engines.
//!
//! So that a follow-up does not run twice, each window tells the program
//! which route it shows, and every window learns where each route shows.
//! The interface then lets one window act for each screen.

use std::{collections::BTreeMap, sync::Mutex};

use serde::Serialize;
use tauri::{
    AppHandle, Emitter, Manager, State, Theme, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    window::Color,
};

use crate::commands::lock;

/// Event that carries the route that each window shows.
const WINDOWS_EVENT: &str = "windows";
/// Event that asks one open screen window to show its screen again.
const SCREEN_SHOW_EVENT: &str = "screenShow";
/// Start of the label of every screen window.
const SCREEN_PREFIX: &str = "screen-";

/// A screen that can have a window of its own: its route, title, and size.
struct Screen {
    route: &'static str,
    title: &'static str,
    width: f64,
    height: f64,
}

/// The screens that open in windows of their own.
const SCREENS: [Screen; 3] = [
    Screen {
        route: "audio",
        title: "record · Audio",
        width: 1180.0,
        height: 740.0,
    },
    Screen {
        route: "video",
        title: "record · Video",
        width: 1280.0,
        height: 800.0,
    },
    Screen {
        route: "screenshot",
        title: "record · Screenshot",
        width: 1040.0,
        height: 680.0,
    },
];

/// Every route a window can show. Home has no window of its own.
const ROUTES: [&str; 4] = ["home", "audio", "video", "screenshot"];

fn screen(route: &str) -> Option<&'static Screen> {
    SCREENS.iter().find(|screen| screen.route == route)
}

/// Returns the window label of a screen, or `None` for a route that has no
/// window of its own.
#[must_use]
pub fn label_of(route: &str) -> Option<String> {
    screen(route).map(|screen| format!("{SCREEN_PREFIX}{}", screen.route))
}

/// Returns the route of a screen window, or `None` for any other label.
#[must_use]
pub fn route_of(label: &str) -> Option<&'static str> {
    let route = label.strip_prefix(SCREEN_PREFIX)?;
    screen(route).map(|screen| screen.route)
}

/// Reports whether a label names a screen window.
#[must_use]
pub fn is_screen_window(label: &str) -> bool {
    route_of(label).is_some()
}

/// What one open window shows: its route, and the file or project in it.
#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowView {
    route: String,
    /// The name of what is open: a file, a project. Empty when nothing is.
    name: String,
    /// The full path of what is open, when it has one.
    path: String,
    /// A few words more, such as how much media a project holds.
    detail: String,
}

/// What each open window shows, by window label.
#[derive(Default)]
pub struct WindowRoutes(Mutex<BTreeMap<String, WindowView>>);

/// What a window learns about the windows of the program.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowInfo {
    /// Label of the window that asked.
    label: String,
    /// What each open window shows, by window label.
    views: BTreeMap<String, WindowView>,
}

/// The longest name, path, or detail a window may report, in characters.
const LONGEST: usize = 1024;

/// The title of a window: the program, the screen, and what is open in it,
/// as "record · Audio — take.mp3".
#[must_use]
pub fn window_title(route: &str, name: &str) -> String {
    let screen = match route {
        "audio" => "Audio",
        "video" => "Video",
        "screenshot" => "Screenshot",
        _ => return "record".to_owned(),
    };
    let name = name.trim();
    if name.is_empty() {
        format!("record · {screen}")
    } else {
        format!("record · {screen} — {name}")
    }
}

fn clipped(text: Option<String>) -> String {
    text.unwrap_or_default().chars().take(LONGEST).collect()
}

/// Asks the open window of a screen to show that screen. Every window gets
/// the event; only the one with the label acts on it.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct ScreenShow {
    label: String,
    route: &'static str,
    /// The screen starts its recording too.
    start: bool,
}

/// Opens the window of a screen, or brings it to the front when it is open.
///
/// With `start`, the screen starts its recording once it shows. Returns
/// `true` when a new window opened.
#[tauri::command(async)]
pub fn open_screen_window(
    app: AppHandle,
    route: &str,
    start: Option<bool>,
) -> Result<bool, String> {
    let screen = screen(route).ok_or_else(|| format!("{route} has no window of its own"))?;
    let label = format!("{SCREEN_PREFIX}{}", screen.route);
    let start = start.unwrap_or(false);
    if let Some(window) = app.get_webview_window(&label) {
        let _ = window.show();
        let _ = window.unminimize();
        let _ = window.set_focus();
        // The window may show another screen now: it goes back to its own.
        let show = ScreenShow {
            label,
            route: screen.route,
            start,
        };
        let _ = app.emit(SCREEN_SHOW_EVENT, show);
        return Ok(false);
    }
    let query = if start { "?rec" } else { "" };
    let url = WebviewUrl::App(format!("index.html{query}#/{}", screen.route).into());
    WebviewWindowBuilder::new(&app, &label, url)
        .title(screen.title)
        .inner_size(screen.width, screen.height)
        .min_inner_size(860.0, 580.0)
        .center()
        .decorations(false)
        .theme(Some(Theme::Dark))
        .background_color(Color(12, 12, 12, 255))
        .additional_browser_args(crate::WINDOW_BROWSER_ARGS)
        .visible(true)
        .focused(true)
        .build()
        .map_err(|error| format!("The {} window could not open: {error}", screen.route))?;
    Ok(true)
}

/// Records what the calling window shows, names the window after it, and
/// tells every window.
#[tauri::command(async)]
pub fn set_window_route(
    app: AppHandle,
    window: WebviewWindow,
    routes: State<'_, WindowRoutes>,
    route: &str,
    name: Option<String>,
    path: Option<String>,
    detail: Option<String>,
) -> Result<WindowInfo, String> {
    if !ROUTES.contains(&route) {
        return Err(format!("{route} is not a screen"));
    }
    let view = WindowView {
        route: route.to_owned(),
        name: clipped(name),
        path: clipped(path),
        detail: clipped(detail),
    };
    let _ = window.set_title(&window_title(route, &view.name));
    let label = window.label().to_owned();
    let views = {
        let mut map = lock(&routes.0);
        map.insert(label.clone(), view);
        map.clone()
    };
    let _ = app.emit(WINDOWS_EVENT, &views);
    Ok(WindowInfo { label, views })
}

/// Brings one window of the program to the front: the main window or a
/// screen window, never any other.
#[tauri::command(async)]
pub fn focus_window(app: AppHandle, label: &str) -> Result<(), String> {
    if label != crate::commands::MAIN_WINDOW && !is_screen_window(label) {
        return Err(format!("{label} is not a window of the program"));
    }
    let window = app
        .get_webview_window(label)
        .ok_or_else(|| format!("The {label} window is closed"))?;
    let _ = window.show();
    let _ = window.unminimize();
    window.set_focus().map_err(|error| error.to_string())
}

/// Forgets a closed window and tells the others.
pub fn forget_window(app: &AppHandle, label: &str) {
    let Some(routes) = app.try_state::<WindowRoutes>() else {
        return;
    };
    let routes = {
        let mut map = lock(&routes.0);
        if map.remove(label).is_none() {
            return;
        }
        map.clone()
    };
    let _ = app.emit(WINDOWS_EVENT, &routes);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_name_the_screen_and_what_is_open() {
        assert_eq!(window_title("home", "x"), "record");
        assert_eq!(window_title("audio", ""), "record · Audio");
        assert_eq!(
            window_title("audio", " take.mp3 "),
            "record · Audio — take.mp3"
        );
        assert_eq!(
            window_title("video", "My project"),
            "record · Video — My project"
        );
        assert_eq!(window_title("nonsense", "x"), "record");
        assert_eq!(clipped(Some("a".repeat(5000))).chars().count(), LONGEST);
    }

    #[test]
    fn every_screen_maps_to_its_label_and_back() {
        for route in ["audio", "video", "screenshot"] {
            let label = label_of(route).expect("a screen has a label");
            assert_eq!(label, format!("screen-{route}"));
            assert_eq!(route_of(&label), Some(route));
            assert!(is_screen_window(&label));
        }
    }

    #[test]
    fn unknown_routes_and_labels_are_refused() {
        for route in [
            "",
            "home",
            "Audio",
            "audio/",
            "../audio",
            "audio#x",
            "screen-audio",
            "settings",
        ] {
            assert_eq!(label_of(route), None, "{route}");
        }
        for label in [
            "main",
            "screen-",
            "screen-home",
            "screen-AUDIO",
            "screen-audio2",
            "browser-source-1",
        ] {
            assert_eq!(route_of(label), None, "{label}");
            assert!(!is_screen_window(label));
        }
    }

    #[test]
    fn home_is_a_route_but_not_a_screen_window() {
        assert!(ROUTES.contains(&"home"));
        assert!(screen("home").is_none());
        for screen in &SCREENS {
            assert!(ROUTES.contains(&screen.route));
        }
    }
}

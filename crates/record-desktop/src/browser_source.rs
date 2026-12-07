//! Browser sources of the video scene: web pages that render in hidden
//! webviews of their own and come back to the interface as pictures.
//!
//! A page of another site cannot be drawn into the canvas of the interface,
//! so each browser source gets a borderless webview window far off the
//! screen. The interface asks for a picture a few times a second; the
//! webview takes it with `CapturePreview`, as PNG, and the interface draws
//! it like any other picture, so it shows in the viewer and in the
//! recording alike.
//!
//! The pages run in a WebView2 profile of their own, apart from the profile
//! of the interface, and they get no access to the commands of the program.

use std::{
    collections::HashMap,
    sync::{Mutex, mpsc},
    time::Duration,
};

use tauri::{
    AppHandle, Manager, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, ipc::Response,
    webview::PageLoadEvent,
};

/// Label prefix of the webview windows of browser sources.
const LABEL_PREFIX: &str = "browser-source-";
/// Longest time a picture of a page may take.
const CAPTURE_TIMEOUT: Duration = Duration::from_secs(3);
/// Browser arguments of the pages: the defaults of wry, and no throttling of
/// a page that no one sees, since no one ever sees these windows.
const BROWSER_ARGS: &str = "--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection,CalculateNativeWinOcclusion --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows --autoplay-policy=no-user-gesture-required";
/// The style every page gets first, as streaming suites give it: a clear
/// background.
const BASE_CSS: &str = "html,body{background-color:rgba(0,0,0,0)!important;margin:0 auto;}";
/// The style that hides the scroll bars, neither the page's nor those of any
/// box inside it that scrolls. Pages get it unless the source turns it off.
const SCROLL_CSS: &str = "html,body{overflow:hidden;}\
*{scrollbar-width:none!important;}\
*::-webkit-scrollbar{display:none!important;width:0!important;height:0!important;}";

/// The custom style of every open browser source, by label.
#[derive(Default)]
pub struct BrowserSources {
    styles: Mutex<HashMap<String, String>>,
}

fn label_of(id: &str) -> Result<String, String> {
    if id.is_empty() || id.len() > 32 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
    {
        return Err("A browser source id holds 1 to 32 letters, digits or dashes".to_owned());
    }
    Ok(format!("{LABEL_PREFIX}{id}"))
}

/// Writes a text as a JavaScript string literal that holds nothing but
/// letters, digits, spaces and escapes.
fn js_string(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for unit in text.encode_utf16() {
        match unit {
            0x30..=0x39 | 0x41..=0x5a | 0x61..=0x7a | 0x20 => out.push(char::from(unit as u8)),
            _ => out.push_str(&format!("\\u{unit:04x}")),
        }
    }
    out.push('"');
    out
}

/// The script that puts the style into a page, once per page.
fn style_script(css: &str) -> String {
    format!(
        "(()=>{{const id='record-browser-source-style';let s=document.getElementById(id);if(!s){{s=document.createElement('style');s.id=id;(document.head||document.documentElement).appendChild(s);}}s.textContent={};}})();",
        js_string(&format!("{BASE_CSS}\n{css}"))
    )
}

fn page_url(url: &str) -> Result<Url, String> {
    let parsed = Url::parse(url.trim()).map_err(|_| format!("{url} is not a web address"))?;
    match parsed.scheme() {
        "http" | "https" => Ok(parsed),
        other => Err(format!(
            "A browser source opens http and https pages, not {other}"
        )),
    }
}

/// Opens a browser source, or changes the one that is open: its page, its
/// size in CSS pixels and its custom style.
// A Tauri command takes each field of the call as its own argument.
#[allow(clippy::too_many_arguments)]
#[tauri::command(async)]
pub fn browser_source_open(
    app: AppHandle,
    sources: tauri::State<'_, BrowserSources>,
    id: String,
    url: String,
    width: u32,
    height: u32,
    css: String,
    hide_scrollbars: Option<bool>,
) -> Result<(), String> {
    let label = label_of(&id)?;
    let url = page_url(&url)?;
    let (width, height) = (
        f64::from(width.clamp(16, 3840)),
        f64::from(height.clamp(16, 2160)),
    );
    if css.len() > 64 * 1024 {
        return Err("The custom style is longer than 64 KB".to_owned());
    }
    // The scroll bars stay hidden unless the source asks for them.
    let css = if hide_scrollbars.unwrap_or(true) {
        format!("{SCROLL_CSS}\n{css}")
    } else {
        css
    };
    sources
        .styles
        .lock()
        .map_err(|_| "The browser sources are poisoned".to_owned())?
        .insert(label.clone(), css.clone());
    if let Some(window) = app.get_webview_window(&label) {
        window
            .set_size(tauri::LogicalSize::new(width, height))
            .map_err(|error| error.to_string())?;
        if window.url().ok().as_ref() != Some(&url) {
            window.navigate(url).map_err(|error| error.to_string())?;
        } else {
            window
                .eval(style_script(&css))
                .map_err(|error| error.to_string())?;
        }
        return Ok(());
    }
    let profile = app
        .path()
        .app_local_data_dir()
        .map_err(|error| error.to_string())?
        .join("browser-sources");
    WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(url))
        .title("record browser source")
        .inner_size(width, height)
        .position(-30_000.0, -30_000.0)
        .decorations(false)
        .resizable(false)
        .skip_taskbar(true)
        .focused(false)
        .shadow(false)
        .transparent(true)
        .visible(true)
        .data_directory(profile)
        .additional_browser_args(BROWSER_ARGS)
        .on_page_load(|window, payload| {
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            let css = window
                .try_state::<BrowserSources>()
                .and_then(|sources| sources.styles.lock().ok()?.get(window.label()).cloned())
                .unwrap_or_default();
            let _ = window.eval(style_script(&css));
        })
        .build()
        .map_err(|error| format!("The browser source could not open: {error}"))?;
    Ok(())
}

/// Loads the page of a browser source again.
#[tauri::command(async)]
pub fn browser_source_reload(app: AppHandle, id: String) -> Result<(), String> {
    let window = open_window(&app, &id)?;
    window.reload().map_err(|error| error.to_string())
}

/// Closes a browser source and its page.
#[tauri::command(async)]
pub fn browser_source_close(
    app: AppHandle,
    sources: tauri::State<'_, BrowserSources>,
    id: String,
) -> Result<(), String> {
    let label = label_of(&id)?;
    if let Ok(mut styles) = sources.styles.lock() {
        styles.remove(&label);
    }
    if let Some(window) = app.get_webview_window(&label) {
        window.destroy().map_err(|error| error.to_string())?;
    }
    Ok(())
}

fn open_window(app: &AppHandle, id: &str) -> Result<WebviewWindow, String> {
    app.get_webview_window(&label_of(id)?)
        .ok_or_else(|| "The browser source is not open".to_owned())
}

/// Takes a picture of the page of a browser source, as PNG bytes at the
/// pixel size of its webview.
#[tauri::command(async)]
pub fn browser_source_frame(app: AppHandle, id: String) -> Result<Response, String> {
    let window = open_window(&app, &id)?;
    let (sender, receiver) = mpsc::channel::<Result<Vec<u8>, String>>();
    let failed = sender.clone();
    window
        .with_webview(move |webview| {
            if let Err(error) = capture::start(&webview.controller(), sender) {
                let _ = failed.send(Err(error.to_string()));
            }
        })
        .map_err(|error| error.to_string())?;
    let png = receiver
        .recv_timeout(CAPTURE_TIMEOUT)
        .map_err(|_| "The page took too long to draw".to_owned())??;
    if png.is_empty() {
        return Err("The page gave an empty picture".to_owned());
    }
    Ok(Response::new(png))
}

mod capture {
    use std::sync::mpsc::Sender;

    use webview2_com::{
        CapturePreviewCompletedHandler,
        Microsoft::Web::WebView2::Win32::{
            COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG, ICoreWebView2Controller,
        },
    };
    use windows::Win32::{
        System::Com::{IStream, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET},
        UI::Shell::SHCreateMemStream,
    };

    /// Reads a whole memory stream from its start.
    fn read_all(stream: &IStream) -> windows::core::Result<Vec<u8>> {
        let mut stat = STATSTG::default();
        unsafe {
            stream.Stat(&mut stat, STATFLAG_NONAME)?;
            stream.Seek(0, STREAM_SEEK_SET, None)?;
        }
        let size = usize::try_from(stat.cbSize).unwrap_or(0);
        let mut bytes = vec![0_u8; size];
        let mut read = 0_u32;
        unsafe {
            stream
                .Read(
                    bytes.as_mut_ptr().cast(),
                    u32::try_from(size).unwrap_or(u32::MAX),
                    Some(&mut read),
                )
                .ok()?;
        }
        bytes.truncate(read as usize);
        Ok(bytes)
    }

    /// Asks the webview for a PNG of what it shows; the bytes arrive on
    /// `done` from the window thread.
    pub(super) fn start(
        controller: &ICoreWebView2Controller,
        done: Sender<Result<Vec<u8>, String>>,
    ) -> windows::core::Result<()> {
        let webview = unsafe { controller.CoreWebView2()? };
        let stream = unsafe { SHCreateMemStream(None) }
            .ok_or_else(|| windows::core::Error::from(windows::Win32::Foundation::E_OUTOFMEMORY))?;
        let held = stream.clone();
        let handler = CapturePreviewCompletedHandler::create(Box::new(move |result| {
            let bytes = result.and_then(|()| read_all(&held));
            let _ = done.send(bytes.map_err(|error| error.to_string()));
            Ok(())
        }));
        unsafe {
            webview.CapturePreview(
                COREWEBVIEW2_CAPTURE_PREVIEW_IMAGE_FORMAT_PNG,
                &stream,
                &handler,
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn style_strings_hold_no_quotes_or_tags() {
        let text = js_string("a\"b'</style>\n\u{2028}é");
        assert!(text.starts_with('"') && text.ends_with('"'));
        assert!(!text[1..text.len() - 1].contains(['"', '\'', '<', '\n', '\u{2028}']));
        assert!(text.contains("\\u00e9"));
    }

    #[test]
    fn only_web_pages_and_plain_ids_are_taken() {
        assert!(page_url("https://example.com/x").is_ok());
        assert!(page_url("file:///C:/secret.txt").is_err());
        assert!(page_url("javascript:alert(1)").is_err());
        assert!(label_of("abc-12").is_ok());
        assert!(label_of("../main").is_err());
        assert!(label_of("").is_err());
    }
}

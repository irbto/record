//! Window geometry beside a video: where every top-level window was, when.
//!
//! While a video records, one thread follows the visible top-level windows
//! with `SetWinEventHook` (moves, foreground changes, creation and
//! destruction) and a slow poll as a fallback, and keeps a sample whenever
//! the set or the place of any window changes. Each sample is stamped with
//! the media time of the video, so it lines up with the frames, and holds
//! each window's frame in desktop pixels and mapped onto the output canvas.
//!
//! The program is per-monitor DPI aware, so `DWMWA_EXTENDED_FRAME_BOUNDS`
//! and Desktop Duplication both speak physical pixels; the map only has to
//! remove the monitor's place on the desktop and the crop, then scale into
//! the screen rectangle of the canvas.

use std::{
    ffi::c_void,
    fmt::Write as _,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread::{self, JoinHandle},
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use windows::Win32::{
    Foundation::{HWND, LPARAM, RECT},
    Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
    UI::{
        Accessibility::{HWINEVENTHOOK, SetWinEventHook, UnhookWinEvent},
        WindowsAndMessaging::{
            DispatchMessageW, EVENT_OBJECT_CREATE, EVENT_OBJECT_LOCATIONCHANGE,
            EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_MINIMIZEEND, EVENT_SYSTEM_MOVESIZEEND,
            EnumWindows, GW_OWNER, GWL_EXSTYLE, GetWindow, GetWindowLongPtrW, GetWindowTextW,
            GetWindowThreadProcessId, IsIconic, IsWindowVisible, MSG, MsgWaitForMultipleObjects,
            PM_REMOVE, PeekMessageW, QS_ALLINPUT, TranslateMessage, WINEVENT_OUTOFCONTEXT,
            WINEVENT_SKIPOWNPROCESS, WS_EX_TOOLWINDOW,
        },
    },
};

use super::ScreenRect;

/// One visible top-level window at one moment.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowInfo {
    /// The window handle as a number. It stays valid while the window lives.
    pub hwnd: i64,
    /// The process that owns it.
    pub pid: u32,
    /// Executable file name of that process, such as `firefox.exe`.
    pub process: String,
    /// The window title.
    pub title: String,
    /// The visible frame in desktop pixels: left, top, right, bottom.
    pub bounds: [i32; 4],
    /// Place in the z-order: 0 is the front.
    pub z: u32,
    /// Minimized to the taskbar.
    pub minimized: bool,
}

/// Lists the visible, uncloaked top-level windows with a title, front first.
/// Tool windows and windows of this process are left out.
#[must_use]
pub fn list_windows() -> Vec<WindowInfo> {
    let names = crate::audio::sources::processes();
    let own = std::process::id();
    let mut found: Vec<WindowInfo> = Vec::new();
    unsafe extern "system" fn visit(window: HWND, data: LPARAM) -> windows::core::BOOL {
        // SAFETY: `data` is the vector below, alive for the whole enumeration.
        let found = unsafe { &mut *(data.0 as *mut Vec<WindowInfo>) };
        if let Some(info) = unsafe { describe(window) } {
            found.push(info);
        }
        true.into()
    }
    // SAFETY: the callback only touches the vector passed by pointer.
    let _ = unsafe { EnumWindows(Some(visit), LPARAM(&raw mut found as isize)) };
    found.retain(|one| one.pid != own);
    for (z, one) in found.iter_mut().enumerate() {
        one.z = z as u32;
        if let Some(entry) = names.get(&one.pid) {
            one.process.clone_from(&entry.exe);
        }
    }
    found
}

/// Reads one window, or `None` when it is not one a user would call a window.
///
/// # Safety
///
/// `window` may be any handle; every call tolerates a dead one.
unsafe fn describe(window: HWND) -> Option<WindowInfo> {
    if !unsafe { IsWindowVisible(window) }.as_bool() {
        return None;
    }
    if unsafe { GetWindow(window, GW_OWNER) }.is_ok_and(|owner| !owner.0.is_null()) {
        return None;
    }
    let style = unsafe { GetWindowLongPtrW(window, GWL_EXSTYLE) } as u32;
    if style & WS_EX_TOOLWINDOW.0 != 0 {
        return None;
    }
    let mut cloaked = 0_u32;
    let _ = unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_CLOAKED,
            (&raw mut cloaked).cast::<c_void>(),
            size_of::<u32>() as u32,
        )
    };
    if cloaked != 0 {
        return None;
    }
    let mut buffer = [0_u16; 256];
    let length = unsafe { GetWindowTextW(window, &mut buffer) };
    if length <= 0 {
        return None;
    }
    let mut rect = RECT::default();
    let bounds = unsafe {
        DwmGetWindowAttribute(
            window,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&raw mut rect).cast::<c_void>(),
            size_of::<RECT>() as u32,
        )
    };
    if bounds.is_err() {
        return None;
    }
    let mut pid = 0;
    unsafe { GetWindowThreadProcessId(window, Some(&raw mut pid)) };
    Some(WindowInfo {
        hwnd: window.0 as i64,
        pid,
        process: String::new(),
        title: String::from_utf16_lossy(&buffer[..length as usize]),
        bounds: [rect.left, rect.top, rect.right, rect.bottom],
        z: 0,
        minimized: unsafe { IsIconic(window) }.as_bool(),
    })
}

/// The visible frame of one window in desktop pixels (left, top, right,
/// bottom), or `None` when it is closed, hidden, or minimized.
#[must_use]
pub fn window_bounds(hwnd: i64) -> Option<[i32; 4]> {
    let window = HWND(hwnd as *mut c_void);
    // SAFETY: every call accepts a stale handle.
    unsafe {
        if !windows::Win32::UI::WindowsAndMessaging::IsWindow(Some(window)).as_bool()
            || !IsWindowVisible(window).as_bool()
            || IsIconic(window).as_bool()
        {
            return None;
        }
        let mut rect = RECT::default();
        DwmGetWindowAttribute(
            window,
            DWMWA_EXTENDED_FRAME_BOUNDS,
            (&raw mut rect).cast::<c_void>(),
            size_of::<RECT>() as u32,
        )
        .ok()?;
        Some([rect.left, rect.top, rect.right, rect.bottom])
    }
}

/// A desktop rectangle in pixels of a monitor texture of `size` whose top
/// left is `monitor` on the desktop, clamped to it; `None` when outside.
#[must_use]
pub fn mask_rect(bounds: [i32; 4], monitor: (i32, i32), size: (u32, u32)) -> Option<[i32; 4]> {
    let width = i32::try_from(size.0).unwrap_or(i32::MAX);
    let height = i32::try_from(size.1).unwrap_or(i32::MAX);
    let left = (bounds[0] - monitor.0).clamp(0, width);
    let top = (bounds[1] - monitor.1).clamp(0, height);
    let right = (bounds[2] - monitor.0).clamp(0, width);
    let bottom = (bounds[3] - monitor.1).clamp(0, height);
    (right > left && bottom > top).then_some([left, top, right, bottom])
}
/// How desktop pixels land on the output canvas of one recording.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct CanvasMap {
    /// Desktop position of the captured monitor's top left.
    pub monitor: (i32, i32),
    /// The captured part of the monitor, in its own pixels: left, top, width, height.
    pub crop: (u32, u32, u32, u32),
    /// Where that crop is drawn on the canvas.
    pub screen: ScreenRect,
    /// The canvas size.
    pub canvas: (u32, u32),
}

impl CanvasMap {
    /// Maps a desktop rectangle (left, top, right, bottom) to the canvas, as
    /// x, y, width, height in canvas pixels. It may reach past the canvas.
    #[must_use]
    pub fn map(&self, bounds: [i32; 4]) -> [f64; 4] {
        let sx = f64::from(self.screen.width) / f64::from(self.crop.2.max(1));
        let sy = f64::from(self.screen.height) / f64::from(self.crop.3.max(1));
        let left = f64::from(bounds[0] - self.monitor.0) - f64::from(self.crop.0);
        let top = f64::from(bounds[1] - self.monitor.1) - f64::from(self.crop.1);
        [
            f64::from(self.screen.x) + left * sx,
            f64::from(self.screen.y) + top * sy,
            f64::from(bounds[2] - bounds[0]) * sx,
            f64::from(bounds[3] - bounds[1]) * sy,
        ]
    }

    /// Reports whether any part of a mapped rectangle lies on the screen rectangle.
    #[must_use]
    pub fn shows(&self, rect: [f64; 4]) -> bool {
        let s = self.screen;
        rect[2] > 0.0
            && rect[3] > 0.0
            && rect[0] < f64::from(s.x) + f64::from(s.width)
            && rect[1] < f64::from(s.y) + f64::from(s.height)
            && rect[0] + rect[2] > f64::from(s.x)
            && rect[1] + rect[3] > f64::from(s.y)
    }
}

/// The windows at one moment of the video.
#[derive(Clone, Debug, PartialEq)]
pub struct WindowSample {
    /// Seconds of video time.
    pub t: f64,
    /// The windows, front first.
    pub windows: Vec<WindowInfo>,
}

/// Escapes text for a JSON string.
pub(crate) fn json_string(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if u32::from(c) < 0x20 => {
                let _ = write!(out, "\\u{:04x}", u32::from(c));
            }
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// Writes the sidecar: version, canvas, the map, then every sample. Each
/// window has `desktop` (left, top, right, bottom in desktop pixels) and
/// `rect` (x, y, width, height on the canvas).
#[must_use]
pub fn windows_json(map: &CanvasMap, samples: &[WindowSample]) -> String {
    let mut out = String::new();
    let _ = write!(
        out,
        "{{\"version\":1,\"canvas\":{{\"width\":{},\"height\":{}}},\"monitor\":[{},{}],\"crop\":[{},{},{},{}],\"screen\":[{},{},{},{}],\"samples\":[",
        map.canvas.0,
        map.canvas.1,
        map.monitor.0,
        map.monitor.1,
        map.crop.0,
        map.crop.1,
        map.crop.2,
        map.crop.3,
        map.screen.x,
        map.screen.y,
        map.screen.width,
        map.screen.height,
    );
    for (index, sample) in samples.iter().enumerate() {
        if index > 0 {
            out.push(',');
        }
        let _ = write!(out, "{{\"t\":{:.3},\"windows\":[", sample.t);
        for (n, one) in sample.windows.iter().enumerate() {
            if n > 0 {
                out.push(',');
            }
            let rect = map.map(one.bounds);
            let _ = write!(
                out,
                "{{\"hwnd\":{},\"pid\":{},\"process\":{},\"title\":{},\"desktop\":[{},{},{},{}],\"rect\":[{:.1},{:.1},{:.1},{:.1}],\"z\":{},\"minimized\":{},\"onCanvas\":{}}}",
                one.hwnd,
                one.pid,
                json_string(&one.process),
                json_string(&one.title),
                one.bounds[0],
                one.bounds[1],
                one.bounds[2],
                one.bounds[3],
                rect[0],
                rect[1],
                rect[2],
                rect[3],
                one.z,
                one.minimized,
                !one.minimized && map.shows(rect),
            );
        }
        out.push_str("]}");
    }
    out.push_str("]}");
    out
}

/// The sidecar path of a video: `clip.mp4` gives `clip.windows.json`.
#[must_use]
pub fn windows_sidecar(video: &Path) -> PathBuf {
    video.with_extension("windows.json")
}

/// Set by the event hook when any window moved, appeared, or went away.
static WINDOWS_CHANGED: AtomicBool = AtomicBool::new(true);

/// The hook callback: it only marks the set as changed.
unsafe extern "system" fn on_window_event(
    _hook: HWINEVENTHOOK,
    _event: u32,
    _window: HWND,
    object: i32,
    child: i32,
    _thread: u32,
    _time: u32,
) {
    // OBJID_WINDOW and CHILDID_SELF: the window itself, not a caret or a scroll bar.
    if object == 0 && child == 0 {
        WINDOWS_CHANGED.store(true, Ordering::Relaxed);
    }
}

/// Shortest time between two samples, so a drag does not flood the file.
const SAMPLE_GAP: Duration = Duration::from_millis(66);
/// The fallback poll, for changes the hook does not report.
const POLL_GAP: Duration = Duration::from_millis(1_000);
/// Most samples one recording keeps (about an hour of steady dragging).
const SAMPLE_LIMIT: usize = 60_000;

/// Follows the windows until `stop`, stamping samples with `clock` (the
/// video time in microseconds), and writes the sidecar at the end.
pub(super) fn spawn_window_tracker(
    map: CanvasMap,
    output: PathBuf,
    clock: Arc<AtomicU64>,
    stop: Arc<AtomicBool>,
) -> Result<JoinHandle<Result<PathBuf>>> {
    thread::Builder::new()
        .name("window-geometry".to_owned())
        .spawn(move || {
            // Out-of-context hooks deliver to this thread's message queue.
            // SAFETY: the callback is a plain function; the hooks are removed below.
            let hooks: Vec<HWINEVENTHOOK> = [
                (EVENT_SYSTEM_FOREGROUND, EVENT_SYSTEM_FOREGROUND),
                (EVENT_SYSTEM_MOVESIZEEND, EVENT_SYSTEM_MINIMIZEEND),
                (EVENT_OBJECT_CREATE, EVENT_OBJECT_LOCATIONCHANGE),
            ]
            .into_iter()
            .map(|(low, high)| unsafe {
                SetWinEventHook(
                    low,
                    high,
                    None,
                    Some(on_window_event),
                    0,
                    0,
                    WINEVENT_OUTOFCONTEXT | WINEVENT_SKIPOWNPROCESS,
                )
            })
            .filter(|hook| !hook.is_invalid())
            .collect();
            let mut samples: Vec<WindowSample> = Vec::new();
            let mut last_sample = Instant::now() - POLL_GAP;
            WINDOWS_CHANGED.store(true, Ordering::Relaxed);
            while !stop.load(Ordering::Relaxed) {
                // SAFETY: no handles; waits for input or the timeout.
                let _ = unsafe { MsgWaitForMultipleObjects(None, false, 30, QS_ALLINPUT) };
                let mut message = MSG::default();
                // SAFETY: pumps this thread's own queue.
                while unsafe { PeekMessageW(&raw mut message, None, 0, 0, PM_REMOVE) }.as_bool() {
                    unsafe {
                        let _ = TranslateMessage(&raw const message);
                        DispatchMessageW(&raw const message);
                    }
                }
                let since = last_sample.elapsed();
                let due = (WINDOWS_CHANGED.load(Ordering::Relaxed) && since >= SAMPLE_GAP)
                    || since >= POLL_GAP;
                if !due || samples.len() >= SAMPLE_LIMIT {
                    continue;
                }
                WINDOWS_CHANGED.store(false, Ordering::Relaxed);
                last_sample = Instant::now();
                let windows = list_windows();
                if samples.last().is_some_and(|last| last.windows == windows) {
                    continue;
                }
                samples.push(WindowSample {
                    t: clock.load(Ordering::Relaxed) as f64 / 1_000_000.0,
                    windows,
                });
            }
            for hook in hooks {
                // SAFETY: each hook came from SetWinEventHook on this thread.
                let _ = unsafe { UnhookWinEvent(hook) };
            }
            std::fs::write(&output, windows_json(&map, &samples))
                .with_context(|| format!("could not write {}", output.display()))?;
            Ok(output)
        })
        .context("could not start the window geometry thread")
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map() -> CanvasMap {
        // The second monitor sits left of the primary at -1920; a crop of
        // 1280 × 720 from (100, 50) is drawn at half size from (10, 20).
        CanvasMap {
            monitor: (-1920, 0),
            crop: (100, 50, 1280, 720),
            screen: ScreenRect {
                x: 10,
                y: 20,
                width: 640,
                height: 360,
            },
            canvas: (1280, 720),
        }
    }

    #[test]
    fn map_removes_the_monitor_offset_and_crop_then_scales() {
        let rect = map().map([-1920 + 100, 50, -1920 + 100 + 400, 50 + 200]);
        assert_eq!(rect, [10.0, 20.0, 200.0, 100.0]);
        let rect = map().map([-1920 + 300, 150, -1920 + 500, 250]);
        assert_eq!(rect, [110.0, 70.0, 100.0, 50.0]);
    }

    #[test]
    fn identity_map_keeps_pixels() {
        let map = CanvasMap {
            monitor: (0, 0),
            crop: (0, 0, 1920, 1080),
            screen: ScreenRect {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080,
            },
            canvas: (1920, 1080),
        };
        assert_eq!(map.map([5, 6, 105, 206]), [5.0, 6.0, 100.0, 200.0]);
    }

    #[test]
    fn shows_only_rectangles_over_the_screen() {
        let map = map();
        assert!(map.shows([0.0, 0.0, 20.0, 30.0]));
        assert!(!map.shows([700.0, 0.0, 20.0, 30.0]));
        assert!(!map.shows([20.0, 20.0, 0.0, 30.0]));
    }

    #[test]
    fn sidecar_has_the_map_and_the_samples() {
        let window = WindowInfo {
            hwnd: 42,
            pid: 7,
            process: "app.exe".to_owned(),
            title: "Say \"hi\"\n".to_owned(),
            bounds: [-1920 + 100, 50, -1920 + 500, 250],
            z: 0,
            minimized: false,
        };
        let json = windows_json(
            &map(),
            &[WindowSample {
                t: 1.5,
                windows: vec![window],
            }],
        );
        assert!(json.starts_with("{\"version\":1,\"canvas\":{\"width\":1280,\"height\":720}"));
        assert!(json.contains("\"screen\":[10,20,640,360]"));
        assert!(json.contains("\"t\":1.500"));
        assert!(json.contains("\"title\":\"Say \\\"hi\\\"\\n\""));
        assert!(json.contains("\"rect\":[10.0,20.0,200.0,100.0]"));
        assert!(json.contains("\"onCanvas\":true"));
        assert!(json.ends_with("]}]}"));
    }

    #[test]
    fn mask_rect_moves_into_the_monitor_and_clamps() {
        assert_eq!(
            mask_rect([-1800, 50, -1500, 250], (-1920, 0), (1920, 1080)),
            Some([120, 50, 420, 250])
        );
        assert_eq!(
            mask_rect([-2000, -10, -1900, 20], (-1920, 0), (1920, 1080)),
            Some([0, 0, 20, 20])
        );
        assert_eq!(mask_rect([10, 10, 50, 50], (-1920, 0), (1920, 1080)), None);
    }

    #[test]
    fn sidecar_path_sits_beside_the_video() {
        assert_eq!(
            windows_sidecar(Path::new("C:/v/clip.mp4")),
            PathBuf::from("C:/v/clip.windows.json")
        );
    }
}

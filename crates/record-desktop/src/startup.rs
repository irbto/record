//! Startup trace: the time of each startup stage, from the creation of the
//! process.
//!
//! The trace is on only when the `RECORD_STARTUP_TRACE` environment variable
//! is set. Its value is the file that receives one `stage=milliseconds` line
//! per stage; the value `1` selects `record-startup-trace.txt` in the
//! temporary folder. Without the variable each mark is one load of a
//! cached flag.

use std::{
    fs::OpenOptions,
    io::Write,
    path::PathBuf,
    sync::{
        OnceLock,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

use tauri::{AppHandle, WebviewWindow};

/// The environment variable that turns the trace on.
pub const TRACE_VARIABLE: &str = "RECORD_STARTUP_TRACE";

/// The trace file, or `None` when the trace is off.
fn trace_file() -> Option<&'static PathBuf> {
    static FILE: OnceLock<Option<PathBuf>> = OnceLock::new();
    FILE.get_or_init(|| {
        let value = std::env::var_os(TRACE_VARIABLE)?;
        if value.is_empty() {
            return None;
        }
        if value == "1" {
            return Some(std::env::temp_dir().join("record-startup-trace.txt"));
        }
        Some(PathBuf::from(value))
    })
    .as_ref()
}

/// Reports whether the trace is on.
#[must_use]
pub fn enabled() -> bool {
    trace_file().is_some()
}

/// The creation time of this process, in milliseconds since the Unix epoch.
#[cfg(windows)]
fn process_created_ms() -> Option<f64> {
    use windows::Win32::{
        Foundation::FILETIME,
        System::Threading::{GetCurrentProcess, GetProcessTimes},
    };
    let mut created = FILETIME::default();
    let mut exited = FILETIME::default();
    let mut kernel = FILETIME::default();
    let mut user = FILETIME::default();
    // SAFETY: The pseudo handle of the current process is always valid, and
    // the four pointers are to live locals.
    unsafe {
        GetProcessTimes(
            GetCurrentProcess(),
            &mut created,
            &mut exited,
            &mut kernel,
            &mut user,
        )
    }
    .ok()?;
    let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    // FILETIME counts 100 ns ticks from 1601; the Unix epoch is 1970.
    const EPOCH_TICKS: u64 = 116_444_736_000_000_000;
    #[allow(clippy::cast_precision_loss)]
    Some(ticks.checked_sub(EPOCH_TICKS)? as f64 / 10_000.0)
}

#[cfg(not(windows))]
fn process_created_ms() -> Option<f64> {
    None
}

/// The creation time of the process, read once.
fn origin_ms() -> Option<f64> {
    static ORIGIN: OnceLock<Option<f64>> = OnceLock::new();
    *ORIGIN.get_or_init(process_created_ms)
}

/// The current time in milliseconds since the Unix epoch.
fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_secs_f64() * 1000.0)
}

/// Writes one stage at an absolute time in milliseconds since the epoch.
fn write(stage: &str, at_ms: f64) {
    let (Some(file), Some(origin)) = (trace_file(), origin_ms()) else {
        return;
    };
    let line = format!("{stage}={:.2}\n", at_ms - origin);
    if let Ok(mut out) = OpenOptions::new().create(true).append(true).open(file) {
        let _ = out.write_all(line.as_bytes());
    }
}

/// Marks a stage now.
pub fn mark(stage: &str) {
    if enabled() {
        write(stage, now_ms());
    }
}

/// The main window waits for its first painted frame to show.
static SHOW_PENDING: AtomicBool = AtomicBool::new(false);

/// The longest wait for the first painted frame before the window shows
/// anyway.
const SHOW_FALLBACK: Duration = Duration::from_millis(1500);

/// Shows the main window at its first painted frame, or after
/// [`SHOW_FALLBACK`] when no frame comes.
pub fn show_on_first_paint(app: &AppHandle) {
    SHOW_PENDING.store(true, Ordering::SeqCst);
    let app = app.clone();
    let _ = std::thread::Builder::new()
        .name("show-fallback".to_owned())
        .spawn(move || {
            std::thread::sleep(SHOW_FALLBACK);
            show_pending(&app);
        });
}

/// Shows the main window once, if it still waits.
fn show_pending(app: &AppHandle) {
    if SHOW_PENDING.swap(false, Ordering::SeqCst) {
        crate::commands::show_window(app);
        mark("window_shown");
    }
}

/// Marks a stage of the interface. `at_ms` is `performance.timeOrigin +
/// performance.now()` of the page, in milliseconds since the epoch.
///
/// The first painted frame of the main window also shows that window, when
/// [`show_on_first_paint`] asked for it.
#[tauri::command]
pub fn startup_mark(app: AppHandle, window: WebviewWindow, stage: String, at_ms: f64) {
    if stage == "first_paint" && window.label() == crate::commands::MAIN_WINDOW {
        show_pending(&app);
    }
    if !enabled() {
        return;
    }
    // Only plain stage names reach the file.
    if stage.len() <= 40 && stage.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        write(&format!("ui_{stage}"), at_ms);
    }
}

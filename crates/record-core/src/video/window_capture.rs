//! One window recorded alone, at its own full size, with Windows.Graphics.Capture.
//!
//! Each split-out window gets a thread of its own with its own D3D11 device,
//! COM, and Media Foundation sink writer, so the monitor recording keeps its
//! fast path. The thread writes a picture-only H.264 MP4 beside the main
//! file, stamped with the main recording's media time (`clock`), so frame
//! `n` of the window file shows the same moment as frame `n` of the screen.
//!
//! The encoded size is fixed at the window's size when capture starts. When
//! the window is resized, the frame pool is re-created at the new size and
//! the picture is letterboxed into the fixed frame (contain, centred); the
//! editor import maps the content back by the window geometry sidecar.
//! While the window is minimized WGC delivers nothing and the last picture
//! is held; when it closes the stream ends early. Protected (DRM) content
//! is recorded as WGC gives it, usually black.

use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    thread::{self, JoinHandle},
    time::Duration,
};

use anyhow::{Context, Result, bail};
use windows::{
    Graphics::{
        Capture::{Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession},
        DirectX::{Direct3D11::IDirect3DDevice, DirectXPixelFormat},
        SizeInt32,
    },
    Win32::{
        Foundation::HWND,
        Graphics::{
            Direct3D11::{D3D11_CREATE_DEVICE_BGRA_SUPPORT, ID3D11Texture2D},
            Dxgi::IDXGIDevice,
        },
        System::WinRT::{
            Direct3D11::{CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess},
            Graphics::Capture::IGraphicsCaptureItemInterop,
        },
        UI::WindowsAndMessaging::{IsIconic, IsWindow},
    },
    core::{Interface, factory},
};

use super::{
    DesktopFrameConverter, FitMode, Mp4Writer, fit_screen, monitor::create_d3d_device_with,
};
use crate::audio::windows::{ComGuard, MediaFoundationGuard};

/// The first Windows build with window capture (1903).
pub const WINDOW_CAPTURE_BUILD: u32 = 18_362;

/// A window to record as a layer of its own.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WindowTarget {
    /// The window handle as a number.
    pub hwnd: i64,
    /// A name for the file and the editor track, such as the title.
    pub name: String,
    /// The executable of its process.
    pub process: String,
}

/// One finished window layer.
#[derive(Clone, Debug, PartialEq)]
pub struct WindowLayerFile {
    /// The window it shows.
    pub target: WindowTarget,
    /// The MP4.
    pub path: PathBuf,
    /// Encoded size.
    pub width: u32,
    /// Encoded size.
    pub height: u32,
    /// Frames written.
    pub frames: u64,
    /// The window closed before the recording stopped.
    pub closed_early: bool,
}

/// Reports whether this machine can record single windows, or why not.
pub fn check_window_capture() -> Result<()> {
    let build = crate::audio::os_build();
    if build != 0 && build < WINDOW_CAPTURE_BUILD {
        bail!("window layers need Windows 10 1903 (build 18362) or newer; this is build {build}");
    }
    let _com = ComGuard::new()?;
    if !GraphicsCaptureSession::IsSupported().unwrap_or(false) {
        bail!("Windows.Graphics.Capture is not available on this system");
    }
    Ok(())
}

/// The bit rate of a layer: the screen's rate per pixel, at least 4 Mb/s.
#[must_use]
pub fn layer_bitrate(screen_bitrate: u32, screen_pixels: u64, width: u32, height: u32) -> u32 {
    let per_pixel = f64::from(screen_bitrate) / screen_pixels.max(1) as f64;
    (per_pixel * f64::from(width) * f64::from(height)).clamp(4_000_000.0, 80_000_000.0) as u32
}

/// Starts recording one window into `output` until `stop`.
pub(super) fn spawn_window_capture(
    target: WindowTarget,
    output: PathBuf,
    fps: u32,
    bitrate: (u32, u64),
    clock: Arc<AtomicU64>,
    stop: Arc<AtomicBool>,
) -> Result<JoinHandle<Result<WindowLayerFile>>> {
    thread::Builder::new()
        .name("window-layer".to_owned())
        .spawn(move || record_window(&target, output, fps, bitrate, &clock, &stop))
        .context("could not start a window capture thread")
}

/// A frame pool, its session, and the size it was made for. Dropping it
/// closes the session before the pool.
struct Capture {
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
    size: SizeInt32,
}

impl Drop for Capture {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

fn record_window(
    target: &WindowTarget,
    output: PathBuf,
    fps: u32,
    (screen_bitrate, screen_pixels): (u32, u64),
    clock: &AtomicU64,
    stop: &AtomicBool,
) -> Result<WindowLayerFile> {
    let _com = ComGuard::new()?;
    let _mf = MediaFoundationGuard::new()?;
    let hwnd = HWND(target.hwnd as *mut core::ffi::c_void);
    let device = create_d3d_device_with(D3D11_CREATE_DEVICE_BGRA_SUPPORT)?;
    let dxgi: IDXGIDevice = device.cast().context("DXGI device")?;
    // SAFETY: the DXGI device is alive; WinRT takes its own reference.
    let winrt_device: IDirect3DDevice = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
        .context("WinRT device")?
        .cast()
        .context("IDirect3DDevice")?;
    let interop = factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
        .context("capture item interop")?;
    // SAFETY: an invalid handle makes this fail; it does not crash.
    let item: GraphicsCaptureItem = unsafe { interop.CreateForWindow(hwnd) }
        .with_context(|| format!("could not capture the window {}", target.name))?;
    let start_size = item.Size().context("item size")?;
    let open = |size: SizeInt32| -> Result<Capture> {
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(
            &winrt_device,
            DirectXPixelFormat::B8G8R8A8UIntNormalized,
            2,
            size,
        )
        .context("frame pool")?;
        let session = pool
            .CreateCaptureSession(&item)
            .context("capture session")?;
        // The pointer is in the screen recording already; the yellow border
        // can only be turned off on newer builds.
        let _ = session.SetIsCursorCaptureEnabled(false);
        let _ = session.SetIsBorderRequired(false);
        session.StartCapture().context("start capture")?;
        Ok(Capture {
            pool,
            session,
            size,
        })
    };
    let width = (start_size.Width.max(16) as u32 & !1).min(8_192);
    let height = (start_size.Height.max(16) as u32 & !1).min(8_192);
    let mut capture = open(start_size)?;
    let converter_for = |size: SizeInt32| -> Result<DesktopFrameConverter> {
        let (w, h) = (size.Width.max(1) as u32, size.Height.max(1) as u32);
        // SAFETY: the textures of the pool come from `device`.
        unsafe {
            DesktopFrameConverter::new(
                &device,
                w,
                h,
                0,
                0,
                w,
                h,
                (width, height),
                fit_screen(w, h, width, height, FitMode::Contain),
                None,
                None,
            )
        }
    };
    let mut converter = converter_for(start_size).context("converter")?;
    // SAFETY: COM and Media Foundation are active on this thread.
    let mut writer = unsafe {
        Mp4Writer::open(
            &output,
            width,
            height,
            fps,
            layer_bitrate(screen_bitrate, screen_pixels, width, height),
            0,
            0,
            false,
            None,
            0.0,
        )
    }
    .context("layer writer")?;
    let interval_us = 1_000_000 / u64::from(fps.max(1));
    let mut closed_early = false;
    loop {
        let stopping = stop.load(Ordering::Relaxed);
        // SAFETY: both calls accept any handle.
        if !unsafe { IsWindow(Some(hwnd)) }.as_bool() {
            closed_early = !stopping;
            break;
        }
        if !unsafe { IsIconic(hwnd) }.as_bool() {
            // Newest frame only: older ones are dropped.
            let mut newest = None;
            while let Ok(frame) = capture.pool.TryGetNextFrame() {
                newest = Some(frame);
            }
            if let Some(frame) = newest {
                let content = frame.ContentSize()?;
                if content.Width > 0
                    && content.Height > 0
                    && (content.Width != capture.size.Width
                        || content.Height != capture.size.Height)
                {
                    drop(frame);
                    // A new size: a new pool and a converter that letterboxes it.
                    drop(capture);
                    capture = open(content)?;
                    converter = converter_for(content)?;
                } else {
                    let access: IDirect3DDxgiInterfaceAccess =
                        frame.Surface()?.cast().context("surface access")?;
                    // SAFETY: the surface is a texture of `device`, alive with `frame`.
                    let texture: ID3D11Texture2D =
                        unsafe { access.GetInterface() }.context("surface texture")?;
                    unsafe { converter.convert(Some(&texture), None, None) }?;
                }
            }
        }
        // As many frames as the screen recording has by now, each stamped
        // with the time of that frame; paused spans do not advance the clock.
        let due = clock.load(Ordering::Relaxed) / interval_us + 1;
        while writer.video_frames < due {
            let stamp = Duration::from_micros(writer.video_frames * interval_us);
            unsafe { writer.write_video_frame(converter.frame(), stamp) }?;
        }
        if stopping {
            break;
        }
        thread::sleep(Duration::from_millis(4));
    }
    drop(capture);
    // SAFETY: Media Foundation is still active on this thread.
    let summary = unsafe { writer.close() }?;
    Ok(WindowLayerFile {
        target: target.clone(),
        path: summary.output,
        width,
        height,
        frames: summary.frames,
        closed_early,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn layer_bitrate_follows_the_screen_rate_per_pixel() {
        let screen = 1920_u64 * 1080;
        assert_eq!(layer_bitrate(20_000_000, screen, 1920, 1080), 20_000_000);
        assert_eq!(layer_bitrate(20_000_000, screen, 3840, 2160), 80_000_000);
        assert_eq!(layer_bitrate(20_000_000, screen, 320, 200), 4_000_000);
    }
}

#[cfg(test)]
mod hardware {
    use super::*;

    /// Records the front window for one second. Needs a desktop session.
    #[test]
    #[ignore = "needs a desktop session"]
    fn records_the_front_window() {
        check_window_capture().unwrap();
        let window = crate::video::windows_meta::list_windows()
            .into_iter()
            .find(|one| !one.minimized)
            .expect("an open window");
        let folder = tempfile::tempdir().unwrap();
        let output = folder.path().join("w.mp4");
        let clock = Arc::new(AtomicU64::new(0));
        let stop = Arc::new(AtomicBool::new(false));
        let handle = spawn_window_capture(
            WindowTarget {
                hwnd: window.hwnd,
                name: window.title.clone(),
                process: window.process.clone(),
            },
            output.clone(),
            30,
            (20_000_000, 1920 * 1080),
            Arc::clone(&clock),
            Arc::clone(&stop),
        )
        .unwrap();
        for step in 1..=30_u64 {
            thread::sleep(Duration::from_millis(33));
            clock.store(step * 33_333, Ordering::Relaxed);
        }
        stop.store(true, Ordering::Relaxed);
        let layer = handle.join().unwrap().unwrap();
        assert!(layer.frames >= 30, "{} frames", layer.frames);
        assert!(std::fs::metadata(&layer.path).unwrap().len() > 0);
        eprintln!(
            "{} {}x{} {} frames",
            window.title, layer.width, layer.height, layer.frames
        );
    }
}

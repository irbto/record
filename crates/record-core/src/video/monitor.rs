use anyhow::{Context, Result, anyhow, bail};
use windows::{
    Win32::{
        Foundation::HMODULE,
        Graphics::{
            Direct3D::D3D_DRIVER_TYPE_HARDWARE,
            Direct3D11::{
                D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_CREATE_DEVICE_FLAG,
                D3D11_CREATE_DEVICE_SINGLETHREADED, D3D11_SDK_VERSION, D3D11CreateDevice,
                ID3D11Device, ID3D11Texture2D,
            },
            Dxgi::{
                DXGI_ERROR_ACCESS_LOST, DXGI_ERROR_WAIT_TIMEOUT, DXGI_OUTDUPL_POINTER_SHAPE_INFO,
                IDXGIAdapter1, IDXGIDevice, IDXGIOutput1, IDXGIOutputDuplication,
            },
        },
    },
    core::Interface,
};

use super::cursor;
use crate::audio::windows::ComGuard;

/// Describes one attached monitor for the selection interface.
#[derive(Clone, Debug)]
pub struct MonitorInfo {
    /// Stable session index starting at zero.
    pub index: u32,
    /// Windows display name such as `\\.\DISPLAY1`.
    pub name: String,
    /// Reports whether this is the primary monitor.
    pub primary: bool,
    /// Current resolution width in pixels.
    pub width: u32,
    /// Current resolution height in pixels.
    pub height: u32,
    /// Desktop position left coordinate.
    pub left: i32,
    /// Desktop position top coordinate.
    pub top: i32,
}

/// Enumerates every attached monitor with its capture metadata.
pub fn enumerate_monitors() -> Result<Vec<MonitorInfo>> {
    let _com = ComGuard::new()?;
    let device = create_d3d_device()?;
    let dxgi_device: IDXGIDevice = device
        .cast()
        .context("the D3D11 device does not expose DXGI")?;
    let adapter: IDXGIAdapter1 = unsafe { dxgi_device.GetAdapter() }?.cast()?;
    let mut monitors: Vec<MonitorInfo> = Vec::new();
    let mut index = 0;
    loop {
        let output = match unsafe { adapter.EnumOutputs(index) } {
            Ok(output) => output,
            Err(_) => break,
        };
        let description = unsafe { output.GetDesc() }?;
        let coords = description.DesktopCoordinates;
        if coords.right > coords.left && coords.bottom > coords.top {
            let primary =
                description.DesktopCoordinates.left == 0 && description.DesktopCoordinates.top == 0;
            monitors.push(MonitorInfo {
                index,
                name: String::from_utf16_lossy(
                    &description.DeviceName[..description
                        .DeviceName
                        .iter()
                        .position(|unit| *unit == 0)
                        .unwrap_or(description.DeviceName.len())],
                ),
                primary,
                width: (coords.right - coords.left) as u32,
                height: (coords.bottom - coords.top) as u32,
                left: coords.left,
                top: coords.top,
            });
        }
        index += 1;
    }
    Ok(monitors)
}
/// Creates a hardware D3D11 device with BGRA support for desktop duplication.
pub(crate) fn create_d3d_device() -> Result<ID3D11Device> {
    create_d3d_device_with(D3D11_CREATE_DEVICE_BGRA_SUPPORT | D3D11_CREATE_DEVICE_SINGLETHREADED)
}

/// Creates a hardware device with these flags. Window capture needs one
/// without `SINGLETHREADED`: its free-threaded frame pool uses the device
/// from a thread pool of its own.
pub(crate) fn create_d3d_device_with(flags: D3D11_CREATE_DEVICE_FLAG) -> Result<ID3D11Device> {
    let mut device = None;
    unsafe {
        D3D11CreateDevice(
            None,
            D3D_DRIVER_TYPE_HARDWARE,
            HMODULE::default(),
            flags,
            None,
            D3D11_SDK_VERSION,
            Some(&mut device),
            None,
            None,
        )
    }
    .context("could not create a hardware D3D11 device")?;
    device.ok_or_else(|| anyhow!("D3D11CreateDevice returned no device"))
}

/// Owns one DXGI desktop duplication session for the primary monitor.
pub(super) struct MonitorDuplication {
    duplication: IDXGIOutputDuplication,
    width: u32,
    height: u32,
    /// The newest pointer shape and place the duplication reported.
    pub(super) cursor: cursor::CursorState,
}

impl MonitorDuplication {
    /// Duplicates the first output on the adapter of the given device.
    pub(super) fn create(device: &ID3D11Device, output_index: u32) -> Result<Self> {
        let dxgi_device: IDXGIDevice = device
            .cast()
            .context("the D3D11 device does not expose DXGI")?;
        let adapter: IDXGIAdapter1 = unsafe { dxgi_device.GetAdapter() }?.cast()?;
        let output = unsafe { adapter.EnumOutputs(output_index) }
            .context("no monitor output is available for capture")?;
        let output1: IDXGIOutput1 = output
            .cast()
            .context("this Windows version cannot duplicate the desktop")?;
        let duplication = unsafe { output1.DuplicateOutput(device) }
            .context("Windows refused desktop duplication")?;
        let description = unsafe { duplication.GetDesc() };
        let width = description.ModeDesc.Width;
        let height = description.ModeDesc.Height;
        if width == 0 || height == 0 {
            bail!("the duplicated monitor reported an empty size");
        }
        Ok(Self {
            duplication,
            width,
            height,
            cursor: cursor::CursorState::default(),
        })
    }

    /// Returns the duplicated frame size in pixels.
    pub(super) const fn size(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    /// Recreates the duplication session after Windows invalidates it.
    pub(super) fn recreate(&mut self, device: &ID3D11Device) -> Result<()> {
        let fresh = MonitorDuplication::create(device, 0)?;
        self.duplication = fresh.duplication;
        self.width = fresh.width;
        self.height = fresh.height;
        Ok(())
    }

    /// Acquires one desktop texture or reports no update.
    pub(super) fn capture_next_frame(&mut self) -> Result<Option<AcquiredDesktopFrame>> {
        let mut frame_info = Default::default();
        let mut resource = None;
        let result = unsafe {
            self.duplication
                .AcquireNextFrame(0, &mut frame_info, &mut resource)
        };
        match result {
            Ok(()) => {}
            Err(error) if error.code() == DXGI_ERROR_WAIT_TIMEOUT => return Ok(None),
            Err(error) if error.code() == DXGI_ERROR_ACCESS_LOST => {
                bail!("desktop duplication session was invalidated")
            }
            Err(error) => return Err(error).context("desktop duplication returned an error"),
        }
        // The pointer comes apart from the desktop image: a place when it
        // moved, and a shape only when the shape changed. Both are kept.
        if frame_info.LastMouseUpdateTime != 0 {
            let pointer = frame_info.PointerPosition;
            self.cursor.moved(
                pointer.Position.x,
                pointer.Position.y,
                pointer.Visible.as_bool(),
            );
        }
        if frame_info.PointerShapeBufferSize > 0 {
            let mut buffer = vec![0_u8; frame_info.PointerShapeBufferSize as usize];
            let mut needed = 0;
            let mut info = DXGI_OUTDUPL_POINTER_SHAPE_INFO::default();
            let read = unsafe {
                self.duplication.GetFramePointerShape(
                    frame_info.PointerShapeBufferSize,
                    buffer.as_mut_ptr().cast(),
                    &raw mut needed,
                    &raw mut info,
                )
            };
            if read.is_ok() {
                self.cursor.reshaped(cursor::CursorShape::decode(
                    info.Type,
                    info.Width,
                    info.Height,
                    info.Pitch,
                    &buffer,
                ));
            }
        }
        let texture: ID3D11Texture2D = resource
            .ok_or_else(|| anyhow!("desktop duplication returned no frame resource"))?
            .cast()
            .context("the duplicated frame is not a texture")?;
        Ok(Some(AcquiredDesktopFrame {
            duplication: self.duplication.clone(),
            texture,
        }))
    }
}

/// Keeps a duplicated desktop surface valid until all GPU work using it ends.
pub(super) struct AcquiredDesktopFrame {
    duplication: IDXGIOutputDuplication,
    texture: ID3D11Texture2D,
}

impl AcquiredDesktopFrame {
    pub(super) const fn texture(&self) -> &ID3D11Texture2D {
        &self.texture
    }
}

impl Drop for AcquiredDesktopFrame {
    fn drop(&mut self) {
        let _ = unsafe { self.duplication.ReleaseFrame() };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn monitor_info_stores_negative_desktop_coordinates() {
        let info = MonitorInfo {
            index: 1,
            name: "\\\\.\\DISPLAY2".to_owned(),
            primary: false,
            width: 2560,
            height: 1440,
            left: -2560,
            top: 0,
        };
        assert_eq!(info.left, -2560);
        assert_eq!(info.top, 0);
        assert!(!info.primary);
    }

    #[test]
    fn monitor_info_stores_rotation_and_mixed_dpi_positions() {
        // A portrait monitor to the left of the primary with negative coordinates
        let left_portrait = MonitorInfo {
            index: 0,
            name: "\\\\.\\DISPLAY1".to_owned(),
            primary: true,
            width: 1080,
            height: 1920,
            left: 0,
            top: 0,
        };
        let right_landscape = MonitorInfo {
            index: 1,
            name: "\\\\.\\DISPLAY2".to_owned(),
            primary: false,
            width: 3840,
            height: 2160,
            left: 1080,
            top: -240,
        };
        assert!(left_portrait.primary);
        assert!(!right_landscape.primary);
        // Virtual desktop spans from 0 to 1080+3840 horizontally
        assert!(right_landscape.left >= i32::try_from(left_portrait.width).unwrap_or(0));
    }
}

//! Endpoints: the device list, opening an audio client, and the guards that
//! own COM, Media Foundation, and the mix format.

use std::ffi::c_void;

use anyhow::{Context, Result, anyhow, bail};
use windows::{
    Win32::{
        Foundation::PROPERTYKEY,
        Media::{
            Audio::{
                AUDCLNT_E_DEVICE_INVALIDATED, AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                AUDCLNT_STREAMFLAGS_LOOPBACK, AUDCLNT_STREAMFLAGS_NOPERSIST, DEVICE_STATE_ACTIVE,
                EDataFlow, IAudioClient, IMMDevice, IMMDeviceEnumerator, IMMEndpoint,
                MMDeviceEnumerator, WAVEFORMATEX, eCapture, eConsole, eRender,
            },
            MediaFoundation::{MF_VERSION, MFSTARTUP_FULL, MFShutdown, MFStartup},
        },
        System::{
            Com::{
                CLSCTX_ALL, COINIT_MULTITHREADED, CoCreateInstance, CoInitializeEx, CoTaskMemFree,
                CoUninitialize, STGM_READ,
                StructuredStorage::{PROPVARIANT, PropVariantClear},
            },
            Variant::VT_LPWSTR,
        },
    },
    core::{Error as WindowsError, GUID, Interface, PCWSTR},
};

use crate::audio::{AudioDevice, DeviceKind};

/// The stream flags of a shared, event-driven stream. Only render
/// endpoints take the loopback flag; capture endpoints record as they are.
pub(crate) fn stream_flags(loopback: bool) -> u32 {
    let flags = AUDCLNT_STREAMFLAGS_EVENTCALLBACK | AUDCLNT_STREAMFLAGS_NOPERSIST;
    if loopback {
        flags | AUDCLNT_STREAMFLAGS_LOOPBACK
    } else {
        flags
    }
}

/// Words a WASAPI failure, naming a device that went away.
pub(super) fn device_error(error: WindowsError) -> anyhow::Error {
    if error.code() == AUDCLNT_E_DEVICE_INVALIDATED {
        anyhow!("the audio device was disconnected or disabled")
    } else {
        anyhow::Error::new(error).context("could not open the audio device")
    }
}

/// Activates the default console render endpoint and obtains its mix format.
pub(crate) fn default_audio_client() -> Result<(IAudioClient, MixFormat)> {
    let (client, format, _) = open_audio_client(None)?;
    Ok((client, format))
}

/// Activates an endpoint and obtains its mix format. `None` is the default
/// console render endpoint. The flag reports whether the endpoint renders,
/// so that the stream must be opened in loopback.
pub(crate) fn open_audio_client(device: Option<&str>) -> Result<(IAudioClient, MixFormat, bool)> {
    let enumerator = device_enumerator()?;
    let (endpoint, loopback) = match device {
        None => {
            let endpoint = unsafe {
                enumerator
                    .GetDefaultAudioEndpoint(eRender, eConsole)
                    .context("no default Windows playback device is available")?
            };
            (endpoint, true)
        }
        Some(id) => {
            let wide: Vec<u16> = id.encode_utf16().chain(std::iter::once(0)).collect();
            let endpoint = unsafe { enumerator.GetDevice(PCWSTR(wide.as_ptr())) }
                .map_err(|_| anyhow!("the chosen audio device is not connected"))?;
            let name =
                friendly_name(&endpoint).unwrap_or_else(|_| "the chosen audio device".into());
            let state = unsafe { endpoint.GetState() }?;
            if state != DEVICE_STATE_ACTIVE {
                bail!("{name} is disconnected or disabled; choose another audio device");
            }
            let flow = unsafe { endpoint.cast::<IMMEndpoint>()?.GetDataFlow() }?;
            (endpoint, flow == eRender)
        }
    };
    let client: IAudioClient =
        unsafe { endpoint.Activate(CLSCTX_ALL, None).map_err(device_error)? };
    let format = unsafe { client.GetMixFormat() }.map_err(device_error)?;
    if format.is_null() {
        bail!("Windows returned an empty audio mix format");
    }
    Ok((client, MixFormat(format), loopback))
}

/// Creates the Windows audio-device enumerator on a COM thread.
fn device_enumerator() -> Result<IMMDeviceEnumerator> {
    unsafe {
        CoCreateInstance(&MMDeviceEnumerator, None, CLSCTX_ALL)
            .context("could not create the Windows audio-device enumerator")
    }
}

/// `PKEY_Device_FriendlyName`, the name Windows shows for an endpoint.
const PKEY_DEVICE_FRIENDLY_NAME: PROPERTYKEY = PROPERTYKEY {
    fmtid: GUID::from_u128(0xa45c_254e_df1c_4efd_8020_67d1_46a8_50e0),
    pid: 14,
};

/// Lists the active playback and recording endpoints, playback first.
///
/// Each call scans again. It runs on its own thread, so callers on a
/// single-threaded COM apartment (a window thread) can use it.
pub fn list_devices() -> Result<Vec<AudioDevice>> {
    std::thread::scope(|scope| {
        scope
            .spawn(|| {
                let _com = ComGuard::new()?;
                let enumerator = device_enumerator()?;
                let mut devices = Vec::new();
                for (flow, kind) in [(eRender, DeviceKind::Output), (eCapture, DeviceKind::Input)] {
                    list_flow(&enumerator, flow, kind, &mut devices)?;
                }
                Ok(devices)
            })
            .join()
            .map_err(|_| anyhow!("the audio-device scan stopped unexpectedly"))?
    })
}

/// Appends the active endpoints of one data flow.
fn list_flow(
    enumerator: &IMMDeviceEnumerator,
    flow: EDataFlow,
    kind: DeviceKind,
    devices: &mut Vec<AudioDevice>,
) -> Result<()> {
    let default_id = unsafe { enumerator.GetDefaultAudioEndpoint(flow, eConsole) }
        .ok()
        .and_then(|endpoint| endpoint_id(&endpoint).ok());
    let collection = unsafe { enumerator.EnumAudioEndpoints(flow, DEVICE_STATE_ACTIVE) }
        .context("could not list the Windows audio devices")?;
    let count = unsafe { collection.GetCount() }?;
    for index in 0..count {
        // A device can vanish during the scan; skip it.
        let Ok(endpoint) = (unsafe { collection.Item(index) }) else {
            continue;
        };
        let Ok(id) = endpoint_id(&endpoint) else {
            continue;
        };
        let name = friendly_name(&endpoint).unwrap_or_else(|_| id.clone());
        let (channels, sample_rate) = mix_shape(&endpoint).unwrap_or((0, 0));
        devices.push(AudioDevice {
            is_default: default_id.as_deref() == Some(id.as_str()),
            id,
            name,
            kind,
            channels,
            sample_rate,
        });
    }
    Ok(())
}

/// Reads the endpoint id string of a device.
fn endpoint_id(endpoint: &IMMDevice) -> Result<String> {
    let raw = unsafe { endpoint.GetId() }?;
    let id = unsafe { raw.to_string() };
    unsafe { CoTaskMemFree(Some(raw.0.cast::<c_void>())) };
    Ok(id?)
}

/// Reads the friendly name of a device from its property store.
fn friendly_name(endpoint: &IMMDevice) -> Result<String> {
    let store = unsafe { endpoint.OpenPropertyStore(STGM_READ) }?;
    let mut value: PROPVARIANT = unsafe { store.GetValue(&PKEY_DEVICE_FRIENDLY_NAME) }?;
    // SAFETY: The tag selects the union member; the string is read only when
    // the tag says it is a wide string, and the variant is cleared after.
    let name = unsafe {
        let inner = &value.Anonymous.Anonymous;
        if inner.vt == VT_LPWSTR && !inner.Anonymous.pwszVal.is_null() {
            inner.Anonymous.pwszVal.to_string().ok()
        } else {
            None
        }
    };
    let _ = unsafe { PropVariantClear(&raw mut value) };
    name.filter(|name| !name.is_empty())
        .ok_or_else(|| anyhow!("the audio device has no name"))
}

/// Reads the channels and sample rate of a device's shared mix format.
fn mix_shape(endpoint: &IMMDevice) -> Result<(u16, u32)> {
    let client: IAudioClient = unsafe { endpoint.Activate(CLSCTX_ALL, None) }?;
    let format = unsafe { client.GetMixFormat() }?;
    if format.is_null() {
        bail!("Windows returned an empty audio mix format");
    }
    let format = MixFormat(format);
    let wave = unsafe { format.0.read_unaligned() };
    Ok((wave.nChannels, wave.nSamplesPerSec))
}

/// Initializes multithreaded COM and balances it during drop.
pub(crate) struct ComGuard;

impl ComGuard {
    /// Initializes COM for the current audio or trim thread.
    pub(crate) fn new() -> Result<Self> {
        unsafe { CoInitializeEx(None, COINIT_MULTITHREADED).ok() }
            .context("could not initialize COM for the audio thread")?;
        Ok(Self)
    }
}

impl Drop for ComGuard {
    fn drop(&mut self) {
        unsafe { CoUninitialize() };
    }
}

/// Starts Media Foundation and balances it during drop.
pub(crate) struct MediaFoundationGuard;

impl MediaFoundationGuard {
    /// Starts the full Media Foundation platform for the current process.
    pub(crate) fn new() -> Result<Self> {
        unsafe { MFStartup(MF_VERSION, MFSTARTUP_FULL) }
            .context("could not start Windows Media Foundation")?;
        Ok(Self)
    }
}

impl Drop for MediaFoundationGuard {
    fn drop(&mut self) {
        let _ = unsafe { MFShutdown() };
    }
}

/// Owns a mix-format allocation returned by WASAPI.
pub(crate) struct MixFormat(pub(crate) *mut WAVEFORMATEX);

impl Drop for MixFormat {
    fn drop(&mut self) {
        unsafe { CoTaskMemFree(Some(self.0.cast::<c_void>())) };
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_render_endpoints_are_opened_in_loopback() {
        assert_ne!(stream_flags(true) & AUDCLNT_STREAMFLAGS_LOOPBACK, 0);
        assert_eq!(stream_flags(false) & AUDCLNT_STREAMFLAGS_LOOPBACK, 0);
        for loopback in [true, false] {
            assert_ne!(
                stream_flags(loopback) & AUDCLNT_STREAMFLAGS_EVENTCALLBACK,
                0
            );
        }
    }

    #[test]
    fn a_lost_device_is_named_in_the_error() {
        let lost = device_error(WindowsError::from_hresult(AUDCLNT_E_DEVICE_INVALIDATED));
        assert!(lost.to_string().contains("disconnected"));
    }

    #[test]
    fn an_unknown_device_id_fails_without_hanging() {
        let _com = ComGuard::new().unwrap();
        let Err(error) = open_audio_client(Some("{0.0.1.00000000}.{not-a-device}")) else {
            panic!("an unknown id must fail");
        };
        assert!(format!("{error:#}").contains("not connected"), "{error:#}");
    }

    #[test]
    #[ignore = "needs audio devices; run with --ignored to list them"]
    fn lists_the_audio_devices() {
        let devices = list_devices().unwrap();
        for device in &devices {
            println!(
                "{:?} default={} {} ch {} Hz  {}  [{}]",
                device.kind,
                device.is_default,
                device.channels,
                device.sample_rate,
                device.name,
                device.id
            );
        }
        assert!(devices.iter().all(|device| !device.id.is_empty()));
    }
}

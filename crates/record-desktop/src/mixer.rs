//! The audio mixer: which sources a recording takes sound from, their live
//! levels, and the meters the interface draws.
//!
//! The mix is stored as JSON in `desktop-audio-mix.json`. Applications are
//! stored by executable name, so a choice survives restarts; the recorder
//! finds the running process when capture starts.

use std::sync::{Arc, Mutex};

use record_core::{
    audio::{
        MixLive,
        mixer::{
            MASTER_ID, MixControls, MixPlan, MixSource, SourceKind, SourceLevel, SourceMeter,
            TrackFile,
        },
    },
    screenshot::upload::{read_setting, write_setting},
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{
    audio_live::{TrackEffectInfo, chain_from, chain_info},
    commands::lock,
};

/// Event that carries mixer meters and the own-track files of a recording.
pub const MIXER_EVENT: &str = "mixer";
/// Settings file of the mix.
const MIX_SETTING: &str = "desktop-audio-mix.json";
/// Settings file of the old one-device choice.
const DEVICE_SETTING: &str = "desktop-audio-device.txt";
/// Most sources in one mix.
const MAX_SOURCES: usize = 16;

/// One source as the interface and the settings file see it.
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioSource {
    /// Stable id chosen by the interface.
    pub id: String,
    /// `output`, `input`, `app`, or `exceptApp`.
    pub kind: String,
    /// Endpoint id of a device (none: the default device of its kind), or
    /// the executable file name of an application.
    #[serde(default)]
    pub target: Option<String>,
    /// Name on the channel strip and of the own track.
    pub name: String,
    /// Fader position in decibels.
    #[serde(default)]
    pub gain_db: f32,
    /// Silences the source.
    #[serde(default)]
    pub muted: bool,
    /// Only soloed sources reach the mix while any is soloed.
    #[serde(default)]
    pub solo: bool,
    /// Balance from -1 to 1.
    #[serde(default)]
    pub pan: f32,
    /// Also writes the source to its own file.
    #[serde(default)]
    pub own_track: bool,
    /// Insert effects, as `TrackEffect` of `types.ts`; they run live.
    #[serde(default)]
    pub effects: Vec<TrackEffectInfo>,
}

/// The mix as the interface and the settings file see it.
#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioMix {
    /// Sources in strip order.
    pub sources: Vec<AudioSource>,
    /// Reports whether this Windows can capture one application. Only sent.
    #[serde(default, skip_deserializing)]
    pub app_capture: bool,
    /// The Windows build number. Only sent.
    #[serde(default, skip_deserializing)]
    pub os_build: u32,
}

/// A program with an audio session.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioApp {
    /// Process id of its top process.
    pub pid: u32,
    /// The name the program gives itself.
    pub name: String,
    /// Executable file name; the mix stores this.
    pub exe: String,
    /// Reports whether it plays sound now.
    pub playing: bool,
    /// Title of its main window.
    pub title: Option<String>,
}

/// One meter of the `mixer` event.
#[derive(Clone, Debug, Serialize)]
pub struct Level {
    /// Source id, or `master`.
    pub id: String,
    /// Peak of left and right from 0 to 1.
    pub peak: [f32; 2],
    /// RMS of left and right from 0 to 1.
    pub rms: [f32; 2],
}

/// One own-track file of a finished recording.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Track {
    /// The source id.
    pub source_id: String,
    /// The source name.
    pub name: String,
    /// Full path of the WAV file.
    pub path: String,
    /// Length in seconds.
    pub seconds: f64,
}

/// The payload of the `mixer` event.
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum MixerUpdate {
    /// Meters, about 30 times each second.
    Levels {
        /// `monitor`, `audio`, or `video`.
        mode: &'static str,
        /// One meter per source, then `master`.
        levels: Vec<Level>,
    },
    /// The own-track files of a recording that just stopped.
    Tracks {
        /// `audio` or `video`.
        mode: &'static str,
        /// The files in strip order.
        tracks: Vec<Track>,
    },
}

impl AudioSource {
    /// Converts to the engine's source, or names what is wrong.
    fn to_core(&self) -> Result<MixSource, String> {
        let kind = SourceKind::parse(&self.kind)
            .ok_or_else(|| format!("Unknown audio source kind: {}", self.kind))?;
        let target = self
            .target
            .as_deref()
            .map(str::trim)
            .filter(|target| !target.is_empty())
            .map(str::to_owned);
        if kind.is_process() && target.is_none() {
            return Err(format!("{} has no application", self.name));
        }
        Ok(MixSource {
            id: self.id.clone(),
            kind,
            target,
            name: self.name.trim().chars().take(80).collect(),
            level: SourceLevel {
                gain_db: self.gain_db,
                muted: self.muted,
                solo: self.solo,
                pan: self.pan,
            }
            .clamped(),
            own_track: self.own_track,
            effects: chain_from(self.effects.clone())
                .map_err(|error| format!("{}: {error}", self.name))?,
        })
    }

    /// Converts from the engine's source.
    fn from_core(source: &MixSource) -> Self {
        Self {
            id: source.id.clone(),
            kind: source.kind.as_str().to_owned(),
            target: source.target.clone(),
            name: source.name.clone(),
            gain_db: source.level.gain_db,
            muted: source.level.muted,
            solo: source.level.solo,
            pan: source.level.pan,
            own_track: source.own_track,
            effects: chain_info(&source.effects),
        }
    }
}

impl AudioMix {
    /// Converts to an engine plan, checking every source.
    fn to_plan(&self) -> Result<MixPlan, String> {
        if self.sources.len() > MAX_SOURCES {
            return Err(format!("A mix holds at most {MAX_SOURCES} sources"));
        }
        let mut sources = Vec::with_capacity(self.sources.len());
        for source in &self.sources {
            if source.id.is_empty() || source.id == MASTER_ID || source.id.len() > 64 {
                return Err("Every audio source needs a short id".to_owned());
            }
            if sources
                .iter()
                .any(|known: &MixSource| known.id == source.id)
            {
                return Err(format!("Two audio sources share the id {}", source.id));
            }
            sources.push(source.to_core()?);
        }
        Ok(MixPlan { sources })
    }

    /// Converts from an engine plan.
    fn from_plan(plan: &MixPlan) -> Self {
        Self {
            sources: plan.sources.iter().map(AudioSource::from_core).collect(),
            app_capture: false,
            os_build: 0,
        }
    }
}

/// Live mixer state shared by commands and recordings.
pub struct MixerState {
    /// The mix of the next recordings.
    plan: Mutex<MixPlan>,
    /// Live levels shared with every running recording.
    controls: MixControls,
    /// A mix that only feeds meters while the mixer is on screen.
    #[cfg(windows)]
    monitor: Mutex<Option<record_core::audio::MixRunner>>,
}

impl MixerState {
    /// Loads the stored mix, or turns the old one-device choice into one.
    #[must_use]
    pub fn load() -> Self {
        let stored = read_setting(MIX_SETTING)
            .and_then(|text| serde_json::from_str::<AudioMix>(&text).ok())
            .and_then(|mix| mix.to_plan().ok());
        let plan = stored.unwrap_or_else(|| {
            let device = read_setting(DEVICE_SETTING)
                .map(|text| text.trim().to_owned())
                .filter(|id| !id.is_empty());
            device_plan(device, None)
        });
        Self {
            controls: MixControls::from_plan(&plan),
            plan: Mutex::new(plan),
            #[cfg(windows)]
            monitor: Mutex::new(None),
        }
    }

    /// The plan and live parts for a recording that starts now.
    pub fn recording(&self, app: &AppHandle, mode: &'static str) -> (MixPlan, MixLive) {
        let plan = lock(&self.plan).clone();
        (plan, self.live(app, mode))
    }

    /// Live levels and a meter sink that emits the `mixer` event.
    fn live(&self, app: &AppHandle, mode: &'static str) -> MixLive {
        let app = app.clone();
        MixLive {
            controls: self.controls.clone(),
            meters: Some(Arc::new(move |meters: &[SourceMeter]| {
                let _ = app.emit(MIXER_EVENT, levels_update(mode, meters));
            })),
        }
    }

    /// Replaces the mix, stores it, and restarts a running monitor.
    fn replace(&self, app: &AppHandle, plan: MixPlan) -> Result<(), String> {
        let text = serde_json::to_string(&AudioMix::from_plan(&plan))
            .map_err(|error| error.to_string())?;
        write_setting(MIX_SETTING, &text)?;
        self.controls.load(&plan);
        *lock(&self.plan) = plan;
        #[cfg(windows)]
        if lock(&self.monitor).is_some() {
            self.start_monitor(app)?;
        }
        #[cfg(not(windows))]
        let _ = app;
        Ok(())
    }

    /// Starts or restarts the meter-only mix.
    #[cfg(windows)]
    fn start_monitor(&self, app: &AppHandle) -> Result<(), String> {
        let mut monitor = lock(&self.monitor);
        monitor.take();
        let plan = lock(&self.plan).clone();
        if plan.sources.is_empty() {
            return Ok(());
        }
        let live = self.live(app, "monitor");
        let runner = record_core::audio::MixRunner::start(
            &plan,
            record_core::audio::MixOptions {
                rate: record_core::audio::mixer::SESSION_RATE,
                controls: live.controls,
                meters: live.meters,
                notices: None,
                tracks: None,
                paused: Arc::default(),
                deliver: false,
            },
        )
        .map_err(|error| format!("{error:#}"))?;
        *monitor = Some(runner);
        Ok(())
    }
}

/// A mix of one device, named after it when the device is known.
fn device_plan(id: Option<String>, devices: Option<&[record_core::audio::AudioDevice]>) -> MixPlan {
    let found = id
        .as_ref()
        .and_then(|id| devices.and_then(|devices| devices.iter().find(|device| &device.id == id)));
    let input = found.is_some_and(|device| device.kind == record_core::audio::DeviceKind::Input);
    let name = found.map_or_else(
        || {
            if id.is_some() {
                "Audio device"
            } else {
                "Desktop audio"
            }
            .to_owned()
        },
        |device| device.name.clone(),
    );
    MixPlan::single_device(id, input, &name)
}

/// Turns engine meters into the `mixer` event.
fn levels_update(mode: &'static str, meters: &[SourceMeter]) -> MixerUpdate {
    MixerUpdate::Levels {
        mode,
        levels: meters
            .iter()
            .map(|meter| Level {
                id: meter.id.clone(),
                peak: meter.peak,
                rms: meter.rms,
            })
            .collect(),
    }
}

/// Sends the own-track files of a finished recording.
pub fn emit_tracks(app: &AppHandle, mode: &'static str, tracks: &[TrackFile], rate: u32) {
    if tracks.is_empty() {
        return;
    }
    let tracks = tracks
        .iter()
        .map(|track| Track {
            source_id: track.source_id.clone(),
            name: track.name.clone(),
            path: track.path.display().to_string(),
            seconds: track.frames as f64 / f64::from(rate.max(1)),
        })
        .collect();
    let _ = app.emit(MIXER_EVENT, MixerUpdate::Tracks { mode, tracks });
}

/// Keeps only the sources with these ids, in strip order, at their current
/// levels. One source alone needs no own track: the recording is that source.
pub fn select_sources(plan: &MixPlan, ids: &[String]) -> Result<MixPlan, String> {
    let unknown: Vec<&str> = ids
        .iter()
        .filter(|id| !plan.sources.iter().any(|source| &source.id == *id))
        .map(String::as_str)
        .collect();
    if !unknown.is_empty() {
        let known: Vec<&str> = plan
            .sources
            .iter()
            .map(|source| source.id.as_str())
            .collect();
        return Err(format!(
            "No mixer source has the id {}. The mix has: {}",
            unknown.join(", "),
            if known.is_empty() {
                "no sources".to_owned()
            } else {
                known.join(", ")
            }
        ));
    }
    let mut sources: Vec<MixSource> = plan
        .sources
        .iter()
        .filter(|source| ids.contains(&source.id))
        .cloned()
        .collect();
    if sources.len() == 1 {
        sources[0].own_track = false;
    }
    Ok(MixPlan { sources })
}

/// The sources a recording takes when the interface names some: `None`
/// (whole mix) for a missing or empty list, else the chosen ones from the
/// mix as it is now. The stored mix does not change.
pub fn chosen_plan(app: &AppHandle, ids: Option<&[String]>) -> Result<Option<MixPlan>, String> {
    match ids.filter(|ids| !ids.is_empty()) {
        None => Ok(None),
        Some(ids) => {
            let plan = lock(&app.state::<MixerState>().plan).clone();
            select_sources(&plan, ids).map(Some)
        }
    }
}

/// The mix of a recording that starts now: its sources, live levels,
/// meters, and where its own-track files are announced.
pub fn recording_mix(app: &AppHandle, mode: &'static str) -> crate::engines::RecordingMix {
    recording_mix_with(app, mode, None)
}

/// As [`recording_mix`], with the chosen sources in place of the whole mix.
pub fn recording_mix_with(
    app: &AppHandle,
    mode: &'static str,
    only: Option<MixPlan>,
) -> crate::engines::RecordingMix {
    let (whole, live) = app.state::<MixerState>().recording(app, mode);
    let plan = only.unwrap_or(whole);
    let announce = app.clone();
    crate::engines::RecordingMix {
        plan,
        live,
        tracks: Arc::new(move |tracks: &[TrackFile], rate| {
            emit_tracks(&announce, mode, tracks, rate)
        }),
    }
}

/// Makes the mix one device, for `set_audio_device`.
pub fn use_device(app: &AppHandle, state: &MixerState, id: Option<String>) -> Result<(), String> {
    let devices = record_core::audio::list_devices().ok();
    state.replace(app, device_plan(id, devices.as_deref()))
}

/// Lists the programs that have an audio session, playing ones first.
#[tauri::command(async)]
pub fn audio_apps() -> Result<Vec<AudioApp>, String> {
    let apps = record_core::audio::list_apps().map_err(|error| format!("{error:#}"))?;
    Ok(apps
        .into_iter()
        .map(|app| AudioApp {
            pid: app.pid,
            name: app.name,
            exe: app.exe,
            playing: app.playing,
            title: app.title,
        })
        .collect())
}

/// Returns the mix of the next recordings.
#[tauri::command(async)]
pub fn get_audio_mix(state: State<'_, MixerState>) -> AudioMix {
    let mut mix = AudioMix::from_plan(&lock(&state.plan));
    #[cfg(windows)]
    {
        mix.os_build = record_core::audio::os_build();
        mix.app_capture = record_core::audio::check_app_capture().is_ok();
    }
    mix
}

/// Replaces the mix of the next recordings and stores it.
#[tauri::command(async)]
pub fn set_audio_mix(
    app: AppHandle,
    state: State<'_, MixerState>,
    mix: AudioMix,
) -> Result<(), String> {
    let plan = mix.to_plan()?;
    state.replace(&app, plan)
}

/// Changes the level of one source. Running recordings use it at once.
#[tauri::command(async)]
pub fn set_audio_source_level(
    state: State<'_, MixerState>,
    id: &str,
    gain_db: f32,
    muted: bool,
    pan: f32,
    solo: Option<bool>,
) -> Result<(), String> {
    let mut plan = lock(&state.plan);
    let source = plan
        .sources
        .iter_mut()
        .find(|source| source.id == id)
        .ok_or_else(|| "That audio source is not in the mix".to_owned())?;
    source.level = SourceLevel {
        gain_db,
        muted,
        solo: solo.unwrap_or(source.level.solo),
        pan,
    }
    .clamped();
    state.controls.set(id, source.level);
    let text =
        serde_json::to_string(&AudioMix::from_plan(&plan)).map_err(|error| error.to_string())?;
    drop(plan);
    write_setting(MIX_SETTING, &text)
}

/// Changes the insert effects of one source. Running recordings and the
/// meters take them at once; an effect that keeps its id keeps its state,
/// so a turned knob does not cut a reverb tail.
#[tauri::command(async)]
pub fn set_audio_source_effects(
    state: State<'_, MixerState>,
    id: &str,
    effects: Vec<TrackEffectInfo>,
) -> Result<(), String> {
    let chain = chain_from(effects)?;
    let mut plan = lock(&state.plan);
    let source = plan
        .sources
        .iter_mut()
        .find(|source| source.id == id)
        .ok_or_else(|| "That audio source is not in the mix".to_owned())?;
    source.effects = chain.clone();
    state.controls.set_effects(id, chain);
    let text =
        serde_json::to_string(&AudioMix::from_plan(&plan)).map_err(|error| error.to_string())?;
    drop(plan);
    write_setting(MIX_SETTING, &text)
}

/// Turns the meter-only mix on or off. The interface turns it on while
/// the mixer is on screen, so levels move before a recording starts.
#[tauri::command(async)]
pub fn set_audio_monitor(
    app: AppHandle,
    state: State<'_, MixerState>,
    on: bool,
) -> Result<(), String> {
    #[cfg(windows)]
    {
        if on {
            if lock(&state.monitor).is_none() {
                state.start_monitor(&app)?;
            }
        } else {
            lock(&state.monitor).take();
        }
    }
    #[cfg(not(windows))]
    let _ = (app, state, on);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn source(id: &str, kind: &str, target: Option<&str>) -> AudioSource {
        AudioSource {
            id: id.to_owned(),
            kind: kind.to_owned(),
            target: target.map(str::to_owned),
            name: id.to_owned(),
            gain_db: -3.5,
            muted: true,
            solo: false,
            pan: 0.25,
            own_track: true,
            effects: Vec::new(),
        }
    }

    #[test]
    fn the_mix_round_trips_through_json_and_the_engine_plan() {
        let mix = AudioMix {
            sources: vec![
                source("desk", "output", None),
                source("mic", "input", Some("{0.0.1}.{abc}")),
                source("music", "app", Some("Spotify.exe")),
                source("rest", "exceptApp", Some("Discord.exe")),
            ],
            app_capture: true,
            os_build: 22_631,
        };
        let json = serde_json::to_string(&mix).unwrap();
        assert!(json.contains(r#""gainDb":-3.5"#), "{json}");
        assert!(json.contains(r#""ownTrack":true"#), "{json}");
        assert!(json.contains(r#""kind":"exceptApp""#), "{json}");
        let back: AudioMix = serde_json::from_str(&json).unwrap();
        // Facts about this machine are sent, never read back.
        assert!(!back.app_capture);
        let plan = back.to_plan().unwrap();
        assert_eq!(plan.sources[2].kind, SourceKind::App);
        assert_eq!(plan.sources[2].target.as_deref(), Some("Spotify.exe"));
        let again = AudioMix::from_plan(&plan);
        let text = |sources: &[AudioSource]| serde_json::to_string(sources).unwrap();
        assert_eq!(text(&again.sources), text(&mix.sources));
    }

    #[test]
    fn insert_effects_round_trip_and_bad_ones_are_refused() {
        let json = r#"{"sources":[{"id":"mic","kind":"input","name":"Mic","effects":[{"id":"e1","effect":"invert","enabled":false,"params":{},"mix":0.5}]}]}"#;
        let mix: AudioMix = serde_json::from_str(json).unwrap();
        let plan = mix.to_plan().unwrap();
        let effect = &plan.sources[0].effects[0];
        assert_eq!(effect.kind(), "invert");
        assert!(!effect.enabled);
        assert!((effect.mix - 0.5).abs() < 1e-9);
        let back = serde_json::to_string(&AudioMix::from_plan(&plan)).unwrap();
        assert!(
            back.contains(r#""effect":"invert""#) && back.contains(r#""enabled":false"#),
            "{back}"
        );
        let unknown = json.replace("invert", "noSuchEffect");
        let mix: AudioMix = serde_json::from_str(&unknown).unwrap();
        assert!(mix.to_plan().is_err());
    }

    #[test]
    fn missing_fields_take_their_defaults() {
        let mix: AudioMix =
            serde_json::from_str(r#"{"sources":[{"id":"a","kind":"output","name":"Speakers"}]}"#)
                .unwrap();
        let plan = mix.to_plan().unwrap();
        assert_eq!(plan.sources[0].level, SourceLevel::default());
        assert!(!plan.sources[0].own_track);
    }

    #[test]
    fn bad_mixes_are_refused() {
        let twice = AudioMix {
            sources: vec![source("a", "output", None), source("a", "input", None)],
            ..AudioMix::default()
        };
        assert!(twice.to_plan().is_err());
        let no_app = AudioMix {
            sources: vec![source("a", "app", None)],
            ..AudioMix::default()
        };
        assert!(no_app.to_plan().is_err());
        let unknown = AudioMix {
            sources: vec![source("a", "radio", None)],
            ..AudioMix::default()
        };
        assert!(unknown.to_plan().is_err());
        let master = AudioMix {
            sources: vec![source(MASTER_ID, "output", None)],
            ..AudioMix::default()
        };
        assert!(master.to_plan().is_err());
    }

    #[test]
    fn levels_and_tracks_have_the_shapes_of_the_contract() {
        let update = levels_update(
            "audio",
            &[SourceMeter {
                id: "mic".into(),
                peak: [0.5, 0.25],
                rms: [0.125, 0.0],
            }],
        );
        assert_eq!(
            serde_json::to_string(&update).unwrap(),
            r#"{"kind":"levels","mode":"audio","levels":[{"id":"mic","peak":[0.5,0.25],"rms":[0.125,0.0]}]}"#
        );
        let tracks = MixerUpdate::Tracks {
            mode: "audio",
            tracks: vec![Track {
                source_id: "mic".into(),
                name: "Mic".into(),
                path: "C:/a/track-mic.wav".into(),
                seconds: 1.5,
            }],
        };
        assert_eq!(
            serde_json::to_string(&tracks).unwrap(),
            r#"{"kind":"tracks","mode":"audio","tracks":[{"sourceId":"mic","name":"Mic","path":"C:/a/track-mic.wav","seconds":1.5}]}"#
        );
    }

    #[test]
    fn a_recording_can_take_only_some_sources() {
        let mix = AudioMix {
            sources: vec![
                source("desk", "output", None),
                source("mic", "input", None),
                source("music", "app", Some("Spotify.exe")),
            ],
            ..AudioMix::default()
        };
        let plan = mix.to_plan().unwrap();
        // Strip order, current levels; one source alone has no own track.
        let one = select_sources(&plan, &["music".into()]).unwrap();
        assert_eq!(one.sources.len(), 1);
        assert_eq!(one.sources[0].id, "music");
        assert_eq!(one.sources[0].level, plan.sources[2].level);
        assert!(!one.sources[0].own_track);
        let two = select_sources(&plan, &["music".into(), "desk".into()]).unwrap();
        let ids: Vec<&str> = two.sources.iter().map(|s| s.id.as_str()).collect();
        assert_eq!(ids, ["desk", "music"]);
        assert!(two.sources.iter().all(|s| s.own_track));
        let error = select_sources(&plan, &["mic".into(), "radio".into()]).unwrap_err();
        assert!(
            error.contains("radio") && error.contains("desk, mic, music"),
            "{error}"
        );
        // The plan it chose from is unchanged.
        assert_eq!(plan.sources.len(), 3);
    }

    #[test]
    fn an_old_device_choice_becomes_a_one_source_mix() {
        let plan = device_plan(None, None);
        assert_eq!(plan.sources.len(), 1);
        assert_eq!(plan.sources[0].kind, SourceKind::Output);
        assert_eq!(plan.sources[0].target, None);
        let devices = [record_core::audio::AudioDevice {
            id: "mic-id".into(),
            name: "USB Mic".into(),
            kind: record_core::audio::DeviceKind::Input,
            is_default: false,
            channels: 1,
            sample_rate: 48_000,
        }];
        let plan = device_plan(Some("mic-id".into()), Some(&devices));
        assert_eq!(plan.sources[0].kind, SourceKind::Input);
        assert_eq!(plan.sources[0].name, "USB Mic");
    }
}

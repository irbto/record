//! Split out: windows recorded as video layers of their own, and apps and
//! the microphone recorded as audio tracks of their own, beside a video.
//!
//! The interface sends a [`SplitRequest`] with `start_recording`. Windows
//! go to the video engine; apps and the microphone become mixer sources
//! that write their own WAV track and stay out of the mixed sound (their
//! ids carry `TRACK_ONLY_PREFIX`), unless the mix already has the same
//! source, which then simply also writes its own track.

use record_core::audio::mixer::{MixPlan, MixSource, SourceKind, SourceLevel, TRACK_ONLY_PREFIX};
use serde::{Deserialize, Serialize};

/// Most windows one recording splits out; each is a full encoder.
pub const MAX_WINDOWS: usize = 8;

/// One window to record as a layer.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SplitWindow {
    /// The window handle as a number.
    pub hwnd: i64,
    /// Its title.
    #[serde(default)]
    pub title: String,
    /// Its executable.
    #[serde(default)]
    pub process: String,
}

/// One app to record as a track.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SplitApp {
    /// The executable file name, such as `Spotify.exe`.
    pub exe: String,
    /// The name for the track.
    #[serde(default)]
    pub name: String,
}

/// What a video splits out.
#[derive(Clone, Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SplitRequest {
    /// Windows recorded as video layers.
    #[serde(default)]
    pub windows: Vec<SplitWindow>,
    /// Apps recorded as audio tracks.
    #[serde(default)]
    pub apps: Vec<SplitApp>,
    /// Windows hidden from the recording: painted black where they are.
    #[serde(default)]
    pub hidden: Vec<SplitWindow>,
    /// The default microphone recorded as an audio track.
    #[serde(default)]
    pub mic: bool,
}

impl SplitRequest {
    /// The windows as targets of the video engine, at most [`MAX_WINDOWS`].
    #[must_use]
    pub fn window_targets(&self) -> Vec<record_core::video::WindowTarget> {
        self.windows
            .iter()
            .take(MAX_WINDOWS)
            .map(|window| record_core::video::WindowTarget {
                hwnd: window.hwnd,
                name: if window.title.is_empty() {
                    window.process.clone()
                } else {
                    window.title.clone()
                },
                process: window.process.clone(),
            })
            .collect()
    }

    /// Adds the apps and the microphone to a mix as own tracks.
    pub fn apply(&self, plan: &mut MixPlan) {
        let source = |id: String, kind, target, name: &str| MixSource {
            id,
            kind,
            target,
            name: name.to_owned(),
            level: SourceLevel::default(),
            own_track: true,
            effects: Vec::new(),
        };
        for app in &self.apps {
            let exe = app.exe.to_lowercase();
            let present = plan.sources.iter_mut().find(|one| {
                one.kind == SourceKind::App
                    && one
                        .target
                        .as_deref()
                        .is_some_and(|target| target.to_lowercase() == exe)
            });
            match present {
                Some(one) => one.own_track = true,
                None => {
                    let name = if app.name.is_empty() {
                        app.exe.trim_end_matches(".exe")
                    } else {
                        app.name.as_str()
                    };
                    plan.sources.push(source(
                        format!("{TRACK_ONLY_PREFIX}app:{exe}"),
                        SourceKind::App,
                        Some(app.exe.clone()),
                        name,
                    ));
                }
            }
        }
        if self.mic {
            match plan
                .sources
                .iter_mut()
                .find(|one| one.kind == SourceKind::Input)
            {
                Some(one) => one.own_track = true,
                None => plan.sources.push(source(
                    format!("{TRACK_ONLY_PREFIX}mic"),
                    SourceKind::Input,
                    None,
                    "Microphone",
                )),
            }
        }
    }
}

/// One window that can be split out.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WindowEntry {
    /// The window handle as a number.
    pub hwnd: i64,
    /// Its title.
    pub title: String,
    /// Its executable.
    pub process: String,
    /// Its process id.
    pub pid: u32,
    /// Its left edge in desktop pixels.
    pub left: i32,
    /// Its top edge in desktop pixels.
    pub top: i32,
    /// Its size in desktop pixels.
    pub width: i32,
    /// Its size in desktop pixels.
    pub height: i32,
    /// Minimized.
    pub minimized: bool,
}

/// What can be split out now.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitSources {
    /// The open windows, front first.
    pub windows: Vec<WindowEntry>,
    /// Programs with an audio session, playing ones first.
    pub apps: Vec<crate::mixer::AudioApp>,
    /// Windows can be recorded as layers.
    pub window_capture: bool,
    /// Apps can be recorded alone.
    pub app_capture: bool,
    /// Why one of the two is not possible.
    pub note: Option<String>,
}

/// Lists the windows and apps that a video can split out.
#[tauri::command(async)]
pub fn split_sources() -> SplitSources {
    let windows = record_core::video::windows_meta::list_windows()
        .into_iter()
        .map(|one| WindowEntry {
            hwnd: one.hwnd,
            title: one.title,
            process: one.process,
            pid: one.pid,
            left: one.bounds[0],
            top: one.bounds[1],
            width: one.bounds[2] - one.bounds[0],
            height: one.bounds[3] - one.bounds[1],
            minimized: one.minimized,
        })
        .collect();
    let apps = crate::mixer::audio_apps().unwrap_or_default();
    let windowed = record_core::video::check_window_capture();
    let app_capture = record_core::audio::check_app_capture();
    let note = match (&windowed, &app_capture) {
        (Err(error), _) => Some(format!("{error:#}")),
        (_, Err(error)) => Some(format!("{error:#}")),
        _ => None,
    };
    SplitSources {
        windows,
        apps,
        window_capture: windowed.is_ok(),
        app_capture: app_capture.is_ok(),
        note,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn apps_join_the_mix_as_track_only_sources() {
        let mut plan = MixPlan::default_loopback();
        SplitRequest {
            windows: Vec::new(),
            hidden: Vec::new(),
            apps: vec![SplitApp {
                exe: "Spotify.exe".to_owned(),
                name: "Spotify".to_owned(),
            }],
            mic: true,
        }
        .apply(&mut plan);
        assert_eq!(plan.sources.len(), 3);
        let app = &plan.sources[1];
        assert_eq!(app.id, "split:app:spotify.exe");
        assert!(app.own_track);
        assert!(record_core::audio::mixer::is_track_only(&app.id));
        assert_eq!(plan.sources[2].kind, SourceKind::Input);
        assert_eq!(plan.sources[2].name, "Microphone");
    }

    #[test]
    fn a_source_already_in_the_mix_only_gains_its_own_track() {
        let mut plan = MixPlan::single_device(None, true, "Mic");
        SplitRequest {
            mic: true,
            ..SplitRequest::default()
        }
        .apply(&mut plan);
        assert_eq!(plan.sources.len(), 1);
        assert!(plan.sources[0].own_track);
        assert_eq!(plan.sources[0].id, "main");
    }

    #[test]
    fn windows_become_targets_and_are_capped() {
        let request = SplitRequest {
            windows: (0..12)
                .map(|n| SplitWindow {
                    hwnd: n,
                    title: if n == 0 {
                        String::new()
                    } else {
                        format!("W{n}")
                    },
                    process: "a.exe".to_owned(),
                })
                .collect(),
            ..SplitRequest::default()
        };
        let targets = request.window_targets();
        assert_eq!(targets.len(), MAX_WINDOWS);
        assert_eq!(targets[0].name, "a.exe");
        assert_eq!(targets[1].name, "W1");
    }
}

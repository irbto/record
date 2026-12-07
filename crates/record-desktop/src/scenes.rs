//! Scenes of the live screen: switching the layout of a running video
//! recording, and the global hotkeys that pick a scene.

use std::{
    sync::{Arc, Mutex},
    time::Duration,
};

use record_core::video::{
    CropRect, ScreenRect,
    scenes::{
        Cached, CachedScene, ReadyOverlay, SceneLayout, SceneSwitch, SceneSwitcher, TransitionKind,
    },
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};

use crate::{
    commands::{AppState, lock},
    payload::Region,
    split_out::SplitWindow,
};

/// Longest transition the interface may ask for, in milliseconds.
pub const TRANSITION_LIMIT_MS: u32 = 5_000;
/// Longest scene name, in characters.
const NAME_LIMIT: usize = 80;
/// Most windows one scene hides.
const HIDDEN_LIMIT: usize = 64;

/// One scene as the interface sends it.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ScenePayload {
    /// The scene's id in the profile, for the ready scenes.
    #[serde(default)]
    pub id: Option<String>,
    /// Only a ready scene may switch: a miss answers `miss` and changes nothing.
    #[serde(default)]
    pub cached_only: bool,
    /// The scene's name.
    pub name: String,
    /// Where the capture lands on the canvas, in canvas pixels.
    #[serde(default)]
    pub screen: Option<Region>,
    /// The captured part of the desktop, in desktop pixels; none keeps the
    /// recording's area.
    #[serde(default)]
    pub region: Option<Region>,
    /// Windows painted black in this scene.
    #[serde(default)]
    pub hidden: Vec<SplitWindow>,
    /// `cut`, `fade`, `slideLeft`, `slideRight` or `zoom`.
    pub transition: String,
    /// Milliseconds of the transition.
    #[serde(default)]
    pub duration_ms: u32,
}

/// Checks a scene from the interface and makes the switch request.
/// `origin` is the top-left of the recorded monitor on the desktop and
/// `monitor` its size; the overlay and the live slots come from the scene
/// the interface set last.
pub fn switch_of(
    payload: &ScenePayload,
    origin: (i32, i32),
    monitor: (u32, u32),
    layout: SceneLayout,
) -> Result<SceneSwitch, String> {
    let name = payload.name.trim();
    if name.is_empty() || name.chars().count() > NAME_LIMIT {
        return Err(format!("A scene name is 1 to {NAME_LIMIT} characters"));
    }
    let transition = TransitionKind::parse(&payload.transition)
        .ok_or_else(|| format!("{} is not a transition", payload.transition))?;
    if payload.duration_ms > TRANSITION_LIMIT_MS {
        return Err(format!("A transition is at most {TRANSITION_LIMIT_MS} ms"));
    }
    if payload.hidden.len() > HIDDEN_LIMIT {
        return Err(format!("A scene hides at most {HIDDEN_LIMIT} windows"));
    }
    let screen = payload
        .screen
        .map(|rect| {
            if rect.width < 1 || rect.height < 1 {
                return Err("The screen of a scene has no size".to_owned());
            }
            Ok(ScreenRect {
                x: rect.left,
                y: rect.top,
                width: rect.width.unsigned_abs(),
                height: rect.height.unsigned_abs(),
            })
        })
        .transpose()?;
    let crop = payload
        .region
        .map(|region| {
            let left = region.left - origin.0;
            let top = region.top - origin.1;
            let inside = left >= 0
                && top >= 0
                && region.width >= 2
                && region.height >= 2
                && (left + region.width) as u32 <= monitor.0
                && (top + region.height) as u32 <= monitor.1;
            if !inside {
                return Err("The capture area of a scene lies off the recorded display".to_owned());
            }
            Ok(CropRect {
                left: left.unsigned_abs(),
                top: top.unsigned_abs(),
                width: region.width.unsigned_abs(),
                height: region.height.unsigned_abs(),
            })
        })
        .transpose()?;
    Ok(SceneSwitch {
        name: name.to_owned(),
        layout: SceneLayout {
            crop,
            screen,
            hidden_windows: payload.hidden.iter().map(|one| one.hwnd).collect(),
            ..layout
        },
        transition,
        duration: if transition == TransitionKind::Cut {
            Duration::ZERO
        } else {
            Duration::from_millis(u64::from(payload.duration_ms))
        },
    })
}

/// The recording that takes scene switches now.
struct Running {
    switcher: Arc<SceneSwitcher>,
    origin: (i32, i32),
    size: (u32, u32),
}

/// The scenes of the program.
#[derive(Default)]
pub struct SceneState {
    running: Mutex<Option<Running>>,
    /// The scene the next recording starts on.
    next: Mutex<String>,
}

impl SceneState {
    /// A mailbox for a video recording that starts on `monitor`.
    pub fn begin(&self, monitor: u32) -> Arc<SceneSwitcher> {
        let name = lock(&self.next).clone();
        let switcher = Arc::new(SceneSwitcher::new(if name.is_empty() {
            "Scene 1"
        } else {
            &name
        }));
        let (origin, size) = record_core::video::enumerate_monitors()
            .ok()
            .and_then(|list| list.into_iter().find(|one| one.index == monitor))
            .map_or(((0, 0), (u32::MAX, u32::MAX)), |one| {
                ((one.left, one.top), (one.width, one.height))
            });
        *lock(&self.running) = Some(Running {
            switcher: Arc::clone(&switcher),
            origin,
            size,
        });
        switcher
    }

    /// Forgets the recording once it ends.
    pub fn end(&self) {
        *lock(&self.running) = None;
    }
}

/// Makes a scene the program scene. While a video records, its layout goes
/// to the recorder with the transition.
///
/// With an `id` the scene is first looked for among the ready scenes
/// (`cache_video_scene`): a hit goes to the recorder's next frame and
/// answers `cached`. On a miss, `cachedOnly` answers `miss` and changes
/// nothing; otherwise the layout goes with the overlay and live slots that
/// `set_video_scene` got last, answering `sent`. Idle, the next recording
/// starts on it: `idle`.
#[tauri::command(async)]
pub fn switch_video_scene(
    app: AppHandle,
    state: State<'_, SceneState>,
    scene: ScenePayload,
) -> Result<&'static str, String> {
    let running = lock(&state.running);
    let Some(running) = running.as_ref() else {
        let name = scene.name.trim();
        if !name.is_empty() {
            *lock(&state.next) = name.chars().take(NAME_LIMIT).collect();
        }
        return Ok("idle");
    };
    let transition = TransitionKind::parse(&scene.transition)
        .ok_or_else(|| format!("{} is not a transition", scene.transition))?;
    let duration = Duration::from_millis(u64::from(scene.duration_ms.min(TRANSITION_LIMIT_MS)));
    if let Some(id) = scene.id.as_deref() {
        if let Some(cached) = running.switcher.switch_to(id, transition, duration) {
            follow_cached(&app, &cached);
            return Ok("cached");
        }
        if scene.cached_only {
            return Ok("miss");
        }
    }
    let video = lock(&app.state::<AppState>().video_scene).clone();
    let layout = SceneLayout {
        overlay: video.overlay,
        patches: video.patches,
        ..SceneLayout::default()
    };
    let switch = switch_of(&scene, running.origin, running.size, layout)?;
    running.switcher.request(switch);
    if let Some(id) = scene.id.as_deref() {
        running.switcher.cache().set_current(id);
    }
    Ok("sent")
}

/// After a switch to a ready scene, live patches go to its slots.
fn follow_cached(app: &AppHandle, cached: &CachedScene) {
    lock(&app.state::<AppState>().video_scene).patches = cached.layout.patches.clone();
}

/// Switches a running recording by hotkey without the interface: a scene
/// id, `next` or `previous`, when the scene is ready. The id it went to.
pub fn hotkey_switch(app: &AppHandle, key: &str) -> Option<String> {
    let state = app.state::<SceneState>();
    let running = lock(&state.running);
    let running = running.as_ref()?;
    let id = running.switcher.cache().resolve(key)?;
    let (transition, duration) = {
        let mut cache = running.switcher.cache();
        let scene = cache.get(&id)?;
        (scene.transition, scene.duration)
    };
    let cached = running.switcher.switch_to(&id, transition, duration)?;
    follow_cached(app, &cached);
    Some(id)
}

/// What the interface hears when a hotkey switched the recording itself.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneSwitched {
    /// The scene now on the program.
    pub id: String,
}

/// The event a switch made by a hotkey sends.
pub const SCENE_SWITCHED_EVENT: &str = "scene-switched";

/// Reads a percent-encoded header (the interface's `encodeURIComponent`).
fn header_text(request: &tauri::ipc::Request<'_>, name: &str) -> Result<String, String> {
    let raw = request
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .ok_or_else(|| format!("The {name} header is missing"))?;
    percent_decode(raw).ok_or_else(|| format!("The {name} header is not percent-encoded UTF-8"))
}

fn percent_decode(text: &str) -> Option<String> {
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] == b'%' {
            let hex = std::str::from_utf8(bytes.get(at + 1..at + 3)?).ok()?;
            out.push(u8::from_str_radix(hex, 16).ok()?);
            at += 3;
        } else {
            out.push(bytes[at]);
            at += 1;
        }
    }
    String::from_utf8(out).ok()
}

/// Makes one scene ready for an immediate switch in the running recording.
///
/// The body is the scene's still picture as PNG at canvas size (empty for
/// none). Headers: `id`, `hash` (its content; the same hash again changes
/// nothing), `dynamic` (live slots), and `layout`, the percent-encoded JSON
/// of a `ScenePayload` with its screen, capture area, hidden windows and
/// transition. Answers `kept`, `same`, `overBudget` (that scene switches the
/// slow way) or `idle` when nothing records.
#[tauri::command(async)]
pub fn cache_video_scene(
    state: State<'_, SceneState>,
    request: tauri::ipc::Request<'_>,
) -> Result<&'static str, String> {
    let tauri::ipc::InvokeBody::Raw(png) = request.body() else {
        return Err("The scene arrived without its picture bytes".to_owned());
    };
    let id = header_text(&request, "id")?;
    let hash = header_text(&request, "hash")?;
    let switcher = {
        let running = lock(&state.running);
        let Some(running) = running.as_ref() else {
            return Ok("idle");
        };
        if running.switcher.cache().holds(&id, &hash) {
            return Ok("same");
        }
        (Arc::clone(&running.switcher), running.origin, running.size)
    };
    let payload: ScenePayload = serde_json::from_str(&header_text(&request, "layout")?)
        .map_err(|error| format!("The layout of the scene is not readable: {error}"))?;
    // Decoding and preparing the picture happen here, off the capture loop.
    let ready = crate::commands::scene_overlay(png)?
        .and_then(|overlay| ReadyOverlay::new(&overlay))
        .map(Arc::new);
    let layout = SceneLayout {
        ready,
        patches: crate::commands::scene_slots(&request)?,
        ..SceneLayout::default()
    };
    let (switcher, origin, size) = switcher;
    let switch = switch_of(&payload, origin, size, layout)?;
    let answer = switcher.cache().insert(
        &id,
        CachedScene {
            name: switch.name,
            hash,
            layout: switch.layout,
            transition: switch.transition,
            duration: switch.duration,
        },
    );
    Ok(match answer {
        Cached::Kept => "kept",
        Cached::Same => "same",
        Cached::OverBudget => "overBudget",
    })
}

/// Tells the running recording the order of the scenes and which one is on
/// the program; scenes no longer listed are forgotten. False when idle.
#[tauri::command(async)]
pub fn arrange_video_scenes(
    state: State<'_, SceneState>,
    order: Vec<String>,
    current: String,
) -> bool {
    let running = lock(&state.running);
    let Some(running) = running.as_ref() else {
        return false;
    };
    running
        .switcher
        .cache()
        .arrange(order.into_iter().take(256).collect(), &current);
    true
}

/// One scene hotkey as the interface sends it.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SceneKey {
    /// What the key does: a scene id, `next` or `previous`.
    pub id: String,
    /// The chord, such as `Ctrl+Alt+1`.
    pub keys: String,
}

/// Whether one scene hotkey holds.
#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SceneKeyState {
    pub id: String,
    pub registered: bool,
    pub error: Option<String>,
}

/// The event a scene hotkey sends, with its id.
pub const SCENE_KEY_EVENT: &str = "scene-hotkey";

/// Replaces the global scene hotkeys. Each works while the program is in
/// the tray or behind other windows; one that another program holds, or
/// that does not parse, reports why.
#[tauri::command(async)]
pub fn set_scene_hotkeys(app: AppHandle, keys: Vec<SceneKey>) -> Vec<SceneKeyState> {
    keys::apply(&app, keys)
}

#[cfg(windows)]
mod keys {
    use std::sync::{Mutex, OnceLock, mpsc};

    use record_core::screenshot::hotkeys::Chord;
    use tauri::{AppHandle, Emitter};
    use windows::Win32::{
        Foundation::{LPARAM, WPARAM},
        System::Threading::GetCurrentThreadId,
        UI::{
            Input::KeyboardAndMouse::{
                HOT_KEY_MODIFIERS, MOD_NOREPEAT, RegisterHotKey, UnregisterHotKey,
            },
            WindowsAndMessaging::{GetMessageW, MSG, PostThreadMessageW, WM_APP, WM_HOTKEY},
        },
    };

    use super::{SCENE_KEY_EVENT, SCENE_SWITCHED_EVENT, SceneKey, SceneKeyState, SceneSwitched};

    /// Registration numbers of scene hotkeys start here, clear of the hub's.
    const FIRST: i32 = 0x5C00;
    /// Asks the key thread to register the waiting list again.
    const RELOAD: u32 = WM_APP + 41;

    struct Thread {
        id: u32,
    }

    static THREAD: OnceLock<Thread> = OnceLock::new();
    /// The list the key thread registers next, and where it answers.
    type Waiting = Option<(Vec<(String, Chord)>, mpsc::Sender<Vec<bool>>)>;
    static WAITING: Mutex<Waiting> = Mutex::new(None);

    fn thread(app: &AppHandle) -> Option<&'static Thread> {
        if let Some(thread) = THREAD.get() {
            return Some(thread);
        }
        let (ready, started) = mpsc::channel();
        let app = app.clone();
        std::thread::Builder::new()
            .name("scene-hotkeys".to_owned())
            .spawn(move || run(&app, &ready))
            .ok()?;
        let id = started.recv().ok()?;
        let _ = THREAD.set(Thread { id });
        THREAD.get()
    }

    /// The message loop that owns the registrations.
    fn run(app: &AppHandle, ready: &mpsc::Sender<u32>) {
        let mut message = MSG::default();
        // SAFETY: A thread without a queue gets one on its first message call.
        let id = unsafe { GetCurrentThreadId() };
        let _ = ready.send(id);
        let mut ids: Vec<String> = Vec::new();
        // SAFETY: `message` is a valid MSG for the whole loop.
        while unsafe { GetMessageW(&mut message, None, 0, 0) }.0 > 0 {
            if message.message == WM_HOTKEY {
                let at = usize::try_from(message.wParam.0 as i64 - i64::from(FIRST)).ok();
                if let Some(id) = at.and_then(|at| ids.get(at)) {
                    // A ready scene switches here, at once; the interface follows.
                    let pressed = std::time::Instant::now();
                    if let Some(target) = super::hotkey_switch(app, id) {
                        eprintln!(
                            "scenes: hotkey {id} asked the recorder for {target} in {} us",
                            pressed.elapsed().as_micros()
                        );
                        let _ = app.emit(SCENE_SWITCHED_EVENT, SceneSwitched { id: target });
                    } else {
                        let _ = app.emit(SCENE_KEY_EVENT, id.clone());
                    }
                }
            } else if message.message == RELOAD {
                let waiting = crate::commands::lock(&WAITING).take();
                let Some((list, answer)) = waiting else {
                    continue;
                };
                for at in 0..ids.len() {
                    // SAFETY: Unregistering a number this thread holds.
                    let _ = unsafe { UnregisterHotKey(None, FIRST + at as i32) };
                }
                ids = list.iter().map(|(id, _)| id.clone()).collect();
                let held = list
                    .iter()
                    .enumerate()
                    .map(|(at, (_, chord))| {
                        let modifiers = HOT_KEY_MODIFIERS(chord.modifiers()) | MOD_NOREPEAT;
                        // SAFETY: No pointer arguments; a held chord only fails.
                        unsafe {
                            RegisterHotKey(None, FIRST + at as i32, modifiers, u32::from(chord.key))
                        }
                        .is_ok()
                    })
                    .collect();
                let _ = answer.send(held);
            }
        }
    }

    pub(super) fn apply(app: &AppHandle, keys: Vec<SceneKey>) -> Vec<SceneKeyState> {
        let mut states = Vec::new();
        let mut list = Vec::new();
        for key in keys.into_iter().take(64) {
            match Chord::parse(&key.keys) {
                Ok(chord) => list.push((key.id.clone(), chord)),
                Err(error) => states.push(SceneKeyState {
                    id: key.id,
                    registered: false,
                    error: Some(error),
                }),
            }
        }
        let Some(thread) = thread(app) else {
            return states;
        };
        let (answer, held) = mpsc::channel();
        let names: Vec<String> = list.iter().map(|(id, _)| id.clone()).collect();
        *crate::commands::lock(&WAITING) = Some((list, answer));
        // SAFETY: Posting to the key thread's queue; no pointers.
        let _ = unsafe { PostThreadMessageW(thread.id, RELOAD, WPARAM(0), LPARAM(0)) };
        let held = held
            .recv_timeout(std::time::Duration::from_secs(2))
            .unwrap_or_default();
        for (at, id) in names.into_iter().enumerate() {
            let registered = held.get(at).copied().unwrap_or(false);
            states.push(SceneKeyState {
                id,
                registered,
                error: (!registered).then(|| "Another program holds this key".to_owned()),
            });
        }
        states
    }
}

#[cfg(not(windows))]
mod keys {
    use tauri::AppHandle;

    use super::{SceneKey, SceneKeyState};

    pub(super) fn apply(_: &AppHandle, keys: Vec<SceneKey>) -> Vec<SceneKeyState> {
        keys.into_iter()
            .map(|key| SceneKeyState {
                id: key.id,
                registered: false,
                error: Some("Global keys need Windows".to_owned()),
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn payload(json: &str) -> ScenePayload {
        serde_json::from_str(json).expect("payload")
    }

    #[test]
    fn a_scene_becomes_a_switch_relative_to_its_monitor() {
        let scene = payload(
            r#"{"name":" Talk ","screen":{"left":0,"top":0,"width":960,"height":540},"region":{"left":2020,"top":100,"width":800,"height":600},"hidden":[{"hwnd":42}],"transition":"slideLeft","durationMs":400}"#,
        );
        let switch =
            switch_of(&scene, (1920, 0), (2560, 1440), SceneLayout::default()).expect("valid");
        assert_eq!(switch.name, "Talk");
        assert_eq!(switch.transition, TransitionKind::SlideLeft);
        assert_eq!(switch.duration, Duration::from_millis(400));
        assert_eq!(
            switch.layout.crop,
            Some(CropRect {
                left: 100,
                top: 100,
                width: 800,
                height: 600
            })
        );
        assert_eq!(
            switch.layout.screen,
            Some(ScreenRect {
                x: 0,
                y: 0,
                width: 960,
                height: 540
            })
        );
        assert_eq!(switch.layout.hidden_windows, vec![42]);
    }

    #[test]
    fn a_cut_takes_no_time() {
        let scene = payload(r#"{"name":"A","transition":"cut","durationMs":900}"#);
        let switch =
            switch_of(&scene, (0, 0), (1920, 1080), SceneLayout::default()).expect("valid");
        assert_eq!(switch.duration, Duration::ZERO);
        assert_eq!(switch.layout.crop, None);
    }

    #[test]
    fn layout_headers_are_percent_decoded() {
        assert_eq!(
            percent_decode("%7B%22name%22%3A%22Caf%C3%A9%22%7D").as_deref(),
            Some(r#"{"name":"Café"}"#)
        );
        assert_eq!(percent_decode("%zz"), None);
        assert_eq!(percent_decode("%C3"), None, "half a character");
        let scene = payload(r#"{"id":"s1","cachedOnly":true,"name":"A","transition":"cut"}"#);
        assert_eq!(scene.id.as_deref(), Some("s1"));
        assert!(scene.cached_only);
    }

    #[test]
    fn bad_scenes_are_refused() {
        let bad = [
            r#"{"name":"  ","transition":"fade"}"#,
            r#"{"name":"A","transition":"wipe"}"#,
            r#"{"name":"A","transition":"fade","durationMs":9000}"#,
            r#"{"name":"A","transition":"fade","screen":{"left":0,"top":0,"width":0,"height":5}}"#,
            r#"{"name":"A","transition":"fade","region":{"left":-10,"top":0,"width":100,"height":100}}"#,
            r#"{"name":"A","transition":"fade","region":{"left":1900,"top":0,"width":100,"height":100}}"#,
        ];
        for json in bad {
            assert!(
                switch_of(&payload(json), (0, 0), (1920, 1080), SceneLayout::default()).is_err(),
                "{json}"
            );
        }
    }
}

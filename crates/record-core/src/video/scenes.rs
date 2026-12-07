//! Scenes of a running recording: switching the composed layout live, the
//! transition between two composed canvases, and the sidecar that records
//! when each scene went live.

use std::{
    path::{Path, PathBuf},
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use super::{
    CropRect, OverlayPatches, ScreenRect, VideoOverlay, overlay::PreparedOverlay,
    windows_meta::json_string,
};

/// How one scene gives way to the next.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum TransitionKind {
    /// The new scene at once.
    Cut,
    /// A crossfade of the two canvases.
    #[default]
    Fade,
    /// The new scene pushes the old one out to the left.
    SlideLeft,
    /// The new scene pushes the old one out to the right.
    SlideRight,
    /// The new scene grows from the centre over the old one.
    Zoom,
}

impl TransitionKind {
    /// Reads the name the interface uses.
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "cut" => Self::Cut,
            "fade" => Self::Fade,
            "slideLeft" => Self::SlideLeft,
            "slideRight" => Self::SlideRight,
            "zoom" => Self::Zoom,
            _ => return None,
        })
    }

    /// The name the interface uses.
    pub const fn name(self) -> &'static str {
        match self {
            Self::Cut => "cut",
            Self::Fade => "fade",
            Self::SlideLeft => "slideLeft",
            Self::SlideRight => "slideRight",
            Self::Zoom => "zoom",
        }
    }
}

/// What one scene composes on the canvas.
#[derive(Clone, Debug, Default)]
pub struct SceneLayout {
    /// The captured part of the monitor; `None` keeps the current one.
    pub crop: Option<CropRect>,
    /// Where the capture lands on the canvas; `None` keeps the current place.
    pub screen: Option<ScreenRect>,
    /// The still layers of the scene, at canvas size.
    pub overlay: Option<Arc<VideoOverlay>>,
    /// The live layer slots of the scene.
    pub patches: Option<Arc<OverlayPatches>>,
    /// Windows painted black in this scene.
    pub hidden_windows: Vec<i64>,
    /// The still layers prepared ahead of time; used before `overlay`.
    pub ready: Option<Arc<ReadyOverlay>>,
}

/// A scene's still picture scaled and scanned once, ahead of any switch, so
/// going to the scene costs the capture loop no conversion.
pub struct ReadyOverlay {
    prepared: Arc<PreparedOverlay>,
}

impl std::fmt::Debug for ReadyOverlay {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        let (width, height) = self.prepared.size();
        write!(formatter, "ReadyOverlay({width}x{height})")
    }
}

impl ReadyOverlay {
    /// Prepares `overlay` at its own size; `None` when nothing in it shows.
    pub fn new(overlay: &VideoOverlay) -> Option<Self> {
        PreparedOverlay::new(overlay, overlay.width, overlay.height).map(|prepared| Self {
            prepared: Arc::new(prepared),
        })
    }

    /// Bytes of picture held.
    pub fn bytes(&self) -> usize {
        self.prepared.bytes()
    }

    /// The picture for a canvas of `width` × `height`: shared when the sizes
    /// match, scaled again otherwise.
    pub(super) fn for_canvas(&self, width: u32, height: u32) -> Option<Arc<PreparedOverlay>> {
        if self.prepared.size() == (width, height) {
            Some(Arc::clone(&self.prepared))
        } else {
            self.prepared.rescaled(width, height).map(Arc::new)
        }
    }
}

/// Most bytes of still pictures a recording keeps ready for its scenes.
pub const CACHE_BUDGET: usize = 512 * 1024 * 1024;

/// One scene kept ready for a switch.
#[derive(Clone, Debug)]
pub struct CachedScene {
    /// The scene's name, for the sidecar.
    pub name: String,
    /// What the interface's content hash was when it was made.
    pub hash: String,
    /// What it composes, its still picture prepared.
    pub layout: SceneLayout,
    /// How it comes in when a hotkey picks it.
    pub transition: TransitionKind,
    /// How long that transition runs.
    pub duration: Duration,
}

impl CachedScene {
    fn bytes(&self) -> usize {
        self.layout.ready.as_ref().map_or(0, |ready| ready.bytes())
    }
}

/// What became of a scene offered to the cache.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Cached {
    /// Kept; switches to it are immediate.
    Kept,
    /// Already there with the same content; nothing changed.
    Same,
    /// Over the memory budget: switches to it take the slow path.
    OverBudget,
}

/// The scenes of a running recording, ready to switch to, keyed by id.
#[derive(Debug, Default)]
pub struct SceneCache {
    scenes: std::collections::HashMap<String, CachedScene>,
    /// Scene ids in the order of the strip, for next and previous.
    order: Vec<String>,
    /// The scene on the program now.
    current: String,
    budget: usize,
    /// Whether the budget warning was given.
    warned: bool,
    /// Whether a miss was logged.
    missed: bool,
}

impl SceneCache {
    /// A cache of at most `budget` bytes of pictures.
    pub fn with_budget(budget: usize) -> Self {
        Self {
            budget,
            ..Self::default()
        }
    }

    /// Bytes of pictures held.
    pub fn bytes(&self) -> usize {
        self.scenes.values().map(CachedScene::bytes).sum()
    }

    /// Whether the scene is held with this content.
    pub fn holds(&self, id: &str, hash: &str) -> bool {
        self.scenes.get(id).is_some_and(|scene| scene.hash == hash)
    }

    /// Keeps a scene, replacing one of the same id whose content changed.
    pub fn insert(&mut self, id: &str, scene: CachedScene) -> Cached {
        if self.holds(id, &scene.hash) {
            return Cached::Same;
        }
        let others = self.bytes() - self.scenes.get(id).map_or(0, CachedScene::bytes);
        if others + scene.bytes() > self.budget {
            // The old content is stale either way.
            self.scenes.remove(id);
            if !self.warned {
                self.warned = true;
                eprintln!(
                    "scenes: the ready pictures would pass {} MB; {id} and any further scenes switch on demand",
                    self.budget / (1024 * 1024)
                );
            }
            return Cached::OverBudget;
        }
        self.scenes.insert(id.to_owned(), scene);
        Cached::Kept
    }

    /// Sets the order of the strip and the program scene, and forgets
    /// scenes that are gone.
    pub fn arrange(&mut self, order: Vec<String>, current: &str) {
        self.scenes.retain(|id, _| order.contains(id));
        self.order = order;
        current.clone_into(&mut self.current);
    }

    /// The scene on the program now.
    pub fn current(&self) -> &str {
        &self.current
    }

    /// Notes a scene that went on the program another way.
    pub fn set_current(&mut self, id: &str) {
        id.clone_into(&mut self.current);
    }

    /// The id a hotkey means: a scene id, or `next` / `previous` round the strip.
    pub fn resolve(&self, key: &str) -> Option<String> {
        let by = match key {
            "next" => 1,
            "previous" => -1,
            id => {
                return self
                    .order
                    .iter()
                    .any(|one| one == id)
                    .then(|| id.to_owned());
            }
        };
        let count = self.order.len() as isize;
        if count == 0 {
            return None;
        }
        let at = self
            .order
            .iter()
            .position(|one| *one == self.current)
            .map_or(0, |at| at as isize);
        self.order
            .get((at + by).rem_euclid(count) as usize)
            .cloned()
    }

    /// The ready scene, if held; a miss is logged once.
    pub fn get(&mut self, id: &str) -> Option<&CachedScene> {
        if !self.scenes.contains_key(id) && !self.missed {
            self.missed = true;
            eprintln!("scenes: {id} is not ready; switching on demand");
        }
        self.scenes.get(id)
    }
}

/// One request to go to another scene.
#[derive(Clone, Debug)]
pub struct SceneSwitch {
    /// The scene's name, for the sidecar.
    pub name: String,
    /// What it composes.
    pub layout: SceneLayout,
    /// How it comes in.
    pub transition: TransitionKind,
    /// How long the transition runs.
    pub duration: Duration,
}

/// The mailbox between the interface and a running recording: the newest
/// request wins; the capture loop takes it at its next frame.
#[derive(Debug)]
pub struct SceneSwitcher {
    pending: Mutex<Option<(SceneSwitch, Instant)>>,
    requests: AtomicU64,
    /// The name of the scene the recording starts with.
    initial: Mutex<String>,
    /// The scenes kept ready for a switch.
    cache: Mutex<SceneCache>,
    /// Microseconds from the last request to the frame that took it.
    latency_us: AtomicU64,
}

impl Default for SceneSwitcher {
    fn default() -> Self {
        Self::new("")
    }
}

fn locked<T>(mutex: &Mutex<T>) -> std::sync::MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

impl SceneSwitcher {
    /// A mailbox for a recording that starts on `initial`.
    pub fn new(initial: &str) -> Self {
        Self::with_budget(initial, CACHE_BUDGET)
    }

    /// A mailbox whose scene cache holds at most `budget` bytes.
    pub fn with_budget(initial: &str, budget: usize) -> Self {
        Self {
            pending: Mutex::new(None),
            requests: AtomicU64::new(0),
            initial: Mutex::new(initial.to_owned()),
            cache: Mutex::new(SceneCache::with_budget(budget)),
            latency_us: AtomicU64::new(0),
        }
    }

    /// Asks the recording to switch; replaces a request not yet taken.
    pub fn request(&self, switch: SceneSwitch) {
        *locked(&self.pending) = Some((switch, Instant::now()));
        self.requests.fetch_add(1, Ordering::Release);
    }

    /// Takes the newest request, if any, and notes how long it waited.
    pub fn take(&self) -> Option<SceneSwitch> {
        let (switch, asked) = locked(&self.pending).take()?;
        let waited = u64::try_from(asked.elapsed().as_micros()).unwrap_or(u64::MAX);
        self.latency_us.store(waited, Ordering::Release);
        Some(switch)
    }

    /// How long the last request taken waited for its frame.
    pub fn last_latency(&self) -> Duration {
        Duration::from_micros(self.latency_us.load(Ordering::Acquire))
    }

    /// The scenes kept ready.
    pub fn cache(&self) -> std::sync::MutexGuard<'_, SceneCache> {
        locked(&self.cache)
    }

    /// Switches to a ready scene by id: the recorder takes it at its next
    /// frame. The cached layout, or `None` on a miss, when the caller must
    /// send the scene the slow way.
    pub fn switch_to(
        &self,
        id: &str,
        transition: TransitionKind,
        duration: Duration,
    ) -> Option<CachedScene> {
        let scene = {
            let mut cache = self.cache();
            let scene = cache.get(id)?.clone();
            cache.current = id.to_owned();
            scene
        };
        self.request(SceneSwitch {
            name: scene.name.clone(),
            layout: scene.layout.clone(),
            transition,
            duration: if transition == TransitionKind::Cut {
                Duration::ZERO
            } else {
                duration
            },
        });
        Some(scene)
    }

    /// Requests made so far.
    pub fn requests(&self) -> u64 {
        self.requests.load(Ordering::Acquire)
    }

    /// The scene the recording starts with.
    pub fn initial(&self) -> String {
        self.initial
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }
}

/// Eases a linear progress from 0 to 1 in and out.
fn ease(t: f32) -> f32 {
    let t = t.clamp(0.0, 1.0);
    t * t * (3.0 - 2.0 * t)
}

/// Draws one frame of a transition between two NV12 canvases of
/// `width` × `height` (even) into `out`. `t` runs from 0 (all `from`) to 1
/// (all `to`) and is eased here.
pub fn blend_transition(
    from: &[u8],
    to: &[u8],
    width: u32,
    height: u32,
    kind: TransitionKind,
    t: f32,
    out: &mut [u8],
) {
    let (w, h) = (width as usize, height as usize);
    let luma = w * h;
    let total = luma + luma / 2;
    if from.len() < total || to.len() < total || out.len() < total {
        return;
    }
    let p = ease(t);
    match kind {
        TransitionKind::Cut => out[..total].copy_from_slice(&to[..total]),
        TransitionKind::Fade => {
            let a = (p * 256.0).round() as u32;
            for ((o, &f), &n) in out[..total].iter_mut().zip(from).zip(to) {
                *o = ((u32::from(f) * (256 - a) + u32::from(n) * a + 128) >> 8) as u8;
            }
        }
        TransitionKind::SlideLeft | TransitionKind::SlideRight => {
            // An even shift keeps the chroma pairs whole.
            let shift = ((p * w as f32).round() as usize).min(w) & !1;
            let left = kind == TransitionKind::SlideLeft;
            // Each row (luma rows, then chroma rows of `w` bytes) slides alike.
            for row in 0..(h + h / 2) {
                let at = row * w;
                let (f, n, o) = (&from[at..at + w], &to[at..at + w], &mut out[at..at + w]);
                if left {
                    // Old moves left by `shift`; new enters from the right.
                    o[..w - shift].copy_from_slice(&f[shift..]);
                    o[w - shift..].copy_from_slice(&n[..shift]);
                } else {
                    o[shift..].copy_from_slice(&f[..w - shift]);
                    o[..shift].copy_from_slice(&n[w - shift..]);
                }
            }
        }
        TransitionKind::Zoom => {
            out[..total].copy_from_slice(&from[..total]);
            let scale = p.max(0.02);
            let (zw, zh) = (
                ((w as f32 * scale) as usize) & !1,
                ((h as f32 * scale) as usize) & !1,
            );
            if zw < 2 || zh < 2 {
                return;
            }
            let (x0, y0) = (((w - zw) / 2) & !1, ((h - zh) / 2) & !1);
            for y in 0..zh {
                let sy = (y * h / zh).min(h - 1);
                for x in 0..zw {
                    let sx = (x * w / zw).min(w - 1);
                    out[(y0 + y) * w + x0 + x] = to[sy * w + sx];
                }
            }
            // Chroma: half the rows, pairs of bytes per two pixels.
            let (cw, ch) = (zw / 2, zh / 2);
            for y in 0..ch {
                let sy = (y * (h / 2) / ch).min(h / 2 - 1);
                for x in 0..cw {
                    let sx = (x * (w / 2) / cw).min(w / 2 - 1);
                    let at = luma + (y0 / 2 + y) * w + (x0 / 2 + x) * 2;
                    let src = luma + sy * w + sx * 2;
                    out[at] = to[src];
                    out[at + 1] = to[src + 1];
                }
            }
        }
    }
}

/// One scene going live during a recording.
#[derive(Clone, Debug, PartialEq)]
pub struct SceneMark {
    /// Seconds of recorded media when the switch began.
    pub at: f64,
    /// The scene's name.
    pub scene: String,
    /// How it came in.
    pub transition: TransitionKind,
    /// Milliseconds of the transition.
    pub duration_ms: u64,
}

/// The scene sidecar of a video: `<stem>.scenes.json`.
pub fn scenes_sidecar(video: &Path) -> PathBuf {
    video.with_extension("scenes.json")
}

/// The sidecar text: `{"version":1,"scenes":[{"at":…,"scene":…,"transition":…,"durationMs":…}]}`.
pub fn scenes_json(marks: &[SceneMark]) -> String {
    let rows: Vec<String> = marks
        .iter()
        .map(|mark| {
            format!(
                "{{\"at\":{:.3},\"scene\":{},\"transition\":\"{}\",\"durationMs\":{}}}",
                mark.at,
                json_string(&mark.scene),
                mark.transition.name(),
                mark.duration_ms
            )
        })
        .collect();
    format!("{{\"version\":1,\"scenes\":[{}]}}\n", rows.join(","))
}

/// A transition that runs in the capture loop.
pub(super) struct RunningTransition {
    /// The canvas as it was when the switch began.
    pub(super) from: Vec<u8>,
    pub(super) kind: TransitionKind,
    pub(super) frames: u32,
    pub(super) done: u32,
}

impl RunningTransition {
    /// Progress of the next frame, or `None` when finished.
    pub(super) fn step(&mut self) -> Option<f32> {
        if self.done >= self.frames {
            return None;
        }
        self.done += 1;
        Some(self.done as f32 / self.frames as f32)
    }
}

/// Frames a transition of `duration` takes at `fps`; none for a cut.
pub fn transition_frames(kind: TransitionKind, duration: Duration, fps: u32) -> u32 {
    if kind == TransitionKind::Cut {
        return 0;
    }
    (duration.as_secs_f64() * f64::from(fps))
        .round()
        .clamp(0.0, 600.0) as u32
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A flat NV12 canvas with luma `y` and neutral chroma.
    fn flat(w: usize, h: usize, y: u8) -> Vec<u8> {
        let mut data = vec![y; w * h];
        data.extend(std::iter::repeat_n(128, w * h / 2));
        data
    }

    #[test]
    fn crossfade_runs_from_old_to_new() {
        let (from, to) = (flat(4, 2, 0), flat(4, 2, 200));
        let mut out = vec![0; 12];
        blend_transition(&from, &to, 4, 2, TransitionKind::Fade, 0.0, &mut out);
        assert_eq!(out[0], 0);
        blend_transition(&from, &to, 4, 2, TransitionKind::Fade, 0.5, &mut out);
        assert_eq!(out[0], 100);
        assert_eq!(out[8], 128, "neutral chroma stays neutral");
        blend_transition(&from, &to, 4, 2, TransitionKind::Fade, 1.0, &mut out);
        assert_eq!(out[0], 200);
    }

    #[test]
    fn slide_left_pushes_old_out_and_brings_new_in_from_the_right() {
        let (from, to) = (flat(8, 2, 10), flat(8, 2, 90));
        let mut out = vec![0; 24];
        blend_transition(&from, &to, 8, 2, TransitionKind::SlideLeft, 0.5, &mut out);
        assert_eq!(&out[..8], &[10, 10, 10, 10, 90, 90, 90, 90]);
        blend_transition(&from, &to, 8, 2, TransitionKind::SlideRight, 0.5, &mut out);
        assert_eq!(&out[..8], &[90, 90, 90, 90, 10, 10, 10, 10]);
        blend_transition(&from, &to, 8, 2, TransitionKind::SlideLeft, 1.0, &mut out);
        assert!(out[..16].iter().all(|&v| v == 90));
    }

    #[test]
    fn zoom_grows_new_from_the_centre() {
        let (from, to) = (flat(16, 16, 0), flat(16, 16, 255));
        let mut out = vec![0; 16 * 24];
        blend_transition(&from, &to, 16, 16, TransitionKind::Zoom, 0.5, &mut out);
        assert_eq!(out[0], 0, "the corner is still the old scene");
        assert_eq!(out[8 * 16 + 8], 255, "the centre is the new scene");
        blend_transition(&from, &to, 16, 16, TransitionKind::Zoom, 1.0, &mut out);
        assert!(out[..256].iter().all(|&v| v == 255));
    }

    #[test]
    fn transition_names_round_trip() {
        for kind in [
            TransitionKind::Cut,
            TransitionKind::Fade,
            TransitionKind::SlideLeft,
            TransitionKind::SlideRight,
            TransitionKind::Zoom,
        ] {
            assert_eq!(TransitionKind::parse(kind.name()), Some(kind));
        }
        assert_eq!(TransitionKind::parse("wipe"), None);
    }

    #[test]
    fn frames_follow_duration_and_cut_takes_none() {
        let ms300 = Duration::from_millis(300);
        assert_eq!(transition_frames(TransitionKind::Fade, ms300, 60), 18);
        assert_eq!(transition_frames(TransitionKind::Cut, ms300, 60), 0);
    }

    #[test]
    fn sidecar_lists_marks_in_order() {
        let marks = [
            SceneMark {
                at: 0.0,
                scene: "Scene 1".into(),
                transition: TransitionKind::Cut,
                duration_ms: 0,
            },
            SceneMark {
                at: 4.25,
                scene: "Talk \"head\"".into(),
                transition: TransitionKind::Fade,
                duration_ms: 300,
            },
        ];
        assert_eq!(
            scenes_json(&marks),
            "{\"version\":1,\"scenes\":[{\"at\":0.000,\"scene\":\"Scene 1\",\"transition\":\"cut\",\"durationMs\":0},{\"at\":4.250,\"scene\":\"Talk \\\"head\\\"\",\"transition\":\"fade\",\"durationMs\":300}]}\n"
        );
        assert_eq!(
            scenes_sidecar(Path::new("C:/v/rec.mp4")),
            PathBuf::from("C:/v/rec.scenes.json")
        );
    }

    /// A scene of `side` × `side` with an opaque still picture.
    fn ready_scene(name: &str, hash: &str, side: u32) -> CachedScene {
        let overlay = VideoOverlay {
            width: side,
            height: side,
            pixels: vec![255; (side * side * 4) as usize],
        };
        CachedScene {
            name: name.into(),
            hash: hash.into(),
            transition: TransitionKind::Cut,
            duration: Duration::ZERO,
            layout: SceneLayout {
                screen: Some(ScreenRect {
                    x: 0,
                    y: 0,
                    width: side,
                    height: side,
                }),
                ready: ReadyOverlay::new(&overlay).map(Arc::new),
                ..SceneLayout::default()
            },
        }
    }

    #[test]
    fn a_switch_by_id_is_taken_at_the_next_frame() {
        let switcher = SceneSwitcher::new("A");
        switcher.cache().insert("b", ready_scene("Talk", "h1", 4));
        switcher.cache().arrange(vec!["a".into(), "b".into()], "a");
        let asked = Instant::now();
        let kept = switcher.switch_to("b", TransitionKind::Fade, Duration::from_millis(300));
        assert!(kept.is_some());
        // The capture loop's next frame takes it whole, picture prepared.
        let switch = switcher.take().expect("taken at the next frame");
        assert!(asked.elapsed() < Duration::from_millis(50));
        assert!(switcher.last_latency() < Duration::from_millis(50));
        assert_eq!(switch.name, "Talk");
        assert_eq!(switch.transition, TransitionKind::Fade);
        assert_eq!(switch.duration, Duration::from_millis(300));
        let ready = switch.layout.ready.expect("prepared picture");
        assert!(ready.for_canvas(4, 4).is_some());
        assert_eq!(switcher.cache().current(), "b");
        assert_eq!(switcher.cache().resolve("next").as_deref(), Some("a"));
        assert_eq!(switcher.cache().resolve("previous").as_deref(), Some("a"));
    }

    #[test]
    fn a_miss_asks_for_the_slow_way() {
        let switcher = SceneSwitcher::new("A");
        assert!(
            switcher
                .switch_to("nope", TransitionKind::Cut, Duration::ZERO)
                .is_none()
        );
        assert!(switcher.take().is_none(), "nothing reaches the recorder");
        assert_eq!(switcher.requests(), 0);
        // A second miss is fine too (logged only once).
        assert!(
            switcher
                .switch_to("nope", TransitionKind::Cut, Duration::ZERO)
                .is_none()
        );
    }

    #[test]
    fn changed_content_replaces_the_ready_scene() {
        let mut cache = SceneCache::with_budget(CACHE_BUDGET);
        assert_eq!(cache.insert("a", ready_scene("A", "h1", 4)), Cached::Kept);
        assert_eq!(cache.insert("a", ready_scene("A", "h1", 4)), Cached::Same);
        assert!(cache.holds("a", "h1"));
        assert_eq!(cache.insert("a", ready_scene("A2", "h2", 8)), Cached::Kept);
        assert!(!cache.holds("a", "h1"));
        assert_eq!(cache.get("a").map(|one| one.name.as_str()), Some("A2"));
        assert_eq!(cache.bytes(), 8 * 8 * 4);
        // A scene gone from the strip is forgotten.
        cache.arrange(vec!["b".into()], "b");
        assert!(cache.get("a").is_none());
        assert_eq!(cache.bytes(), 0);
    }

    #[test]
    fn the_budget_caps_ready_pictures() {
        // Room for two 8 × 8 pictures (256 bytes each).
        let mut cache = SceneCache::with_budget(600);
        assert_eq!(cache.insert("a", ready_scene("A", "1", 8)), Cached::Kept);
        assert_eq!(cache.insert("b", ready_scene("B", "1", 8)), Cached::Kept);
        assert_eq!(
            cache.insert("c", ready_scene("C", "1", 8)),
            Cached::OverBudget
        );
        assert!(cache.get("c").is_none(), "c switches on demand");
        assert_eq!(cache.bytes(), 512);
        // Replacing a held scene counts its own bytes once.
        assert_eq!(cache.insert("b", ready_scene("B", "2", 8)), Cached::Kept);
        // A grown scene over the budget drops its stale picture.
        assert_eq!(
            cache.insert("b", ready_scene("B", "3", 16)),
            Cached::OverBudget
        );
        assert!(cache.get("b").is_none());
        assert_eq!(cache.bytes(), 256);
    }

    #[test]
    fn the_newest_request_wins() {
        let switcher = SceneSwitcher::new("A");
        let ask = |name: &str| SceneSwitch {
            name: name.into(),
            layout: SceneLayout::default(),
            transition: TransitionKind::Cut,
            duration: Duration::ZERO,
        };
        switcher.request(ask("B"));
        switcher.request(ask("C"));
        assert_eq!(switcher.take().map(|one| one.name), Some("C".into()));
        assert!(switcher.take().is_none());
        assert_eq!(switcher.requests(), 2);
        assert_eq!(switcher.initial(), "A");
    }
}

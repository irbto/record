//! The live side of the audio editor: track effect chains with keyframes,
//! real-time playback through WASAPI, and the processed waveform that
//! re-renders in the background after a change.
//!
//! Events:
//! - `audioPlayhead` `{ seconds }`: about 30 times a second while playing,
//!   from the output clock (what is heard now).
//! - `audioUnderrun` `{ count, load }`: the output ran dry because the
//!   chains could not keep up; `load` is the share of the buffer time spent
//!   rendering.
//! - `audioRendered` `{ track, from, to }`: seconds of a track's processed
//!   waveform that are ready.

use std::{
    collections::HashMap,
    sync::{
        Arc, LazyLock, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    thread,
    time::Duration,
};

use rayon::prelude::*;
use record_core::audio_edit::{
    Document, Mix, Track, TrackId,
    chain::{Automation, Ease, PEAK_BIN, TrackEffect, earliest_change, render_peaks, render_track},
    effects::NoiseProfile,
    engine::{ChainUpdate, Control, Player},
    params::{ParamValue, Params},
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager, ipc::Response};

use crate::{
    audio_editing::{CurvePointIn, DOCUMENT, ParamIn, lock, text, values},
    commands::AppState,
};

/// Largest number of waveform columns in one answer.
const PEAK_BINS_LIMIT: u32 = 16_384;
/// Seconds of a track that one background render task covers.
const RENDER_CHUNK_SECONDS: usize = 10;

// ---------------------------------------------------------------- serde

/// A keyframe: `[seconds, value]` or `[seconds, value, ease]`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum KeyIn {
    Eased(f64, f64, String),
    Plain(f64, f64),
}

const fn enabled() -> bool {
    true
}

const fn full() -> f64 {
    1.0
}

/// One effect of a track chain, as `TrackEffect` of `types.ts`.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct TrackEffectInfo {
    pub id: String,
    pub effect: String,
    #[serde(default = "enabled")]
    pub enabled: bool,
    #[serde(default)]
    pub params: HashMap<String, ParamIn>,
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    pub automation: HashMap<String, Vec<KeyIn>>,
    #[serde(default = "full")]
    pub mix: f64,
    /// Where on the timeline it works, in seconds; none is the whole track.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub range: Option<EffectRange>,
}

/// A stretch of the timeline, in seconds.
#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq)]
pub struct EffectRange {
    pub start: f64,
    pub end: f64,
}

/// Converts a chain from the interface.
///
/// # Errors
///
/// Fails for an unknown effect or one that cannot run live.
pub fn chain_from(list: Vec<TrackEffectInfo>) -> Result<Vec<TrackEffect>, String> {
    list.into_iter()
        .map(|effect| {
            let params = Params::effect(&effect.effect, values(effect.params)).map_err(text)?;
            let automation = Automation::new(effect.automation.into_iter().map(|(key, keys)| {
                let keys = keys
                    .into_iter()
                    .map(|key| match key {
                        KeyIn::Eased(time, value, ease) => (time, value, Ease::parse(&ease)),
                        KeyIn::Plain(time, value) => (time, value, Ease::Linear),
                    })
                    .collect();
                (key, keys)
            }));
            TrackEffect::new(effect.id, effect.enabled, params, automation, effect.mix)
                .map(|made| made.with_range(effect.range.map(|r| (r.start, r.end))))
                .map_err(text)
        })
        .collect()
}

/// Describes a chain for the interface.
#[must_use]
pub fn chain_info(list: &[TrackEffect]) -> Vec<TrackEffectInfo> {
    list.iter()
        .map(|effect| TrackEffectInfo {
            id: effect.id.clone(),
            effect: effect.kind().to_owned(),
            enabled: effect.enabled,
            params: effect
                .params
                .values()
                .iter()
                .map(|(key, value)| {
                    let value = match value {
                        ParamValue::Number(number) => ParamIn::Number(*number),
                        ParamValue::Bool(flag) => ParamIn::Bool(*flag),
                        ParamValue::Text(text) => ParamIn::Text(text.clone()),
                        ParamValue::Curve(points) => ParamIn::Curve(
                            points
                                .iter()
                                .map(|point| CurvePointIn {
                                    hz: point.hz,
                                    db: point.db,
                                })
                                .collect(),
                        ),
                    };
                    (key.clone(), value)
                })
                .collect(),
            automation: effect
                .automation
                .0
                .iter()
                .map(|(key, keys)| {
                    let keys = keys
                        .iter()
                        .map(|&(time, value, ease)| {
                            KeyIn::Eased(time, value, ease.name().to_owned())
                        })
                        .collect();
                    (key.clone(), keys)
                })
                .collect(),
            mix: effect.mix,
            range: effect.range.map(|(start, end)| EffectRange { start, end }),
        })
        .collect()
}

// ---------------------------------------------------------------- playback

/// The stream that plays now.
struct Playing {
    control: Arc<Control>,
}

static PLAYING: Mutex<Option<Playing>> = Mutex::new(None);

#[derive(Clone, Copy, Debug, Serialize)]
struct Playhead {
    seconds: f64,
}

#[derive(Clone, Copy, Debug, Serialize)]
struct Underrun {
    count: u64,
    load: f64,
}

/// Stops playback at once.
pub fn stop() {
    if let Some(playing) = lock(&PLAYING).take() {
        playing.control.stop.store(true, Ordering::Relaxed);
    }
}

/// Plays frames `range` of a mix in real time and returns the seconds that
/// play. Each track runs through its chain as it plays, warmed up before
/// the start.
///
/// # Errors
///
/// Fails when there is nothing to play or no output device.
pub fn play(app: AppHandle, mix: &Mix, range: std::ops::Range<usize>) -> Result<f64, String> {
    stop();
    let (start, end) = (range.start, range.end.min(mix.frames()));
    if start >= end {
        return Err("There is nothing to play here".to_owned());
    }
    let rate = mix.sample_rate;
    let player = Player::new(mix, start..end);
    let control = Arc::new(Control::default());
    control.position.store(start as u64, Ordering::Relaxed);
    start_output(player, Arc::clone(&control))?;
    *lock(&PLAYING) = Some(Playing {
        control: Arc::clone(&control),
    });
    // Report the playhead and keep a running recording paused, so that its
    // loopback does not record the editor.
    let _ = thread::Builder::new()
        .name("audio-editor-playhead".to_owned())
        .spawn(move || {
            let pause = app.state::<AppState>().pause_switch();
            let was_paused = pause
                .as_ref()
                .map(|pause| pause.swap(true, Ordering::Relaxed));
            let mut underruns = 0;
            loop {
                let done = control.done.load(Ordering::Acquire);
                let seconds = control.position.load(Ordering::Relaxed) as f64 / f64::from(rate);
                let _ = app.emit("audioPlayhead", Playhead { seconds });
                let count = control.underruns.load(Ordering::Relaxed);
                if count != underruns {
                    underruns = count;
                    let load = control.load.load(Ordering::Relaxed) as f64 / 1000.0;
                    let _ = app.emit("audioUnderrun", Underrun { count, load });
                }
                if done {
                    break;
                }
                thread::sleep(Duration::from_millis(33));
            }
            if let (Some(pause), Some(was_paused)) = (pause, was_paused) {
                pause.store(was_paused, Ordering::Relaxed);
            }
            let mut playing = lock(&PLAYING);
            if playing
                .as_ref()
                .is_some_and(|now| Arc::ptr_eq(&now.control, &control))
            {
                *playing = None;
            }
        });
    Ok((end - start) as f64 / f64::from(rate))
}

#[cfg(windows)]
fn start_output(player: Player, control: Arc<Control>) -> Result<(), String> {
    record_core::audio_edit::output::start(player, control)
        .map(drop)
        .map_err(text)
}

#[cfg(not(windows))]
fn start_output(_player: Player, _control: Arc<Control>) -> Result<(), String> {
    Err("Playback needs Windows".to_owned())
}

/// The position of the playhead in seconds, or `None` when nothing plays.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Position {
    pub seconds: f64,
}

/// Where playback is now, from the output clock.
#[tauri::command(async)]
pub fn audio_doc_position() -> Option<Position> {
    let playing = lock(&PLAYING);
    let control = &playing.as_ref()?.control;
    let rate = lock(&DOCUMENT).as_ref()?.document.sample_rate();
    Some(Position {
        seconds: control.position.load(Ordering::Relaxed) as f64 / f64::from(rate),
    })
}

/// Hands a changed chain to the playing stream. Processors of effects that
/// keep their id keep their state; new ones are made here, not on the
/// audio thread.
fn send_update(track: &Track, old: &[TrackEffect], rate: u32, noise: Option<&NoiseProfile>) {
    if let Some(playing) = lock(&PLAYING).as_ref() {
        playing.control.send(ChainUpdate::new(
            track.id,
            old,
            track.effects.clone(),
            track.channels.len(),
            rate,
            noise,
        ));
    }
}

/// The chains of a document, to compare before and after an edit.
#[must_use]
pub fn chains(document: &Document) -> HashMap<TrackId, Vec<TrackEffect>> {
    document
        .tracks()
        .iter()
        .map(|track| (track.id, track.effects.clone()))
        .collect()
}

/// After an edit: hands changed chains to the playing stream and starts
/// the background renders that changed tracks need.
pub fn after_edit(
    app: &AppHandle,
    document: &Document,
    before: &HashMap<TrackId, Vec<TrackEffect>>,
) {
    let (rate, noise) = (document.sample_rate(), document.noise_profile());
    for track in document.tracks() {
        if let Some(old) = before.get(&track.id)
            && *old != track.effects
        {
            send_update(track, old, rate, noise);
        }
    }
    sync(app, document);
}

/// Changes a track's chain while a knob or keyframe is dragged: at once in
/// the playing sound, without an undo step. The drag ends with a
/// `setEffects` edit.
#[tauri::command(async)]
pub fn audio_doc_live_effects(
    app: AppHandle,
    track: TrackId,
    effects: Vec<TrackEffectInfo>,
) -> Result<(), String> {
    let effects = chain_from(effects)?;
    let mut open = lock(&DOCUMENT);
    let document = &mut open.as_mut().ok_or("No audio is open")?.document;
    let before = chains(document);
    document.set_effects_live(track, effects).map_err(text)?;
    after_edit(&app, document, &before);
    Ok(())
}

// ---------------------------------------------------------------- render

/// The processed waveform of one track: the lowest and highest sample of
/// each [`PEAK_BIN`] frames per channel. Bins not rendered yet hold an
/// empty extent.
struct Cache {
    source: u64,
    effects: Vec<TrackEffect>,
    rate: u32,
    bins: Vec<Vec<[f32; 2]>>,
    generation: Arc<AtomicU64>,
}

const EMPTY: [f32; 2] = [f32::INFINITY, f32::NEG_INFINITY];

static CACHES: LazyLock<Mutex<HashMap<TrackId, Cache>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

#[derive(Clone, Copy, Debug, Serialize)]
struct Rendered {
    track: TrackId,
    from: f64,
    to: f64,
}

/// Starts a background render for every track whose processed sound
/// changed, from the earliest changed time: all of it when the audio or
/// the shape of the chain changed, or from the key before the first moved
/// keyframe. A newer change cancels an older render of the same track.
pub fn sync(app: &AppHandle, document: &Document) {
    let rate = document.sample_rate();
    let noise = document.noise_profile().cloned();
    let mut caches = lock(&CACHES);
    caches.retain(|id, cache| {
        let keep = document.track(*id).is_some_and(Track::has_effects);
        if !keep {
            cache.generation.fetch_add(1, Ordering::Relaxed);
        }
        keep
    });
    for track in document.tracks().iter().filter(|track| track.has_effects()) {
        let source = track.source_fingerprint();
        let bins = track.frames().div_ceil(PEAK_BIN);
        let channels = track.channels.len().max(1);
        let from = match caches.get(&track.id) {
            Some(cache)
                if cache.source == source
                    && cache.rate == rate
                    && cache.bins.first().map_or(0, Vec::len) == bins =>
            {
                match earliest_change(&cache.effects, &track.effects, rate) {
                    Some(from) => from,
                    None => continue,
                }
            }
            _ => 0,
        };
        let cache = caches.entry(track.id).or_insert_with(|| Cache {
            source,
            effects: Vec::new(),
            rate,
            bins: Vec::new(),
            generation: Arc::new(AtomicU64::new(0)),
        });
        if from == 0 || cache.source != source {
            cache.bins = vec![vec![EMPTY; bins]; channels];
        } else {
            for channel in &mut cache.bins {
                for bin in &mut channel[(from / PEAK_BIN).min(bins)..] {
                    *bin = EMPTY;
                }
            }
        }
        cache.source = source;
        cache.rate = rate;
        cache.effects.clone_from(&track.effects);
        let mine = cache.generation.fetch_add(1, Ordering::Relaxed) + 1;
        let generation = Arc::clone(&cache.generation);
        let (app, track, noise) = (app.clone(), track.clone(), noise.clone());
        let _ = thread::Builder::new()
            .name("audio-editor-render".to_owned())
            .spawn(move || render(&app, &track, rate, noise.as_ref(), from, &generation, mine));
    }
}

/// Renders the processed waveform of a track from `from` to its end in
/// chunks on all cores. Each chunk warms its chain up on the audio before
/// it (up to the length of the longest tail), so chunks join without a
/// seam. Stops as soon as a newer change arrives.
fn render(
    app: &AppHandle,
    track: &Track,
    rate: u32,
    noise: Option<&NoiseProfile>,
    from: usize,
    generation: &AtomicU64,
    mine: u64,
) {
    let frames = track.frames();
    let chunk = (RENDER_CHUNK_SECONDS * rate as usize).div_ceil(PEAK_BIN) * PEAK_BIN;
    let first = from / PEAK_BIN * PEAK_BIN;
    let starts: Vec<usize> = (first..frames).step_by(chunk.max(PEAK_BIN)).collect();
    starts.par_iter().for_each(|&start| {
        if generation.load(Ordering::Relaxed) != mine {
            return;
        }
        let end = (start + chunk).min(frames);
        let peaks = render_peaks(track, rate, noise, start..end);
        if generation.load(Ordering::Relaxed) != mine {
            return;
        }
        {
            let mut caches = lock(&CACHES);
            let Some(cache) = caches.get_mut(&track.id) else {
                return;
            };
            if cache.generation.load(Ordering::Relaxed) != mine {
                return;
            }
            for (target, source) in cache.bins.iter_mut().zip(&peaks) {
                let at = start / PEAK_BIN;
                for (slot, &value) in target.iter_mut().skip(at).zip(source) {
                    *slot = value;
                }
            }
        }
        let _ = app.emit(
            "audioRendered",
            Rendered {
                track: track.id,
                from: start as f64 / f64::from(rate),
                to: end as f64 / f64::from(rate),
            },
        );
    });
}

/// The waveform of a track after its chain, in the layout of
/// `audio_doc_peaks`. Zoomed out, it reads the background render (and
/// shows the source where that is not ready yet); zoomed in to fewer than
/// 64 frames a column, it renders the visible frames at once.
#[tauri::command(async)]
pub fn audio_doc_processed_peaks(
    track: TrackId,
    start: f64,
    end: f64,
    bins: u32,
) -> Result<Response, String> {
    let (track, rate, noise) = {
        let open = lock(&DOCUMENT);
        let document = &open.as_ref().ok_or("No audio is open")?.document;
        let track = document
            .track(track)
            .ok_or("The track no longer exists")?
            .clone();
        (
            track,
            document.sample_rate(),
            document.noise_profile().cloned(),
        )
    };
    let bins = bins.clamp(1, PEAK_BINS_LIMIT) as usize;
    let raw: Vec<Vec<[f32; 2]>> = track
        .channels
        .iter()
        .map(|channel| channel.peaks(start, end, bins))
        .collect();
    let columns = if !track.has_effects()
        || end.partial_cmp(&start) != Some(std::cmp::Ordering::Greater)
    {
        raw
    } else {
        let width = (end - start) / bins as f64;
        let edges = |index: usize| {
            let from = (start + index as f64 * width).floor().max(0.0) as usize;
            let to = ((start + (index + 1) as f64 * width).floor().max(0.0) as usize).max(from + 1);
            (from, to.min(track.frames()))
        };
        if width < PEAK_BIN as f64 {
            let first = start.floor().max(0.0) as usize;
            let last = (end.ceil().max(0.0) as usize).min(track.frames());
            let samples = if first < last {
                render_track(&track, rate, noise.as_ref(), first..last)
            } else {
                Vec::new()
            };
            samples
                .iter()
                .map(|channel| {
                    (0..bins)
                        .map(|index| {
                            let (from, to) = edges(index);
                            if from >= to {
                                return [0.0, 0.0];
                            }
                            channel[from - first..to - first]
                                .iter()
                                .fold(EMPTY, |[low, high], &s| [low.min(s), high.max(s)])
                        })
                        .collect()
                })
                .collect()
        } else {
            let caches = lock(&CACHES);
            match caches.get(&track.id) {
                None => raw,
                Some(cache) => cache
                    .bins
                    .iter()
                    .zip(&raw)
                    .map(|(cached, fallback)| {
                        (0..bins)
                            .map(|index| {
                                let (from, to) = edges(index);
                                if from >= to {
                                    return [0.0, 0.0];
                                }
                                let (a, b) =
                                    (from / PEAK_BIN, to.div_ceil(PEAK_BIN).min(cached.len()));
                                let found =
                                    cached[a.min(b)..b].iter().fold(EMPTY, |[low, high], bin| {
                                        [low.min(bin[0]), high.max(bin[1])]
                                    });
                                if found[0] > found[1]
                                    || cached[a.min(b)..b].iter().any(|bin| bin[0] > bin[1])
                                {
                                    fallback[index]
                                } else {
                                    found
                                }
                            })
                            .collect()
                    })
                    .collect(),
            }
        }
    };
    let mut bytes = Vec::with_capacity(columns.len() * bins * 8);
    for channel in &columns {
        for [low, high] in channel {
            let [low, high] = if low > high {
                [0.0, 0.0]
            } else {
                [*low, *high]
            };
            bytes.extend_from_slice(&low.to_le_bytes());
            bytes.extend_from_slice(&high.to_le_bytes());
        }
    }
    Ok(Response::new(bytes))
}

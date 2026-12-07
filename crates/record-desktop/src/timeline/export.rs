//! The export of a timeline, and the playback of its sound.

use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};

use record_core::{
    clip::PreviewPlayer,
    video::{
        sources::MIX_RATE,
        timeline::{
            ExportProgress, ExportSettings, FrameFit, FrameMap, Timeline, budget_video_bitrate,
            export_timeline as render_timeline, nearest_aac_bitrate, render_timeline_audio,
            write_wav,
        },
    },
};
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::{
    commands::{AppState, lock},
    editing::EditState,
    engines::{VIDEO_AUDIO_BITRATE, VIDEO_BITRATE, default_folder},
    payload::{EditUpdate, Mode, VideoInfo, file_name},
};

use super::{
    TimelineState, VideoProject, engine_timeline, file_stem_of, free_path, media_path,
    validate_project,
};

/// Event that carries the progress of an export.
const EDIT_EVENT: &str = "edit";

/// Shortest time between two progress events.
const PROGRESS_INTERVAL: Duration = Duration::from_millis(100);
/// The sizes the bit rate of an export scales from: 1080p gets the bit rate
/// of a recording.
const REFERENCE_PIXELS: f64 = 1_920.0 * 1_080.0;

/// The bit rate of an export: the recording rate at 1080p, scaled by size.
pub(super) fn export_bitrate(width: u32, height: u32) -> u32 {
    let pixels = f64::from(width) * f64::from(height);
    (f64::from(VIDEO_BITRATE) * pixels / REFERENCE_PIXELS).clamp(4_000_000.0, 80_000_000.0) as u32
}

/// How clips at the default place meet a frame of another shape.
#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum ExportFit {
    /// The whole picture, with bars.
    Fit,
    /// The frame covered; the sides cut.
    Fill,
}

/// Part of the timeline, in project frames, the end exclusive.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportRange {
    /// The first frame.
    pub start_frame: f64,
    /// The frame after the last.
    pub end_frame: f64,
}

/// What an export makes. Mirrors `ExportOptions` of `ui/src/types.ts`.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ExportOptions {
    /// Picture width in pixels; made even.
    pub width: u32,
    /// Picture height in pixels; made even.
    pub height: u32,
    /// Frames per second of the file.
    pub fps: f64,
    /// H.264 bits per second.
    pub video_bitrate: f64,
    /// AAC bits per second; the nearest of 96, 128, 160 or 192 kbps.
    pub audio_bitrate: f64,
    /// How clips at the default place fill a frame of another shape.
    pub fit: ExportFit,
    /// Part of the timeline; all of it when absent.
    #[serde(default)]
    pub range: Option<ExportRange>,
    /// The largest file allowed, in bytes.
    #[serde(default)]
    pub max_bytes: Option<f64>,
}

/// Lowest picture bit rate an export takes.
const MIN_VIDEO_BITRATE: f64 = 100_000.0;
/// Highest picture bit rate an export takes.
const MAX_VIDEO_BITRATE: f64 = 200_000_000.0;

/// The engine settings of an export: the options, or the project at its
/// own size, and with a size limit, the bit rate that fits it.
pub(super) fn export_settings(
    timeline: &Timeline,
    options: Option<&ExportOptions>,
) -> Result<ExportSettings, String> {
    let Some(options) = options else {
        return Ok(ExportSettings::of(
            timeline,
            export_bitrate(timeline.width, timeline.height),
            VIDEO_AUDIO_BITRATE,
        ));
    };
    let even = |value: u32| value.clamp(16, 8_192) / 2 * 2;
    let number = |value: f64, what: &str| {
        if value.is_finite() {
            Ok(value)
        } else {
            Err(format!("The {what} is not a number"))
        }
    };
    let fps = number(options.fps, "frame rate")?.round().clamp(1.0, 240.0) as u32;
    let audio = nearest_aac_bitrate(
        number(options.audio_bitrate, "sound bit rate")?.clamp(0.0, 1e9) as u32,
    );
    let mut video = number(options.video_bitrate, "video bit rate")?
        .clamp(MIN_VIDEO_BITRATE, MAX_VIDEO_BITRATE) as u32;
    let range = match options.range {
        Some(range) => {
            let start = number(range.start_frame, "range start")?.round().max(0.0) as u64;
            let end = number(range.end_frame, "range end")?.round().max(0.0) as u64;
            if end <= start {
                return Err("The range to export is empty".to_owned());
            }
            Some((start, end))
        }
        None => None,
    };
    let mut settings = ExportSettings {
        video_bitrate: video,
        audio_bitrate: audio,
        width: even(options.width),
        height: even(options.height),
        fps,
        fit: match options.fit {
            ExportFit::Fit => FrameFit::Fit,
            ExportFit::Fill => FrameFit::Fill,
        },
        range,
    };
    if let Some(max) = options.max_bytes {
        let max = number(max, "size limit")?.max(0.0) as u64;
        let map = FrameMap::new(timeline, &settings);
        let seconds = (map.end - map.start) as f64 / f64::from(map.timeline_fps);
        match budget_video_bitrate(max, seconds, audio) {
            Some(budget) if f64::from(budget) >= MIN_VIDEO_BITRATE => video = video.min(budget),
            _ => {
                return Err(format!(
                    "Too long for {}: trim it or pick another format",
                    megabytes(max)
                ));
            }
        }
        settings.video_bitrate = video;
    }
    Ok(settings)
}

/// A size in megabytes for a message.
fn megabytes(bytes: u64) -> String {
    format!("{:.1} MB", bytes as f64 / 1e6)
}

/// The settings of a second try when the file came out over `max` bytes:
/// both rates scaled by how far over it is, with 5% to spare.
pub(super) fn smaller_settings(settings: &ExportSettings, bytes: u64, max: u64) -> ExportSettings {
    let factor = max as f64 / bytes.max(1) as f64 * 0.95;
    let total = f64::from(settings.video_bitrate) + f64::from(settings.audio_bitrate);
    let video = (total * factor - f64::from(settings.audio_bitrate)).max(MIN_VIDEO_BITRATE);
    ExportSettings {
        video_bitrate: video.min(f64::from(settings.video_bitrate)) as u32,
        ..*settings
    }
}

/// Renders the timeline to a new MP4 in the recordings folder and returns
/// its path. Without options it renders the project at its own size. The
/// `edit` event reports the stages, the frames, and the end.
#[tauri::command]
pub async fn export_timeline(
    app: AppHandle,
    project: VideoProject,
    name: Option<String>,
    options: Option<ExportOptions>,
) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        export_blocking(&app, &project, name.as_deref(), options.as_ref())
    })
    .await
    .map_err(|error| format!("the export failed: {error}"))?
}

/// Stops the export that runs. Answers whether one ran.
#[tauri::command(async)]
pub fn cancel_export(timeline: State<'_, TimelineState>) -> bool {
    lock(&timeline.export).as_ref().is_some_and(|cancel| {
        cancel.store(true, Ordering::Relaxed);
        true
    })
}

/// Clears the running export when the export ends in any way.
struct Running<'a>(&'a TimelineState);

impl Drop for Running<'_> {
    fn drop(&mut self) {
        *lock(&self.0.export) = None;
    }
}

/// Checks a project and turns it into the engine timeline, with every
/// source it reads checked and resolved.
fn checked_timeline(
    state: &AppState,
    timeline_state: &TimelineState,
    project: &VideoProject,
) -> Result<Timeline, String> {
    validate_project(project)?;
    let mut timeline = engine_timeline(project);
    let mut checked: HashMap<PathBuf, PathBuf> = HashMap::new();
    let mut missing = Vec::new();
    for source in timeline.sources() {
        let text = source.display().to_string();
        if !source.is_file() {
            missing.push(text);
            continue;
        }
        checked.insert(source, media_path(state, timeline_state, &text)?);
    }
    if !missing.is_empty() {
        return Err(format!("Missing sources: {}", missing.join(", ")));
    }
    for clip in timeline
        .tracks
        .iter_mut()
        .flat_map(|track| &mut track.clips)
    {
        if let Some(file) = checked.get(&clip.source) {
            clip.source.clone_from(file);
        }
    }
    Ok(timeline)
}

/// Runs one export on this thread.
fn export_blocking(
    app: &AppHandle,
    project: &VideoProject,
    name: Option<&str>,
    options: Option<&ExportOptions>,
) -> Result<String, String> {
    let state = app.state::<AppState>();
    let timeline_state = app.state::<TimelineState>();
    let result = (|| {
        let timeline = checked_timeline(&state, &timeline_state, project)?;
        let settings = export_settings(&timeline, options)?;
        let max_bytes = options
            .and_then(|options| options.max_bytes)
            .filter(|max| max.is_finite())
            .map(|max| max.max(0.0) as u64);
        let cancel = Arc::new(AtomicBool::new(false));
        {
            let mut running = lock(&timeline_state.export);
            if running.is_some() {
                return Err("An export runs already".to_owned());
            }
            *running = Some(Arc::clone(&cancel));
        }
        let _running = Running(&timeline_state);
        let folder = default_folder(Mode::Video);
        let stem = file_stem_of(name.unwrap_or(&project.name), "Timeline");
        let output = free_path(&folder, &stem, "mp4");
        let mut last = Instant::now();
        let mut run = |settings: &ExportSettings| {
            render_timeline(&timeline, &output, settings, &cancel, |stage| {
                let update = match stage {
                    ExportProgress::Preparing => EditUpdate::Stage { name: "Preparing" },
                    ExportProgress::Finishing => EditUpdate::Stage { name: "Finishing" },
                    ExportProgress::Rendering { done, total } => {
                        if done != 0 && done != total && last.elapsed() < PROGRESS_INTERVAL {
                            return;
                        }
                        last = Instant::now();
                        EditUpdate::Progress { done, total }
                    }
                };
                let _ = app.emit(EDIT_EVENT, update);
            })
            .map_err(|error| {
                let text = format!("{error:#}");
                if text.contains("cancelled") {
                    "The export was cancelled".to_owned()
                } else {
                    text
                }
            })
        };
        let mut summary = run(&settings)?;
        // Over a size limit: once more at a lower rate, then say so.
        if let Some(max) = max_bytes {
            let size = |path: &Path| fs::metadata(path).map_or(0, |metadata| metadata.len());
            let bytes = size(&summary.output);
            if bytes > max {
                let _ = app.emit(
                    EDIT_EVENT,
                    EditUpdate::Stage {
                        name: "Fitting the size limit",
                    },
                );
                let _ = fs::remove_file(&summary.output);
                summary = run(&smaller_settings(&settings, bytes, max))?;
                let bytes = size(&summary.output);
                if bytes > max {
                    app.state::<EditState>().remember_video(&summary);
                    return Err(format!(
                        "{} came out at {}, over the {} limit. It is kept in the recordings folder.",
                        file_name(&summary.output),
                        megabytes(bytes),
                        megabytes(max)
                    ));
                }
            }
        }
        app.state::<EditState>().remember_video(&summary);
        Ok(VideoInfo {
            name: file_name(&summary.output),
            path: summary.output.display().to_string(),
            width: summary.width,
            height: summary.height,
            fps: summary.fps,
            frames: summary.frames,
        })
    })();
    match result {
        Ok(info) => {
            let path = info.path.clone();
            let _ = app.emit(
                EDIT_EVENT,
                EditUpdate::Done {
                    info: Some(info),
                    error: None,
                },
            );
            Ok(path)
        }
        Err(error) => {
            let _ = app.emit(
                EDIT_EVENT,
                EditUpdate::Done {
                    info: None,
                    error: Some(error.clone()),
                },
            );
            Err(error)
        }
    }
}

/// Event sent when the timeline sound stops by itself or is stopped.
const TIMELINE_PLAYED_EVENT: &str = "timelinePlayed";
/// Longest stretch of timeline sound that one play call mixes.
const PLAY_LIMIT_SECONDS: f64 = 60.0;

/// Mixes the sound of the timeline from a time on (at most a minute) into
/// a temporary WAV file and plays it. Answers the seconds that play; 0 when
/// nothing sounds there. The `timelinePlayed` event follows the end.
#[tauri::command]
pub async fn play_timeline_audio(
    app: AppHandle,
    project: VideoProject,
    from_seconds: f64,
) -> Result<f64, String> {
    tauri::async_runtime::spawn_blocking(move || play_blocking(&app, &project, from_seconds))
        .await
        .map_err(|error| format!("the playback failed: {error}"))?
}

/// Stops the timeline sound.
#[tauri::command(async)]
pub fn stop_timeline_audio(timeline: State<'_, TimelineState>) {
    if let Some(stop) = lock(&timeline.playing).take() {
        stop.store(true, Ordering::Relaxed);
    }
}

/// Mixes and starts the timeline sound on this thread.
fn play_blocking(
    app: &AppHandle,
    project: &VideoProject,
    from_seconds: f64,
) -> Result<f64, String> {
    let state = app.state::<AppState>();
    let timeline_state = app.state::<TimelineState>();
    let stop = Arc::new(AtomicBool::new(false));
    if let Some(previous) = lock(&timeline_state.playing).replace(Arc::clone(&stop)) {
        previous.store(true, Ordering::Relaxed);
    }
    // The clip player shares the one sound device of the program.
    crate::editing::stop_clip(app.state::<EditState>());
    let from = if from_seconds.is_finite() {
        from_seconds.max(0.0)
    } else {
        0.0
    };
    let timeline = checked_timeline(&state, &timeline_state, project)?;
    let samples = render_timeline_audio(&timeline, from, PLAY_LIMIT_SECONDS, &stop)
        .map_err(|error| format!("{error:#}"))?;
    let seconds = samples.len() as f64 / 2.0 / f64::from(MIX_RATE);
    if samples.is_empty() || stop.load(Ordering::Relaxed) {
        return Ok(0.0);
    }
    let wav = std::env::temp_dir().join(format!("record-timeline-{}.wav", std::process::id()));
    // A player of an earlier call may still hold the file for a moment.
    let mut written = write_wav(&wav, &samples, MIX_RATE);
    for _ in 0..10 {
        if written.is_ok() {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
        written = write_wav(&wav, &samples, MIX_RATE);
    }
    written.map_err(|error| format!("{error:#}"))?;
    let app = app.clone();
    std::thread::Builder::new()
        .name("timeline-player".to_owned())
        .spawn(move || {
            // A running audio recording pauses, so it does not record this.
            let pause = app.state::<AppState>().pause_switch();
            let was_paused = pause
                .as_ref()
                .map(|pause| pause.swap(true, Ordering::Relaxed));
            let end = Duration::from_secs_f64(seconds);
            if let Ok(mut player) = PreviewPlayer::start(&wav, Duration::ZERO, end) {
                while !stop.load(Ordering::Relaxed) && player.is_playing().unwrap_or(false) {
                    std::thread::sleep(Duration::from_millis(40));
                }
                player.stop();
            }
            if let (Some(pause), Some(was_paused)) = (pause, was_paused) {
                pause.store(was_paused, Ordering::Relaxed);
            }
            let _ = app.emit(TIMELINE_PLAYED_EVENT, ());
        })
        .map_err(|error| format!("could not start the player: {error}"))?;
    Ok(seconds)
}

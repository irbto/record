use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use crossbeam_channel::Sender;
use windows::Win32::{
    Media::MediaFoundation::{
        IMFAttributes, MFAudioFormat_AAC, MFT_ENUM_FLAG_ALL,
        MFTranscodeGetAudioOutputAvailableTypes,
    },
    System::SystemInformation::GetLocalTime,
};

use crate::audio::{
    MixLive, MixOptions, MixRunner, NoticeSink,
    mixer::{MixControls, MixPlan, SESSION_RATE, TrackFile},
    windows::{ComGuard, MediaFoundationGuard},
};

use super::{
    DesktopFrameConverter, MonitorDuplication, Mp4Writer, VideoConfig, VideoSource,
    WindowLayerFile, check_window_capture, create_d3d_device, effective_crop, enumerate_monitors,
    fit_screen, nearest_aac_rate, preview, split, transform_geometry, window_capture,
    windows_meta::{self, CanvasMap},
};
use super::{
    Nv12Frame,
    scenes::{
        RunningTransition, SceneMark, TransitionKind, blend_transition, scenes_json,
        scenes_sidecar, transition_frames,
    },
};

/// The frame to write: the composed canvas, or while a scene transition runs,
/// its blend with the canvas the switch started from.
fn mix_transition<'a>(
    frame: &'a Nv12Frame,
    transition: &mut Option<RunningTransition>,
    mixed: &'a mut Nv12Frame,
    (width, height): (u32, u32),
) -> &'a Nv12Frame {
    let Some(running) = transition.as_mut() else {
        return frame;
    };
    let Some(t) = running.step() else {
        *transition = None;
        return frame;
    };
    blend_transition(
        &running.from,
        &frame.data,
        width,
        height,
        running.kind,
        t,
        &mut mixed.data,
    );
    mixed
}

/// Maximum live-preview refresh rate, independent of the encoded frame rate.
const LIVE_PREVIEW_INTERVAL: Duration = Duration::from_millis(100);

/// Reports capture state to the interface.
#[derive(Clone, Debug)]
pub enum VideoEvent {
    /// Reports that the capture and encoder pipelines have started.
    Started {
        /// Actual encoded frame width in pixels.
        width: u32,
        /// Actual encoded frame height in pixels.
        height: u32,
        /// Actual encoded frame rate.
        fps: u32,
        /// Selected audio sample rate in frames per second.
        sample_rate: u32,
        /// Milliseconds from process start to capture readiness.
        capture_ready_ms: f64,
    },
    /// Reports that the recorder finalized the MP4 file.
    Saved(VideoSummary),
    /// Provides a short backend message for the interface.
    Notice(String),
    /// Reports that capture has stopped and the MP4 is finalizing.
    Finalizing,
    /// The shape of the newest block of recorded sound, for live meters.
    /// The recorder sends about 47 each second and drops them when the
    /// channel is nearly full.
    Levels {
        /// Lowest and highest left sample from -1 to 1.
        left: [f32; 2],
        /// Lowest and highest right sample from -1 to 1.
        right: [f32; 2],
        /// Seconds of audio recorded so far.
        seconds: f64,
    },
}

/// Frames of audio summed into one level event.
const LEVEL_BLOCK_FRAMES: usize = 1_024;
/// Channel slots that level events leave free for state events.
const LEVEL_EVENT_RESERVE: usize = 8;

/// Gathers converted audio into blocks of `LEVEL_BLOCK_FRAMES` frames and
/// answers the extent of each finished block.
#[derive(Debug, Default)]
struct LevelMeter {
    /// Lowest and highest left sample of the open block.
    left: [f32; 2],
    /// Lowest and highest right sample of the open block.
    right: [f32; 2],
    /// Frames in the open block.
    frames: usize,
    /// Frames of all blocks so far.
    total: u64,
}

impl LevelMeter {
    /// Adds samples and returns the extents and end frame of each block they close.
    fn push(&mut self, left: &[f32], right: &[f32]) -> Vec<([f32; 2], [f32; 2], u64)> {
        let mut blocks = Vec::new();
        for (left, right) in left.iter().zip(right) {
            self.left = [self.left[0].min(*left), self.left[1].max(*left)];
            self.right = [self.right[0].min(*right), self.right[1].max(*right)];
            self.frames += 1;
            self.total += 1;
            if self.frames == LEVEL_BLOCK_FRAMES {
                blocks.push((self.left, self.right, self.total));
                self.left = [0.0; 2];
                self.right = [0.0; 2];
                self.frames = 0;
            }
        }
        blocks
    }
}

/// Sends the level blocks of converted audio while room is left for state events.
fn send_levels(
    events: &Sender<VideoEvent>,
    meter: &mut LevelMeter,
    left: &[f32],
    right: &[f32],
    rate: u32,
) {
    for (left, right, end) in meter.push(left, right) {
        let room = events
            .capacity()
            .is_none_or(|capacity| events.len() + LEVEL_EVENT_RESERVE < capacity);
        if room {
            let _ = events.try_send(VideoEvent::Levels {
                left,
                right,
                seconds: end as f64 / f64::from(rate.max(1)),
            });
        }
    }
}

/// Summarizes one complete MP4 recording.
#[derive(Clone, Debug)]
pub struct VideoSummary {
    /// Final path of the MP4 file.
    pub output: PathBuf,
    /// Encoded video width in pixels.
    pub width: u32,
    /// Encoded video height in pixels.
    pub height: u32,
    /// Encoded frame rate in frames per second.
    pub fps: u32,
    /// Total video frames written to the file.
    pub frames: u64,
    /// Selected audio sample rate.
    pub sample_rate: u32,
    /// Selected H.264 bit rate.
    pub video_bitrate: u32,
    /// Selected AAC bit rate.
    pub audio_bitrate: u32,
    /// Milliseconds from start to the first real video sample entering the MP4.
    pub recording_ready_ms: Option<f64>,
    /// Milliseconds from stop request to the finalized playable file.
    pub finalize_ms: f64,
}

impl VideoSummary {
    /// Returns the encoded duration of this recording.
    #[must_use]
    pub fn duration(&self) -> Duration {
        if self.fps == 0 {
            Duration::ZERO
        } else {
            Duration::from_secs_f64(self.frames as f64 / f64::from(self.fps))
        }
    }
}

/// Reports whether this machine can run the video recorder.
pub fn check_video_support() -> Result<()> {
    let _com = ComGuard::new()?;
    let _mf = MediaFoundationGuard::new()?;
    unsafe {
        MFTranscodeGetAudioOutputAvailableTypes(
            &MFAudioFormat_AAC,
            MFT_ENUM_FLAG_ALL.0 as u32,
            None::<&IMFAttributes>,
        )
    }
    .context("Windows has no available AAC encoder")?;
    create_d3d_device()?;
    Ok(())
}

/// Captures the screen and system audio until a stop condition.
///
/// When `previews` is present, the capture thread offers rate-limited,
/// downsampled desktop frames without ever waiting for terminal rendering.
pub fn record_video(
    config: VideoConfig,
    events: &Sender<VideoEvent>,
    previews: Option<&Sender<preview::PreviewFrame>>,
) -> Result<VideoSummary> {
    record_video_inner(&config, None, events, previews).map(|(summary, _)| summary)
}

/// Captures the screen with the sound of an audio mix. Sources that ask
/// for their own track are also written as WAV files beside the MP4.
pub fn record_video_mixed(
    config: VideoConfig,
    mix: (MixPlan, MixLive),
    events: &Sender<VideoEvent>,
    previews: Option<&Sender<preview::PreviewFrame>>,
) -> Result<(VideoSummary, Vec<TrackFile>)> {
    record_video_inner(&config, Some(mix), events, previews)
}

/// Owns COM, Media Foundation, D3D11, the audio mixer, and the capture loop.
fn record_video_inner(
    config: &VideoConfig,
    mix: Option<(MixPlan, MixLive)>,
    events: &Sender<VideoEvent>,
    previews: Option<&Sender<preview::PreviewFrame>>,
) -> Result<(VideoSummary, Vec<TrackFile>)> {
    let _com = ComGuard::new()?;
    let _mf = MediaFoundationGuard::new()?;

    let started = Instant::now();
    let device = create_d3d_device()?;
    let output_index = match config.source {
        VideoSource::Primary => 0,
        VideoSource::Index(index) => index,
    };
    let mut duplication = MonitorDuplication::create(&device, output_index)?;
    let (width, height) = duplication.size();
    let even_width = width & !1;
    let even_height = height & !1;
    let mut crop = effective_crop(&config.crop, even_width, even_height);
    let (encoded_width, encoded_height, _scale_x, _scale_y) = transform_geometry(
        even_width,
        even_height,
        &crop,
        config.fit,
        config.canvas_width,
        config.canvas_height,
    );
    // The crop is one source on the canvas: where the interface placed it,
    // or fitted and centred.
    let mut screen = config.screen.unwrap_or_else(|| {
        fit_screen(
            crop.width,
            crop.height,
            encoded_width,
            encoded_height,
            config.fit,
        )
    });

    // The sound is the audio mixer's output; without a mix it is what the
    // default playback device plays, as before mixes existed.
    let (plan, live) = mix.unwrap_or_else(|| {
        let plan = MixPlan::default_loopback();
        let controls = MixControls::from_plan(&plan);
        (
            plan,
            MixLive {
                controls,
                meters: None,
            },
        )
    });
    let audio_rate = nearest_aac_rate(SESSION_RATE);

    let mut writer = unsafe {
        Mp4Writer::open(
            &config.output,
            encoded_width,
            encoded_height,
            config.fps,
            config.video_bitrate,
            audio_rate,
            config.audio_bitrate,
            config.replace,
            None,
            0.0,
        )
    }?;
    let mut frame_converter = unsafe {
        DesktopFrameConverter::new(
            &device,
            width,
            height,
            crop.left,
            crop.top,
            crop.width,
            crop.height,
            (encoded_width, encoded_height),
            screen,
            config.overlay.as_deref(),
            config.patches.clone(),
        )?
    };

    let notices: NoticeSink = {
        let events = events.clone();
        Arc::new(move |text| {
            let _ = events.try_send(VideoEvent::Notice(text));
        })
    };
    let tracks = config
        .output
        .parent()
        .zip(config.output.file_stem())
        .map(|(folder, stem)| (folder.to_path_buf(), stem.to_string_lossy().into_owned()));
    let mixer = MixRunner::start(
        &plan,
        MixOptions {
            rate: audio_rate,
            controls: live.controls,
            meters: live.meters,
            notices: Some(notices),
            tracks,
            paused: Arc::clone(&config.paused),
            deliver: true,
        },
    )?;

    let _ = events.try_send(VideoEvent::Started {
        width: encoded_width,
        height: encoded_height,
        fps: config.fps,
        sample_rate: audio_rate,
        capture_ready_ms: started.elapsed().as_secs_f64() * 1_000.0,
    });

    // Side work beside the screen: the window geometry and the window
    // layers. Each runs on its own thread, follows `clock` (the media time
    // of the screen), and stops when this function returns, also on error.
    let clock = Arc::new(AtomicU64::new(0));
    let side = SideStop(Arc::new(AtomicBool::new(false)));
    let geometry = config
        .window_geometry
        .then(|| {
            let monitor = enumerate_monitors()
                .ok()
                .and_then(|list| list.into_iter().find(|one| one.index == output_index))
                .map_or((0, 0), |one| (one.left, one.top));
            let map = CanvasMap {
                monitor,
                crop: (crop.left, crop.top, crop.width, crop.height),
                screen,
                canvas: (encoded_width, encoded_height),
            };
            windows_meta::spawn_window_tracker(
                map,
                windows_meta::windows_sidecar(&config.output),
                Arc::clone(&clock),
                Arc::clone(&side.0),
            )
        })
        .and_then(|started| {
            started
                .map_err(|error| {
                    let _ = events.try_send(VideoEvent::Notice(format!("{error:#}")));
                })
                .ok()
        });
    let mut layers = Vec::new();
    if !config.windows.is_empty() {
        match check_window_capture() {
            Ok(()) => {
                let pixels = u64::from(encoded_width) * u64::from(encoded_height);
                for (index, target) in config.windows.iter().enumerate() {
                    let started = window_capture::spawn_window_capture(
                        target.clone(),
                        split::window_layer_path(&config.output, index),
                        config.fps,
                        (config.video_bitrate, pixels),
                        Arc::clone(&clock),
                        Arc::clone(&side.0),
                    );
                    match started {
                        Ok(handle) => layers.push((target.name.clone(), handle)),
                        Err(error) => {
                            let _ = events.try_send(VideoEvent::Notice(format!("{error:#}")));
                        }
                    }
                }
            }
            Err(error) => {
                let _ = events.try_send(VideoEvent::Notice(format!(
                    "Recording the screen only, without window layers: {error:#}"
                )));
            }
        }
    }

    let frame_interval = Duration::from_secs_f64(1.0 / f64::from(config.fps.max(1)));
    let duration_frames = config
        .duration
        .filter(|duration| !duration.is_zero())
        .map(|duration| frames_for(duration, config.fps));
    let mut recording_ready_ms: Option<f64> = None;
    let mut next_frame_time = Instant::now();
    let mut next_preview_time = Instant::now();
    let mut recorded_time = RecordedTime::new();
    let mut meter = LevelMeter::default();
    let mut hidden_windows = config.hidden_windows.clone();
    let hidden_origin = if hidden_windows.is_empty() && config.scenes.is_none() {
        (0, 0)
    } else {
        enumerate_monitors()
            .ok()
            .and_then(|list| list.into_iter().find(|one| one.index == output_index))
            .map_or((0, 0), |one| (one.left, one.top))
    };
    // Scenes: the switches so far, a transition that runs, and its frame.
    let mut marks: Vec<SceneMark> = config
        .scenes
        .as_ref()
        .map(|scenes| {
            vec![SceneMark {
                at: 0.0,
                scene: scenes.initial(),
                transition: TransitionKind::Cut,
                duration_ms: 0,
            }]
        })
        .unwrap_or_default();
    let mut transition: Option<RunningTransition> = None;
    let mut mixed = Nv12Frame::black(encoded_width, encoded_height);
    let mut relayout = false;

    loop {
        if config.stop.load(Ordering::Relaxed) {
            break;
        }
        if duration_frames.is_some_and(|limit| writer.video_frames >= limit) {
            break;
        }
        let now = Instant::now();
        if now < next_frame_time {
            std::thread::sleep((next_frame_time - now).min(Duration::from_millis(8)));
            continue;
        }
        next_frame_time += frame_interval;

        let paused_now = config.paused.load(Ordering::Relaxed);

        let mut wrote_frame = false;
        if !paused_now {
            if let Some(switch) = config.scenes.as_ref().and_then(|scenes| scenes.take()) {
                // A new scene: the canvas so far is where its transition starts.
                let from = frame_converter.frame().data.clone();
                if let Some(next) = switch.layout.crop {
                    crop = effective_crop(&next, even_width, even_height);
                }
                if let Some(next) = switch.layout.screen {
                    screen = next;
                }
                let place = (crop.left, crop.top, crop.width, crop.height);
                if let Some(ready) = switch.layout.ready.as_deref() {
                    frame_converter.set_layout_ready(
                        place,
                        screen,
                        ready,
                        switch.layout.patches.clone(),
                    );
                } else {
                    frame_converter.set_layout(
                        place,
                        screen,
                        switch.layout.overlay.as_deref(),
                        switch.layout.patches.clone(),
                    );
                }
                if let Some(scenes) = config.scenes.as_ref() {
                    eprintln!(
                        "scenes: {} applied {} us after the request",
                        switch.name,
                        scenes.last_latency().as_micros()
                    );
                }
                if switch.layout.hidden_windows.is_empty() {
                    frame_converter.set_masks(Vec::new());
                }
                hidden_windows = switch.layout.hidden_windows;
                let frames = transition_frames(switch.transition, switch.duration, config.fps);
                transition = (frames > 0).then_some(RunningTransition {
                    from,
                    kind: switch.transition,
                    frames,
                    done: 0,
                });
                marks.push(SceneMark {
                    at: recorded_time.value().as_secs_f64(),
                    scene: switch.name,
                    transition: switch.transition,
                    duration_ms: u64::try_from(switch.duration.as_millis()).unwrap_or(u64::MAX),
                });
                relayout = true;
            }
            if !hidden_windows.is_empty() {
                // Hidden windows: their frames, wherever they are now, go black.
                frame_converter.set_masks(
                    hidden_windows
                        .iter()
                        .filter_map(|&hwnd| windows_meta::window_bounds(hwnd))
                        .filter_map(|bounds| {
                            windows_meta::mask_rect(bounds, hidden_origin, (width, height))
                        })
                        .map(
                            |[left, top, right, bottom]| windows::Win32::Foundation::RECT {
                                left,
                                top,
                                right,
                                bottom,
                            },
                        )
                        .collect(),
                );
            }
            match duplication.capture_next_frame() {
                Ok(Some(captured)) => {
                    let preview_due = previews.is_some() && now >= next_preview_time;
                    let pointer = config
                        .capture_cursor
                        .then(|| duplication.cursor.layer(crop.left, crop.top))
                        .flatten();
                    let preview = unsafe {
                        frame_converter.convert(
                            Some(captured.texture()),
                            preview_due.then_some(recorded_time.value()),
                            pointer,
                        )?
                    };
                    relayout = false;
                    let frame = mix_transition(
                        frame_converter.frame(),
                        &mut transition,
                        &mut mixed,
                        (encoded_width, encoded_height),
                    );
                    unsafe { writer.write_video_frame(frame, recorded_time.value())? };
                    if preview_due {
                        next_preview_time = now + LIVE_PREVIEW_INTERVAL;
                    }
                    if let (Some(sender), Some(preview)) = (previews, preview) {
                        let _ = sender.try_send(preview);
                    }
                    if recording_ready_ms.is_none() {
                        recording_ready_ms = Some(started.elapsed().as_secs_f64() * 1_000.0);
                    }
                    wrote_frame = true;
                }
                Ok(None) => {
                    // The desktop did not update. Duplicate the previous frame
                    // so the H.264 timeline stays aligned with the audio clock.
                    // Before any update arrives, emit one black frame so that
                    // idle screens still start the timeline and honor
                    // the configured duration. New live patches are drawn
                    // over the desktop copy that the converter still holds.
                    if relayout || frame_converter.patches_changed() {
                        relayout = false;
                        let pointer = config
                            .capture_cursor
                            .then(|| duplication.cursor.layer(crop.left, crop.top))
                            .flatten();
                        unsafe { frame_converter.convert(None, None, pointer)? };
                    }
                    let frame = mix_transition(
                        frame_converter.frame(),
                        &mut transition,
                        &mut mixed,
                        (encoded_width, encoded_height),
                    );
                    unsafe { writer.write_video_frame(frame, recorded_time.value())? };
                    wrote_frame = true;
                }
                Err(error) => {
                    // Windows can invalidate the session on display changes,
                    // mode switches, or secure desktop transitions. Recreate it.
                    if duplication.recreate(&device).is_err() {
                        let _ = events.try_send(VideoEvent::Notice(error.to_string()));
                        break;
                    }
                    frame_converter.clear();
                }
            }
            if wrote_frame {
                recorded_time.tick(frame_interval, false);
                clock.store(
                    u64::try_from(recorded_time.value().as_micros()).unwrap_or(u64::MAX),
                    Ordering::Relaxed,
                );
            }
        }

        // The mixer drops its output while paused, so both streams omit
        // the paused span.
        for block in mixer.blocks().try_iter() {
            unsafe { writer.write_audio(&block.pcm())? };
            send_levels(events, &mut meter, &block.left, &block.right, audio_rate);
        }
    }

    if marks.len() > 1
        && let Err(error) = std::fs::write(scenes_sidecar(&config.output), scenes_json(&marks))
    {
        let _ = events.try_send(VideoEvent::Notice(format!(
            "The scene list was not saved: {error}"
        )));
    }

    let stop_requested = Instant::now();
    let _ = events.try_send(VideoEvent::Finalizing);
    let tracks = mixer.finish(|block| unsafe { writer.write_audio(&block.pcm()) })?;
    let mut summary = unsafe { writer.close() }?;
    summary.finalize_ms = stop_requested.elapsed().as_secs_f64() * 1_000.0;
    summary.recording_ready_ms = recording_ready_ms;

    // The side threads end with the screen; their files join the manifest.
    side.0.store(true, Ordering::Relaxed);
    let geometry = geometry.and_then(|handle| match handle.join() {
        Ok(Ok(path)) => Some(path),
        Ok(Err(error)) => {
            let _ = events.try_send(VideoEvent::Notice(format!("{error:#}")));
            None
        }
        Err(_) => None,
    });
    let mut finished: Vec<WindowLayerFile> = Vec::new();
    for (name, handle) in layers {
        match handle.join() {
            Ok(Ok(layer)) => {
                if layer.closed_early {
                    let _ = events.try_send(VideoEvent::Notice(format!(
                        "The window {name} closed during the recording; its layer ends there"
                    )));
                }
                finished.push(layer);
            }
            Ok(Err(error)) => {
                let _ = events.try_send(VideoEvent::Notice(format!(
                    "The window layer {name} failed: {error:#}"
                )));
            }
            Err(_) => {}
        }
    }
    if !finished.is_empty() || !tracks.is_empty() {
        let manifest = split::split_json(
            &config.output,
            (encoded_width, encoded_height),
            config.fps,
            geometry.as_deref(),
            &finished,
            &tracks,
            audio_rate,
        );
        if let Err(error) = std::fs::write(split::split_manifest_path(&config.output), manifest) {
            let _ = events.try_send(VideoEvent::Notice(format!(
                "could not write the split manifest: {error}"
            )));
        }
    }
    let _ = events.try_send(VideoEvent::Saved(summary.clone()));
    Ok((summary, tracks))
}

/// Stops the side threads of a recording when it ends, also on an error.
struct SideStop(Arc<AtomicBool>);

impl Drop for SideStop {
    fn drop(&mut self) {
        self.0.store(true, Ordering::Relaxed);
    }
}

/// Tracks encoded media time that only advances while capture is not paused.
///
/// Wall-clock timestamps would race ahead of the self-clocked audio timeline
/// during a pause, so video samples stamp this accumulated value instead.
struct RecordedTime {
    value: Duration,
}

impl RecordedTime {
    /// Creates a zeroed media clock.
    const fn new() -> Self {
        Self {
            value: Duration::ZERO,
        }
    }

    /// Adds one frame interval unless the recorder is paused.
    fn tick(&mut self, interval: Duration, paused: bool) {
        if !paused {
            self.value += interval;
        }
    }

    /// Returns the current media timestamp for encoded samples.
    const fn value(&self) -> Duration {
        self.value
    }
}

/// Formats a local timestamp for the default MP4 file name.
#[must_use]
pub fn video_timestamp() -> String {
    // SAFETY: GetLocalTime has no preconditions and returns the value by copy.
    let time = unsafe { GetLocalTime() };
    format!(
        "{:04}{:02}{:02}-{:02}{:02}{:02}",
        time.wYear, time.wMonth, time.wDay, time.wHour, time.wMinute, time.wSecond
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn level_meter_closes_blocks_of_fixed_size() {
        let mut meter = LevelMeter::default();
        let mut left = vec![0.0; LEVEL_BLOCK_FRAMES + 10];
        let right = vec![0.0; LEVEL_BLOCK_FRAMES + 10];
        left[3] = 0.5;
        left[4] = -0.25;
        left[LEVEL_BLOCK_FRAMES + 2] = 0.75;
        let blocks = meter.push(&left, &right);
        assert_eq!(
            blocks,
            vec![([-0.25, 0.5], [0.0, 0.0], LEVEL_BLOCK_FRAMES as u64)]
        );
        let rest = vec![0.0; LEVEL_BLOCK_FRAMES - 10];
        let blocks = meter.push(&rest, &rest);
        assert_eq!(
            blocks,
            vec![([0.0, 0.75], [0.0, 0.0], 2 * LEVEL_BLOCK_FRAMES as u64)]
        );
    }

    #[test]
    fn level_events_leave_room_for_state_events() {
        let (events, receiver) = crossbeam_channel::bounded(LEVEL_EVENT_RESERVE + 2);
        let mut meter = LevelMeter::default();
        let samples = vec![0.1; LEVEL_BLOCK_FRAMES * 10];
        send_levels(&events, &mut meter, &samples, &samples, 48_000);
        assert_eq!(receiver.len(), 2);
        let Ok(VideoEvent::Levels { seconds, .. }) = receiver.try_recv() else {
            panic!("expected a level event");
        };
        assert!((seconds - LEVEL_BLOCK_FRAMES as f64 / 48_000.0).abs() < 1e-9);
    }

    #[test]
    fn video_summary_duration_uses_fps() {
        let summary = VideoSummary {
            output: PathBuf::from("test.mp4"),
            width: 1920,
            height: 1080,
            fps: 60,
            frames: 180,
            sample_rate: 48_000,
            video_bitrate: 20_000_000,
            audio_bitrate: 192_000,
            recording_ready_ms: Some(150.0),
            finalize_ms: 100.0,
        };
        assert_eq!(summary.duration(), Duration::from_secs(3));
    }

    #[test]
    fn video_summary_zero_fps_has_zero_duration() {
        let summary = VideoSummary {
            output: PathBuf::from("test.mp4"),
            width: 1920,
            height: 1080,
            fps: 0,
            frames: 100,
            sample_rate: 48_000,
            video_bitrate: 20_000_000,
            audio_bitrate: 192_000,
            recording_ready_ms: None,
            finalize_ms: 0.0,
        };
        assert_eq!(summary.duration(), Duration::ZERO);
    }

    #[test]
    fn video_summary_recording_ready_is_optional() {
        let mut summary = VideoSummary {
            output: PathBuf::from("test.mp4"),
            width: 1920,
            height: 1080,
            fps: 60,
            frames: 0,
            sample_rate: 48_000,
            video_bitrate: 20_000_000,
            audio_bitrate: 192_000,
            recording_ready_ms: None,
            finalize_ms: 0.0,
        };
        assert!(summary.recording_ready_ms.is_none());
        summary.recording_ready_ms = Some(250.5);
        assert_eq!(summary.recording_ready_ms, Some(250.5));
    }

    #[test]
    fn recorded_time_advances_only_while_not_paused() {
        let interval = Duration::from_secs_f64(1.0 / 60.0);
        let mut clock = RecordedTime::new();
        for _ in 0..60 {
            clock.tick(interval, false);
        }
        assert_eq!(clock.value().as_secs(), 1);
        let frozen = clock.value();
        clock.tick(interval, true);
        clock.tick(interval, true);
        assert_eq!(clock.value(), frozen);
        clock.tick(interval, false);
        assert_eq!(
            (clock.value() - frozen).as_secs_f64(),
            interval.as_secs_f64()
        );
        assert_eq!(RecordedTime::new().value(), Duration::ZERO);
    }
}

/// Frames for a recording length at a rate: rounded up, at least one, so a
/// length under a second still stops (whole seconds once turned 0.1 s into
/// no limit at all).
fn frames_for(duration: Duration, fps: u32) -> u64 {
    let frames = (duration.as_secs_f64() * f64::from(fps.max(1))).ceil();
    if frames.is_finite() && frames >= 1.0 {
        frames.min(u64::MAX as f64) as u64
    } else {
        1
    }
}

#[cfg(test)]
mod frames_for_tests {
    use super::frames_for;
    use std::time::Duration;

    #[test]
    fn a_length_under_a_second_still_has_frames() {
        assert_eq!(frames_for(Duration::from_millis(100), 60), 6);
        assert_eq!(frames_for(Duration::from_millis(1), 60), 1);
    }

    #[test]
    fn fractional_seconds_are_kept() {
        assert_eq!(frames_for(Duration::from_millis(1500), 30), 45);
        assert_eq!(frames_for(Duration::from_secs(3), 60), 180);
    }
}

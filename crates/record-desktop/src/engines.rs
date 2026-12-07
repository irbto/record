//! The engines of `record-core` behind plain updates.
//!
//! Each recording runs on its own thread. A second thread translates engine
//! events into the updates that the interface reads, so capture never waits
//! for drawing.

use std::{
    collections::VecDeque,
    env, fs,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    thread,
};

use crossbeam_channel::{Receiver, unbounded};
use record_core::{
    audio::{
        self, AudioCommand, AudioEvent, MixLive, RecordConfig, SavedFile,
        mixer::{MixPlan, TrackFile},
    },
    session::{DEFAULT_SEGMENT_DURATION, OutputTarget},
    spectrum::Spectrum,
    video::{
        self, CropRect, FitMode, OverlayPatches, ScreenRect, VideoConfig, VideoEvent, VideoOverlay,
        VideoSource, VideoSummary,
    },
};

use crate::payload::{
    Mode, OutputCanvas, SoundUpdate, VideoUpdate, extent, file_name, spectrum_bands,
};

/// Longest side of an output canvas, in pixels.
const CANVAS_SIDE_LIMIT: i32 = 8_192;

/// The output canvas of a video recording and the place of the capture on it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub struct VideoCanvas {
    /// Canvas width, even.
    pub width: u32,
    /// Canvas height, even.
    pub height: u32,
    /// Where the capture lands, in canvas pixels.
    pub screen: ScreenRect,
}

impl VideoCanvas {
    /// Checks a canvas from the interface: each side 16 to 8192 pixels,
    /// rounded down to even for the encoder, and a capture rectangle with a
    /// size that lies at least partly on the canvas.
    pub fn from_payload(canvas: OutputCanvas) -> Result<Self, String> {
        let side = |value: i32| (16..=CANVAS_SIDE_LIMIT).contains(&value);
        if !side(canvas.width) || !side(canvas.height) {
            return Err(format!(
                "A canvas of {} by {} is not 16 to {CANVAS_SIDE_LIMIT} pixels a side",
                canvas.width, canvas.height
            ));
        }
        let screen = canvas.screen;
        let fits = |start: i32, length: i32, limit: i32| {
            length > 0 && length <= CANVAS_SIDE_LIMIT * 4 && start < limit && start + length > 0
        };
        if !fits(screen.left, screen.width, canvas.width)
            || !fits(screen.top, screen.height, canvas.height)
        {
            return Err("The capture does not lie on the canvas".to_owned());
        }
        Ok(Self {
            width: canvas.width as u32 & !1,
            height: canvas.height as u32 & !1,
            screen: ScreenRect {
                x: screen.left,
                y: screen.top,
                width: screen.width as u32,
                height: screen.height as u32,
            },
        })
    }
}

/// H.264 bit rate of recordings in bits per second.
pub const VIDEO_BITRATE: u32 = 20_000_000;
/// AAC bit rate of video recordings in bits per second.
pub const VIDEO_AUDIO_BITRATE: u32 = 192_000;
/// MP3 bit rate of audio recordings in bits per second.
pub const SOUND_BITRATE: u32 = 320_000;
/// Number of samples in one spectrum transform.
const SPECTRUM_SIZE: usize = 2_048;
/// Number of bands that the interface draws.
const SPECTRUM_BANDS: usize = 24;

/// The switches that stop and pause one recording.
#[derive(Clone, Debug, Default)]
pub struct Control {
    /// Ends the recording and closes the file.
    pub stop: Arc<AtomicBool>,
    /// Holds the recording without closing the file.
    pub paused: Arc<AtomicBool>,
}

/// What the interface sets up for the next video recordings: the picture
/// burned over the recorded area and the H.264 bit rate.
#[derive(Clone, Debug)]
pub struct VideoScene {
    /// Picture drawn over the recorded area, or none.
    pub overlay: Option<Arc<VideoOverlay>>,
    /// Live patch slots that `update_video_overlay` fills while the
    /// recording runs, or none when the scene has no live layers.
    pub patches: Option<Arc<OverlayPatches>>,
    /// H.264 bit rate in bits per second.
    pub bitrate: u32,
    /// Draws the mouse pointer into the recording. On by default.
    pub capture_cursor: bool,
}

impl Default for VideoScene {
    fn default() -> Self {
        Self {
            overlay: None,
            patches: None,
            bitrate: VIDEO_BITRATE,
            capture_cursor: true,
        }
    }
}

/// Receives the updates of one recording.
pub type Report<U> = Arc<dyn Fn(U) + Send + Sync>;

/// The audio mix of one recording and where its own-track files go.
pub struct RecordingMix {
    /// The sources.
    pub plan: MixPlan,
    /// Live levels and meters.
    pub live: MixLive,
    /// Receives the own-track files and their sample rate before `Stopped`.
    pub tracks: TrackSink,
}

/// Receives the own-track files of a recording and their sample rate.
pub type TrackSink = Arc<dyn Fn(&[TrackFile], u32) + Send + Sync>;

/// Returns the folder that receives the recordings of one mode.
#[must_use]
pub fn default_folder(mode: Mode) -> PathBuf {
    let home = env::var_os("USERPROFILE").map_or_else(|| PathBuf::from("."), PathBuf::from);
    match mode {
        Mode::Audio => home.join("Music").join("record"),
        Mode::Video => home.join("Videos").join("record"),
        Mode::Screenshot => record_core::screenshot::default_directory(),
    }
}

/// Creates the folder of an output file and formats a failure.
fn prepare(output: &Path) -> Result<(), String> {
    match output.parent() {
        Some(parent) => fs::create_dir_all(parent)
            .map_err(|error| format!("could not create {}: {error}", parent.display())),
        None => Ok(()),
    }
}

/// Splits an engine result into the file name, the full path, and the
/// failure text.
fn outcome(result: Result<PathBuf, String>) -> (Option<String>, Option<String>, Option<String>) {
    match result {
        Ok(path) => (
            Some(file_name(&path)),
            Some(path.display().to_string()),
            None,
        ),
        Err(error) => (None, None, Some(error)),
    }
}

/// Starts an audio recording on a new thread.
///
/// The recording writes numbered parts into `directory`. A clip request on
/// `commands` closes the current part under a name, and `saved` receives
/// each finished file. `device` is the endpoint id to record from; `None`
/// records what the default playback device plays. The last update is
/// always `Stopped`.
pub fn start_sound(
    directory: PathBuf,
    device: Option<String>,
    mix: Option<RecordingMix>,
    control: &Control,
    commands: Receiver<AudioCommand>,
    saved: Arc<dyn Fn(SavedFile) + Send + Sync>,
    report: Report<SoundUpdate>,
) {
    let control = control.clone();
    let worker = Arc::clone(&report);
    let started = thread::Builder::new()
        .name("sound".to_owned())
        .spawn(move || {
            let report = worker;
            let (events, event_receiver) = unbounded::<AudioEvent>();
            let translated = Arc::clone(&report);
            let translator = thread::spawn(move || {
                let mut rate = 48_000_u32;
                let mut spectrum = None;
                let mut window = VecDeque::with_capacity(SPECTRUM_SIZE);
                for event in event_receiver {
                    let update = match event {
                        AudioEvent::Started {
                            sample_rate,
                            bitrate,
                            ..
                        } => {
                            rate = sample_rate.max(1);
                            SoundUpdate::Started {
                                sample_rate,
                                bitrate,
                            }
                        }
                        AudioEvent::Samples {
                            left,
                            right,
                            encoded_frames,
                        } => {
                            for (left, right) in left.iter().zip(&right) {
                                if window.len() == SPECTRUM_SIZE {
                                    window.pop_front();
                                }
                                window.push_back((left + right) / 2.0);
                            }
                            let spectrum =
                                spectrum.get_or_insert_with(|| Spectrum::new(SPECTRUM_SIZE));
                            spectrum.update(window.iter().copied());
                            SoundUpdate::Block {
                                left: extent(&left),
                                right: extent(&right),
                                seconds: encoded_frames as f64 / f64::from(rate),
                                bands: spectrum_bands(spectrum.bins(), rate, SPECTRUM_BANDS),
                            }
                        }
                        AudioEvent::Finalizing => SoundUpdate::Finalizing,
                        AudioEvent::Notice(text) => SoundUpdate::Notice { text },
                        AudioEvent::Saved(file) => {
                            saved(file);
                            continue;
                        }
                    };
                    translated(update);
                }
            });
            let config = RecordConfig {
                target: OutputTarget::Session {
                    directory,
                    segment_duration: DEFAULT_SEGMENT_DURATION,
                },
                bitrate: SOUND_BITRATE,
                duration: None,
                commands,
                stop: control.stop,
                paused: control.paused,
                device,
            };
            let result = match mix {
                Some(mix) => {
                    audio::record_mix(config, &mix.plan, mix.live, &events).map(|recorded| {
                        (mix.tracks)(&recorded.tracks, recorded.summary.sample_rate);
                        recorded.summary.output
                    })
                }
                None => audio::record(config, &events).map(|summary| summary.output),
            }
            .map_err(|error| format!("{error:#}"));
            drop(events);
            let _ = translator.join();
            let (file, path, error) = outcome(result);
            report(SoundUpdate::Stopped {
                file,
                path,
                error,
                discarded: false,
            });
        });
    if let Err(error) = started {
        report(SoundUpdate::Stopped {
            file: None,
            path: None,
            error: Some(format!("could not start the audio thread: {error}")),
            discarded: false,
        });
    }
}

/// Starts a video recording of one monitor on a new thread.
///
/// `crop` selects a part of the monitor in its own pixels. The default value
/// records the whole monitor. `saved` receives the encoding of the finished
/// file. `scene` brings the overlay and the bit rate. The last update is
/// always `Stopped`.
#[allow(clippy::too_many_arguments)]
pub fn start_video(
    output: PathBuf,
    monitor: u32,
    crop: CropRect,
    canvas: Option<VideoCanvas>,
    split_windows: Vec<record_core::video::WindowTarget>,
    hidden_windows: Vec<i64>,
    fps: u32,
    scene: VideoScene,
    scenes: Option<Arc<record_core::video::scenes::SceneSwitcher>>,
    mix: Option<RecordingMix>,
    control: &Control,
    saved: Arc<dyn Fn(&VideoSummary) + Send + Sync>,
    report: Report<VideoUpdate>,
) {
    let control = control.clone();
    let worker = Arc::clone(&report);
    let started = thread::Builder::new()
        .name("video".to_owned())
        .spawn(move || {
            let report = worker;
            let (events, event_receiver) = unbounded::<VideoEvent>();
            let translated = Arc::clone(&report);
            let translator = thread::spawn(move || {
                for event in event_receiver {
                    let update = match event {
                        VideoEvent::Started {
                            width, height, fps, ..
                        } => VideoUpdate::Started { width, height, fps },
                        VideoEvent::Finalizing => VideoUpdate::Finalizing,
                        VideoEvent::Notice(text) => VideoUpdate::Notice { text },
                        VideoEvent::Levels {
                            left,
                            right,
                            seconds,
                        } => VideoUpdate::Block {
                            left,
                            right,
                            seconds,
                        },
                        VideoEvent::Saved(_) => continue,
                    };
                    translated(update);
                }
            });
            let result = prepare(&output).and_then(|()| {
                let config = VideoConfig {
                    source: VideoSource::Index(monitor),
                    crop,
                    fit: FitMode::default(),
                    // Without a canvas the crop is the picture, as before.
                    canvas_width: canvas.map_or(0, |canvas| canvas.width),
                    canvas_height: canvas.map_or(0, |canvas| canvas.height),
                    screen: canvas.map(|canvas| canvas.screen),
                    video_bitrate: scene.bitrate,
                    audio_bitrate: VIDEO_AUDIO_BITRATE,
                    fps,
                    duration: None,
                    output,
                    replace: false,
                    stop: control.stop,
                    paused: control.paused,
                    overlay: scene.overlay,
                    patches: scene.patches,
                    capture_cursor: scene.capture_cursor,
                    windows: split_windows,
                    window_geometry: true,
                    hidden_windows,
                    scenes,
                };
                // The interface draws its own preview of the monitor, so the
                // recorder sends none.
                let recorded = match mix {
                    Some(mix) => {
                        video::record_video_mixed(config, (mix.plan, mix.live), &events, None).map(
                            |(summary, tracks)| {
                                (mix.tracks)(&tracks, summary.sample_rate);
                                summary
                            },
                        )
                    }
                    None => video::record_video(config, &events, None),
                };
                recorded
                    .map(|summary| {
                        saved(&summary);
                        summary.output
                    })
                    .map_err(|error| format!("{error:#}"))
            });
            drop(events);
            let _ = translator.join();
            let (file, path, error) = outcome(result);
            report(VideoUpdate::Stopped {
                file,
                path,
                error,
                discarded: false,
            });
        });
    if let Err(error) = started {
        report(VideoUpdate::Stopped {
            file: None,
            path: None,
            error: Some(format!("could not start the video thread: {error}")),
            discarded: false,
        });
    }
}

/// Reports whether a control asks its recording to stop.
#[must_use]
pub fn stopping(control: &Control) -> bool {
    control.stop.load(Ordering::Relaxed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::payload::Region;

    fn canvas(width: i32, height: i32, screen: (i32, i32, i32, i32)) -> OutputCanvas {
        OutputCanvas {
            width,
            height,
            screen: Region {
                left: screen.0,
                top: screen.1,
                width: screen.2,
                height: screen.3,
            },
        }
    }

    #[test]
    fn a_canvas_from_the_interface_is_checked_and_made_even() {
        let made = VideoCanvas::from_payload(canvas(1921, 1080, (-40, 0, 2000, 1080))).unwrap();
        assert_eq!((made.width, made.height), (1920, 1080));
        assert_eq!(
            made.screen,
            ScreenRect {
                x: -40,
                y: 0,
                width: 2000,
                height: 1080
            }
        );
        assert!(VideoCanvas::from_payload(canvas(8, 1080, (0, 0, 8, 8))).is_err());
        assert!(VideoCanvas::from_payload(canvas(9000, 1080, (0, 0, 8, 8))).is_err());
        assert!(VideoCanvas::from_payload(canvas(1920, 1080, (0, 0, 0, 8))).is_err());
        // A capture wholly off the canvas is refused.
        assert!(VideoCanvas::from_payload(canvas(1920, 1080, (1920, 0, 100, 100))).is_err());
        assert!(VideoCanvas::from_payload(canvas(1920, 1080, (-100, 0, 100, 100))).is_err());
    }
}

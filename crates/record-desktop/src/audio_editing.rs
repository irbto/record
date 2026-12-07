//! The audio editor: one multitrack document that the interface edits.
//!
//! The document lives in [`record_core::audio_edit`]. This module opens one
//! listed file into it, applies the edits that the interface sends, answers
//! waveform columns for any zoom range, plays the mixdown, and saves it as
//! MP3 or WAV. One document is open at a time.

use std::{
    collections::HashMap,
    fmt::Display,
    fs,
    ops::Range,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

use record_core::audio_edit::{
    Align, Document, EnvelopePoint, FadeCurve, Label, Mix, NewTrack, Outcome, StereoSplit,
    TrackChange, TrackId, TrackKind,
    chain::Ease,
    conform, decode_file,
    params::{CurvePoint, ParamValue, Params},
    write_mp3,
};
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, State, ipc::Response};

use crate::{
    audio_live::{self, TrackEffectInfo, chain_from, chain_info},
    commands::AppState,
    editing::EditState,
    payload::file_name,
};

/// Bit rate of a saved MP3.
const MP3_BITRATE: u32 = 320_000;
/// Peak level of a normalize when the interface sends none, in dBFS.
const NORMALIZE_DB: f32 = -1.0;
/// Largest number of waveform columns in one answer.
const PEAK_BINS_LIMIT: u32 = 16_384;
/// Sample rate of a new, empty project.
const EMPTY_RATE: u32 = 48_000;

/// The open document and the file it came from.
pub(crate) struct OpenDocument {
    pub(crate) path: PathBuf,
    pub(crate) document: Document,
}

/// The document of the editor.
pub(crate) static DOCUMENT: Mutex<Option<OpenDocument>> = Mutex::new(None);

/// Locks a mutex and keeps its value after a panic on another thread.
pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner)
}

/// One track for the interface.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioTrackInfo {
    pub id: TrackId,
    pub name: String,
    pub channels: usize,
    pub frames: usize,
    pub mute: bool,
    pub solo: bool,
    pub gain_db: f32,
    pub pan: f32,
    /// "audio" or "label".
    #[serde(rename = "type")]
    pub kind: &'static str,
    pub labels: Vec<LabelInfo>,
    pub envelope: Vec<EnvelopeInfo>,
    /// The live effect chain.
    pub effects: Vec<TrackEffectInfo>,
}

/// A text label, in frames.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct LabelInfo {
    pub start: f64,
    pub end: f64,
    pub text: String,
}

/// A point of a volume envelope: a frame and a linear gain.
#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct EnvelopeInfo {
    pub frame: f64,
    pub gain: f32,
    /// How the gain moves to the next point; none is linear.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ease: Option<String>,
}

/// A point of an EQ curve.
#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
pub struct CurvePointIn {
    pub hz: f64,
    pub db: f64,
}

/// One parameter value of the catalogue in `ui/src/audio-effects.ts`.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(untagged)]
pub enum ParamIn {
    Bool(bool),
    Number(f64),
    Text(String),
    Curve(Vec<CurvePointIn>),
}

/// The parameters of an effect, generator, or analyser by key.
pub type ParamValues = HashMap<String, ParamIn>;

/// Converts parameters for the engine.
pub(crate) fn values(params: ParamValues) -> HashMap<String, ParamValue> {
    params
        .into_iter()
        .map(|(key, value)| {
            let value = match value {
                ParamIn::Bool(flag) => ParamValue::Bool(flag),
                ParamIn::Number(number) => ParamValue::Number(number),
                ParamIn::Text(text) => ParamValue::Text(text),
                ParamIn::Curve(points) => ParamValue::Curve(
                    points
                        .into_iter()
                        .map(|point| CurvePoint {
                            hz: point.hz,
                            db: point.db,
                        })
                        .collect(),
                ),
            };
            (key, value)
        })
        .collect()
}

/// The frequency band of a spectral selection, in Hz.
#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Band {
    pub low: f64,
    pub high: f64,
}

/// A range of tracks, in frames, end exclusive.
#[derive(Clone, Debug, Deserialize)]
pub struct Span {
    pub tracks: Vec<TrackId>,
    pub start: usize,
    pub end: usize,
}

/// The kind of a new track.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TrackType {
    Mono,
    Stereo,
    Label,
}

/// The channels of a mixdown.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum MixTo {
    Stereo,
    Mono,
}

/// How a take goes into a track.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum ImportMode {
    Insert,
    Overwrite,
}

/// The fade of a recording over old audio, in ms, when the interface sends none.
const RECORD_OVER_FADE_MS: f64 = 30.0;

/// How tracks line up.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AlignMode {
    Zero,
    Cursor,
    End,
    Together,
}

/// What an analyser found.
#[derive(Clone, Debug, Serialize)]
pub struct AudioAnalysis {
    pub title: String,
    pub lines: Vec<AnalysisLine>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub plot: Option<Vec<PlotPoint>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub marks: Option<Vec<usize>>,
}

/// One labelled value of an analysis.
#[derive(Clone, Debug, Serialize)]
pub struct AnalysisLine {
    pub label: String,
    pub value: String,
}

/// One point of a plot.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct PlotPoint {
    pub x: f64,
    pub y: f64,
}

/// Rounds a frame from the interface.
fn frame(value: f64) -> usize {
    if value.is_finite() {
        value.round().max(0.0) as usize
    } else {
        0
    }
}

/// The open document for the interface.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDocInfo {
    pub path: String,
    pub name: String,
    pub sample_rate: u32,
    pub frames: usize,
    pub tracks: Vec<AudioTrackInfo>,
    pub dirty: bool,
    /// Name of the edit that undo takes back.
    pub undo: Option<String>,
    /// Name of the edit that redo makes again.
    pub redo: Option<String>,
    /// Length of the clipboard in frames.
    pub clipboard: usize,
    /// The tracks that the last edit made.
    pub made: Vec<TrackId>,
}

/// The shape of a fade.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Curve {
    Linear,
    EqualPower,
}

/// How a stereo track splits.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum SplitMode {
    LeftRight,
    MidSide,
}

/// One edit from the interface. Ranges are in frames, end exclusive.
#[derive(Clone, Debug, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "camelCase",
    rename_all_fields = "camelCase"
)]
pub enum AudioEdit {
    Cut {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
    },
    Copy {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
    },
    Paste {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
    },
    Delete {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
    },
    Silence {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
    },
    Trim {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
    },
    Duplicate {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
    },
    Reverse {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
    },
    Gain {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
        db: f32,
    },
    Normalize {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
        db: Option<f32>,
    },
    FadeIn {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
        curve: Curve,
    },
    FadeOut {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
        curve: Curve,
    },
    SplitStereo {
        track: TrackId,
        mode: SplitMode,
    },
    DeleteTrack {
        track: TrackId,
    },
    SetTrack {
        track: TrackId,
        name: Option<String>,
        mute: Option<bool>,
        solo: Option<bool>,
        gain_db: Option<f32>,
        pan: Option<f32>,
    },
    Undo,
    Redo,
    /// An effect of the catalogue over a span.
    Effect {
        tracks: Vec<TrackId>,
        start: usize,
        end: usize,
        effect: String,
        #[serde(default)]
        params: ParamValues,
        spectral: Option<Band>,
    },
    /// A generator at a frame of a track, or into a new track (`track` null).
    Generate {
        generator: String,
        #[serde(default)]
        params: ParamValues,
        track: Option<TrackId>,
        at: usize,
        frames: Option<usize>,
    },
    AddTrack {
        #[serde(rename = "type")]
        kind: TrackType,
        name: Option<String>,
    },
    /// Decodes a file into a new track (`track` null) or into a track at a frame.
    ImportFile {
        path: String,
        track: Option<TrackId>,
        #[serde(default)]
        at: usize,
        /// "insert" (the default) or "overwrite" (record over).
        mode: Option<ImportMode>,
        /// The fade back into the old audio after an overwrite, in ms (30).
        crossfade_ms: Option<f64>,
    },
    MixDown {
        tracks: Vec<TrackId>,
        to: MixTo,
        #[serde(default)]
        replace: bool,
    },
    AlignTracks {
        tracks: Vec<TrackId>,
        mode: AlignMode,
        at: Option<usize>,
    },
    MoveTrack {
        track: TrackId,
        to: usize,
    },
    SetEnvelope {
        track: TrackId,
        points: Vec<EnvelopeInfo>,
    },
    /// The pencil: samples of one channel from a frame.
    DrawSamples {
        track: TrackId,
        channel: usize,
        start: usize,
        samples: Vec<f32>,
    },
    SetLabels {
        track: TrackId,
        labels: Vec<LabelInfo>,
    },
    /// Splits a track at a frame into two tracks.
    SplitNew {
        track: TrackId,
        at: usize,
    },
    /// Sets the effect chain of a track: one undo step named `name` or "Effects".
    SetEffects {
        track: TrackId,
        effects: Vec<TrackEffectInfo>,
        name: Option<String>,
    },
}

/// The name shown for a document.
fn shown_name(path: &Path) -> String {
    if path.as_os_str().is_empty() {
        "Untitled".to_owned()
    } else {
        file_name(path)
    }
}

/// Describes the open document.
fn info(open: &OpenDocument, made: Vec<TrackId>) -> AudioDocInfo {
    let document = &open.document;
    AudioDocInfo {
        path: open.path.display().to_string(),
        name: shown_name(&open.path),
        sample_rate: document.sample_rate(),
        frames: document.frames(),
        tracks: document
            .tracks()
            .iter()
            .map(|track| AudioTrackInfo {
                id: track.id,
                name: track.name.clone(),
                channels: track.channels.len(),
                frames: track.frames(),
                mute: track.mute,
                solo: track.solo,
                gain_db: track.gain_db,
                pan: track.pan,
                kind: match track.kind {
                    TrackKind::Audio => "audio",
                    TrackKind::Label => "label",
                },
                labels: track
                    .labels
                    .iter()
                    .map(|label| LabelInfo {
                        start: label.start as f64,
                        end: label.end as f64,
                        text: label.text.clone(),
                    })
                    .collect(),
                envelope: track
                    .envelope
                    .iter()
                    .map(|point| EnvelopeInfo {
                        frame: point.frame as f64,
                        gain: point.gain,
                        ease: Some(point.ease.name().to_owned()),
                    })
                    .collect(),
                effects: chain_info(&track.effects),
            })
            .collect(),
        dirty: document.dirty(),
        undo: document.undo_label().map(str::to_owned),
        redo: document.redo_label().map(str::to_owned),
        clipboard: document.clipboard_frames(),
        made,
    }
}

/// Stops the mixdown that plays now.
fn stop_playing() {
    audio_live::stop();
}

/// Opens one listed audio file in the editor and closes the previous one.
///
/// Media Foundation decodes MP3, WAV, M4A, and the other formats it knows.
///
/// An empty path opens a new, empty project with one stereo track at
/// 48 kHz, to record into; it saves with [`audio_doc_save_as`].
#[tauri::command(async)]
pub fn audio_doc_open(state: State<'_, AppState>, path: &str) -> Result<AudioDocInfo, String> {
    if path.trim().is_empty() {
        stop_playing();
        let open = OpenDocument {
            path: PathBuf::new(),
            document: Document::empty(EMPTY_RATE),
        };
        let answer = info(&open, Vec::new());
        *lock(&DOCUMENT) = Some(open);
        return Ok(answer);
    }
    let file = state.listed(path)?;
    stop_playing();
    let decoded = decode_file(&file).map_err(|error| format!("{error:#}"))?;
    let stem = file.file_stem().map_or_else(
        || "Audio".to_owned(),
        |stem| stem.to_string_lossy().into_owned(),
    );
    let document = Document::new(&stem, decoded).map_err(|error| format!("{error:#}"))?;
    let open = OpenDocument {
        path: file,
        document,
    };
    let answer = info(&open, Vec::new());
    *lock(&DOCUMENT) = Some(open);
    Ok(answer)
}

/// Closes the editor and frees the audio.
#[tauri::command(async)]
pub fn audio_doc_close() {
    stop_playing();
    lock(&DOCUMENT).take();
}

/// Describes the open document.
#[tauri::command(async)]
pub fn audio_doc_info() -> Result<AudioDocInfo, String> {
    let open = lock(&DOCUMENT);
    let open = open.as_ref().ok_or("No audio is open")?;
    Ok(info(open, Vec::new()))
}

/// Formats an error for the interface.
pub(crate) fn text<E: Display>(error: E) -> String {
    format!("{error:#}")
}

/// Applies one edit and describes the document after it.
///
/// Effects, generators, and imports run without holding the document: the
/// job copies the segment lists it reads, runs, and then commits as one
/// undo step. Should another edit land meanwhile, the commit fails and asks
/// to try again rather than overwrite it.
#[tauri::command(async)]
pub fn audio_doc_edit(
    app: AppHandle,
    state: State<'_, AppState>,
    edit: AudioEdit,
) -> Result<AudioDocInfo, String> {
    let made = match edit {
        AudioEdit::Effect { .. } | AudioEdit::Generate { .. } => {
            let job = Job::prepare(edit)?;
            let (revision, outcome) = job.run(None)?;
            let mut open = lock(&DOCUMENT);
            let open = open.as_mut().ok_or("No audio is open")?;
            open.document.commit(revision, outcome).map_err(text)?
        }
        AudioEdit::ImportFile {
            path,
            track,
            at,
            mode,
            crossfade_ms,
        } => {
            let file = state.listed(&path)?;
            let rate = lock(&DOCUMENT)
                .as_ref()
                .ok_or("No audio is open")?
                .document
                .sample_rate();
            let decoded = decode_file(&file).map_err(text)?;
            let decoded = conform(decoded, rate).map_err(text)?;
            let name = file.file_stem().map_or_else(
                || "Recording".to_owned(),
                |stem| stem.to_string_lossy().into_owned(),
            );
            let mut open = lock(&DOCUMENT);
            let open = open.as_mut().ok_or("No audio is open")?;
            match (mode, track) {
                (Some(ImportMode::Overwrite), Some(track)) => {
                    let fade = crossfade_ms
                        .filter(|ms| ms.is_finite())
                        .unwrap_or(RECORD_OVER_FADE_MS)
                        .clamp(0.0, 2000.0);
                    let frames = (fade / 1000.0 * f64::from(rate)).round() as usize;
                    open.document
                        .record_over(decoded, track, at, frames)
                        .map_err(text)?;
                    Vec::new()
                }
                _ => open
                    .document
                    .import(decoded, &name, track, at)
                    .map_err(text)?,
            }
        }
        edit => {
            let mut open = lock(&DOCUMENT);
            let open = open.as_mut().ok_or("No audio is open")?;
            let before = audio_live::chains(&open.document);
            let made = apply(&mut open.document, edit)?;
            audio_live::after_edit(&app, &open.document, &before);
            return Ok(info(open, made));
        }
    };
    let open = lock(&DOCUMENT);
    let open = open.as_ref().ok_or("No audio is open")?;
    audio_live::sync(&app, &open.document);
    Ok(info(open, made))
}

/// An effect or a generator read from the document, ready to run.
enum Job {
    Effect(record_core::audio_edit::EffectJob),
    Generate(record_core::audio_edit::GenerateJob),
}

impl Job {
    /// Reads what an effect or generator edit needs, briefly holding the
    /// document.
    fn prepare(edit: AudioEdit) -> Result<Self, String> {
        let open = lock(&DOCUMENT);
        let document = &open.as_ref().ok_or("No audio is open")?.document;
        match edit {
            AudioEdit::Effect {
                tracks,
                start,
                end,
                effect,
                params,
                spectral,
            } => {
                let params = Params::effect(&effect, values(params)).map_err(text)?;
                let band = spectral
                    .filter(|band| band.low.is_finite() && band.high.is_finite())
                    .map(|band| (band.low.min(band.high), band.low.max(band.high)));
                document
                    .effect_job(&tracks, start..end, params, band)
                    .map(Self::Effect)
                    .map_err(text)
            }
            AudioEdit::Generate {
                generator,
                params,
                track,
                at,
                frames,
            } => {
                let params = Params::generator(&generator, values(params)).map_err(text)?;
                document
                    .generate_job(params, track, at, frames)
                    .map(Self::Generate)
                    .map_err(text)
            }
            _ => Err("Only an effect or a generator can be previewed".to_owned()),
        }
    }

    /// Runs the job, only the first `preview` seconds when given.
    fn run(self, preview: Option<f64>) -> Result<(u64, Outcome), String> {
        match self {
            Self::Effect(job) => {
                let revision = job.revision();
                let outcome = match preview {
                    Some(seconds) => job.preview(seconds),
                    None => job.run(),
                };
                outcome.map(|outcome| (revision, outcome)).map_err(text)
            }
            Self::Generate(job) => {
                let revision = job.revision();
                job.run(preview)
                    .map(|outcome| (revision, outcome))
                    .map_err(text)
            }
        }
    }
}

/// Applies one edit. Returns the tracks that it made.
fn apply(document: &mut Document, edit: AudioEdit) -> Result<Vec<TrackId>, String> {
    fn none<E: Display>(result: Result<(), E>) -> Result<Vec<TrackId>, String> {
        result
            .map(|()| Vec::new())
            .map_err(|error| format!("{error:#}"))
    }
    fn made<E: Display>(result: Result<Vec<TrackId>, E>) -> Result<Vec<TrackId>, String> {
        result.map_err(|error| format!("{error:#}"))
    }
    let curve = |curve| match curve {
        Curve::Linear => FadeCurve::Linear,
        Curve::EqualPower => FadeCurve::EqualPower,
    };
    match edit {
        AudioEdit::Cut { tracks, start, end } => none(document.cut(&tracks, start..end)),
        AudioEdit::Copy { tracks, start, end } => none(document.copy(&tracks, start..end)),
        AudioEdit::Paste { tracks, start, end } => none(document.paste(&tracks, start..end)),
        AudioEdit::Delete { tracks, start, end } => none(document.delete(&tracks, start..end)),
        AudioEdit::Silence { tracks, start, end } => none(document.silence(&tracks, start..end)),
        AudioEdit::Trim { tracks, start, end } => none(document.trim(&tracks, start..end)),
        AudioEdit::Duplicate { tracks, start, end } => {
            made(document.duplicate(&tracks, start..end))
        }
        AudioEdit::Reverse { tracks, start, end } => none(document.reverse(&tracks, start..end)),
        AudioEdit::Gain {
            tracks,
            start,
            end,
            db,
        } => none(document.gain(&tracks, start..end, db.clamp(-60.0, 40.0))),
        AudioEdit::Normalize {
            tracks,
            start,
            end,
            db,
        } => {
            let target = db
                .filter(|db| db.is_finite())
                .unwrap_or(NORMALIZE_DB)
                .clamp(-60.0, 0.0);
            none(document.normalize(&tracks, start..end, target))
        }
        AudioEdit::FadeIn {
            tracks,
            start,
            end,
            curve: shape,
        } => none(document.fade(&tracks, start..end, curve(shape), true)),
        AudioEdit::FadeOut {
            tracks,
            start,
            end,
            curve: shape,
        } => none(document.fade(&tracks, start..end, curve(shape), false)),
        AudioEdit::SplitStereo { track, mode } => made(document.split_stereo(
            track,
            match mode {
                SplitMode::LeftRight => StereoSplit::LeftRight,
                SplitMode::MidSide => StereoSplit::MidSide,
            },
        )),
        AudioEdit::DeleteTrack { track } => none(document.delete_track(track)),
        AudioEdit::SetTrack {
            track,
            name,
            mute,
            solo,
            gain_db,
            pan,
        } => none(document.set_track(
            track,
            TrackChange {
                name,
                mute,
                solo,
                gain_db,
                pan,
            },
        )),
        AudioEdit::Undo => {
            document.undo();
            Ok(Vec::new())
        }
        AudioEdit::Redo => {
            document.redo();
            Ok(Vec::new())
        }
        AudioEdit::AddTrack { kind, name } => Ok(vec![document.add_track(
            match kind {
                TrackType::Mono => NewTrack::Mono,
                TrackType::Stereo => NewTrack::Stereo,
                TrackType::Label => NewTrack::Label,
            },
            name,
        )]),
        AudioEdit::MixDown {
            tracks,
            to,
            replace,
        } => made(document.mix_down(&tracks, matches!(to, MixTo::Mono), replace)),
        AudioEdit::AlignTracks { tracks, mode, at } => none(document.align(
            &tracks,
            match mode {
                AlignMode::Zero => Align::Zero,
                AlignMode::Cursor => Align::Cursor,
                AlignMode::End => Align::End,
                AlignMode::Together => Align::Together,
            },
            at.unwrap_or(0),
        )),
        AudioEdit::MoveTrack { track, to } => none(document.move_track(track, to)),
        AudioEdit::SetEnvelope { track, points } => none(
            document.set_envelope(
                track,
                points
                    .into_iter()
                    .map(|point| EnvelopePoint {
                        frame: frame(point.frame),
                        gain: point.gain,
                        ease: point.ease.as_deref().map_or(Ease::Linear, Ease::parse),
                    })
                    .collect(),
            ),
        ),
        AudioEdit::DrawSamples {
            track,
            channel,
            start,
            samples,
        } => none(document.draw(track, channel, start, samples)),
        AudioEdit::SetLabels { track, labels } => none(
            document.set_labels(
                track,
                labels
                    .into_iter()
                    .map(|label| Label {
                        start: frame(label.start),
                        end: frame(label.end),
                        text: label.text,
                    })
                    .collect(),
            ),
        ),
        AudioEdit::SplitNew { track, at } => made(document.split_new(track, at)),
        AudioEdit::SetEffects {
            track,
            effects,
            name,
        } => none(
            document
                .set_effects(track, chain_from(effects)?, name.as_deref())
                .map_err(text),
        ),
        AudioEdit::Effect { .. } | AudioEdit::Generate { .. } | AudioEdit::ImportFile { .. } => {
            Err("This edit runs on its own".to_owned())
        }
    }
}

/// Returns the waveform of one track between two frame positions as raw
/// little-endian `f32` values: for each channel, for each column, the
/// lowest and the highest sample.
#[tauri::command(async)]
pub fn audio_doc_peaks(
    track: TrackId,
    start: f64,
    end: f64,
    bins: u32,
) -> Result<Response, String> {
    let open = lock(&DOCUMENT);
    let open = open.as_ref().ok_or("No audio is open")?;
    let track = open
        .document
        .track(track)
        .ok_or("The track no longer exists")?;
    let bins = bins.clamp(1, PEAK_BINS_LIMIT) as usize;
    let mut bytes = Vec::with_capacity(track.channels.len() * bins * 8);
    for channel in &track.channels {
        for [low, high] in channel.peaks(start, end, bins) {
            bytes.extend_from_slice(&low.to_le_bytes());
            bytes.extend_from_slice(&high.to_le_bytes());
        }
    }
    Ok(Response::new(bytes))
}

/// Plays the mixdown between two frames and returns how many seconds play.
///
/// The mixdown goes to a temporary WAV file that the Windows player opens.
/// A recording that runs pauses for that time, as for a clip preview.
#[tauri::command(async)]
pub fn audio_doc_play(
    app: AppHandle,
    edits: State<'_, EditState>,
    start: usize,
    end: usize,
) -> Result<f64, String> {
    // The clip preview and this player share one Windows player name.
    crate::editing::stop_clip(edits);
    stop_playing();
    let mix: Mix = lock(&DOCUMENT)
        .as_ref()
        .ok_or("No audio is open")?
        .document
        .mix();
    play_mix(app, &mix, start..end)
}

/// Plays an effect or a generator on the first `seconds` of its span
/// without changing the document, and returns how many seconds play.
///
/// The changed audio of each selected track plays with its level and
/// balance, as `audio_doc_play` plays the mixdown.
#[tauri::command(async)]
pub fn audio_doc_preview(
    app: AppHandle,
    edits: State<'_, EditState>,
    edit: AudioEdit,
    seconds: f64,
) -> Result<f64, String> {
    crate::editing::stop_clip(edits);
    stop_playing();
    let seconds = if seconds.is_finite() {
        seconds.clamp(0.5, 60.0)
    } else {
        6.0
    };
    let (_, outcome) = Job::prepare(edit)?.run(Some(seconds))?;
    let mix = lock(&DOCUMENT)
        .as_ref()
        .ok_or("No audio is open")?
        .document
        .preview_mix(&outcome);
    let frames = mix.frames();
    play_mix(app, &mix, 0..frames)
}

/// Runs an analyser of the catalogue on a span. The audio is read while
/// the document is held only briefly.
#[tauri::command(async)]
pub fn audio_doc_analyze(
    analyzer: &str,
    params: ParamValues,
    span: Span,
) -> Result<AudioAnalysis, String> {
    let params = Params::analyzer(analyzer, values(params)).map_err(text)?;
    let job = lock(&DOCUMENT)
        .as_ref()
        .ok_or("No audio is open")?
        .document
        .analysis_job(&span.tracks, span.start..span.end)
        .map_err(text)?;
    let found = job.run(&params).map_err(text)?;
    Ok(AudioAnalysis {
        title: found.title,
        lines: found
            .lines
            .into_iter()
            .map(|(label, value)| AnalysisLine { label, value })
            .collect(),
        plot: found
            .plot
            .map(|plot| plot.into_iter().map(|(x, y)| PlotPoint { x, y }).collect()),
        marks: found.marks,
    })
}

/// Plays a mixdown range in real time through the WASAPI engine (see
/// `audio_live`). Returns how many seconds play.
fn play_mix(app: AppHandle, mix: &Mix, range: Range<usize>) -> Result<f64, String> {
    audio_live::play(app, mix, range)
}

/// Stops the mixdown that plays now.
#[tauri::command(async)]
pub fn audio_doc_stop() {
    stop_playing();
}

/// Returns the first free `name-edited.ext` (or `name-edited-2.ext`, …)
/// beside a file.
fn edited_copy(file: &Path, extension: &str) -> PathBuf {
    let stem = file.file_stem().map_or_else(
        || "audio".to_owned(),
        |stem| stem.to_string_lossy().into_owned(),
    );
    let folder = file.parent().unwrap_or_else(|| Path::new("."));
    (1..10_000)
        .map(|count| {
            let suffix = if count == 1 {
                String::new()
            } else {
                format!("-{count}")
            };
            folder.join(format!("{stem}-edited{suffix}.{extension}"))
        })
        .find(|candidate| !candidate.exists())
        .unwrap_or_else(|| folder.join(format!("{stem}-edited.{extension}")))
}

/// Saves the mixdown as `mp3` or `wav` and returns the path it went to.
///
/// With `copy`, or when the file has another format, the mixdown goes to a
/// new `-edited` file beside it. Otherwise it replaces the file; an MP3 is
/// encoded to a hidden file first and a WAV to a `.part` file, so a failed
/// save leaves the old file as it was.
#[tauri::command(async)]
pub fn audio_doc_save(format: &str, copy: bool) -> Result<String, String> {
    let extension = match format {
        "mp3" => "mp3",
        "wav" => "wav",
        _ => return Err(format!("{format} is not a format that the editor saves")),
    };
    let (source, mix) = {
        let open = lock(&DOCUMENT);
        let open = open.as_ref().ok_or("No audio is open")?;
        (open.path.clone(), open.document.mix())
    };
    if source.as_os_str().is_empty() {
        return Err("This project has no file yet: choose where to save it".to_owned());
    }
    let same_format = source
        .extension()
        .is_some_and(|found| found.eq_ignore_ascii_case(extension));
    let target = if copy || !same_format {
        edited_copy(&source, extension)
    } else {
        source.clone()
    };
    write_mix(&mix, &target, extension)?;
    if let Some(open) = lock(&DOCUMENT).as_mut()
        && open.path == source
    {
        open.document.mark_saved();
    }
    Ok(target.display().to_string())
}

/// Writes the mixdown as MP3 or WAV; a WAV goes to a `.part` file first, so
/// that a failed save leaves an old file as it was.
fn write_mix(mix: &Mix, target: &Path, extension: &str) -> Result<(), String> {
    let frames = mix.frames();
    if frames == 0 {
        return Err("There is no audio to save".to_owned());
    }
    if extension == "mp3" {
        write_mp3(mix, target, MP3_BITRATE).map_err(|error| format!("{error:#}"))?;
    } else {
        let partial = target.with_extension("wav.part");
        let written = mix
            .write_wav(&partial, 0..frames)
            .map_err(|error| format!("{error:#}"))
            .and_then(|()| fs::rename(&partial, target).map_err(|error| error.to_string()));
        if let Err(error) = written {
            let _ = fs::remove_file(&partial);
            return Err(format!("Could not write {}: {error}", file_name(target)));
        }
    }
    Ok(())
}

/// Deletes undo step `step` (1-based) from the history as if it never
/// happened: all steps from it on with `track` null, or only that track's
/// change (and the `cascade` of its later steps) with a track. The drop is
/// one undo step, "Delete step: <name>". Answers the document after it.
#[tauri::command(async)]
pub fn audio_doc_drop_step(
    app: AppHandle,
    step: usize,
    track: Option<TrackId>,
    cascade: Vec<usize>,
) -> Result<AudioDocInfo, String> {
    let mut open = lock(&DOCUMENT);
    let open = open.as_mut().ok_or("No audio is open")?;
    let before = audio_live::chains(&open.document);
    open.document
        .drop_step(step, track, &cascade)
        .map_err(text)?;
    audio_live::after_edit(&app, &open.document, &before);
    Ok(info(open, Vec::new()))
}

/// Saves the mixdown to a path the person chose, as `mp3` or `wav`, and
/// makes it the file of the document. Needed for a project that started
/// empty. The extension follows the format.
#[tauri::command(async)]
pub fn audio_doc_save_as(path: &str, format: &str) -> Result<String, String> {
    let extension = match format {
        "mp3" => "mp3",
        "wav" => "wav",
        _ => return Err(format!("{format} is not a format that the editor saves")),
    };
    let chosen = PathBuf::from(path.trim());
    if !chosen.is_absolute() || chosen.file_stem().is_none() {
        return Err("Choose a full path to save to".to_owned());
    }
    if !chosen.parent().is_some_and(Path::is_dir) {
        return Err("The folder to save in does not exist".to_owned());
    }
    let target = chosen.with_extension(extension);
    let (revision, mix) = {
        let open = lock(&DOCUMENT);
        let open = open.as_ref().ok_or("No audio is open")?;
        (open.document.revision(), open.document.mix())
    };
    write_mix(&mix, &target, extension)?;
    if let Some(open) = lock(&DOCUMENT).as_mut() {
        open.path.clone_from(&target);
        if open.document.revision() == revision {
            open.document.mark_saved();
        }
    }
    Ok(target.display().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn edit(json: &str) -> AudioEdit {
        serde_json::from_str(json).unwrap()
    }

    #[test]
    fn the_new_edits_deserialize() {
        let effect = edit(
            r#"{"kind":"effect","tracks":[1],"start":0,"end":10,"effect":"eqCurve",
                "params":{"points":[{"hz":20,"db":0},{"hz":2000,"db":-6}],"linearPhase":true,"slope":"24","gain":-3.5},
                "spectral":{"low":200,"high":4000}}"#,
        );
        let AudioEdit::Effect {
            params, spectral, ..
        } = effect
        else {
            panic!("not an effect");
        };
        assert!(matches!(params.get("points"), Some(ParamIn::Curve(points)) if points.len() == 2));
        assert!(matches!(
            params.get("linearPhase"),
            Some(ParamIn::Bool(true))
        ));
        assert!(matches!(params.get("slope"), Some(ParamIn::Text(_))));
        assert!(matches!(params.get("gain"), Some(ParamIn::Number(_))));
        assert!(spectral.is_some());
        for json in [
            r#"{"kind":"generate","generator":"tone","params":{},"track":null,"at":0}"#,
            r#"{"kind":"generate","generator":"drums","params":{"bpm":90},"track":3,"at":10,"frames":480}"#,
            r#"{"kind":"addTrack","type":"label"}"#,
            r#"{"kind":"importFile","path":"C:/a.wav","track":null,"at":0}"#,
            r#"{"kind":"importFile","path":"C:/a.wav","track":1,"at":10,"mode":"overwrite","crossfadeMs":30}"#,
            r#"{"kind":"mixDown","tracks":[1,2],"to":"mono","replace":true}"#,
            r#"{"kind":"alignTracks","tracks":[1],"mode":"cursor","at":100}"#,
            r#"{"kind":"moveTrack","track":1,"to":0}"#,
            r#"{"kind":"setEnvelope","track":1,"points":[{"frame":10.4,"gain":0.5}]}"#,
            r#"{"kind":"drawSamples","track":1,"channel":0,"start":5,"samples":[0.1,-0.2]}"#,
            r#"{"kind":"setLabels","track":1,"labels":[{"start":0,"end":100,"text":"Intro"}]}"#,
            r#"{"kind":"splitNew","track":1,"at":50}"#,
        ] {
            edit(json);
        }
        let span: Span = serde_json::from_str(r#"{"tracks":[1],"start":0,"end":5}"#).unwrap();
        assert_eq!(span.end, 5);
    }

    #[test]
    fn an_empty_project_has_one_stereo_track() {
        let open = OpenDocument {
            path: PathBuf::new(),
            document: Document::empty(EMPTY_RATE),
        };
        let described = info(&open, Vec::new());
        assert_eq!(described.name, "Untitled");
        assert_eq!(described.sample_rate, 48_000);
        assert_eq!(described.tracks[0].channels, 2);
        assert_eq!(described.tracks[0].kind, "audio");
    }
}

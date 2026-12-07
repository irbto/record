//! The media of a project: picking, listing, probing, pictures, and waveforms.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Arc, atomic::AtomicBool},
    time::{SystemTime, UNIX_EPOCH},
};

use record_core::{
    screenshot::format::jpeg,
    video::{
        sources::{FrameServer, MediaKind as CoreKind, probe_media_files},
        waveform::{WaveformLoad, load_mp4_waveform},
    },
};
use tauri::{State, WebviewWindow, ipc::Response};

use crate::{
    commands::{AppState, lock},
    payload::file_name,
};

use super::{
    MediaItem, MediaKind, Probed, Shape, TimelineState, media_path, media_roots, picker, resolved,
    same,
};

/// Most media files that one listing returns.
const LIST_LIMIT: usize = 2_000;

/// JPEG quality of a source picture.
const FRAME_QUALITY: u8 = 82;
/// Most columns of a waveform.
const WAVEFORM_LIMIT: usize = 16_384;

/// Milliseconds since 1970 of a time.
pub(super) fn millis(time: Option<SystemTime>) -> f64 {
    time.and_then(|time| time.duration_since(UNIX_EPOCH).ok())
        .map_or(0.0, |since| since.as_secs_f64() * 1_000.0)
}

/// Probes files, from the cache where the file did not change.
fn probe_all(timeline: &TimelineState, files: &[PathBuf], folder: Option<&Path>) -> Vec<MediaItem> {
    let facts: Vec<(Option<SystemTime>, u64)> = files
        .iter()
        .map(|file| {
            fs::metadata(file).map_or((None, 0), |metadata| {
                (metadata.modified().ok(), metadata.len())
            })
        })
        .collect();
    let missing: Vec<PathBuf> = {
        let probes = lock(&timeline.probes);
        files
            .iter()
            .zip(&facts)
            .filter(|(file, (modified, size))| {
                probes
                    .get(*file)
                    .is_none_or(|known| known.modified != *modified || known.size != *size)
            })
            .map(|(file, _)| file.clone())
            .collect()
    };
    let fresh = probe_media_files(&missing);
    let mut probes = lock(&timeline.probes);
    for (file, probe) in missing.iter().zip(fresh) {
        if let Ok(probe) = probe {
            let (modified, size) = fs::metadata(file).map_or((None, 0), |metadata| {
                (metadata.modified().ok(), metadata.len())
            });
            probes.insert(
                file.clone(),
                Probed {
                    modified,
                    size,
                    probe,
                },
            );
        } else {
            probes.remove(file);
        }
    }
    files
        .iter()
        .zip(facts)
        .filter_map(|(file, (modified, size))| {
            let probe = probes.get(file)?.probe;
            Some(MediaItem {
                path: file.display().to_string(),
                name: file_name(file),
                kind: match probe.kind {
                    CoreKind::Video => MediaKind::Video,
                    CoreKind::Audio => MediaKind::Audio,
                    CoreKind::Image => MediaKind::Image,
                },
                seconds: probe.seconds,
                width: probe.width,
                height: probe.height,
                fps: probe.fps,
                has_audio: probe.has_audio,
                size_bytes: size,
                modified_ms: millis(modified),
                folder: folder
                    .or_else(|| file.parent())
                    .map(|folder| folder.display().to_string())
                    .unwrap_or_default(),
                split: record_core::video::split::split_manifest_path(file).is_file(),
            })
        })
        .collect()
}

/// Finds the media files of a folder and of the folders directly in it.
#[must_use]
pub fn scan_media(folder: &Path, limit: usize) -> Vec<PathBuf> {
    let mut found = Vec::new();
    let mut nested = Vec::new();
    let Ok(entries) = fs::read_dir(folder) else {
        return found;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let Ok(kind) = entry.file_type() else {
            continue;
        };
        if kind.is_dir() {
            nested.push(path);
        } else if kind.is_file() && CoreKind::from_path(&path).is_some() && found.len() < limit {
            found.push(path);
        }
    }
    nested.sort();
    for inner in nested {
        let Ok(entries) = fs::read_dir(&inner) else {
            continue;
        };
        for entry in entries.flatten() {
            if found.len() >= limit {
                return found;
            }
            let path = entry.path();
            if entry.file_type().is_ok_and(|kind| kind.is_file())
                && CoreKind::from_path(&path).is_some()
            {
                found.push(path);
            }
        }
    }
    found
}

/// The window handle that owns a picker.
fn owner_of(window: &WebviewWindow) -> isize {
    window.hwnd().map_or(0, |handle| handle.0 as isize)
}

/// Opens the system folder picker. The chosen folder becomes readable and
/// stays so. Answers `None` when the user cancels.
#[tauri::command(async)]
pub fn pick_media_folder(
    window: WebviewWindow,
    timeline: State<'_, TimelineState>,
) -> Result<Option<String>, String> {
    let picked = picker::pick(owner_of(&window), true)?;
    let Some(folder) = picked.first().and_then(|folder| resolved(folder)) else {
        return Ok(None);
    };
    if !folder.is_dir() {
        return Err(format!("{} is not a folder", folder.display()));
    }
    timeline.allow(std::slice::from_ref(&folder), &[])?;
    Ok(Some(folder.display().to_string()))
}

/// Opens the system file picker for media files. The chosen files become
/// readable and stay so.
#[tauri::command(async)]
pub fn pick_media_files(
    window: WebviewWindow,
    timeline: State<'_, TimelineState>,
) -> Result<Vec<String>, String> {
    let files: Vec<PathBuf> = picker::pick(owner_of(&window), false)?
        .iter()
        .filter_map(|file| resolved(file))
        .filter(|file| file.is_file() && CoreKind::from_path(file).is_some())
        .collect();
    if !files.is_empty() {
        timeline.allow(&[], &files)?;
    }
    Ok(files
        .iter()
        .map(|file| file.display().to_string())
        .collect())
}

/// The folders whose media the program may list: the recordings first.
#[tauri::command(async)]
pub fn media_folders(
    state: State<'_, AppState>,
    timeline: State<'_, TimelineState>,
) -> Vec<String> {
    media_roots(&state, &timeline)
        .iter()
        .map(|folder| folder.display().to_string())
        .collect()
}

/// Lists the media of a folder that the program may read, and of the
/// folders directly in it, newest first.
#[tauri::command(async)]
pub fn list_media(
    state: State<'_, AppState>,
    timeline: State<'_, TimelineState>,
    folder: &str,
) -> Result<Vec<MediaItem>, String> {
    let wanted = resolved(Path::new(folder)).ok_or_else(|| format!("{folder} is missing"))?;
    if !media_roots(&state, &timeline)
        .iter()
        .any(|root| same(root, &wanted))
    {
        return Err(format!(
            "{folder} is not a folder this program may read. Add it first."
        ));
    }
    let files = scan_media(&wanted, LIST_LIMIT);
    let mut items = probe_all(&timeline, &files, Some(&wanted));
    items.sort_by(|left, right| right.modified_ms.total_cmp(&left.modified_ms));
    Ok(items)
}

/// Probes one media file that the program may read.
#[tauri::command(async)]
pub fn probe_media(
    state: State<'_, AppState>,
    timeline: State<'_, TimelineState>,
    path: &str,
) -> Result<MediaItem, String> {
    let file = media_path(&state, &timeline, path)?;
    if CoreKind::from_path(&file).is_none() {
        return Err(format!("{path} is not a media file"));
    }
    probe_all(&timeline, std::slice::from_ref(&file), None)
        .pop()
        .ok_or_else(|| format!("Windows cannot read {path}"))
}

/// Returns a picture of a source at a time, at most `max_width` wide, as a
/// JPEG. A few sources stay open, so scrubbing is quick.
#[tauri::command(async)]
pub fn source_frame(
    state: State<'_, AppState>,
    timeline: State<'_, TimelineState>,
    path: &str,
    seconds: f64,
    max_width: u32,
) -> Result<Response, String> {
    let file = media_path(&state, &timeline, path)?;
    if CoreKind::from_path(&file).is_none_or(|kind| kind == CoreKind::Audio) {
        return Err(format!("{path} has no pictures"));
    }
    let server = {
        let mut frames = lock(&timeline.frames);
        if frames.is_none() {
            *frames = Some(FrameServer::start().map_err(|error| format!("{error:#}"))?);
        }
        frames.clone()
    }
    .ok_or("The picture thread did not start")?;
    let picture = server
        .picture(&file, seconds, max_width)
        .map_err(|error| format!("{error:#}"))?;
    jpeg(&picture.rgb, picture.width, picture.height, FRAME_QUALITY)
        .map(Response::new)
        .map_err(|error| format!("{error:#}"))
}

/// Returns the peaks of the sound of a source over its whole length: for
/// each of `bins` columns the lowest and the highest sample. A source
/// without sound gives an empty list.
#[tauri::command(async)]
pub fn source_waveform(
    state: State<'_, AppState>,
    timeline: State<'_, TimelineState>,
    path: &str,
    bins: usize,
) -> Result<Arc<Vec<[f32; 2]>>, String> {
    let file = media_path(&state, &timeline, path)?;
    let bins = bins.clamp(1, WAVEFORM_LIMIT);
    if CoreKind::from_path(&file) == Some(CoreKind::Image) {
        return Ok(Arc::new(Vec::new()));
    }
    let modified = fs::metadata(&file)
        .and_then(|metadata| metadata.modified())
        .ok();
    let key = (file.clone(), bins);
    if let Some(shape) = lock(&timeline.waveforms).get(&key)
        && shape.modified == modified
    {
        return Ok(Arc::clone(&shape.peaks));
    }
    let never = AtomicBool::new(false);
    let peaks = match load_mp4_waveform(&file, bins, &never)
        .map_err(|error| format!("{error:#}"))?
    {
        WaveformLoad::Ready(peaks) => peaks.iter().map(|bin| [bin.minimum, bin.maximum]).collect(),
        WaveformLoad::Unavailable | WaveformLoad::Cancelled => Vec::new(),
    };
    let peaks = Arc::new(peaks);
    let mut waveforms = lock(&timeline.waveforms);
    if waveforms.len() > 256 {
        waveforms.clear();
    }
    waveforms.insert(
        key,
        Shape {
            modified,
            peaks: Arc::clone(&peaks),
        },
    );
    Ok(peaks)
}

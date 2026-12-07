//! A split recording brought into the editor: one video track per window
//! layer, placed where the window was on the screen, and one audio track
//! per app or microphone that had its own track.
//!
//! The manifest (`<file>.split.json`) and the window geometry
//! (`<file>.windows.json`) come from `record_core::video::split` and
//! `record_core::video::windows_meta`. The answer holds whole tracks whose
//! clips start at frame 0 and run the length of their file; the interface
//! moves them to where it placed the screen clip and links them to it.

use std::{fs, path::Path};

use record_core::video::split::split_manifest_path;
use serde::{Deserialize, Serialize};
use tauri::State;

use crate::commands::AppState;

use super::{
    ClipKeys, ClipTransform, Ease, KeyPoint, TimelineClip, TimelineState, TimelineTrack, TrackKind,
    media_path,
};

/// One window layer in the manifest.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ManifestLayer {
    /// The window handle as a number.
    pub hwnd: i64,
    /// The window title.
    pub name: String,
    /// Its executable.
    #[serde(default)]
    pub process: String,
    /// The MP4, beside the recording.
    pub file: String,
    /// Encoded width.
    pub width: u32,
    /// Encoded height.
    pub height: u32,
    /// Frames in the file.
    #[serde(default)]
    pub frames: u64,
}

/// One own audio track in the manifest.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ManifestTrack {
    /// The mixer source id.
    pub id: String,
    /// The app or device name.
    pub name: String,
    /// The WAV, beside the recording.
    pub file: String,
    /// Stereo frames.
    #[serde(default)]
    pub frames: u64,
    /// Frames per second.
    #[serde(default)]
    pub rate: u32,
}

/// The manifest of a split recording.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Manifest {
    /// The canvas of the screen recording.
    pub canvas: [u32; 2],
    /// Frames per second of the recording.
    pub fps: u32,
    /// The window geometry sidecar, beside the recording.
    #[serde(default)]
    pub geometry: Option<String>,
    /// Window layers.
    #[serde(default)]
    pub layers: Vec<ManifestLayer>,
    /// Own audio tracks.
    #[serde(default)]
    pub tracks: Vec<ManifestTrack>,
}

/// One window in one geometry sample.
#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct GeometryWindow {
    /// The window handle as a number.
    pub hwnd: i64,
    /// Desktop frame: left, top, right, bottom.
    pub desktop: [i32; 4],
    /// Canvas rectangle: x, y, width, height.
    pub rect: [f64; 4],
    /// Front is 0.
    pub z: u32,
    /// Minimized.
    pub minimized: bool,
}

/// One geometry sample.
#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct GeometrySample {
    /// Seconds of video time.
    pub t: f64,
    /// The windows then.
    pub windows: Vec<GeometryWindow>,
}

/// The window geometry sidecar.
#[derive(Clone, Debug, Default, Deserialize, PartialEq)]
pub struct Geometry {
    /// The samples, in time order.
    #[serde(default)]
    pub samples: Vec<GeometrySample>,
}

/// The tracks that a split recording adds to a project.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitImport {
    /// One video track per window, back first, so the front window is on top.
    pub video: Vec<TimelineTrack>,
    /// One audio track per app or microphone.
    pub audio: Vec<TimelineTrack>,
    /// The mixed sound of the screen clip should be muted: the own tracks
    /// carry the sound now.
    pub mute_mix: bool,
}

/// A plain clip of a whole file from frame 0.
fn whole_clip(id: String, source: String, seconds: f64) -> TimelineClip {
    TimelineClip {
        id,
        source,
        start: 0.0,
        in_seconds: 0.0,
        out_seconds: seconds.max(0.001),
        link: None,
        enabled: true,
        speed: 1.0,
        crop_left: 0.0,
        crop_right: 0.0,
        crop_top: 0.0,
        crop_bottom: 0.0,
        fade_in: 0.0,
        fade_out: 0.0,
        opacity: Vec::new(),
        volume: Vec::new(),
        transform: ClipTransform {
            x: 0.0,
            y: 0.0,
            scale: 1.0,
            rotation: 0.0,
            rotate_x: None,
            rotate_y: None,
            perspective: None,
        },
        transition_in: None,
        keys: None,
        masks: None,
    }
}

fn track(id: String, kind: TrackKind, name: &str, clip: TimelineClip) -> TimelineTrack {
    TimelineTrack {
        id,
        kind,
        name: name.chars().take(60).collect(),
        muted: false,
        locked: false,
        hidden: false,
        solo: false,
        clips: vec![clip],
    }
}

/// Where a layer sits at one sample, in project terms.
#[derive(Clone, Copy, Debug, PartialEq)]
struct Place {
    x: f64,
    y: f64,
    scale: f64,
    crop_x: f64,
    crop_y: f64,
    shown: bool,
}

/// Places the content of a layer of `layer` pixels over a window drawn at
/// `rect` on the canvas, in a project of `project` pixels. The layer holds
/// the window letterboxed into its fixed frame, so its bars are cropped away.
fn place(
    layer: (u32, u32),
    canvas: (u32, u32),
    project: (u32, u32),
    window: &GeometryWindow,
) -> Place {
    let (lw, lh) = (f64::from(layer.0.max(1)), f64::from(layer.1.max(1)));
    let (cw, ch) = (f64::from(canvas.0.max(1)), f64::from(canvas.1.max(1)));
    let (pw, ph) = (f64::from(project.0.max(1)), f64::from(project.1.max(1)));
    let dw = f64::from((window.desktop[2] - window.desktop[0]).max(1));
    let dh = f64::from((window.desktop[3] - window.desktop[1]).max(1));
    // The canvas fits the project as the screen clip does; the layer fits it alone.
    let canvas_fit = (pw / cw).min(ph / ch);
    let layer_fit = (pw / lw).min(ph / lh);
    // The window inside the layer frame, contain-fitted and centred.
    let content = (lw / dw).min(lh / dh);
    let [rx, ry, rw, _] = window.rect;
    let scale = rw * canvas_fit / (dw * content * layer_fit);
    let centre_x = pw / 2.0 + (rx + rw / 2.0 - cw / 2.0) * canvas_fit;
    let centre_y = ph / 2.0 + (ry + window.rect[3] / 2.0 - ch / 2.0) * canvas_fit;
    Place {
        x: (centre_x - pw / 2.0) / pw,
        y: (centre_y - ph / 2.0) / ph,
        scale,
        crop_x: ((lw - dw * content) / 2.0).max(0.0),
        crop_y: ((lh - dh * content) / 2.0).max(0.0),
        shown: !window.minimized,
    }
}

/// Rounds to 6 places so keys compare equal across samples.
fn round(value: f64) -> f64 {
    (value * 1e6).round() / 1e6
}

/// Keys of one value over the samples, or `None` when it never changes
/// (the plain value is then the first). `hold` makes steps.
fn keys_of(points: &[(f64, f64)], hold: bool) -> Option<Vec<KeyPoint>> {
    let first = points.first()?.1;
    if points.iter().all(|point| (point.1 - first).abs() < 1e-6) {
        return None;
    }
    let mut keys = Vec::new();
    let mut last: Option<f64> = None;
    for &(t, value) in points {
        if last.is_some_and(|last| (last - value).abs() < 1e-6) {
            continue;
        }
        last = Some(value);
        keys.push(if hold {
            KeyPoint::Eased(round(t), round(value), Ease::Hold)
        } else {
            KeyPoint::Plain(round(t), round(value))
        });
    }
    Some(keys)
}

/// The tracks of a split recording in a project of `project` pixels.
/// `folder` holds the recording and its side files; `ids` makes track and clip ids.
#[must_use]
pub fn split_tracks(
    manifest: &Manifest,
    geometry: &Geometry,
    folder: &Path,
    project: (u32, u32),
    ids: &mut dyn FnMut() -> String,
) -> SplitImport {
    let canvas = (manifest.canvas[0], manifest.canvas[1]);
    let fps = f64::from(manifest.fps.max(1));
    let mut layers: Vec<(u32, TimelineTrack)> = Vec::new();
    for layer in &manifest.layers {
        let seconds = layer.frames as f64 / fps;
        let source = folder.join(&layer.file).display().to_string();
        let mut clip = whole_clip(ids(), source, seconds);
        // Where the window was at each sample; missing means closed.
        let mut places: Vec<(f64, Option<Place>)> = Vec::new();
        let mut front = u32::MAX;
        for sample in &geometry.samples {
            let found = sample.windows.iter().find(|one| one.hwnd == layer.hwnd);
            if let Some(window) = found {
                front = front.min(window.z);
            }
            places.push((
                sample.t,
                found.map(|window| place((layer.width, layer.height), canvas, project, window)),
            ));
        }
        // The place before the window shows is its first place.
        let first = places.iter().find_map(|(_, place)| *place);
        if let Some(first) = first {
            let with = |pick: fn(&Place) -> f64| -> Vec<(f64, f64)> {
                places
                    .iter()
                    .filter_map(|(t, place)| place.map(|place| (*t, pick(&place))))
                    .collect()
            };
            clip.transform.x = round(first.x);
            clip.transform.y = round(first.y);
            clip.transform.scale = round(first.scale);
            clip.crop_left = round(first.crop_x);
            clip.crop_right = round(first.crop_x);
            clip.crop_top = round(first.crop_y);
            clip.crop_bottom = round(first.crop_y);
            let crop_x = keys_of(&with(|place| place.crop_x), true);
            let crop_y = keys_of(&with(|place| place.crop_y), true);
            let keys = ClipKeys {
                x: keys_of(&with(|place| place.x), false),
                y: keys_of(&with(|place| place.y), false),
                scale: keys_of(&with(|place| place.scale), false),
                crop_left: crop_x.clone(),
                crop_right: crop_x,
                crop_top: crop_y.clone(),
                crop_bottom: crop_y,
                ..ClipKeys::default()
            };
            if keys != ClipKeys::default() {
                clip.keys = Some(keys);
            }
            let shown: Vec<(f64, f64)> = places
                .iter()
                .map(|(t, place)| {
                    (
                        *t,
                        if place.is_some_and(|p| p.shown) {
                            1.0
                        } else {
                            0.0
                        },
                    )
                })
                .collect();
            if let Some(opacity) = keys_of(&shown, true) {
                clip.opacity = opacity;
            }
        }
        let name = if layer.process.is_empty() {
            layer.name.clone()
        } else {
            format!(
                "{} · {}",
                layer.process.trim_end_matches(".exe"),
                layer.name
            )
        };
        layers.push((front, track(ids(), TrackKind::Video, &name, clip)));
    }
    // Back first: the larger z is further back, and later tracks draw on top.
    layers.sort_by_key(|layer| std::cmp::Reverse(layer.0));
    let audio: Vec<TimelineTrack> = manifest
        .tracks
        .iter()
        .map(|own| {
            let seconds = own.frames as f64 / f64::from(own.rate.max(1));
            let source = folder.join(&own.file).display().to_string();
            let clip = whole_clip(ids(), source, seconds);
            track(ids(), TrackKind::Audio, &own.name, clip)
        })
        .collect();
    SplitImport {
        video: layers.into_iter().map(|(_, track)| track).collect(),
        mute_mix: !audio.is_empty(),
        audio,
    }
}

/// Reads the manifest and geometry beside a recording.
pub fn read_split(video: &Path) -> Result<Option<(Manifest, Geometry)>, String> {
    let path = split_manifest_path(video);
    if !path.is_file() {
        return Ok(None);
    }
    let text = fs::read_to_string(&path).map_err(|error| format!("{}: {error}", path.display()))?;
    let manifest: Manifest =
        serde_json::from_str(&text).map_err(|error| format!("{}: {error}", path.display()))?;
    let geometry = manifest
        .geometry
        .as_ref()
        .and_then(|name| fs::read_to_string(video.with_file_name(name)).ok())
        .and_then(|text| serde_json::from_str(&text).ok())
        .unwrap_or_default();
    Ok(Some((manifest, geometry)))
}

/// The tracks that a split recording adds, or nothing for a plain one.
#[tauri::command(async)]
pub fn split_import(
    state: State<'_, AppState>,
    timeline: State<'_, TimelineState>,
    path: &str,
    width: u32,
    height: u32,
) -> Result<Option<SplitImport>, String> {
    let file = media_path(&state, &timeline, path)?;
    let Some((manifest, geometry)) = read_split(&file)? else {
        return Ok(None);
    };
    let folder = file.parent().unwrap_or(Path::new("")).to_path_buf();
    let mut next = 0_u32;
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |since| since.as_millis());
    let mut ids = move || {
        next += 1;
        format!("s{stamp:x}{next}")
    };
    // The side files are beside a file the program may read, so they may be read too.
    Ok(Some(split_tracks(
        &manifest,
        &geometry,
        &folder,
        (width, height),
        &mut ids,
    )))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn manifest() -> Manifest {
        serde_json::from_str(
            r#"{"version":1,"video":"rec.mp4","canvas":[1920,1080],"fps":60,"geometry":"rec.windows.json",
            "layers":[
              {"hwnd":1,"name":"Editor","process":"code.exe","file":"rec.window-1.mp4","width":960,"height":540,"frames":600,"closedEarly":false},
              {"hwnd":2,"name":"Chat","process":"chat.exe","file":"rec.window-2.mp4","width":400,"height":800,"frames":600,"closedEarly":false}
            ],
            "tracks":[
              {"id":"split:app:spotify.exe","name":"Spotify","file":"rec - Spotify.wav","frames":480000,"rate":48000},
              {"id":"split:mic","name":"Microphone","file":"rec - Microphone.wav","frames":480000,"rate":48000}
            ]}"#,
        )
        .unwrap()
    }

    fn geometry() -> Geometry {
        serde_json::from_str(
            r#"{"version":1,"canvas":{"width":1920,"height":1080},"samples":[
              {"t":0.0,"windows":[
                {"hwnd":2,"desktop":[1500,100,1900,900],"rect":[1500,100,400,800],"z":0,"minimized":false},
                {"hwnd":1,"desktop":[0,0,960,540],"rect":[0,0,960,540],"z":1,"minimized":false}]},
              {"t":4.0,"windows":[
                {"hwnd":2,"desktop":[1500,100,1900,900],"rect":[1500,100,400,800],"z":0,"minimized":true},
                {"hwnd":1,"desktop":[960,540,1920,1080],"rect":[960,540,960,540],"z":1,"minimized":false}]}
            ]}"#,
        )
        .unwrap()
    }

    fn import(project: (u32, u32)) -> SplitImport {
        let mut n = 0;
        let mut ids = || {
            n += 1;
            format!("id{n}")
        };
        split_tracks(
            &manifest(),
            &geometry(),
            Path::new("C:/rec"),
            project,
            &mut ids,
        )
    }

    #[test]
    fn import_makes_a_video_track_per_window_and_an_audio_track_per_source() {
        let split = import((1920, 1080));
        assert_eq!(split.video.len(), 2);
        assert_eq!(split.audio.len(), 2);
        assert!(split.mute_mix);
        // The front window (z 0) is the last track, on top.
        assert_eq!(split.video[0].name, "code · Editor");
        assert_eq!(split.video[1].name, "chat · Chat");
        assert_eq!(split.audio[0].name, "Spotify");
        assert!(split.audio.iter().all(|one| one.kind == TrackKind::Audio));
        let clip = &split.video[0].clips[0];
        assert_eq!(
            clip.source,
            Path::new("C:/rec")
                .join("rec.window-1.mp4")
                .display()
                .to_string()
        );
        assert!((clip.out_seconds - 10.0).abs() < 1e-9);
        assert!((split.audio[0].clips[0].out_seconds - 10.0).abs() < 1e-9);
    }

    #[test]
    fn a_window_lands_where_it_was_on_the_canvas() {
        let split = import((1920, 1080));
        let editor = &split.video[0].clips[0];
        // 960 × 540 at the top left of 1920 × 1080: centre at -0.25, -0.25,
        // drawn at half the frame, which is the layer's fit (scale 1 of a
        // 960 × 540 layer fits the whole frame, so half is 0.5).
        assert!((editor.transform.x + 0.25).abs() < 1e-6);
        assert!((editor.transform.y + 0.25).abs() < 1e-6);
        assert!((editor.transform.scale - 0.5).abs() < 1e-6);
        // It moves to the bottom right at 4 s.
        let keys = editor.keys.as_ref().unwrap();
        let x = keys.x.as_ref().unwrap();
        assert_eq!(
            x,
            &vec![KeyPoint::Plain(0.0, -0.25), KeyPoint::Plain(4.0, 0.25)]
        );
        assert!(keys.scale.is_none());
        assert!(editor.opacity.is_empty());
    }

    #[test]
    fn a_minimized_window_fades_out_by_a_step() {
        let split = import((1920, 1080));
        let chat = &split.video[1].clips[0];
        assert_eq!(
            chat.opacity,
            vec![
                KeyPoint::Eased(0.0, 1.0, Ease::Hold),
                KeyPoint::Eased(4.0, 0.0, Ease::Hold)
            ]
        );
        // 400 × 800 at native size in a 1920 × 1080 project: the layer fits
        // at 1080 / 800, so native is 800 / 1080 of that.
        assert!((chat.transform.scale - 800.0 / 1080.0).abs() < 1e-6);
    }

    #[test]
    fn a_smaller_project_scales_the_places() {
        let split = import((1280, 720));
        let editor = &split.video[0].clips[0];
        assert!((editor.transform.x + 0.25).abs() < 1e-6);
        assert!((editor.transform.scale - 0.5).abs() < 1e-6);
    }

    #[test]
    fn a_resized_window_crops_the_letterbox() {
        let window = GeometryWindow {
            hwnd: 1,
            desktop: [0, 0, 480, 540],
            rect: [0.0, 0.0, 480.0, 540.0],
            z: 0,
            minimized: false,
        };
        let placed = place((960, 540), (1920, 1080), (1920, 1080), &window);
        assert!((placed.crop_x - 240.0).abs() < 1e-9);
        assert!(placed.crop_y.abs() < 1e-9);
    }
}

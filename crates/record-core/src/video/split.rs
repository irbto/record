//! The split manifest: `<file>.split.json` beside a recording.
//!
//! Extra audio tracks are written as WAV files beside the MP4 (the mixer's
//! own-track files) rather than as extra MP4 audio streams: the sink writer
//! path of Media Foundation does not mux several AAC streams reliably, and
//! WAV keeps every source lossless for editing. Window layers are MP4s of
//! their own. The manifest names them all, relative to the recording's
//! folder, so the editor can lay them out as tracks.

use std::path::{Path, PathBuf};

use crate::audio::mixer::TrackFile;

use super::{WindowLayerFile, windows_meta::json_string};

/// The manifest path of a recording: `clip.mp4` gives `clip.split.json`.
#[must_use]
pub fn split_manifest_path(video: &Path) -> PathBuf {
    video.with_extension("split.json")
}

/// The file of the `index`th window layer: `clip.mp4` gives `clip.window-1.mp4`.
#[must_use]
pub fn window_layer_path(video: &Path, index: usize) -> PathBuf {
    video.with_extension(format!("window-{}.mp4", index + 1))
}

/// File name only, for paths beside the recording.
fn name_of(path: &Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// Writes the manifest JSON. `geometry` is the window sidecar, if any.
#[must_use]
pub fn split_json(
    video: &Path,
    canvas: (u32, u32),
    fps: u32,
    geometry: Option<&Path>,
    layers: &[WindowLayerFile],
    tracks: &[TrackFile],
    sample_rate: u32,
) -> String {
    let geometry = geometry.map_or_else(|| "null".to_owned(), |path| json_string(&name_of(path)));
    let layers: Vec<String> = layers
        .iter()
        .map(|layer| {
            format!(
                "{{\"hwnd\":{},\"name\":{},\"process\":{},\"file\":{},\"width\":{},\"height\":{},\"frames\":{},\"closedEarly\":{}}}",
                layer.target.hwnd,
                json_string(&layer.target.name),
                json_string(&layer.target.process),
                json_string(&name_of(&layer.path)),
                layer.width,
                layer.height,
                layer.frames,
                layer.closed_early,
            )
        })
        .collect();
    let tracks: Vec<String> = tracks
        .iter()
        .map(|track| {
            format!(
                "{{\"id\":{},\"name\":{},\"file\":{},\"frames\":{},\"rate\":{}}}",
                json_string(&track.source_id),
                json_string(&track.name),
                json_string(&name_of(&track.path)),
                track.frames,
                sample_rate,
            )
        })
        .collect();
    format!(
        "{{\"version\":1,\"video\":{},\"canvas\":[{},{}],\"fps\":{},\"geometry\":{},\"layers\":[{}],\"tracks\":[{}]}}",
        json_string(&name_of(video)),
        canvas.0,
        canvas.1,
        fps,
        geometry,
        layers.join(","),
        tracks.join(","),
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::video::WindowTarget;

    #[test]
    fn paths_sit_beside_the_recording() {
        let video = Path::new("C:/v/rec.mp4");
        assert_eq!(
            split_manifest_path(video),
            PathBuf::from("C:/v/rec.split.json")
        );
        assert_eq!(
            window_layer_path(video, 0),
            PathBuf::from("C:/v/rec.window-1.mp4")
        );
    }

    #[test]
    fn manifest_names_layers_and_tracks_by_file_name() {
        let video = Path::new("C:/v/rec.mp4");
        let layer = WindowLayerFile {
            target: WindowTarget {
                hwnd: 9,
                name: "Editor".to_owned(),
                process: "code.exe".to_owned(),
            },
            path: window_layer_path(video, 0),
            width: 1600,
            height: 900,
            frames: 120,
            closed_early: false,
        };
        let track = TrackFile {
            source_id: "app-1".to_owned(),
            name: "Spotify".to_owned(),
            path: PathBuf::from("C:/v/rec - Spotify.wav"),
            frames: 96_000,
        };
        let json = split_json(
            video,
            (1920, 1080),
            60,
            Some(Path::new("C:/v/rec.windows.json")),
            &[layer],
            &[track],
            48_000,
        );
        assert!(json.contains("\"video\":\"rec.mp4\""));
        assert!(json.contains("\"geometry\":\"rec.windows.json\""));
        assert!(json.contains("\"file\":\"rec.window-1.mp4\",\"width\":1600"));
        assert!(json.contains("\"name\":\"Spotify\",\"file\":\"rec - Spotify.wav\""));
        assert!(json.contains("\"rate\":48000"));
    }
}

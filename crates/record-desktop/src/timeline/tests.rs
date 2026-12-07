//! Tests of the project values, the access rules, the files, and the export settings.

use std::{
    fs,
    path::{Path, PathBuf},
};

use record_core::video::timeline::{
    DEFAULT_PERSPECTIVE, Ease as CoreEase, FrameFit, Key as CoreKey, MaskMode as CoreMaskMode,
    MaskShape as CoreMaskShape, TrackKind as CoreTrackKind, TransitionKind as CoreTransitionKind,
    budget_video_bitrate,
};

use crate::{engines::VIDEO_BITRATE, payload::file_name};

use super::*;

fn clip(source: &str, start: f64) -> TimelineClip {
    TimelineClip {
        id: "c1".to_owned(),
        source: source.to_owned(),
        start,
        in_seconds: 1.0,
        out_seconds: 3.0,
        link: Some("l1".to_owned()),
        enabled: true,
        speed: 1.0,
        crop_left: 0.1,
        crop_right: 0.0,
        crop_top: 0.0,
        crop_bottom: 0.2,
        fade_in: 0.5,
        fade_out: 0.0,
        opacity: vec![
            KeyPoint::Plain(0.0, 1.0),
            KeyPoint::Eased(1.0, 0.5, Ease::Hold),
        ],
        volume: Vec::new(),
        transform: ClipTransform {
            x: 0.25,
            y: -0.25,
            scale: 0.5,
            rotation: 90.0,
            rotate_x: None,
            rotate_y: Some(30.0),
            perspective: None,
        },
        transition_in: Some(Transition {
            kind: TransitionKind::DipToBlack,
            seconds: 0.5,
        }),
        keys: Some(ClipKeys {
            scale: Some(vec![KeyPoint::Plain(0.0, 1.0), KeyPoint::Plain(2.0, 0.5)]),
            crop_left: Some(vec![KeyPoint::Plain(1.0, 40.0)]),
            perspective: Some(vec![
                KeyPoint::Eased(0.0, 2.0, Ease::EaseInOut),
                KeyPoint::Plain(1.0, 4.0),
            ]),
            ..ClipKeys::default()
        }),
        masks: Some(vec![ClipMask {
            id: "m1".to_owned(),
            name: "Face".to_owned(),
            shape: MaskShape::Ellipse,
            points: vec![[0.25, 0.25], [0.75, 0.75]],
            keys: Some(vec![
                MaskKey {
                    t: 0.0,
                    points: vec![[0.25, 0.25], [0.75, 0.75]],
                    ease: Some(Ease::EaseOut),
                },
                MaskKey {
                    t: 1.0,
                    points: vec![[0.0, 0.0], [0.5, 0.5]],
                    ease: None,
                },
            ]),
            feather: 6.0,
            invert: true,
            opacity: 0.8,
            mode: MaskMode::Subtract,
            enabled: true,
        }]),
    }
}

fn project() -> VideoProject {
    VideoProject {
        version: 1,
        name: "Trip".to_owned(),
        folders: vec![r"D:\Footage".to_owned()],
        hidden_folders: vec![r"D:\Footage\Old".to_owned()],
        width: 1_920,
        height: 1_080,
        fps: 30.0,
        tracks: vec![
            TimelineTrack {
                id: "v1".to_owned(),
                kind: TrackKind::Video,
                name: "V1".to_owned(),
                muted: false,
                locked: false,
                hidden: false,
                solo: false,
                clips: vec![
                    clip(r"D:\Footage\a.mp4", 0.0),
                    clip(r"D:\Footage\b.mp4", 60.0),
                ],
            },
            TimelineTrack {
                id: "a1".to_owned(),
                kind: TrackKind::Audio,
                name: "A1".to_owned(),
                muted: true,
                locked: true,
                hidden: false,
                solo: false,
                clips: Vec::new(),
            },
        ],
        markers: vec![Marker {
            frame: 12.0,
            name: "Here".to_owned(),
            color: "#ff0".to_owned(),
        }],
    }
}

#[test]
fn a_project_round_trips_through_json() {
    let project = project();
    let text = serde_json::to_string_pretty(&project).unwrap();
    assert!(text.contains("\"inSeconds\": 1.0"));
    assert!(text.contains("\"transitionIn\""));
    assert!(text.contains("\"dipToBlack\""));
    assert!(text.contains("\"kind\": \"video\""));
    assert_eq!(
        serde_json::from_str::<VideoProject>(&text).unwrap(),
        project
    );
    // Optional fields may be missing, as the interface leaves them out.
    let mut bare = project.clone();
    bare.tracks[0].clips[0].link = None;
    bare.tracks[0].clips[0].transition_in = None;
    let text = serde_json::to_string(&bare).unwrap();
    assert!(!text.contains("transitionIn\":null"));
    assert_eq!(serde_json::from_str::<VideoProject>(&text).unwrap(), bare);
    validate_project(&project).unwrap();
}

#[test]
fn a_project_file_reads_back_and_bad_files_explain_themselves() {
    let directory = tempfile::tempdir().unwrap();
    let path = directory.path().join("trip.recproj");
    fs::write(&path, serde_json::to_string_pretty(&project()).unwrap()).unwrap();
    assert_eq!(read_project(&path).unwrap(), project());
    fs::write(&path, "{ \"version\": 1 }").unwrap();
    assert!(read_project(&path).unwrap_err().contains("not a project"));
    let mut odd = project();
    odd.width = 1_921;
    fs::write(&path, serde_json::to_string(&odd).unwrap()).unwrap();
    assert!(read_project(&path).unwrap_err().contains("width"));
}

#[test]
fn validation_refuses_bad_values() {
    type Change = Box<dyn Fn(&mut VideoProject)>;
    let cases: Vec<(Change, &str)> = vec![
        (Box::new(|p| p.version = 2), "version"),
        (Box::new(|p| p.fps = f64::NAN), "frame rate"),
        (Box::new(|p| p.fps = 0.0), "frame rate"),
        (
            Box::new(|p| p.tracks[0].clips[0].out_seconds = 0.5),
            "out point",
        ),
        (Box::new(|p| p.tracks[0].clips[0].speed = 0.0), "speed"),
        (Box::new(|p| p.tracks[0].clips[0].crop_right = -1.0), "crop"),
        (
            Box::new(|p| p.tracks[0].clips[0].volume = vec![KeyPoint::Plain(0.0, 2.0)]),
            "volume",
        ),
        (
            Box::new(|p| p.tracks[0].clips[0].transform.scale = 0.0),
            "scale",
        ),
        (
            Box::new(|p| p.tracks[0].clips[0].source = " ".to_owned()),
            "source",
        ),
        (Box::new(|p| p.markers[0].frame = -1.0), "marker"),
    ];
    for (change, word) in cases {
        let mut project = project();
        change(&mut project);
        let error = validate_project(&project).unwrap_err();
        assert!(error.contains(word), "{error}");
    }
}

#[test]
fn keys_read_with_and_without_an_ease() {
    let keys: Vec<KeyPoint> =
        serde_json::from_str(r#"[[0, 1], [1.5, 0.5, "easeIn"], [2, 0, "hold"]]"#).unwrap();
    assert_eq!(
        keys,
        [
            KeyPoint::Plain(0.0, 1.0),
            KeyPoint::Eased(1.5, 0.5, Ease::EaseIn),
            KeyPoint::Eased(2.0, 0.0, Ease::Hold),
        ]
    );
    assert_eq!(keys[0].ease(), Ease::Linear);
    assert_eq!(
        serde_json::to_string(&keys[1]).unwrap(),
        r#"[1.5,0.5,"easeIn"]"#
    );
    assert_eq!(serde_json::to_string(&keys[0]).unwrap(), "[0.0,1.0]");
    assert!(serde_json::from_str::<KeyPoint>(r#"[1, 2, "bounce"]"#).is_err());
    let transform: ClipTransform =
        serde_json::from_str(r#"{"x":0,"y":0,"scale":1,"rotation":0,"rotateX":10}"#).unwrap();
    assert_eq!((transform.rotate_x, transform.rotate_y), (Some(10.0), None));
}

#[test]
fn a_mask_with_a_short_key_is_refused() {
    let mut project = project();
    if let Some(masks) = &mut project.tracks[0].clips[0].masks
        && let Some(keys) = &mut masks[0].keys
    {
        keys[1].points.pop();
    }
    assert!(
        validate_project(&project)
            .unwrap_err()
            .contains("number of points")
    );
    let mut project = self::project();
    project.tracks[0].clips[0].transform.perspective = Some(0.0);
    assert!(
        validate_project(&project)
            .unwrap_err()
            .contains("perspective")
    );
}

#[test]
fn the_engine_timeline_keeps_every_value() {
    let timeline = engine_timeline(&project());
    assert_eq!(
        (timeline.width, timeline.height, timeline.fps),
        (1_920, 1_080, 30)
    );
    let first = &timeline.tracks[0].clips[0];
    assert_eq!(first.source, PathBuf::from(r"D:\Footage\a.mp4"));
    assert_eq!(first.crop.left, 0.1);
    assert_eq!(first.crop.bottom, 0.2);
    assert_eq!(
        first.opacity,
        [
            CoreKey::linear(0.0, 1.0),
            CoreKey {
                at: 1.0,
                value: 0.5,
                ease: CoreEase::Hold,
            },
        ]
    );
    assert_eq!(first.transform.rotation, 90.0);
    assert_eq!(first.transform.rotate_y, 30.0);
    assert_eq!(first.transform.rotate_x, 0.0);
    assert_eq!(first.transform.perspective, DEFAULT_PERSPECTIVE);
    assert_eq!(first.keys.perspective[0].ease, CoreEase::EaseInOut);
    assert_eq!(first.keys.perspective[1].ease, CoreEase::Linear);
    let mask = &first.masks[0];
    assert_eq!(mask.shape, CoreMaskShape::Ellipse);
    assert_eq!(mask.mode, CoreMaskMode::Subtract);
    assert!(mask.invert);
    assert_eq!(mask.points, [(0.25, 0.25), (0.75, 0.75)]);
    assert_eq!(mask.keys[0].ease, CoreEase::EaseOut);
    assert_eq!(mask.keys[1].points, [(0.0, 0.0), (0.5, 0.5)]);
    assert_eq!(
        first.transition_in.unwrap().kind,
        CoreTransitionKind::DipToBlack
    );
    assert_eq!(timeline.tracks[1].kind, CoreTrackKind::Audio);
    assert!(timeline.tracks[1].muted);
    assert_eq!(timeline.tracks[0].clips[1].start, 60.0);
    assert_eq!(timeline.frames(), 120);
}

#[test]
fn access_allows_picked_folders_one_level_deep_and_picked_files() {
    let access = Access::parse("folder\tC:\\Media\nfile\tD:\\One\\clip.mp4\nnoise\n");
    assert_eq!(access.folders, [PathBuf::from(r"C:\Media")]);
    assert_eq!(Access::parse(&access.text()), access);
    assert!(access.allows(Path::new(r"C:\Media\a.mp4")));
    assert!(access.allows(Path::new(r"c:\media\Day 1\a.mp4")));
    assert!(!access.allows(Path::new(r"C:\Media\Day 1\deeper\a.mp4")));
    assert!(!access.allows(Path::new(r"C:\Other\a.mp4")));
    assert!(access.allows(Path::new(r"D:\One\clip.mp4")));
    assert!(!access.allows(Path::new(r"D:\One\other.mp4")));
    assert!(access.has_folder(Path::new(r"c:\MEDIA")));
    let mut list = vec![PathBuf::from("a"), PathBuf::from("b")];
    Access::add(&mut list, &[PathBuf::from("a")]);
    assert_eq!(list, [PathBuf::from("b"), PathBuf::from("a")]);
}

#[test]
fn verbatim_prefixes_come_off_drive_paths_only() {
    assert_eq!(
        plain(Path::new(r"\\?\C:\Media")),
        PathBuf::from(r"C:\Media")
    );
    assert_eq!(
        plain(Path::new(r"\\?\UNC\server\share")),
        PathBuf::from(r"\\?\UNC\server\share")
    );
}

#[test]
fn names_become_free_file_names() {
    assert_eq!(file_stem_of("  a/b:c?  ", "x"), "a_b_c_");
    assert_eq!(file_stem_of(" .. ", "x"), "x");
    let directory = tempfile::tempdir().unwrap();
    assert_eq!(
        free_path(directory.path(), "Trip", "mp4"),
        directory.path().join("Trip.mp4")
    );
    fs::write(directory.path().join("Trip.mp4"), b"").unwrap();
    assert_eq!(
        free_path(directory.path(), "Trip", "mp4"),
        directory.path().join("Trip (2).mp4")
    );
}

#[test]
fn scanning_finds_media_one_level_deep_within_the_limit() {
    let directory = tempfile::tempdir().unwrap();
    let inner = directory.path().join("day");
    let deeper = inner.join("deeper");
    fs::create_dir_all(&deeper).unwrap();
    for file in [
        directory.path().join("a.mp4"),
        directory.path().join("notes.txt"),
        inner.join("b.WAV"),
        inner.join("c.png"),
        deeper.join("d.mp4"),
    ] {
        fs::write(file, b"").unwrap();
    }
    let mut found: Vec<String> = scan_media(directory.path(), 10)
        .iter()
        .map(|path| file_name(path))
        .collect();
    found.sort();
    assert_eq!(found, ["a.mp4", "b.WAV", "c.png"]);
    assert_eq!(scan_media(directory.path(), 2).len(), 2);
}

#[test]
fn video_tracks_draw_by_their_number_and_sound_comes_after() {
    let mut project = project();
    let mut upper = project.tracks[0].clone();
    upper.name = "V2".to_owned();
    upper.clips.truncate(1);
    // The interface may list the top track first.
    project.tracks.insert(0, upper);
    let order: Vec<&str> = bottom_first(&project.tracks)
        .iter()
        .map(|track| track.name.as_str())
        .collect();
    assert_eq!(order, ["V1", "V2", "A1"]);
    let timeline = engine_timeline(&project);
    assert_eq!(timeline.tracks[0].clips.len(), 2);
    assert_eq!(timeline.tracks[1].clips.len(), 1);
}

#[test]
fn the_bit_rate_follows_the_picture_size() {
    assert_eq!(export_bitrate(1_920, 1_080), VIDEO_BITRATE);
    assert_eq!(export_bitrate(64, 48), 4_000_000);
    assert_eq!(export_bitrate(7_680, 4_320), 80_000_000);
}

fn options() -> ExportOptions {
    ExportOptions {
        width: 1_081,
        height: 1_920,
        fps: 29.97,
        video_bitrate: 12e6,
        audio_bitrate: 100_000.0,
        fit: ExportFit::Fill,
        range: None,
        max_bytes: None,
    }
}

#[test]
fn export_options_become_engine_settings() {
    let timeline = engine_timeline(&project());
    // Without options: the project at its own size and rate.
    let plain = export_settings(&timeline, None).unwrap();
    assert_eq!((plain.width, plain.height, plain.fps), (1_920, 1_080, 30));
    assert_eq!(plain.video_bitrate, VIDEO_BITRATE);
    assert_eq!(plain.fit, FrameFit::Fit);
    // The options: even sizes, a whole rate, a sound rate the encoder
    // takes, and the range in frames.
    let mut options = options();
    options.range = Some(ExportRange {
        start_frame: 10.0,
        end_frame: 70.4,
    });
    let settings = export_settings(&timeline, Some(&options)).unwrap();
    assert_eq!(
        (settings.width, settings.height, settings.fps),
        (1_080, 1_920, 30)
    );
    assert_eq!(settings.audio_bitrate, 96_000);
    assert_eq!(settings.video_bitrate, 12_000_000);
    assert_eq!(settings.fit, FrameFit::Fill);
    assert_eq!(settings.range, Some((10, 70)));
    options.range = Some(ExportRange {
        start_frame: 20.0,
        end_frame: 20.0,
    });
    assert!(export_settings(&timeline, Some(&options)).is_err());
    // The JSON of the interface reads.
    let json = r#"{"width":1280,"height":720,"fps":30,"videoBitrate":6000000,"audioBitrate":128000,"fit":"fit","range":{"startFrame":0,"endFrame":30},"maxBytes":9500000}"#;
    let read: ExportOptions = serde_json::from_str(json).unwrap();
    assert_eq!(read.fit, ExportFit::Fit);
    assert_eq!(read.max_bytes, Some(9_500_000.0));
}

#[test]
fn a_size_limit_caps_the_bit_rate_and_a_retry_lowers_it() {
    let timeline = engine_timeline(&project());
    // The project runs 120 frames at 30 fps: 4 s.
    assert_eq!(timeline.frames(), 120);
    let mut options = options();
    options.max_bytes = Some(9_500_000.0);
    let settings = export_settings(&timeline, Some(&options)).unwrap();
    // 4 s easily fits 12 Mbps under 9.5 MB: the asked rate stays.
    assert_eq!(settings.video_bitrate, 12_000_000);
    options.max_bytes = Some(1_000_000.0);
    let capped = export_settings(&timeline, Some(&options)).unwrap();
    assert_eq!(
        capped.video_bitrate,
        budget_video_bitrate(1_000_000, 4.0, 96_000).unwrap()
    );
    options.max_bytes = Some(70_000.0);
    let error = export_settings(&timeline, Some(&options)).unwrap_err();
    assert!(error.starts_with("Too long for 0.1 MB"), "{error}");
    // A file 20% over comes back at about 79% of the rate.
    let retry = smaller_settings(&capped, 1_200_000, 1_000_000);
    let total = f64::from(capped.video_bitrate + capped.audio_bitrate);
    let expected = total * (1.0 / 1.2) * 0.95 - 96_000.0;
    assert!((f64::from(retry.video_bitrate) - expected).abs() < 2.0);
    assert_eq!(retry.audio_bitrate, capped.audio_bitrate);
}

#[test]
fn a_clip_between_frames_loads_checks_and_reaches_the_engine() {
    let mut project = project();
    project.tracks[0].clips[0].start = 10.5;
    assert_eq!(validate_project(&project), Ok(()));
    let json = serde_json::to_string(&project).unwrap();
    let back: VideoProject = serde_json::from_str(&json).unwrap();
    assert_eq!(back.tracks[0].clips[0].start, 10.5);
    let timeline = engine_timeline(&project);
    assert_eq!(timeline.tracks[0].clips[0].start, 10.5);
    // An older file with a whole number still loads.
    let old = json.replacen("\"start\":10.5", "\"start\":12", 1);
    let old: VideoProject = serde_json::from_str(&old).unwrap();
    assert_eq!(old.tracks[0].clips[0].start, 12.0);
    project.tracks[0].clips[0].start = f64::NAN;
    assert!(validate_project(&project).is_err());
}

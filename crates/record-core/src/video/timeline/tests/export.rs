//! Tests of the export and its frame map.

use super::*;

/// Writes a test video of one luma level with a steady tone.
fn write_source(path: &Path, size: (u32, u32), fps: u32, frames: u64, luma: u8) {
    let (width, height) = size;
    let _com = ComGuard::new().unwrap();
    let _media_foundation = MediaFoundationGuard::new().unwrap();
    let mut writer = unsafe {
        Mp4Writer::open(
            path, width, height, fps, 4_000_000, 48_000, 192_000, true, None, 0.0,
        )
    }
    .unwrap();
    let mut frame = Nv12Frame::black(width, height);
    let luma_size = (width * height) as usize;
    for index in 0..frames {
        frame.data[..luma_size].fill(luma);
        if width >= 256 {
            // A moving bar, so the encoder has real work.
            let column = (index as usize * 16) % width as usize;
            for row in frame.data[..luma_size].chunks_exact_mut(width as usize) {
                row[column..(column + 16).min(width as usize)].fill(255);
            }
        }
        let timestamp = Duration::from_secs_f64(index as f64 / f64::from(fps));
        unsafe { writer.write_video_frame(&frame, timestamp).unwrap() };
        // Sound with each frame: the sink writer stalls when one stream
        // runs far ahead of the other.
        let first = index * 48_000 / u64::from(fps);
        let last = (index + 1) * 48_000 / u64::from(fps);
        let tone: Vec<i16> = (first..last)
            .flat_map(|index| {
                let phase = index as f64 * 440.0 * std::f64::consts::TAU / 48_000.0;
                let value = (phase.sin() * 8_000.0) as i16;
                [value, value]
            })
            .collect();
        unsafe { writer.write_audio(&tone).unwrap() };
    }
    unsafe { writer.close().unwrap() };
}

fn luma_at(path: &Path, seconds: f64) -> f64 {
    let _com = ComGuard::new().unwrap();
    let _media_foundation = MediaFoundationGuard::new().unwrap();
    let mut stream = unsafe { VideoStream::open(path).unwrap() };
    let picture = unsafe { stream.picture_at(seconds).unwrap() };
    let Pixels::Nv12(data) = &picture.pixels else {
        panic!("a video decodes to NV12");
    };
    let luma = &data[..(picture.width * picture.height) as usize];
    luma.iter().map(|value| f64::from(*value)).sum::<f64>() / luma.len() as f64
}

fn settings(timeline: &Timeline) -> ExportSettings {
    ExportSettings::of(timeline, 2_000_000, 192_000)
}

#[test]
fn a_two_clip_timeline_renders_to_an_mp4() {
    if check_video_support().is_err() {
        return;
    }
    let directory = tempfile::tempdir().unwrap();
    let bright = directory.path().join("bright.mp4");
    let dark = directory.path().join("dark.mp4");
    write_source(&bright, (64, 48), 10, 20, 200);
    write_source(&dark, (64, 48), 10, 20, 40);
    let first = TimelineClip::new(&bright, 0, 0.0, 1.5);
    let mut second = TimelineClip::new(&dark, 10, 0.0, 1.5);
    second.transition_in = Some(Transition {
        kind: TransitionKind::Crossfade,
        seconds: 0.5,
    });
    let timeline = Timeline {
        width: 64,
        height: 48,
        fps: 10,
        tracks: vec![
            track(TrackKind::Video, vec![first.clone(), second.clone()]),
            track(TrackKind::Audio, vec![first, second]),
        ],
    };
    assert_eq!(timeline.frames(), 25);
    let output = directory.path().join("timeline.mp4");
    let mut stages = Vec::new();
    let summary = export_timeline(
        &timeline,
        &output,
        &settings(&timeline),
        &AtomicBool::new(false),
        |stage| stages.push(stage),
    )
    .unwrap();
    assert_eq!(summary.frames, 25);
    assert_eq!(summary.output, output);
    assert_eq!(stages.first(), Some(&ExportProgress::Preparing));
    assert_eq!(stages.last(), Some(&ExportProgress::Finishing));
    assert!(stages.contains(&ExportProgress::Rendering {
        done: 25,
        total: 25
    }));
    let probe = probe_media(&output).unwrap();
    assert!((probe.seconds - 2.5).abs() < 0.2, "{} s", probe.seconds);
    assert!(probe.has_audio);
    assert_eq!((probe.width, probe.height), (64, 48));
    let start = luma_at(&output, 0.3);
    let middle = luma_at(&output, 1.21);
    let end = luma_at(&output, 2.2);
    assert!((start - 200.0).abs() < 12.0, "{start}");
    assert!((end - 40.0).abs() < 12.0, "{end}");
    assert!((middle - 120.0).abs() < 25.0, "{middle}");
    // Only the two sources and the result stay in the folder.
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 3);
    // The sound alone, from a time, as for playback.
    let sound = render_timeline_audio(&timeline, 2.0, 5.0, &AtomicBool::new(false)).unwrap();
    assert_eq!(sound.len(), 24_000 * 2);
    let loudest = sound
        .iter()
        .map(|value| value.unsigned_abs())
        .max()
        .unwrap();
    assert!((6_000..10_000).contains(&loudest), "{loudest}");
    let wav = directory.path().join("mix.wav");
    write_wav(&wav, &sound, 48_000).unwrap();
    assert_eq!(fs::metadata(&wav).unwrap().len(), 44 + 96_000);
}

#[test]
fn a_missing_source_is_named_and_cancel_stops() {
    let timeline = Timeline {
        width: 64,
        height: 48,
        fps: 10,
        tracks: vec![track(
            TrackKind::Video,
            vec![TimelineClip::new("Z:/nowhere/gone.mp4", 0, 0.0, 1.0)],
        )],
    };
    let directory = tempfile::tempdir().unwrap();
    let output = directory.path().join("out.mp4");
    let error = export_timeline(
        &timeline,
        &output,
        &settings(&timeline),
        &AtomicBool::new(false),
        |_| {},
    )
    .unwrap_err();
    assert!(format!("{error:#}").contains("gone.mp4"), "{error:#}");
    if check_video_support().is_err() {
        return;
    }
    let source = directory.path().join("source.mp4");
    write_source(&source, (64, 48), 10, 10, 100);
    let timeline = Timeline {
        tracks: vec![track(
            TrackKind::Video,
            vec![TimelineClip::new(&source, 0, 0.0, 1.0)],
        )],
        ..timeline
    };
    let error = export_timeline(
        &timeline,
        &output,
        &settings(&timeline),
        &AtomicBool::new(true),
        |_| {},
    )
    .unwrap_err();
    assert!(format!("{error:#}").contains("cancelled"));
    assert!(!output.exists());
    assert_eq!(fs::read_dir(directory.path()).unwrap().count(), 1);
}

/// Measures the render speed of a 1080p30 timeline. Run it with
/// `cargo test --release -p record-core render_speed -- --ignored --nocapture`.
#[test]
#[ignore = "measures speed; slow in a debug build"]
fn render_speed_of_a_1080p30_timeline() {
    if check_video_support().is_err() {
        return;
    }
    let directory = tempfile::tempdir().unwrap();
    let first = directory.path().join("first.mp4");
    let second = directory.path().join("second.mp4");
    write_source(&first, (1_920, 1_080), 30, 300, 120);
    write_source(&second, (1_920, 1_080), 30, 300, 60);
    let run = |name: &str, tracks: Vec<TimelineTrack>| {
        let timeline = Timeline {
            width: 1_920,
            height: 1_080,
            fps: 30,
            tracks,
        };
        let frames = timeline.frames();
        let started = Instant::now();
        export_timeline(
            &timeline,
            &directory.path().join(format!("{name}.mp4")),
            &ExportSettings::of(&timeline, 20_000_000, 192_000),
            &AtomicBool::new(false),
            |_| {},
        )
        .unwrap();
        let seconds = started.elapsed().as_secs_f64();
        println!(
            "{name}: {frames} frames in {seconds:.2} s = {:.1} fps ({:.2}x real time)",
            frames as f64 / seconds,
            frames as f64 / 30.0 / seconds
        );
    };
    let plain = || {
        let clips = vec![
            TimelineClip::new(&first, 0, 0.0, 10.0),
            TimelineClip::new(&second, 300, 0.0, 10.0),
        ];
        vec![
            track(TrackKind::Video, clips.clone()),
            track(TrackKind::Audio, clips),
        ]
    };
    run("cuts", plain());
    let mut composed = plain();
    composed[0].clips[1].start = 270.0;
    composed[0].clips[1].transition_in = Some(Transition {
        kind: TransitionKind::Crossfade,
        seconds: 1.0,
    });
    let mut corner = TimelineClip::new(&second, 0, 0.0, 9.5);
    corner.transform = ClipTransform {
        x: 0.3,
        y: 0.3,
        scale: 0.3,
        rotation: 0.0,
        ..ClipTransform::default()
    };
    corner.opacity = linear_keys(&[(0.0, 0.8)]);
    composed.insert(1, track(TrackKind::Video, vec![corner]));
    run("crossfade and picture in picture", composed);
    let mut turned = TimelineClip::new(&second, 0, 0.0, 9.5);
    turned.transform = ClipTransform {
        x: 0.2,
        y: 0.1,
        scale: 0.5,
        rotate_x: 10.0,
        rotate_y: 25.0,
        ..ClipTransform::default()
    };
    let mut ellipse = ClipMask::new(MaskShape::Ellipse, vec![(0.1, 0.1), (0.9, 0.9)]);
    ellipse.feather = 20.0;
    turned.masks = vec![ellipse.clone()];
    let mut with_3d = plain();
    with_3d.insert(1, track(TrackKind::Video, vec![turned.clone()]));
    run("3D picture in picture with a feathered ellipse", with_3d);
    // A mask that moves every frame is rastered every frame.
    ellipse.keys = vec![
        MaskKey {
            seconds: 0.0,
            points: vec![(0.1, 0.1), (0.9, 0.9)],
            ease: Ease::Linear,
        },
        MaskKey {
            seconds: 9.5,
            points: vec![(0.0, 0.2), (0.6, 1.0)],
            ease: Ease::Linear,
        },
    ];
    turned.masks = vec![ellipse];
    let mut moving = plain();
    moving.insert(1, track(TrackKind::Video, vec![turned]));
    run("the same with a moving mask", moving);
}

#[test]
fn export_frames_map_to_the_timeline_by_time() {
    let map = |start, end, timeline_fps, fps| FrameMap {
        start,
        end,
        timeline_fps,
        fps,
    };
    // The same rate maps one to one.
    let same = map(0, 90, 30, 30);
    assert_eq!(same.frames(), 90);
    assert_eq!(same.timeline_frame(0), 0);
    assert_eq!(same.timeline_frame(89), 89);
    assert_eq!(same.audio_first(1), 1_600);
    // 60 into 30: every other frame; three seconds stay three seconds.
    let half = map(0, 180, 60, 30);
    assert_eq!(half.frames(), 90);
    assert_eq!(half.timeline_frame(0), 1);
    assert_eq!(half.timeline_frame(10), 21);
    assert!(close(half.seconds(30), 1.0));
    // 30 into 60: each frame shows twice.
    let double = map(0, 30, 30, 60);
    assert_eq!(double.frames(), 60);
    assert_eq!(
        (0..4).map(|k| double.timeline_frame(k)).collect::<Vec<_>>(),
        [0, 0, 1, 1]
    );
    assert_eq!(double.timeline_frame(59), 29);
    // 30 into 25 with a range: the range starts at 2 s.
    let ranged = map(60, 150, 30, 25);
    assert_eq!(ranged.frames(), 75);
    assert!(close(ranged.seconds(0), 2.0));
    assert!(close(ranged.seconds(25), 3.0));
    assert_eq!(ranged.timeline_frame(0), 60);
    assert_eq!(ranged.timeline_frame(74), 149);
    assert_eq!(ranged.audio_first(0), 96_000);
    assert_eq!(ranged.audio_first(25), 144_000);
    // The sound blocks follow each other with no gap.
    let total: u64 = (0..ranged.frames())
        .map(|k| ranged.audio_first(k + 1) - ranged.audio_first(k))
        .sum();
    assert_eq!(total, 3 * 48_000);
    // The range is cut to the timeline.
    let timeline = Timeline {
        width: 64,
        height: 48,
        fps: 30,
        tracks: vec![track(
            TrackKind::Video,
            vec![TimelineClip::new("a.mp4", 0, 0.0, 2.0)],
        )],
    };
    let mut settings = ExportSettings::of(&timeline, 1_000_000, 96_000);
    settings.range = Some((30, 500));
    let cut = FrameMap::new(&timeline, &settings);
    assert_eq!((cut.start, cut.end), (30, 60));
    settings.range = Some((70, 80));
    assert!(check_export(&timeline, &settings).is_err());
}

#[test]
fn fill_covers_the_frame_and_fit_keeps_bars() {
    // 16:9 into 9:16: the fitted picture is 1080 wide; covering takes
    // the full 1920 height, (16/9) squared times larger.
    assert!(close(
        fill_scale((1_920, 1_080), (1_080, 1_920)),
        (16.0f64 / 9.0).powi(2)
    ));
    assert!(close(fill_scale((1_920, 1_080), (1_280, 720)), 1.0));
    assert!(close(
        fill_scale((1_920, 1_080), (1_080, 1_080)),
        16.0 / 9.0
    ));
    assert!(close(fill_scale((0, 0), (1_080, 1_080)), 1.0));
    // A wide picture (left red, right blue) in a tall frame.
    let mut data = Vec::new();
    for _ in 0..2 {
        for pixel in [
            [0, 0, 255, 255],
            [0, 0, 255, 255],
            [255, 0, 0, 255],
            [255, 0, 0, 255],
        ] {
            data.extend_from_slice(&pixel);
        }
    }
    let picture = Picture {
        width: 4,
        height: 2,
        pixels: Pixels::Bgra(data),
    };
    let black = [0, 0, 0, 255];
    // Fit: bars above and below.
    let mut canvas = Canvas::new(4, 8);
    canvas.draw(&layer(&picture, 1.0));
    assert_eq!(canvas.pixel(1, 0), black);
    assert_eq!(canvas.pixel(1, 7), black);
    assert_eq!(canvas.pixel(0, 4), [0, 0, 255, 255]);
    // Fill: the middle covers the whole frame, mostly red on the left
    // and blue on the right (blended where they meet); the sides are cut.
    let mut filled = layer(&picture, 1.0);
    filled.transform.scale = fill_scale((4, 2), (4, 8));
    let mut canvas = Canvas::new(4, 8);
    canvas.draw(&filled);
    for y in 0..8 {
        let [blue, _, red, _] = canvas.pixel(0, y);
        assert!(red > 200 && blue < 60, "row {y}: left {red} {blue}");
        let [blue, _, red, _] = canvas.pixel(3, y);
        assert!(blue > 200 && red < 60, "row {y}: right {red} {blue}");
    }
    // A clip at its own place keeps it; one at the default place fills.
    let plain = plan_track(
        0,
        &track(
            TrackKind::Video,
            vec![TimelineClip::new("a.mp4", 0, 0.0, 1.0)],
        ),
        30,
    );
    assert!(plain[0].default_place());
    let mut moved = TimelineClip::new("a.mp4", 0, 0.0, 1.0);
    moved.transform.scale = 0.5;
    let moved = plan_track(0, &track(TrackKind::Video, vec![moved]), 30);
    assert!(!moved[0].default_place());
}

#[test]
fn a_size_budget_sets_the_video_bit_rate() {
    // 60 s under 9.5 MB with 96 kbps sound.
    let rate = budget_video_bitrate(9_500_000, 60.0, 96_000).unwrap();
    let expected = (9_500_000.0 - 65_536.0 - 1_024.0 * 60.0) * 8.0 * 0.92 / 60.0 - 96_000.0;
    assert_eq!(rate, expected as u32);
    assert!((1_030_000..1_060_000).contains(&rate), "{rate}");
    // What it promises fits under the limit with room to spare.
    let bytes = (f64::from(rate) + 96_000.0) * 60.0 / 8.0 + 65_536.0 + 1_024.0 * 60.0;
    assert!(bytes < 9_500_000.0 * 0.95, "{bytes}");
    // Twice as long, about half the rate.
    let longer = budget_video_bitrate(9_500_000, 120.0, 96_000).unwrap();
    assert!(
        longer < rate / 2 + 10_000 && longer > rate / 2 - 60_000,
        "{longer}"
    );
    // Too long, or no time: nothing is left.
    assert_eq!(budget_video_bitrate(9_500_000, 1_000.0, 96_000), None);
    assert_eq!(budget_video_bitrate(9_500_000, 0.0, 96_000), None);
    assert_eq!(budget_video_bitrate(10_000, 1.0, 96_000), None);
    // The encoder takes four sound rates.
    assert_eq!(nearest_aac_bitrate(64_000), 96_000);
    assert_eq!(nearest_aac_bitrate(100_000), 96_000);
    assert_eq!(nearest_aac_bitrate(150_000), 160_000);
    assert_eq!(nearest_aac_bitrate(320_000), 192_000);
}

#[test]
fn a_range_exports_at_another_size_and_rate() {
    if check_video_support().is_err() {
        return;
    }
    let directory = tempfile::tempdir().unwrap();
    let bright = directory.path().join("bright.mp4");
    let dark = directory.path().join("dark.mp4");
    write_source(&bright, (64, 48), 10, 20, 200);
    write_source(&dark, (64, 48), 10, 20, 40);
    let timeline = Timeline {
        width: 64,
        height: 48,
        fps: 10,
        tracks: vec![
            track(
                TrackKind::Video,
                vec![
                    TimelineClip::new(&bright, 0, 0.0, 2.0),
                    TimelineClip::new(&dark, 20, 0.0, 2.0),
                ],
            ),
            track(
                TrackKind::Audio,
                vec![TimelineClip::new(&bright, 0, 0.0, 2.0)],
            ),
        ],
    };
    // From 1.5 s to 3 s, at 20 fps, tall, filled.
    let settings = ExportSettings {
        width: 48,
        height: 64,
        fps: 20,
        fit: FrameFit::Fill,
        range: Some((15, 30)),
        ..ExportSettings::of(&timeline, 1_000_000, 100_000)
    };
    let output = directory.path().join("range.mp4");
    let mut stages = Vec::new();
    let summary = export_timeline(
        &timeline,
        &output,
        &settings,
        &AtomicBool::new(false),
        |stage| stages.push(stage),
    )
    .unwrap();
    assert_eq!(summary.frames, 30);
    assert!(stages.contains(&ExportProgress::Rendering {
        done: 30,
        total: 30
    }));
    let probe = probe_media(&output).unwrap();
    assert_eq!((probe.width, probe.height), (48, 64));
    assert!((probe.seconds - 1.5).abs() < 0.2, "{} s", probe.seconds);
    assert!(probe.has_audio);
    // The first half second is the bright clip; the rest the dark one.
    // Filled, no bar darkens the top rows.
    let start = luma_at(&output, 0.2);
    let end = luma_at(&output, 1.2);
    assert!((start - 200.0).abs() < 14.0, "{start}");
    assert!((end - 40.0).abs() < 14.0, "{end}");
}

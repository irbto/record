//! Tests of times, levels, keys, and gains.

use super::*;

#[test]
fn frames_map_to_source_times_through_start_in_and_speed() {
    let mut clip = TimelineClip::new("a.mp4", 10, 2.0, 4.0);
    clip.speed = 2.0;
    assert_eq!(clip.frames(30), 30.0);
    assert_eq!(clip.end(30), 40.0);
    assert_eq!(clip.source_seconds(9, 30), None);
    assert_eq!(clip.source_seconds(10, 30), Some(2.0));
    assert!(close(clip.source_seconds(25, 30).unwrap(), 3.0));
    assert!(clip.source_seconds(39, 30).unwrap() < 4.0);
    assert_eq!(clip.source_seconds(40, 30), None);
    clip.speed = 0.5;
    assert_eq!(clip.frames(30), 120.0);
    assert!(close(clip.source_seconds(70, 30).unwrap(), 3.0));
    clip.speed = 0.0;
    assert_eq!(clip.frames(30), 0.0);
    let timeline = Timeline {
        width: 64,
        height: 48,
        fps: 30,
        tracks: vec![track(
            TrackKind::Video,
            vec![
                TimelineClip::new("a.mp4", 0, 0.0, 1.0),
                TimelineClip::new("b.mp4", 45, 1.0, 2.5),
            ],
        )],
    };
    assert_eq!(timeline.frames(), 90);
}

#[test]
fn transition_levels_cross_and_dip() {
    assert_eq!(
        transition_levels(TransitionKind::Crossfade, 0.25),
        (0.75, 0.25)
    );
    assert_eq!(
        transition_levels(TransitionKind::Crossfade, 2.0),
        (0.0, 1.0)
    );
    assert_eq!(
        transition_levels(TransitionKind::DipToBlack, 0.25),
        (0.5, 0.0)
    );
    assert_eq!(
        transition_levels(TransitionKind::DipToBlack, 0.5),
        (0.0, 0.0)
    );
    assert_eq!(
        transition_levels(TransitionKind::DipToBlack, 0.75),
        (0.0, 0.5)
    );
}

#[test]
fn keyframes_and_fades_shape_the_level() {
    let keys = [(0.0, 1.0), (2.0, 0.0)];
    assert!(close(keyframe_level(&linear_keys(&keys), 1.0), 0.5));
    assert!(close(keyframe_level(&linear_keys(&keys), -1.0), 1.0));
    assert!(close(keyframe_level(&linear_keys(&keys), 5.0), 0.0));
    assert!(close(keyframe_level(&[], 5.0), 1.0));
    assert!(close(fade_level(0.25, 4.0, 1.0, 2.0), 0.25));
    assert!(close(fade_level(3.0, 4.0, 1.0, 2.0), 0.5));
    assert!(close(fade_level(2.0, 4.0, 0.0, 0.0), 1.0));
}

#[test]
fn keyed_values_interpolate_and_hold() {
    let keys = [(1.0, 10.0), (3.0, 30.0)];
    assert!(close(keyed_value(&linear_keys(&keys), 0.0, 5.0), 10.0));
    assert!(close(keyed_value(&linear_keys(&keys), 2.0, 5.0), 20.0));
    assert!(close(keyed_value(&linear_keys(&keys), 9.0, 5.0), 30.0));
    assert!(close(
        keyed_value(&linear_keys(&[(4.0, -2.0)]), 0.0, 5.0),
        -2.0
    ));
    assert!(close(keyed_value(&[], 2.0, 5.0), 5.0));
}

#[test]
fn an_animated_scale_zooms_and_an_animated_crop_cuts_per_frame() {
    let picture = bgra(8, 8, [0, 0, 255, 255]);
    let mut clip = TimelineClip::new("a.png", 10, 0.0, 4.0);
    // Zoom from a quarter of the fitted size to all of it over 2 s.
    clip.keys.scale = linear_keys(&[(2.0, 1.0), (0.0, 0.25)]);
    // Cut the right side from nothing to 4 source pixels over 1 s.
    clip.keys.crop_right = linear_keys(&[(0.0, 0.0), (1.0, 4.0)]);
    clip.crop.left = 2.0;
    // A key replaces the plain value.
    clip.transform.scale = 9.0;
    let plans = plan_track(0, &track(TrackKind::Video, vec![clip]), 10);
    let plan = &plans[0];
    // The clip starts at 1 s on the timeline.
    assert!(close(plan.transform(1.0, 10).scale, 0.25));
    // Scale eases geometrically, so halfway from 0.25 to 1 is 0.5.
    assert!(close(plan.transform(2.0, 10).scale, 0.5));
    assert!(close(plan.transform(5.0, 10).scale, 1.0));
    let crop = plan.crop(1.5, 10);
    assert_eq!((crop.left, crop.right, crop.top), (2.0, 2.0, 0.0));
    assert!(close(plan.crop(9.0, 10).right, 4.0));
    // Sides stay even and never negative.
    let mut odd = plan.clone();
    odd.clip.keys.crop_top = linear_keys(&[(0.0, 2.6), (1.0, -8.0)]);
    assert!(close(odd.crop(1.0, 10).top, 2.0));
    assert!(close(odd.crop(3.0, 10).top, 0.0));
    let shown = |seconds: f64| {
        let mut canvas = Canvas::new(16, 16);
        canvas.draw(&Layer {
            picture: &picture,
            crop: plan.crop(seconds, 10),
            transform: plan.transform(seconds, 10),
            alpha: 1.0,
            brightness: 1.0,
            mask: None,
        });
        (0..16)
            .flat_map(|y| (0..16).map(move |x| (x, y)))
            .filter(|(x, y)| canvas.pixel(*x, *y)[2] == 255)
            .count()
    };
    // At the start: a 4 x 4 picture less its left 2 of 8 source
    // columns, which is 1 of its 4 canvas columns.
    assert_eq!(shown(1.0), 12);
    // At the end: the whole frame, less 2 + 4 of 8 source columns,
    // in place: 4 of 16 canvas columns stay.
    assert_eq!(shown(4.0), 64);
}

#[test]
fn audio_gains_multiply_keyframes_fades_and_the_crossfade() {
    let first = TimelineClip::new("a.wav", 0, 0.0, 2.0);
    let mut second = TimelineClip::new("b.wav", 10, 0.0, 2.0);
    second.transition_in = Some(Transition {
        kind: TransitionKind::Crossfade,
        seconds: 1.0,
    });
    second.volume = linear_keys(&[(2.0, 0.0), (0.0, 1.0)]);
    second.fade_out = 0.5;
    let plans = plan_track(0, &track(TrackKind::Audio, vec![second, first]), 10);
    assert_eq!(plans.len(), 2);
    // Half way through the crossfade, at 1.5 s.
    assert!(close(plans[0].gain(1.5, 10), 0.5));
    // The second clip: keyframes 0.75 at 0.5 s local × crossfade 0.5.
    assert!(close(plans[1].gain(1.5, 10), 0.375));
    // Before the crossfade the first clip is whole.
    assert!(close(plans[0].gain(0.5, 10), 1.0));
    // Near the end the fade out takes the second clip down.
    let late = plans[1].gain(2.75, 10);
    assert!(close(late, 0.125 * 0.5), "{late}");
}

#[test]
fn solo_and_mute_choose_the_audible_tracks() {
    let mut timeline = Timeline {
        width: 64,
        height: 48,
        fps: 30,
        tracks: vec![
            track(TrackKind::Video, Vec::new()),
            track(TrackKind::Audio, Vec::new()),
            track(TrackKind::Audio, Vec::new()),
            track(TrackKind::Audio, Vec::new()),
        ],
    };
    timeline.tracks[3].muted = true;
    assert_eq!(timeline.audible(), [false, true, true, false]);
    timeline.tracks[2].solo = true;
    assert_eq!(timeline.audible(), [false, false, true, false]);
    assert_eq!(timeline.visible(), [true, false, false, false]);
    timeline.tracks[0].hidden = true;
    assert_eq!(timeline.visible(), [false, false, false, false]);
}

#[test]
fn video_looks_dissolve_over_an_opaque_clip_and_dip_through_black() {
    let first = TimelineClip::new("a.mp4", 0, 0.0, 2.0);
    let mut second = TimelineClip::new("b.mp4", 10, 0.0, 2.0);
    second.transition_in = Some(Transition {
        kind: TransitionKind::Crossfade,
        seconds: 1.0,
    });
    let plans = plan_track(
        0,
        &track(TrackKind::Video, vec![first.clone(), second.clone()]),
        10,
    );
    let whole = Look {
        alpha: 1.0,
        brightness: 1.0,
    };
    assert_eq!(plans[0].look(1.25, 10), whole);
    assert_eq!(
        plans[1].look(1.25, 10),
        Look {
            alpha: 0.25,
            brightness: 1.0
        }
    );
    // Clips that only touch: the clip before plays on under the new
    // clip, past its out point, through the transition.
    let mut first = first;
    first.out_seconds = 1.0;
    second.transition_in = Some(Transition {
        kind: TransitionKind::DipToBlack,
        seconds: 1.0,
    });
    let plans = plan_track(0, &track(TrackKind::Video, vec![first, second]), 10);
    assert_eq!((plans[0].own_end, plans[0].end), (10.0, 20.0));
    assert!(close(plans[0].source_at(1.5, 10), 1.5));
    let brightness = |plan: &ClipPlan, at: f64| f64::from(plan.look(at, 10).brightness);
    assert!(close(brightness(&plans[0], 0.5), 1.0));
    assert!(close(brightness(&plans[0], 1.25), 0.5));
    assert!(close(brightness(&plans[0], 1.75), 0.0));
    assert!(close(brightness(&plans[1], 1.25), 0.0));
    assert!(close(brightness(&plans[1], 1.75), 0.5));
    assert!(close(brightness(&plans[1], 2.5), 1.0));
}

#[test]
fn scale_keys_interpolate_geometrically() {
    let keys = linear_keys(&[(0.0, 0.01), (2.0, 1.0)]);
    assert!(close(crate::video::keys::keyed_scale(&keys, 1.0, 1.0), 0.1));
    assert!(close(crate::video::keys::keyed_scale(&keys, 2.0, 1.0), 1.0));
}

#[test]
fn a_clip_can_start_between_frames() {
    // 30 fps, a two second clip from frame 10.5.
    let clip = TimelineClip::new("a.mp4", 10.5, 0.0, 2.0);
    assert_eq!(clip.frames(30), 60.0);
    assert_eq!(clip.end(30), 70.5);
    // Frame 10 begins before it; frame 11 shows half a frame of source.
    assert_eq!(clip.source_seconds(10, 30), None);
    assert!(close(clip.source_seconds(11, 30).unwrap(), 0.5 / 30.0));
    assert!(close(clip.source_seconds(70, 30).unwrap(), 59.5 / 30.0));
    assert_eq!(clip.source_seconds(71, 30), None);
    let plans = plan_track(0, &track(TrackKind::Video, vec![clip.clone()]), 30);
    assert!(!plans[0].covers(10) && plans[0].covers(11) && plans[0].covers(70));
    assert!(!plans[0].covers(71));
    assert!(close(plans[0].source_at(11.0 / 30.0, 30), 0.5 / 30.0));
    // The export reaches the frame the clip ends inside.
    let timeline = Timeline {
        width: 64,
        height: 48,
        fps: 30,
        tracks: vec![track(TrackKind::Video, vec![clip])],
    };
    assert_eq!(timeline.frames(), 71);
}

#[test]
fn a_trim_can_cut_at_a_part_of_a_frame() {
    // Trimmed by a quarter frame at the head: the in point and the start
    // move together, the end stays.
    let quarter = 0.25 / 30.0;
    let clip = TimelineClip::new("a.mp4", 10.25, quarter, 2.0);
    assert!(close(clip.frames(30), 59.75));
    assert!(close(clip.end(30), 70.0));
    assert!(close(clip.source_seconds(11, 30).unwrap(), 1.0 / 30.0));
    let timeline = Timeline {
        width: 64,
        height: 48,
        fps: 30,
        tracks: vec![track(TrackKind::Video, vec![clip])],
    };
    assert_eq!(timeline.frames(), 70);
    // Whole positions keep whole counts.
    let whole = TimelineClip::new("a.mp4", 3, 0.0, 1.0);
    assert_eq!(whole.end(30), 33.0);
}

#[test]
fn sound_starts_on_the_exact_sample() {
    // 48 kHz at 30 fps: 1600 samples a frame.
    assert_eq!(audio_index(10.0, 30), 16_000);
    assert_eq!(audio_index(10.5, 30), 16_800);
    assert_eq!(audio_index(10.25, 30), 16_400);
    assert_eq!(audio_index(0.0, 30), 0);
    // A rate that does not divide 48 kHz rounds down as before.
    assert_eq!(audio_index(1.0, 7), 6_857);
    let clip = TimelineClip::new("a.wav", 10.5, 0.0, 1.0);
    let plans = plan_track(0, &track(TrackKind::Audio, vec![clip]), 30);
    assert_eq!(audio_index(plans[0].start, 30), 16_800);
    assert_eq!(audio_index(plans[0].end, 30), 16_800 + 48_000);
}

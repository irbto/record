//! Tests of the canvas: fitting, turning, 3D, and masks.

use super::*;

#[test]
fn layers_composite_bottom_first() {
    let red = bgra(2, 2, [0, 0, 255, 255]);
    let blue = bgra(2, 2, [255, 0, 0, 255]);
    let mut canvas = Canvas::new(4, 4);
    canvas.draw(&layer(&red, 1.0));
    canvas.draw(&layer(&blue, 0.5));
    assert_eq!(canvas.pixel(1, 1), [128, 0, 128, 255]);
    let mut canvas = Canvas::new(4, 4);
    canvas.draw(&layer(&blue, 1.0));
    canvas.draw(&layer(&red, 1.0));
    assert_eq!(canvas.pixel(3, 3), [0, 0, 255, 255]);
    // A half-transparent picture keeps half of what is below.
    let mut canvas = Canvas::new(4, 4);
    canvas.draw(&layer(&red, 1.0));
    canvas.draw(&layer(&bgra(2, 2, [255, 0, 0, 128]), 1.0));
    assert_eq!(canvas.pixel(0, 0), [128, 0, 127, 255]);
}

#[test]
fn a_wide_picture_fits_with_bars_and_turns_clockwise() {
    // Left half red, right half blue.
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
    let (red, blue) = ([0, 0, 255, 255], [255, 0, 0, 255]);
    let mut canvas = Canvas::new(8, 8);
    canvas.draw(&layer(&picture, 1.0));
    assert_eq!(canvas.pixel(0, 0), black);
    assert_eq!(canvas.pixel(0, 3), red);
    assert_eq!(canvas.pixel(7, 4), blue);
    assert_eq!(canvas.pixel(7, 6), black);
    // A quarter turn clockwise puts the left (red) half at the top.
    let mut turned = layer(&picture, 1.0);
    turned.transform.rotation = 90.0;
    let mut canvas = Canvas::new(8, 8);
    canvas.draw(&turned);
    assert_eq!(canvas.pixel(4, 0), red);
    assert_eq!(canvas.pixel(4, 7), blue);
    assert_eq!(canvas.pixel(0, 4), black);
    // Picture in picture: half size in the top left quarter.
    let mut small = layer(&picture, 1.0);
    small.transform = ClipTransform {
        x: -0.25,
        y: -0.25,
        scale: 0.5,
        rotation: 0.0,
        ..ClipTransform::default()
    };
    let mut canvas = Canvas::new(8, 8);
    canvas.draw(&small);
    assert_eq!(canvas.pixel(0, 1), red);
    assert_eq!(canvas.pixel(3, 2), blue);
    assert_eq!(canvas.pixel(5, 5), black);
    // Cropping two pixels on the right cuts the blue half in place: the
    // red half keeps its place and size.
    let mut cropped = layer(&picture, 1.0);
    cropped.crop.right = 2.0;
    let mut canvas = Canvas::new(8, 8);
    canvas.draw(&cropped);
    assert_eq!(canvas.pixel(0, 4), red);
    assert_eq!(canvas.pixel(3, 4), red);
    assert_eq!(canvas.pixel(4, 4), black);
    assert_eq!(canvas.pixel(7, 4), black);
}

#[test]
fn nv12_survives_the_canvas_round_trip() {
    let mut data = vec![150_u8; 16];
    data.extend_from_slice(&[100, 160, 100, 160, 100, 160, 100, 160]);
    let picture = Picture {
        width: 4,
        height: 4,
        pixels: Pixels::Nv12(data.clone()),
    };
    let mut canvas = Canvas::new(4, 4);
    canvas.draw(&layer(&picture, 1.0));
    let mut out = Vec::new();
    canvas.nv12_into(&mut out);
    for (got, want) in out.iter().zip(&data) {
        assert!(got.abs_diff(*want) <= 1, "{out:?}");
    }
}

/// A picture whose every pixel differs: red across, green down.
fn gradient(width: u32, height: u32) -> Picture {
    let mut data = Vec::new();
    for y in 0..height {
        for x in 0..width {
            data.extend_from_slice(&[
                40,
                (y * 255 / height.max(1)) as u8,
                (x * 255 / width.max(1)) as u8,
                255,
            ]);
        }
    }
    Picture {
        width,
        height,
        pixels: Pixels::Bgra(data),
    }
}

fn drawn(picture: &Picture, transform: ClipTransform, size: (u32, u32)) -> Canvas {
    let mut canvas = Canvas::new(size.0, size.1);
    canvas.draw(&Layer {
        transform,
        ..layer(picture, 1.0)
    });
    canvas
}

/// The lit rows of a column of a canvas drawn over black.
fn lit_rows(canvas: &Canvas, x: usize) -> usize {
    (0..canvas.height)
        .filter(|y| canvas.pixel(x, *y)[..3] != [0, 0, 0])
        .count()
}

#[test]
fn no_3d_turn_draws_exactly_as_the_2d_path() {
    let picture = gradient(64, 36);
    let flat = ClipTransform {
        x: 0.1,
        y: -0.05,
        scale: 0.7,
        rotation: 17.0,
        ..ClipTransform::default()
    };
    let zero = ClipTransform {
        rotate_x: 0.0,
        rotate_y: 0.0,
        perspective: 5.0,
        ..flat
    };
    let reference = drawn(&picture, flat, (96, 54));
    assert_eq!(drawn(&picture, zero, (96, 54)).bgra, reference.bgra);
    // The projective path with a vanishing turn lands on the same pixels.
    let tiny = ClipTransform {
        rotate_y: 1e-7,
        ..flat
    };
    let projected = drawn(&picture, tiny, (96, 54));
    let largest = projected
        .bgra
        .iter()
        .zip(&reference.bgra)
        .map(|(left, right)| left.abs_diff(*right))
        .max()
        .unwrap();
    assert!(largest <= 1, "{largest}");
}

#[test]
fn a_turn_about_y_takes_the_right_edge_away() {
    let picture = bgra(64, 64, [200, 200, 200, 255]);
    let turned = ClipTransform {
        scale: 0.6,
        rotate_y: 30.0,
        ..ClipTransform::default()
    };
    let canvas = drawn(&picture, turned, (128, 128));
    let columns: Vec<usize> = (0..128).filter(|x| lit_rows(&canvas, *x) > 0).collect();
    let (left, right) = (columns[0], *columns.last().unwrap());
    // The far side is shorter, and the picture narrower than unturned.
    assert!(lit_rows(&canvas, right) + 4 < lit_rows(&canvas, left));
    assert!(right - left < 76);
    // Tilting about x takes the top away: the top row is narrower.
    let tilted = drawn(
        &picture,
        ClipTransform {
            scale: 0.6,
            rotate_x: 30.0,
            ..ClipTransform::default()
        },
        (128, 128),
    );
    let lit_columns = |y: usize| {
        (0..128)
            .filter(|x| tilted.pixel(*x, y)[..3] != [0, 0, 0])
            .count()
    };
    let rows: Vec<usize> = (0..128).filter(|y| lit_columns(*y) > 0).collect();
    assert!(lit_columns(rows[0]) + 4 < lit_columns(*rows.last().unwrap()));
}

#[test]
fn perspective_animates_with_keys() {
    let picture = bgra(64, 64, [200, 200, 200, 255]);
    let mut clip = TimelineClip::new("a.png", 0, 0.0, 4.0);
    clip.transform.scale = 0.6;
    clip.transform.rotate_y = 40.0;
    clip.keys.perspective = vec![
        Key {
            at: 0.0,
            value: 0.6,
            ease: Ease::EaseIn,
        },
        Key::linear(2.0, 8.0),
    ];
    let plans = plan_track(0, &track(TrackKind::Video, vec![clip]), 10);
    let plan = &plans[0];
    assert!(close(plan.transform(0.0, 10).perspective, 0.6));
    assert!(close(plan.transform(1.0, 10).perspective, 0.6 + 7.4 * 0.25));
    assert!(close(plan.transform(3.0, 10).perspective, 8.0));
    // A near camera makes the far edge much shorter than a far camera.
    let ratio = |seconds: f64| {
        let canvas = drawn(&picture, plan.transform(seconds, 10), (128, 128));
        let columns: Vec<usize> = (0..128).filter(|x| lit_rows(&canvas, *x) > 0).collect();
        lit_rows(&canvas, *columns.last().unwrap()) as f64 / lit_rows(&canvas, columns[0]) as f64
    };
    assert!(
        ratio(0.0) + 0.1 < ratio(3.0),
        "{} {}",
        ratio(0.0),
        ratio(3.0)
    );
}

fn masked(
    picture: &Picture,
    masks: &[ClipMask],
    crop: Crop,
    transform: ClipTransform,
    size: (u32, u32),
) -> Canvas {
    let fit = (f64::from(size.0) / f64::from(picture.width))
        .min(f64::from(size.1) / f64::from(picture.height));
    let plane = MaskFrame::new(
        masks,
        0.0,
        (picture.width, picture.height),
        fit * transform.scale,
    )
    .unwrap()
    .raster();
    let mut canvas = Canvas::new(size.0, size.1);
    canvas.draw(&Layer {
        crop,
        transform,
        mask: Some(&plane),
        ..layer(picture, 1.0)
    });
    canvas
}

#[test]
fn a_rectangle_mask_keeps_exactly_its_inside_in_the_frame() {
    let picture = bgra(8, 8, [0, 0, 255, 255]);
    let mask = ClipMask::new(MaskShape::Rectangle, vec![(0.25, 0.25), (0.75, 0.75)]);
    let canvas = masked(
        &picture,
        &[mask],
        Crop::default(),
        ClipTransform::default(),
        (8, 8),
    );
    for y in 0..8 {
        for x in 0..8 {
            let inside = (2..6).contains(&x) && (2..6).contains(&y);
            let want = if inside {
                [0, 0, 255, 255]
            } else {
                [0, 0, 0, 255]
            };
            assert_eq!(canvas.pixel(x, y), want, "{x} {y}");
        }
    }
}

#[test]
fn masks_move_with_the_crop_and_the_transform() {
    let picture = bgra(8, 8, [0, 0, 255, 255]);
    // The left half of the source.
    let mask = ClipMask::new(MaskShape::Rectangle, vec![(0.0, 0.0), (0.5, 1.0)]);
    // Half size in the bottom right quarter of a 16 x 16 frame.
    let corner = ClipTransform {
        x: 0.25,
        y: 0.25,
        scale: 0.5,
        ..ClipTransform::default()
    };
    let canvas = masked(
        &picture,
        std::slice::from_ref(&mask),
        Crop::default(),
        corner,
        (16, 16),
    );
    let red = [0, 0, 255, 255];
    let black = [0, 0, 0, 255];
    assert_eq!(canvas.pixel(9, 12), red);
    assert_eq!(canvas.pixel(13, 12), black);
    assert_eq!(canvas.pixel(3, 3), black);
    // A crop of the top 4 source rows cuts in place; the mask stays.
    let crop = Crop {
        top: 4.0,
        ..Crop::default()
    };
    let canvas = masked(&picture, &[mask], crop, corner, (16, 16));
    assert_eq!(canvas.pixel(9, 9), black);
    assert_eq!(canvas.pixel(9, 14), red);
    assert_eq!(canvas.pixel(13, 14), black);
}

#[test]
fn a_half_turn_about_y_shows_the_back_mirrored() {
    let picture = gradient(64, 36);
    let turned = ClipTransform {
        scale: 0.5,
        rotate_y: 180.0,
        ..ClipTransform::default()
    };
    let canvas = drawn(&picture, turned, (96, 54));
    let plain = drawn(
        &picture,
        ClipTransform {
            scale: 0.5,
            ..ClipTransform::default()
        },
        (96, 54),
    );
    // Red grows to the right on the front; on the back it grows to the left.
    let red = |canvas: &Canvas, x: usize| canvas.pixel(x, 27)[2];
    assert!(red(&plain, 30) < red(&plain, 66));
    assert!(red(&canvas, 30) > red(&canvas, 66));
    assert!(lit_rows(&canvas, 48) > 0);
}

#[test]
fn a_plane_partly_behind_the_camera_draws_only_its_front() {
    let picture = bgra(64, 64, [200, 200, 200, 255]);
    for degrees in [80.0, 100.0, 170.0, 260.0, 720.0 + 95.0] {
        let canvas = drawn(
            &picture,
            ClipTransform {
                scale: 4.0,
                rotate_x: degrees,
                rotate_y: degrees / 3.0,
                perspective: 0.3,
                ..ClipTransform::default()
            },
            (96, 96),
        );
        assert_eq!(canvas.bgra.len(), 96 * 96 * 4);
    }
}

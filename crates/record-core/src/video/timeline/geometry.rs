//! Where a clip lands in the frame: the flat mapping and the 3D turn.

use super::{ClipTransform, Crop, DEFAULT_PERSPECTIVE};

/// The part of the canvas a picture covers and how a canvas pixel maps back
/// into the picture.
#[derive(Clone, Copy, Debug)]
pub(super) struct Mapping {
    /// The picture point of a canvas pixel `(x, y)` is
    /// `(a x + b y + c, d x + e y + f)`.
    pub(super) a: f32,
    pub(super) b: f32,
    pub(super) c: f32,
    pub(super) d: f32,
    pub(super) e: f32,
    pub(super) f: f32,
    /// The crop of the picture in its pixels: left, top, right and bottom,
    /// the last two exclusive.
    pub(super) crop: [i32; 4],
    /// The rows and columns of the canvas that the picture may cover.
    pub(super) columns: (usize, usize),
    pub(super) rows: (usize, usize),
    /// For a clip turned in 3D: the canvas-to-picture homography for pixel
    /// centres, and the last row of its inverse, whose sign tells a point in
    /// front of the camera.
    pub(super) projective: Option<([f64; 9], [f64; 3])>,
}

/// Works out where a picture lands on a canvas.
pub(super) fn mapping(
    picture: (u32, u32),
    crop: &Crop,
    transform: &ClipTransform,
    canvas: (usize, usize),
) -> Option<Mapping> {
    let (width, height) = (f64::from(picture.0), f64::from(picture.1));
    let edge = |pixels: f64, size: f64| pixels.round().clamp(0.0, size);
    let left = edge(crop.left, width);
    let right = width - edge(crop.right, width);
    let top = edge(crop.top, height);
    let bottom = height - edge(crop.bottom, height);
    if right - left < 1.0 || bottom - top < 1.0 {
        return None;
    }
    // The crop cuts in place: the whole picture fits and keeps its centre.
    let (canvas_width, canvas_height) = (canvas.0 as f64, canvas.1 as f64);
    let scale = (canvas_width / width).min(canvas_height / height) * transform.scale;
    if !(scale.is_finite() && scale > 0.0) {
        return None;
    }
    let centre_x = canvas_width / 2.0 + transform.x * canvas_width;
    let centre_y = canvas_height / 2.0 + transform.y * canvas_height;
    let angle = if transform.rotation.is_finite() {
        transform.rotation.to_radians()
    } else {
        0.0
    };
    let (sin, cos) = angle.sin_cos();
    let tidy = |value: f64| if value.abs() < 1e-12 { 0.0 } else { value };
    let (sin, cos) = (tidy(sin), tidy(cos));
    let (a, b, d, e) = (cos / scale, sin / scale, -sin / scale, cos / scale);
    let (source_x, source_y) = (width / 2.0, height / 2.0);
    let c = source_x - a * (centre_x - 0.5) - b * (centre_y - 0.5);
    let f = source_y - d * (centre_x - 0.5) - e * (centre_y - 0.5);
    if transform.is_3d() {
        let corners = [(left, top), (right, top), (right, bottom), (left, bottom)];
        return projective_mapping(
            (width, height),
            corners,
            [left as i32, top as i32, right as i32, bottom as i32],
            (scale, sin, cos),
            (centre_x, centre_y),
            transform,
            canvas,
        );
    }
    let half_width = width * scale / 2.0;
    let half_height = height * scale / 2.0;
    let reach_x = cos.abs() * half_width + sin.abs() * half_height;
    let reach_y = sin.abs() * half_width + cos.abs() * half_height;
    let clamp = |value: f64, limit: usize| value.clamp(0.0, limit as f64) as usize;
    let columns = (
        clamp((centre_x - reach_x).floor(), canvas.0),
        clamp((centre_x + reach_x).ceil(), canvas.0),
    );
    let rows = (
        clamp((centre_y - reach_y).floor(), canvas.1),
        clamp((centre_y + reach_y).ceil(), canvas.1),
    );
    if columns.0 >= columns.1 || rows.0 >= rows.1 {
        return None;
    }
    Some(Mapping {
        a: a as f32,
        b: b as f32,
        c: c as f32,
        d: d as f32,
        e: e as f32,
        f: f as f32,
        crop: [left as i32, top as i32, right as i32, bottom as i32],
        columns,
        rows,
        projective: None,
    })
}

/// Inverts a 3x3 matrix in rows, or `None` when it is singular.
fn invert3(m: [f64; 9]) -> Option<[f64; 9]> {
    let cofactors = [
        m[4] * m[8] - m[5] * m[7],
        m[5] * m[6] - m[3] * m[8],
        m[3] * m[7] - m[4] * m[6],
        m[2] * m[7] - m[1] * m[8],
        m[0] * m[8] - m[2] * m[6],
        m[1] * m[6] - m[0] * m[7],
        m[1] * m[5] - m[2] * m[4],
        m[2] * m[3] - m[0] * m[5],
        m[0] * m[4] - m[1] * m[3],
    ];
    let determinant = m[0] * cofactors[0] + m[1] * cofactors[1] + m[2] * cofactors[2];
    if !determinant.is_finite() || determinant.abs() < 1e-12 {
        return None;
    }
    // The inverse is the transposed cofactor matrix over the determinant.
    Some([
        cofactors[0] / determinant,
        cofactors[3] / determinant,
        cofactors[6] / determinant,
        cofactors[1] / determinant,
        cofactors[4] / determinant,
        cofactors[7] / determinant,
        cofactors[2] / determinant,
        cofactors[5] / determinant,
        cofactors[8] / determinant,
    ])
}

/// The forward homography of a clip turned in 3D, from picture pixels to
/// homogeneous canvas points.
///
/// A picture point, centred, is scaled and turned in 2D, then tilted about
/// the horizontal axis (`rotate_x`, the top away) and turned about the
/// vertical axis (`rotate_y`, the right away), seen by a camera
/// `perspective` frame widths away, and moved to its place.
fn forward_homography(
    picture: (f64, f64),
    (scale, sin, cos): (f64, f64, f64),
    centre: (f64, f64),
    transform: &ClipTransform,
    canvas_width: f64,
) -> [f64; 9] {
    let finite = |degrees: f64| {
        if degrees.is_finite() {
            degrees.to_radians()
        } else {
            0.0
        }
    };
    let (sin_x, cos_x) = finite(transform.rotate_x).sin_cos();
    let (sin_y, cos_y) = finite(transform.rotate_y).sin_cos();
    let perspective = if transform.perspective.is_finite() && transform.perspective > 0.01 {
        transform.perspective
    } else {
        DEFAULT_PERSPECTIVE
    };
    let distance = perspective * canvas_width;
    // The plane after the 2D scale and turn: X = p1 u + p2 v, Y = p3 u + p4 v.
    let (p1, p2, p3, p4) = (scale * cos, -scale * sin, scale * sin, scale * cos);
    // The 3D turns: X'' and Y'' on the screen, Z'' away from the camera.
    let row_x = (
        cos_y * p1 + sin_y * sin_x * p3,
        cos_y * p2 + sin_y * sin_x * p4,
    );
    let row_y = (cos_x * p3, cos_x * p4);
    let row_z = (
        (sin_y * p1 - cos_y * sin_x * p3) / distance,
        (sin_y * p2 - cos_y * sin_x * p4) / distance,
    );
    let (cx, cy) = centre;
    // On (u, v, 1): x = X'' + cx w, y = Y'' + cy w, w = 1 + Z'' / distance.
    let h = [
        row_x.0 + cx * row_z.0,
        row_x.1 + cx * row_z.1,
        cx,
        row_y.0 + cy * row_z.0,
        row_y.1 + cy * row_z.1,
        cy,
        row_z.0,
        row_z.1,
        1.0,
    ];
    // Picture pixels to centred points: u = x - width / 2, v = y - height / 2.
    let (half_width, half_height) = (picture.0 / 2.0, picture.1 / 2.0);
    [
        h[0],
        h[1],
        h[2] - h[0] * half_width - h[1] * half_height,
        h[3],
        h[4],
        h[5] - h[3] * half_width - h[4] * half_height,
        h[6],
        h[7],
        h[8] - h[6] * half_width - h[7] * half_height,
    ]
}

/// Works out where a picture turned in 3D lands on a canvas.
fn projective_mapping(
    picture: (f64, f64),
    corners: [(f64, f64); 4],
    crop: [i32; 4],
    turn: (f64, f64, f64),
    centre: (f64, f64),
    transform: &ClipTransform,
    canvas: (usize, usize),
) -> Option<Mapping> {
    let forward = forward_homography(picture, turn, centre, transform, canvas.0 as f64);
    let inverse = invert3(forward)?;
    // The covered box: the projected corners, or the whole canvas when a
    // corner lies behind the camera.
    let mut low = (f64::INFINITY, f64::INFINITY);
    let mut high = (f64::NEG_INFINITY, f64::NEG_INFINITY);
    let mut behind = false;
    for (x, y) in corners {
        let w = forward[6] * x + forward[7] * y + forward[8];
        if w <= 1e-9 {
            behind = true;
            break;
        }
        let (px, py) = (
            (forward[0] * x + forward[1] * y + forward[2]) / w,
            (forward[3] * x + forward[4] * y + forward[5]) / w,
        );
        low = (low.0.min(px), low.1.min(py));
        high = (high.0.max(px), high.1.max(py));
    }
    let clamp = |value: f64, limit: usize| value.clamp(0.0, limit as f64) as usize;
    let (columns, rows) = if behind {
        ((0, canvas.0), (0, canvas.1))
    } else {
        (
            (
                clamp(low.0.floor(), canvas.0),
                clamp(high.0.ceil(), canvas.0),
            ),
            (
                clamp(low.1.floor(), canvas.1),
                clamp(high.1.ceil(), canvas.1),
            ),
        )
    };
    if columns.0 >= columns.1 || rows.0 >= rows.1 {
        return None;
    }
    Some(Mapping {
        a: 0.0,
        b: 0.0,
        c: 0.0,
        d: 0.0,
        e: 0.0,
        f: 0.0,
        crop,
        columns,
        rows,
        projective: Some((inverse, [forward[6], forward[7], forward[8]])),
    })
}

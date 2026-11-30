//! Masks of timeline clips: shapes that keep or remove parts of a picture.
//!
//! Points are fractions of the source picture before its crop, so a mask
//! moves, scales and turns with its clip. The masks of a clip become one
//! alpha plane in source space, at the source size or at most
//! [`MASK_EDGE`] pixels on its longer edge. A path fills by the even-odd
//! rule. A feather is a Gaussian blur of each shape (CSS `blur()`): its
//! standard deviation, given in pixels of the exported frame, converts to
//! plane pixels through the clip's scale. Masks join with the canvas
//! operators: add is source-over, subtract destination-out, intersect
//! destination-in.

use super::keys::{Ease, segment};

/// Longest edge of a mask plane in pixels.
pub const MASK_EDGE: usize = 1_280;

/// The outline of a mask.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MaskShape {
    /// A box between two opposite corners.
    Rectangle,
    /// An ellipse in the box between two opposite corners.
    Ellipse,
    /// A polygon through three or more points, filled even-odd.
    Path,
}

/// How a mask joins the masks before it.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum MaskMode {
    /// Source-over: `acc + m (1 - acc)`.
    Add,
    /// Destination-out: `acc (1 - m)`.
    Subtract,
    /// Destination-in: `acc m`.
    Intersect,
}

/// The points of a mask at one time.
#[derive(Clone, Debug, PartialEq)]
pub struct MaskKey {
    /// Seconds from the clip start.
    pub seconds: f64,
    /// As many points as the mask has.
    pub points: Vec<(f64, f64)>,
    /// The ease toward the next key.
    pub ease: Ease,
}

/// One mask of a clip.
#[derive(Clone, Debug, PartialEq)]
pub struct ClipMask {
    /// Its outline.
    pub shape: MaskShape,
    /// Its points as fractions of the source picture.
    pub points: Vec<(f64, f64)>,
    /// Its points over time, which replace `points`; linear between keys and
    /// held outside them.
    pub keys: Vec<MaskKey>,
    /// The soft edge in pixels of the exported frame.
    pub feather: f64,
    /// Keeps the outside instead of the inside.
    pub invert: bool,
    /// Strength from 0 to 1.
    pub opacity: f64,
    /// How it joins the masks before it; the first mask always adds.
    pub mode: MaskMode,
    /// A disabled mask is skipped.
    pub enabled: bool,
}

impl ClipMask {
    /// A plain mask that adds a shape.
    #[must_use]
    pub fn new(shape: MaskShape, points: Vec<(f64, f64)>) -> Self {
        Self {
            shape,
            points,
            keys: Vec::new(),
            feather: 0.0,
            invert: false,
            opacity: 1.0,
            mode: MaskMode::Add,
            enabled: true,
        }
    }

    /// Its points at a time from the clip start. Keys must be in time order;
    /// a key with another number of points is ignored.
    #[must_use]
    pub fn points_at(&self, seconds: f64) -> Vec<(f64, f64)> {
        let keys: Vec<&MaskKey> = self
            .keys
            .iter()
            .filter(|key| key.points.len() == self.points.len() && key.seconds.is_finite())
            .collect();
        let times: Vec<(f64, Ease)> = keys.iter().map(|key| (key.seconds, key.ease)).collect();
        let Some((before, after, eased)) = segment(&times, seconds) else {
            return self.points.clone();
        };
        keys[before]
            .points
            .iter()
            .zip(&keys[after].points)
            .map(|(from, to)| {
                (
                    from.0 + (to.0 - from.0) * eased,
                    from.1 + (to.1 - from.1) * eased,
                )
            })
            .collect()
    }
}

/// One mask at one time, in plane pixels: what its raster depends on.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct PlacedMask {
    shape: MaskShape,
    mode: MaskMode,
    invert: bool,
    opacity: f64,
    /// Standard deviation of the blur in plane pixels.
    feather: f64,
    points: Vec<(f64, f64)>,
}

/// The masks of a clip at one time, ready to raster. Equal values give the
/// same plane, so a plane is kept while they stay equal.
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct MaskFrame {
    width: usize,
    height: usize,
    /// Plane pixels per source pixel, across and down.
    scale: (f64, f64),
    masks: Vec<PlacedMask>,
}

impl MaskFrame {
    /// Places the enabled masks of a clip at a time. `output_per_source` is
    /// the size of one source pixel in the exported frame. `None` when no
    /// mask is enabled.
    pub(crate) fn new(
        masks: &[ClipMask],
        seconds: f64,
        picture: (u32, u32),
        output_per_source: f64,
    ) -> Option<Self> {
        let used = |mask: &&ClipMask| {
            mask.enabled && mask.points.len() >= if mask.shape == MaskShape::Path { 3 } else { 2 }
        };
        if !masks.iter().any(|mask| used(&mask)) || picture.0 == 0 || picture.1 == 0 {
            return None;
        }
        let (source_width, source_height) = (f64::from(picture.0), f64::from(picture.1));
        let shrink = (MASK_EDGE as f64 / source_width.max(source_height)).min(1.0);
        let width = ((source_width * shrink).ceil() as usize).max(1);
        let height = ((source_height * shrink).ceil() as usize).max(1);
        let scale = (width as f64 / source_width, height as f64 / source_height);
        let per_output = if output_per_source.is_finite() && output_per_source > 0.0 {
            scale.0 / output_per_source
        } else {
            scale.0
        };
        let masks = masks
            .iter()
            .filter(used)
            .map(|mask| {
                let feather = if mask.feather.is_finite() {
                    mask.feather.max(0.0) * per_output
                } else {
                    0.0
                };
                PlacedMask {
                    shape: mask.shape,
                    mode: mask.mode,
                    invert: mask.invert,
                    opacity: if mask.opacity.is_finite() {
                        mask.opacity.clamp(0.0, 1.0)
                    } else {
                        1.0
                    },
                    feather,
                    points: mask
                        .points_at(seconds)
                        .iter()
                        .map(|(x, y)| (x * width as f64, y * height as f64))
                        .collect(),
                }
            })
            .collect();
        Some(Self {
            width,
            height,
            scale,
            masks,
        })
    }

    /// Rasters the masks into one alpha plane.
    pub(crate) fn raster(&self) -> MaskPlane {
        let size = self.width * self.height;
        let mut combined = vec![0.0_f32; size];
        let mut shape = vec![0.0_f32; size];
        for (index, mask) in self.masks.iter().enumerate() {
            shape.fill(0.0);
            fill_shape(&mut shape, self.width, self.height, mask);
            gaussian_blur(&mut shape, self.width, self.height, mask.feather);
            let opacity = mask.opacity as f32;
            for (target, value) in combined.iter_mut().zip(&shape) {
                let value = if mask.invert { 1.0 - value } else { *value } * opacity;
                *target = match (index, mask.mode) {
                    // The canvas operators: source-over, destination-out and
                    // destination-in.
                    (0, _) | (_, MaskMode::Add) => *target + value * (1.0 - *target),
                    (_, MaskMode::Subtract) => *target * (1.0 - value),
                    (_, MaskMode::Intersect) => *target * value,
                };
            }
        }
        MaskPlane {
            width: self.width,
            height: self.height,
            scale: (self.scale.0 as f32, self.scale.1 as f32),
            alpha: combined,
        }
    }
}

/// The spans of one row that a shape covers, in pixel columns `[from, to)`.
fn row_spans(mask: &PlacedMask, centre_y: f64, width: usize, spans: &mut Vec<(usize, usize)>) {
    spans.clear();
    let column = |x: f64| (x - 0.5).ceil().clamp(0.0, width as f64) as usize;
    let mut push = |from: f64, to: f64| {
        let (from, to) = (column(from), column(to));
        if from < to {
            spans.push((from, to));
        }
    };
    let points = &mask.points;
    match mask.shape {
        MaskShape::Rectangle | MaskShape::Ellipse if points.len() >= 2 => {
            let (left, right) = (points[0].0.min(points[1].0), points[0].0.max(points[1].0));
            let (top, bottom) = (points[0].1.min(points[1].1), points[0].1.max(points[1].1));
            if centre_y < top || centre_y >= bottom {
                return;
            }
            if mask.shape == MaskShape::Rectangle {
                push(left, right);
            } else {
                let (middle_x, middle_y) = ((left + right) / 2.0, (top + bottom) / 2.0);
                let (radius_x, radius_y) = ((right - left) / 2.0, (bottom - top) / 2.0);
                let offset = (centre_y - middle_y) / radius_y;
                if radius_y > 0.0 && offset.abs() < 1.0 {
                    let half = radius_x * (1.0 - offset * offset).sqrt();
                    push(middle_x - half, middle_x + half);
                }
            }
        }
        MaskShape::Path if points.len() >= 3 => {
            let mut crossings: Vec<f64> = Vec::new();
            for (index, from) in points.iter().enumerate() {
                let to = points[(index + 1) % points.len()];
                if (from.1 <= centre_y && centre_y < to.1)
                    || (to.1 <= centre_y && centre_y < from.1)
                {
                    let position = (centre_y - from.1) / (to.1 - from.1);
                    crossings.push(from.0 + (to.0 - from.0) * position);
                }
            }
            crossings.sort_by(f64::total_cmp);
            for pair in crossings.as_chunks::<2>().0 {
                push(pair[0], pair[1]);
            }
        }
        _ => {}
    }
}

/// Sets the pixels inside a shape to 1.
fn fill_shape(plane: &mut [f32], width: usize, height: usize, mask: &PlacedMask) {
    let mut spans = Vec::new();
    for (row, line) in plane.chunks_exact_mut(width).enumerate().take(height) {
        row_spans(mask, row as f64 + 0.5, width, &mut spans);
        for &(from, to) in &spans {
            line[from..to].fill(1.0);
        }
    }
}

/// The widths of three box blurs whose sum is close to a Gaussian of a
/// standard deviation, all odd so each box is centred.
fn box_sizes(sigma: f64) -> [usize; 3] {
    let ideal = (12.0 * sigma * sigma / 3.0 + 1.0).sqrt();
    let mut lower = ideal.floor() as usize;
    if lower.is_multiple_of(2) {
        lower = lower.saturating_sub(1);
    }
    let lower = lower.max(1);
    let upper = lower + 2;
    let lower_f = lower as f64;
    let count = ((12.0 * sigma * sigma - 3.0 * lower_f * lower_f - 12.0 * lower_f - 9.0)
        / (-4.0 * lower_f - 4.0))
        .round()
        .clamp(0.0, 3.0) as usize;
    [0, 1, 2].map(|index| if index < count { lower } else { upper })
}

/// Averages a line over a centred window of `size` pixels, counting the
/// pixels outside the line as 0, as a canvas blur does.
fn box_line(line: &mut [f32], size: usize, sums: &mut Vec<f64>) {
    let reach = size / 2;
    sums.clear();
    sums.push(0.0);
    let mut total = 0.0;
    for value in line.iter() {
        total += f64::from(*value);
        sums.push(total);
    }
    let length = line.len();
    for (index, value) in line.iter_mut().enumerate() {
        let from = index.saturating_sub(reach);
        let to = (index + reach + 1).min(length);
        *value = ((sums[to] - sums[from]) / size as f64) as f32;
    }
}

/// Blurs a plane with a Gaussian of standard deviation `sigma` pixels, as
/// three box blurs across and three down; outside the plane counts as 0.
fn gaussian_blur(plane: &mut [f32], width: usize, height: usize, sigma: f64) {
    if !sigma.is_finite() || sigma < 0.3 {
        return;
    }
    let sizes = box_sizes(sigma);
    let mut sums = Vec::new();
    for row in plane.chunks_exact_mut(width) {
        for size in sizes {
            box_line(row, size, &mut sums);
        }
    }
    let mut column = vec![0.0_f32; height];
    for x in 0..width {
        for (y, value) in column.iter_mut().enumerate() {
            *value = plane[y * width + x];
        }
        for size in sizes {
            box_line(&mut column, size, &mut sums);
        }
        for (y, value) in column.iter().enumerate() {
            plane[y * width + x] = *value;
        }
    }
}

/// The alpha of the masks of a clip in source space.
pub(crate) struct MaskPlane {
    width: usize,
    height: usize,
    scale: (f32, f32),
    alpha: Vec<f32>,
}

impl MaskPlane {
    /// The alpha at a point of the source picture, bilinear.
    #[inline]
    pub(crate) fn sample(&self, x: f32, y: f32) -> f32 {
        let fx = x * self.scale.0 - 0.5;
        let fy = y * self.scale.1 - 0.5;
        let (x0, y0) = (fx.floor(), fy.floor());
        let (tx, ty) = (fx - x0, fy - y0);
        let column = |value: f32| (value.max(0.0) as usize).min(self.width - 1);
        let row = |value: f32| (value.max(0.0) as usize).min(self.height - 1);
        let (left, right) = (column(x0), column(x0 + 1.0));
        let (top, bottom) = (row(y0), row(y0 + 1.0));
        let at = |column: usize, row: usize| self.alpha[row * self.width + column];
        let upper = at(left, top) + (at(right, top) - at(left, top)) * tx;
        let lower = at(left, bottom) + (at(right, bottom) - at(left, bottom)) * tx;
        upper + (lower - upper) * ty
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plane(masks: &[ClipMask], size: (u32, u32), output_per_source: f64) -> MaskPlane {
        MaskFrame::new(masks, 0.0, size, output_per_source)
            .unwrap()
            .raster()
    }

    fn row(plane: &MaskPlane, y: usize) -> Vec<f32> {
        plane.alpha[y * plane.width..(y + 1) * plane.width].to_vec()
    }

    #[test]
    fn a_rectangle_keeps_exactly_its_inside() {
        let mask = ClipMask::new(MaskShape::Rectangle, vec![(0.75, 0.25), (0.25, 0.75)]);
        let plane = plane(&[mask], (8, 8), 1.0);
        for y in 0..8 {
            for x in 0..8 {
                let inside = (2..6).contains(&x) && (2..6).contains(&y);
                assert_eq!(
                    plane.alpha[y * 8 + x],
                    f32::from(u8::from(inside)),
                    "{x} {y}"
                );
            }
        }
        assert!(MaskFrame::new(&[], 0.0, (8, 8), 1.0).is_none());
    }

    #[test]
    fn invert_subtract_and_intersect_combine_by_the_rules() {
        let left = ClipMask::new(MaskShape::Rectangle, vec![(0.0, 0.0), (0.5, 1.0)]);
        let middle = ClipMask::new(MaskShape::Rectangle, vec![(0.25, 0.0), (0.75, 1.0)]);
        let mut inverted = left.clone();
        inverted.invert = true;
        assert_eq!(
            row(&plane(&[inverted], (4, 1), 1.0), 0),
            [0.0, 0.0, 1.0, 1.0]
        );
        let mut subtract = middle.clone();
        subtract.mode = MaskMode::Subtract;
        assert_eq!(
            row(&plane(&[left.clone(), subtract], (4, 1), 1.0), 0),
            [1.0, 0.0, 0.0, 0.0]
        );
        let mut intersect = middle.clone();
        intersect.mode = MaskMode::Intersect;
        assert_eq!(
            row(&plane(&[left.clone(), intersect], (4, 1), 1.0), 0),
            [0.0, 1.0, 0.0, 0.0]
        );
        // The first mask always adds, whatever its mode; opacity scales it.
        let mut first = middle;
        first.mode = MaskMode::Subtract;
        first.opacity = 0.5;
        assert_eq!(row(&plane(&[first], (4, 1), 1.0), 0), [0.0, 0.5, 0.5, 0.0]);
        // A disabled mask is skipped.
        let mut off = left;
        off.enabled = false;
        assert!(MaskFrame::new(&[off], 0.0, (4, 1), 1.0).is_none());
    }

    #[test]
    fn a_path_fills_even_odd_and_an_ellipse_is_round() {
        // A triangle with its point at the top middle.
        let triangle = ClipMask::new(MaskShape::Path, vec![(0.5, 0.0), (1.0, 1.0), (0.0, 1.0)]);
        let plane = plane(&[triangle], (10, 10), 1.0);
        let filled = |y: usize| row(&plane, y).iter().filter(|value| **value > 0.0).count();
        assert!(filled(1) < filled(5) && filled(5) < filled(9));
        assert_eq!(filled(9), 10);
        let ellipse = ClipMask::new(MaskShape::Ellipse, vec![(0.0, 0.0), (1.0, 1.0)]);
        let round = super::tests::plane(&[ellipse], (10, 10), 1.0);
        assert_eq!(round.alpha[5 * 10 + 5], 1.0);
        assert_eq!(round.alpha[0], 0.0);
        assert_eq!(
            row(&round, 5).iter().filter(|value| **value > 0.0).count(),
            10
        );
    }

    #[test]
    fn a_feather_ramps_across_its_width_in_frame_pixels() {
        let mut mask = ClipMask::new(MaskShape::Rectangle, vec![(0.5, -1.0), (2.0, 2.0)]);
        mask.feather = 8.0;
        // One source pixel is 2 frame pixels: a Gaussian of 4 source pixels
        // across the edge at x = 20.
        let plane = plane(&[mask], (40, 40), 2.0);
        let line = row(&plane, 20);
        let near = |x: usize, want: f32| {
            assert!((line[x] - want).abs() < 0.04, "{x}: {} not {want}", line[x]);
        };
        // The normal distribution at (x + 0.5 - 20) / 4.
        near(10, 0.006);
        near(15, 0.130);
        near(19, 0.450);
        near(20, 0.550);
        near(24, 0.870);
        near(30, 0.995);
        assert!(line.windows(2).take(30).all(|pair| pair[0] <= pair[1]));
    }

    #[test]
    fn keys_move_a_mask_over_time() {
        let mut mask = ClipMask::new(MaskShape::Rectangle, vec![(0.0, 0.0), (0.25, 1.0)]);
        mask.keys = vec![
            MaskKey {
                seconds: 1.0,
                points: vec![(0.0, 0.0), (0.25, 1.0)],
                ease: Ease::Linear,
            },
            MaskKey {
                seconds: 3.0,
                points: vec![(0.75, 0.0), (1.0, 1.0)],
                ease: Ease::Linear,
            },
        ];
        assert_eq!(mask.points_at(0.0), [(0.0, 0.0), (0.25, 1.0)]);
        assert_eq!(mask.points_at(2.0), [(0.375, 0.0), (0.625, 1.0)]);
        assert_eq!(mask.points_at(9.0), [(0.75, 0.0), (1.0, 1.0)]);
        let at = |seconds: f64| {
            let plane = MaskFrame::new(std::slice::from_ref(&mask), seconds, (8, 1), 1.0)
                .unwrap()
                .raster();
            row(&plane, 0)
        };
        assert_eq!(at(0.0), [1.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(at(2.0), [0.0, 0.0, 0.0, 1.0, 1.0, 0.0, 0.0, 0.0]);
        assert_eq!(at(3.0), [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 1.0, 1.0]);
        assert_ne!(
            MaskFrame::new(std::slice::from_ref(&mask), 2.0, (8, 1), 1.0),
            MaskFrame::new(std::slice::from_ref(&mask), 2.5, (8, 1), 1.0)
        );
        assert_eq!(
            MaskFrame::new(std::slice::from_ref(&mask), 5.0, (8, 1), 1.0),
            MaskFrame::new(std::slice::from_ref(&mask), 6.0, (8, 1), 1.0)
        );
    }

    #[test]
    fn a_large_source_gets_a_smaller_plane() {
        let mask = ClipMask::new(MaskShape::Rectangle, vec![(0.0, 0.0), (0.5, 1.0)]);
        let plane = plane(&[mask], (3_840, 2_160), 0.5);
        assert_eq!((plane.width, plane.height), (MASK_EDGE, 720));
        assert_eq!(plane.sample(100.0, 100.0), 1.0);
        assert_eq!(plane.sample(3_000.0, 100.0), 0.0);
    }
}

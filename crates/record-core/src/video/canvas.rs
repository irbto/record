//! Where the captured picture lands on the encoded canvas, and the sampling
//! maps that scale it there.
//!
//! The recording has an output canvas, as a streaming suite has: the crop of
//! the desktop is one source drawn into it at a rectangle of its own, and
//! the overlay layers are placed on the canvas around or over it. The maps
//! are built once per recording, so a frame only reads them.

use std::ops::Range;

use super::FitMode;

/// A rectangle on the canvas in canvas pixels. It may reach past the edges
/// of the canvas; what lies outside is not drawn.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct ScreenRect {
    /// Left edge.
    pub x: i32,
    /// Top edge.
    pub y: i32,
    /// Width, at least one pixel to draw anything.
    pub width: u32,
    /// Height, at least one pixel to draw anything.
    pub height: u32,
}

/// Places a crop of `crop_width` × `crop_height` on a canvas by a fit mode,
/// centred: `Contain` letterboxes, `Cover` overflows, `Stretch` fills.
pub fn fit_screen(
    crop_width: u32,
    crop_height: u32,
    canvas_width: u32,
    canvas_height: u32,
    fit: FitMode,
) -> ScreenRect {
    let (cw, ch) = (f64::from(crop_width.max(1)), f64::from(crop_height.max(1)));
    let (vw, vh) = (f64::from(canvas_width), f64::from(canvas_height));
    let (width, height) = match fit {
        FitMode::Stretch => (vw, vh),
        FitMode::Contain => {
            let scale = (vw / cw).min(vh / ch);
            (cw * scale, ch * scale)
        }
        FitMode::Cover => {
            let scale = (vw / cw).max(vh / ch);
            (cw * scale, ch * scale)
        }
        FitMode::Native => (cw, ch),
    };
    let (width, height) = (width.round() as u32, height.round() as u32);
    ScreenRect {
        x: ((i64::from(canvas_width) - i64::from(width)) / 2) as i32,
        y: ((i64::from(canvas_height) - i64::from(height)) / 2) as i32,
        width,
        height,
    }
}

/// One canvas column or row sampled from the crop: the two source pixels
/// around it, the weight of the second in 1/256, and the nearest pixel.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct Tap {
    /// First source pixel, in pixels of the whole desktop surface.
    pub(super) first: u32,
    /// Second source pixel, the same as `first` at the far edge.
    pub(super) second: u32,
    /// Weight of `second`, 0 to 256.
    pub(super) weight: u32,
    /// The nearest pixel of the crop, counted from the crop's edge, for the pointer.
    pub(super) nearest: u32,
}

/// The precomputed scaling of a crop into its rectangle on the canvas.
pub(super) struct ScreenMap {
    /// Canvas width in pixels.
    pub(super) canvas_width: u32,
    /// Canvas height in pixels.
    pub(super) canvas_height: u32,
    /// The canvas columns that the picture covers.
    pub(super) columns: Range<usize>,
    /// The canvas rows that the picture covers.
    pub(super) rows: Range<usize>,
    /// One tap per covered column.
    pub(super) column_taps: Vec<Tap>,
    /// One tap per covered row.
    pub(super) row_taps: Vec<Tap>,
}

/// The taps of one axis: the covered canvas range and one tap per position.
fn taps(
    crop_start: u32,
    crop_length: u32,
    start: i32,
    length: u32,
    canvas: u32,
) -> (Range<usize>, Vec<Tap>) {
    let from = i64::from(start).clamp(0, i64::from(canvas)) as usize;
    let to = (i64::from(start) + i64::from(length)).clamp(0, i64::from(canvas)) as usize;
    if length == 0 || crop_length == 0 || to <= from {
        return (0..0, Vec::new());
    }
    let scale = f64::from(crop_length) / f64::from(length);
    let last = f64::from(crop_length - 1);
    let taps = (from..to)
        .map(|position| {
            let inside = (position as i64 - i64::from(start)) as f64 + 0.5;
            let source = (inside * scale - 0.5).clamp(0.0, last);
            let first = source.floor();
            let weight = ((source - first) * 256.0).round() as u32;
            let first = first as u32;
            Tap {
                first: crop_start + first,
                second: crop_start + (first + 1).min(crop_length - 1),
                weight: weight.min(256),
                nearest: ((inside * scale).floor() as u32).min(crop_length - 1),
            }
        })
        .collect();
    (from..to, taps)
}

impl ScreenMap {
    /// Builds the maps of a crop (left, top, width, height on the desktop)
    /// drawn at `screen` on a canvas of `canvas_width` × `canvas_height`.
    pub(super) fn new(
        crop: (u32, u32, u32, u32),
        canvas_width: u32,
        canvas_height: u32,
        screen: ScreenRect,
    ) -> Self {
        let (columns, column_taps) = taps(crop.0, crop.2, screen.x, screen.width, canvas_width);
        let (rows, row_taps) = taps(crop.1, crop.3, screen.y, screen.height, canvas_height);
        Self {
            canvas_width,
            canvas_height,
            columns,
            rows,
            column_taps,
            row_taps,
        }
    }

    /// True when the picture is the crop unscaled on a canvas of its size,
    /// which the plain conversion does faster.
    pub(super) fn is_identity(
        crop_width: u32,
        crop_height: u32,
        canvas_width: u32,
        canvas_height: u32,
        screen: ScreenRect,
    ) -> bool {
        (canvas_width, canvas_height) == (crop_width, crop_height)
            && screen
                == ScreenRect {
                    x: 0,
                    y: 0,
                    width: crop_width,
                    height: crop_height,
                }
    }

    /// The tap of a canvas row, when the picture covers it.
    #[inline]
    pub(super) fn row(&self, row: usize) -> Option<&Tap> {
        row.checked_sub(self.rows.start)
            .and_then(|inside| self.row_taps.get(inside))
    }
}

/// Samples one pixel of two mapped BGRA rows between two columns, as
/// `[red, green, blue]`.
///
/// # Safety
///
/// Both rows must hold the pixels `column.first` and `column.second`.
#[inline]
pub(super) unsafe fn sample(
    top: *const u8,
    bottom: *const u8,
    column: &Tap,
    row_weight: u32,
) -> [f32; 3] {
    let (a, b) = (column.first as usize * 4, column.second as usize * 4);
    let wx = column.weight;
    let wy = row_weight;
    let mut out = [0.0_f32; 3];
    for (channel, value) in [2_usize, 1, 0].into_iter().zip(out.iter_mut()) {
        let (top_a, top_b, bottom_a, bottom_b) = unsafe {
            (
                u32::from(*top.add(a + channel)),
                u32::from(*top.add(b + channel)),
                u32::from(*bottom.add(a + channel)),
                u32::from(*bottom.add(b + channel)),
            )
        };
        let upper = top_a * (256 - wx) + top_b * wx;
        let lower = bottom_a * (256 - wx) + bottom_b * wx;
        *value = ((upper * (256 - wy) + lower * wy + 32_768) >> 16) as f32;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn contain_letterboxes_and_centres() {
        // A 4:3 region on a 16:9 canvas has bars left and right.
        let rect = fit_screen(1440, 1080, 1920, 1080, FitMode::Contain);
        assert_eq!(
            rect,
            ScreenRect {
                x: 240,
                y: 0,
                width: 1440,
                height: 1080
            }
        );
        // A wide region on a tall canvas has bars above and below.
        let rect = fit_screen(1920, 1080, 1080, 1920, FitMode::Contain);
        assert_eq!((rect.width, rect.height), (1080, 608));
        assert_eq!((rect.x, rect.y), (0, 656));
        // The same aspect fills exactly.
        let rect = fit_screen(1280, 720, 1920, 1080, FitMode::Contain);
        assert_eq!(
            rect,
            ScreenRect {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080
            }
        );
    }

    #[test]
    fn cover_and_stretch_fill_the_canvas() {
        let cover = fit_screen(1440, 1080, 1920, 1080, FitMode::Cover);
        assert_eq!((cover.width, cover.height), (1920, 1440));
        assert_eq!((cover.x, cover.y), (0, -180));
        let stretch = fit_screen(1440, 1080, 1920, 1080, FitMode::Stretch);
        assert_eq!(
            stretch,
            ScreenRect {
                x: 0,
                y: 0,
                width: 1920,
                height: 1080
            }
        );
    }

    #[test]
    fn a_doubled_crop_maps_two_columns_to_each_source_pixel() {
        // A 4 pixel wide crop at column 10, doubled into 8 canvas columns at 2.
        let map = ScreenMap::new(
            (10, 0, 4, 2),
            12,
            4,
            ScreenRect {
                x: 2,
                y: 0,
                width: 8,
                height: 4,
            },
        );
        assert_eq!(map.columns, 2..10);
        assert_eq!(map.rows, 0..4);
        let nearest: Vec<u32> = map.column_taps.iter().map(|tap| tap.nearest).collect();
        assert_eq!(nearest, vec![0, 0, 1, 1, 2, 2, 3, 3]);
        // The first column clamps to the edge; the next ones blend.
        assert_eq!(
            (map.column_taps[0].first, map.column_taps[0].weight),
            (10, 0)
        );
        assert_eq!(
            (
                map.column_taps[1].first,
                map.column_taps[1].second,
                map.column_taps[1].weight
            ),
            (10, 11, 64)
        );
        assert_eq!(
            (map.column_taps[7].first, map.column_taps[7].second),
            (13, 13)
        );
    }

    #[test]
    fn a_rectangle_past_the_canvas_is_clipped() {
        let map = ScreenMap::new(
            (0, 0, 100, 100),
            50,
            50,
            ScreenRect {
                x: -25,
                y: 40,
                width: 100,
                height: 100,
            },
        );
        assert_eq!(map.columns, 0..50);
        assert_eq!(map.rows, 40..50);
        // Column 0 of the canvas is column 25 of the picture.
        assert_eq!(map.column_taps[0].nearest, 25);
        assert!(map.row(39).is_none());
        assert_eq!(map.row(40).map(|tap| tap.nearest), Some(0));
        let off = ScreenMap::new(
            (0, 0, 10, 10),
            50,
            50,
            ScreenRect {
                x: 60,
                y: 0,
                width: 10,
                height: 10,
            },
        );
        assert!(off.column_taps.is_empty());
    }

    #[test]
    fn identity_is_only_the_crop_at_its_own_size() {
        let full = ScreenRect {
            x: 0,
            y: 0,
            width: 800,
            height: 600,
        };
        assert!(ScreenMap::is_identity(800, 600, 800, 600, full));
        assert!(!ScreenMap::is_identity(800, 600, 1920, 1080, full));
        assert!(!ScreenMap::is_identity(
            800,
            600,
            800,
            600,
            ScreenRect { x: 2, ..full }
        ));
    }

    #[test]
    fn sampling_blends_the_four_neighbours() {
        // Two rows of two BGRA pixels: red 0 and 200 on top, 100 and 100 below.
        let top = [0_u8, 0, 0, 255, 0, 0, 200, 255];
        let bottom = [0_u8, 0, 100, 255, 0, 0, 100, 255];
        let tap = Tap {
            first: 0,
            second: 1,
            weight: 128,
            nearest: 0,
        };
        let [red, green, blue] = unsafe { sample(top.as_ptr(), bottom.as_ptr(), &tap, 128) };
        assert_eq!((red, green, blue), (100.0, 0.0, 0.0));
        let [red, ..] = unsafe { sample(top.as_ptr(), bottom.as_ptr(), &tap, 0) };
        assert_eq!(red, 100.0);
        let edge = Tap { weight: 0, ..tap };
        let [red, ..] = unsafe { sample(top.as_ptr(), bottom.as_ptr(), &edge, 256) };
        assert_eq!(red, 100.0);
    }
}

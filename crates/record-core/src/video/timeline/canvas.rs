//! The canvas that the layers of one frame composite into.

use std::thread;

use super::super::{
    mask::MaskPlane,
    sources::{Picture, Pixels},
};

use super::{ClipTransform, Crop, Look, Mapping, mapping};

/// Canvases with fewer pixels than this draw on one thread.
const PARALLEL_PIXELS: usize = 65_536;

/// One picture to draw, with its place and look.
pub(crate) struct Layer<'a> {
    /// The picture.
    pub(crate) picture: &'a Picture,
    /// The edges cut from it.
    pub(crate) crop: Crop,
    /// Where it sits.
    pub(crate) transform: ClipTransform,
    /// Opacity from 0 to 1.
    pub(crate) alpha: f32,
    /// 1 is the picture as it is, 0 is black.
    pub(crate) brightness: f32,
    /// The alpha of its masks in picture space, if it has any.
    pub(crate) mask: Option<&'a MaskPlane>,
}

/// An opaque BGRA picture that layers draw over.
pub(crate) struct Canvas {
    pub(super) width: usize,
    pub(super) height: usize,
    pub(super) bgra: Vec<u8>,
}

/// The number of threads for a canvas of a size.
fn worker_count(pixels: usize) -> usize {
    if pixels < PARALLEL_PIXELS {
        1
    } else {
        thread::available_parallelism().map_or(4, |count| count.get().min(16))
    }
}

/// Converts full-range BT.709 YCbCr to `[blue, green, red]`, the inverse of
/// the conversion the recorder encodes with.
#[inline]
fn bgr_from_yuv(y: f32, u: f32, v: f32) -> [f32; 3] {
    let (u, v) = (u - 128.0, v - 128.0);
    [y + 1.8556 * u, y - 0.1873 * u - 0.4681 * v, y + 1.5748 * v]
        .map(|value| value.clamp(0.0, 255.0))
}

/// Samples NV12 at a picture point: luma bilinear, chroma nearest.
#[inline]
fn sample_nv12(
    data: &[u8],
    width: usize,
    chroma: usize,
    crop: [i32; 4],
    x: f32,
    y: f32,
) -> [f32; 4] {
    let fx = x - 0.5;
    let fy = y - 0.5;
    let (x0, y0) = (fx.floor(), fy.floor());
    let (tx, ty) = (fx - x0, fy - y0);
    let column = |value: i32| value.clamp(crop[0], crop[2] - 1) as usize;
    let row = |value: i32| value.clamp(crop[1], crop[3] - 1) as usize;
    let (left, right) = (column(x0 as i32), column(x0 as i32 + 1));
    let (top, bottom) = (row(y0 as i32), row(y0 as i32 + 1));
    let luma = |column: usize, row: usize| f32::from(data[row * width + column]);
    let upper = luma(left, top) + (luma(right, top) - luma(left, top)) * tx;
    let lower = luma(left, bottom) + (luma(right, bottom) - luma(left, bottom)) * tx;
    let value = upper + (lower - upper) * ty;
    let chroma_x = (column(x as i32) / 2) * 2;
    let chroma_y = row(y as i32) / 2;
    let offset = chroma + chroma_y * width + chroma_x;
    let [blue, green, red] =
        bgr_from_yuv(value, f32::from(data[offset]), f32::from(data[offset + 1]));
    [blue, green, red, 1.0]
}

/// Samples straight-alpha BGRA at a picture point, bilinear with the alpha
/// weighing the colors.
#[inline]
fn sample_bgra(data: &[u8], width: usize, crop: [i32; 4], x: f32, y: f32) -> [f32; 4] {
    let fx = x - 0.5;
    let fy = y - 0.5;
    let (x0, y0) = (fx.floor(), fy.floor());
    let (tx, ty) = (fx - x0, fy - y0);
    let column = |value: i32| value.clamp(crop[0], crop[2] - 1) as usize;
    let row = |value: i32| value.clamp(crop[1], crop[3] - 1) as usize;
    let taps = [
        (column(x0 as i32), row(y0 as i32), (1.0 - tx) * (1.0 - ty)),
        (column(x0 as i32 + 1), row(y0 as i32), tx * (1.0 - ty)),
        (column(x0 as i32), row(y0 as i32 + 1), (1.0 - tx) * ty),
        (column(x0 as i32 + 1), row(y0 as i32 + 1), tx * ty),
    ];
    let mut sum = [0.0_f32; 4];
    for (column, row, weight) in taps {
        let pixel = &data[(row * width + column) * 4..(row * width + column) * 4 + 4];
        let alpha = f32::from(pixel[3]) * weight;
        sum[0] += f32::from(pixel[0]) * alpha;
        sum[1] += f32::from(pixel[1]) * alpha;
        sum[2] += f32::from(pixel[2]) * alpha;
        sum[3] += alpha;
    }
    if sum[3] <= 0.0 {
        return [0.0; 4];
    }
    [
        sum[0] / sum[3],
        sum[1] / sum[3],
        sum[2] / sum[3],
        sum[3] / 255.0,
    ]
}

/// Draws the rows of one band of the canvas.
fn draw_band(
    band: &mut [u8],
    first_row: usize,
    width: usize,
    map: &Mapping,
    (look, mask): (Look, Option<&MaskPlane>),
    sample: impl Fn(f32, f32) -> [f32; 4],
) {
    let bounds = map.crop.map(|value| value as f32);
    for (offset, row) in band.chunks_exact_mut(width * 4).enumerate() {
        let y = (first_row + offset) as f32;
        let (row_x, row_y) = (map.b * y + map.c, map.e * y + map.f);
        for x in map.columns.0..map.columns.1 {
            let (source_x, source_y) = if let Some((inverse, front)) = &map.projective {
                let (dx, dy) = (x as f64 + 0.5, first_row as f64 + offset as f64 + 0.5);
                let w = inverse[6] * dx + inverse[7] * dy + inverse[8];
                if w.abs() < 1e-12 {
                    continue;
                }
                let sx = (inverse[0] * dx + inverse[1] * dy + inverse[2]) / w;
                let sy = (inverse[3] * dx + inverse[4] * dy + inverse[5]) / w;
                if front[0] * sx + front[1] * sy + front[2] <= 0.0 {
                    continue;
                }
                (sx as f32, sy as f32)
            } else {
                let column = x as f32;
                (map.a * column + row_x, map.d * column + row_y)
            };
            if source_x < bounds[0]
                || source_x >= bounds[2]
                || source_y < bounds[1]
                || source_y >= bounds[3]
            {
                continue;
            }
            let kept = mask.map_or(1.0, |mask| mask.sample(source_x, source_y));
            if kept <= 0.0 {
                continue;
            }
            let [blue, green, red, alpha] = sample(source_x, source_y);
            let alpha = alpha * look.alpha * kept;
            if alpha <= 0.0 {
                continue;
            }
            let pixel = &mut row[x * 4..x * 4 + 3];
            for (target, value) in pixel.iter_mut().zip([blue, green, red]) {
                let base = f32::from(*target);
                *target = (base + (value * look.brightness - base) * alpha)
                    .round()
                    .clamp(0.0, 255.0) as u8;
            }
        }
    }
}

impl Canvas {
    /// A black canvas.
    pub(crate) fn new(width: u32, height: u32) -> Self {
        let (width, height) = (width.max(1) as usize, height.max(1) as usize);
        let mut canvas = Self {
            width,
            height,
            bgra: vec![0; width * height * 4],
        };
        canvas.clear();
        canvas
    }

    /// Paints the canvas black.
    pub(crate) fn clear(&mut self) {
        for pixel in self.bgra.as_chunks_mut::<4>().0 {
            *pixel = [0, 0, 0, 255];
        }
    }

    /// One pixel as BGRA.
    #[cfg(test)]
    pub(crate) fn pixel(&self, x: usize, y: usize) -> [u8; 4] {
        let offset = (y * self.width + x) * 4;
        [
            self.bgra[offset],
            self.bgra[offset + 1],
            self.bgra[offset + 2],
            self.bgra[offset + 3],
        ]
    }

    /// Draws a layer over what the canvas holds.
    pub(crate) fn draw(&mut self, layer: &Layer<'_>) {
        if layer.alpha <= 0.0 {
            return;
        }
        let picture = layer.picture;
        let Some(map) = mapping(
            (picture.width, picture.height),
            &layer.crop,
            &layer.transform,
            (self.width, self.height),
        ) else {
            return;
        };
        let look = Look {
            alpha: layer.alpha.min(1.0),
            brightness: layer.brightness.clamp(0.0, 1.0),
        };
        let mask = layer.mask;
        let width = self.width;
        let picture_width = picture.width as usize;
        let chroma = picture_width * picture.height as usize;
        let rows = &mut self.bgra[map.rows.0 * width * 4..map.rows.1 * width * 4];
        let workers = worker_count((map.rows.1 - map.rows.0) * width);
        let band = (map.rows.1 - map.rows.0).div_ceil(workers).max(1);
        thread::scope(|scope| {
            for (index, chunk) in rows.chunks_mut(band * width * 4).enumerate() {
                let first_row = map.rows.0 + index * band;
                let map = &map;
                let mut work = move || match &picture.pixels {
                    Pixels::Nv12(data) => {
                        draw_band(chunk, first_row, width, map, (look, mask), |x, y| {
                            sample_nv12(data, picture_width, chroma, map.crop, x, y)
                        })
                    }
                    Pixels::Bgra(data) => {
                        draw_band(chunk, first_row, width, map, (look, mask), |x, y| {
                            sample_bgra(data, picture_width, map.crop, x, y)
                        })
                    }
                };
                if workers == 1 {
                    work();
                } else {
                    scope.spawn(work);
                }
            }
        });
    }

    /// The canvas as packed RGB.
    pub(crate) fn rgb(&self) -> Vec<u8> {
        self.bgra
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|pixel| [pixel[2], pixel[1], pixel[0]])
            .collect()
    }

    /// Converts the canvas to NV12 (BT.709, full range, as the recorder
    /// writes). The size must be even.
    pub(crate) fn nv12_into(&self, out: &mut Vec<u8>) {
        let (width, height) = (self.width, self.height);
        out.resize(width * height * 3 / 2, 0);
        let (luma, chroma) = out.split_at_mut(width * height);
        let pairs = height / 2;
        let workers = worker_count(width * height);
        let band = pairs.div_ceil(workers).max(1);
        let bgra = &self.bgra;
        thread::scope(|scope| {
            for (index, (luma, chroma)) in luma
                .chunks_mut(band * 2 * width)
                .zip(chroma.chunks_mut(band * width))
                .enumerate()
            {
                let mut work = move || {
                    let first_pair = index * band;
                    for (pair, chroma_row) in chroma.chunks_exact_mut(width).enumerate() {
                        let row = (first_pair + pair) * 2;
                        let mut sums = vec![[0.0_f32; 3]; width / 2];
                        for line in 0..2 {
                            let source =
                                &bgra[(row + line) * width * 4..(row + line + 1) * width * 4];
                            let target =
                                &mut luma[(pair * 2 + line) * width..(pair * 2 + line + 1) * width];
                            for (column, (pixel, luma)) in source
                                .as_chunks::<4>()
                                .0
                                .iter()
                                .zip(target.iter_mut())
                                .enumerate()
                            {
                                let (blue, green, red) = (
                                    f32::from(pixel[0]),
                                    f32::from(pixel[1]),
                                    f32::from(pixel[2]),
                                );
                                *luma = (0.2126 * red + 0.7152 * green + 0.0722 * blue)
                                    .round()
                                    .clamp(0.0, 255.0)
                                    as u8;
                                let sum = &mut sums[column / 2];
                                sum[0] += blue;
                                sum[1] += green;
                                sum[2] += red;
                            }
                        }
                        for (sum, target) in sums.iter().zip(chroma_row.as_chunks_mut::<2>().0) {
                            let [blue, green, red] = sum.map(|value| value / 4.0);
                            let cb = -0.1146 * red - 0.3854 * green + 0.5 * blue + 128.0;
                            let cr = 0.5 * red - 0.4542 * green - 0.0458 * blue + 128.0;
                            target[0] = cb.round().clamp(0.0, 255.0) as u8;
                            target[1] = cr.round().clamp(0.0, 255.0) as u8;
                        }
                    }
                };
                if workers == 1 {
                    work();
                } else {
                    scope.spawn(work);
                }
            }
        });
    }
}

//! The mouse pointer in screen recordings.
//!
//! Desktop Duplication leaves the pointer out of the desktop image and
//! reports it apart: a position with each frame that moved it, and a shape
//! when the shape changed. This module decodes the three DXGI shape kinds
//! into one form, keeps the newest shape and position, and blends the
//! pointer over a crop pixel the way Windows draws it.

use std::sync::Arc;

/// `DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MONOCHROME`: 1 bpp AND mask over XOR mask.
pub(crate) const SHAPE_MONOCHROME: u32 = 1;
/// `DXGI_OUTDUPL_POINTER_SHAPE_TYPE_COLOR`: 32 bpp BGRA with alpha.
pub(crate) const SHAPE_COLOR: u32 = 2;
/// `DXGI_OUTDUPL_POINTER_SHAPE_TYPE_MASKED_COLOR`: 32 bpp BGR, the alpha
/// byte says copy (0) or XOR with the screen (0xFF).
pub(crate) const SHAPE_MASKED_COLOR: u32 = 4;

/// One pointer pixel. `invert` XORs the screen with `rgb`; otherwise `rgb`
/// is blended over the screen with straight `alpha`.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub(crate) struct CursorPixel {
    /// Red, green, blue.
    pub(crate) rgb: [u8; 3],
    /// Coverage from 0 (none) to 255 (opaque) when not inverting.
    pub(crate) alpha: u8,
    /// XOR the screen with `rgb` instead of blending.
    pub(crate) invert: bool,
}

impl CursorPixel {
    const CLEAR: Self = Self {
        rgb: [0; 3],
        alpha: 0,
        invert: false,
    };

    const fn shows(self) -> bool {
        self.alpha > 0 || self.invert
    }
}

/// A decoded pointer shape.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct CursorShape {
    /// Width in pixels.
    pub(crate) width: usize,
    /// Height in pixels.
    pub(crate) height: usize,
    /// Row-major pixels.
    pub(crate) pixels: Vec<CursorPixel>,
}

impl CursorShape {
    /// Decodes a DXGI pointer shape buffer. `height` is the height DXGI
    /// reports; a monochrome shape holds two masks in it. Answers `None`
    /// for an unknown kind, a short buffer, or a shape with nothing visible.
    pub(crate) fn decode(
        kind: u32,
        width: u32,
        height: u32,
        pitch: u32,
        data: &[u8],
    ) -> Option<Self> {
        let (width, height, pitch) = (width as usize, height as usize, pitch as usize);
        if width == 0 || height == 0 || width > 512 || height > 1024 {
            return None;
        }
        let pixels: Vec<CursorPixel> = match kind {
            SHAPE_COLOR | SHAPE_MASKED_COLOR => {
                if pitch < width * 4 || data.len() < pitch * (height - 1) + width * 4 {
                    return None;
                }
                let masked = kind == SHAPE_MASKED_COLOR;
                (0..height)
                    .flat_map(|y| (0..width).map(move |x| (y, x)))
                    .map(|(y, x)| {
                        let at = y * pitch + x * 4;
                        let rgb = [data[at + 2], data[at + 1], data[at]];
                        let alpha = data[at + 3];
                        if !masked {
                            CursorPixel {
                                rgb,
                                alpha,
                                invert: false,
                            }
                        } else if alpha == 0 {
                            CursorPixel {
                                rgb,
                                alpha: 255,
                                invert: false,
                            }
                        } else if rgb == [0; 3] {
                            // XOR with black leaves the screen as it is.
                            CursorPixel::CLEAR
                        } else {
                            CursorPixel {
                                rgb,
                                alpha: 0,
                                invert: true,
                            }
                        }
                    })
                    .collect()
            }
            SHAPE_MONOCHROME => {
                let rows = height / 2;
                if rows == 0 || pitch * 8 < width || data.len() < pitch * height {
                    return None;
                }
                let bit = |y: usize, x: usize| data[y * pitch + x / 8] >> (7 - x % 8) & 1 == 1;
                let shape: Vec<CursorPixel> = (0..rows)
                    .flat_map(|y| (0..width).map(move |x| (y, x)))
                    .map(|(y, x)| match (bit(y, x), bit(y + rows, x)) {
                        (false, false) => CursorPixel {
                            rgb: [0; 3],
                            alpha: 255,
                            invert: false,
                        },
                        (false, true) => CursorPixel {
                            rgb: [255; 3],
                            alpha: 255,
                            invert: false,
                        },
                        (true, false) => CursorPixel::CLEAR,
                        (true, true) => CursorPixel {
                            rgb: [255; 3],
                            alpha: 0,
                            invert: true,
                        },
                    })
                    .collect();
                return shape.iter().any(|pixel| pixel.shows()).then_some(Self {
                    width,
                    height: rows,
                    pixels: shape,
                });
            }
            _ => return None,
        };
        pixels.iter().any(|pixel| pixel.shows()).then_some(Self {
            width,
            height,
            pixels,
        })
    }
}

/// Blends one pointer pixel over an opaque `[red, green, blue]`.
#[inline]
pub(crate) fn apply_pixel(base: [f32; 3], pixel: CursorPixel) -> [f32; 3] {
    if pixel.invert {
        let xor = |value: f32, mask: u8| f32::from((value.clamp(0.0, 255.0).round() as u8) ^ mask);
        return [
            xor(base[0], pixel.rgb[0]),
            xor(base[1], pixel.rgb[1]),
            xor(base[2], pixel.rgb[2]),
        ];
    }
    if pixel.alpha == 0 {
        return base;
    }
    let alpha = f32::from(pixel.alpha) / 255.0;
    let keep = 1.0 - alpha;
    [
        base[0].mul_add(keep, f32::from(pixel.rgb[0]) * alpha),
        base[1].mul_add(keep, f32::from(pixel.rgb[1]) * alpha),
        base[2].mul_add(keep, f32::from(pixel.rgb[2]) * alpha),
    ]
}

/// The newest pointer the duplication reported: shape, place, visibility.
#[derive(Clone, Debug, Default)]
pub(crate) struct CursorState {
    /// The last shape; DXGI sends it only when it changes.
    shape: Option<Arc<CursorShape>>,
    /// Left of the shape on the duplicated output, in its pixels.
    x: i32,
    /// Top of the shape on the duplicated output, in its pixels.
    y: i32,
    /// False while the pointer is hidden or on another output.
    visible: bool,
}

impl CursorState {
    /// Takes a new position. DXGI gives the top-left of the shape, so the
    /// hot spot is already accounted for.
    pub(crate) fn moved(&mut self, x: i32, y: i32, visible: bool) {
        self.x = x;
        self.y = y;
        self.visible = visible;
    }

    /// Takes a new shape; an undecodable one hides the pointer until the next.
    pub(crate) fn reshaped(&mut self, shape: Option<CursorShape>) {
        self.shape = shape.map(Arc::new);
    }

    /// The pointer placed in crop coordinates, or `None` when it does not show.
    pub(crate) fn layer(&self, crop_left: u32, crop_top: u32) -> Option<CursorLayer<'_>> {
        let shape = self.shape.as_deref().filter(|_| self.visible)?;
        Some(CursorLayer {
            shape,
            x: i64::from(self.x) - i64::from(crop_left),
            y: i64::from(self.y) - i64::from(crop_top),
        })
    }
}

/// A pointer shape at a place in the crop. The place may be partly or
/// wholly outside the crop.
#[derive(Clone, Copy, Debug)]
pub(crate) struct CursorLayer<'a> {
    shape: &'a CursorShape,
    /// Left of the shape in crop pixels.
    x: i64,
    /// Top of the shape in crop pixels.
    y: i64,
}

impl<'a> CursorLayer<'a> {
    /// Places a shape directly, for tests and callers that know the crop place.
    #[cfg(test)]
    pub(crate) const fn at(shape: &'a CursorShape, x: i64, y: i64) -> Self {
        Self { shape, x, y }
    }

    /// The shape row on crop row `row`, if the pointer covers it.
    #[inline]
    pub(crate) fn row(&self, row: usize) -> Option<CursorRow<'a>> {
        let local = row as i64 - self.y;
        if local < 0 || local >= self.shape.height as i64 {
            return None;
        }
        let start = local as usize * self.shape.width;
        Some(CursorRow {
            x: self.x,
            pixels: &self.shape.pixels[start..start + self.shape.width],
        })
    }

    /// Blends the pointer over one crop pixel.
    #[inline]
    pub(crate) fn apply(&self, base: [f32; 3], column: usize, row: usize) -> [f32; 3] {
        self.row(row).map_or(base, |on| on.apply(base, column))
    }
}

/// One row of the pointer, placed at crop column `x`.
#[derive(Clone, Copy, Debug)]
pub(crate) struct CursorRow<'a> {
    x: i64,
    pixels: &'a [CursorPixel],
}

impl CursorRow<'_> {
    /// Blends the pointer over crop column `column` of this row.
    #[inline]
    pub(crate) fn apply(&self, base: [f32; 3], column: usize) -> [f32; 3] {
        let local = column as i64 - self.x;
        if local < 0 {
            return base;
        }
        match self.pixels.get(local as usize) {
            Some(pixel) => apply_pixel(base, *pixel),
            None => base,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bgra(pixels: &[[u8; 4]]) -> Vec<u8> {
        pixels.iter().flatten().copied().collect()
    }

    #[test]
    fn a_colour_shape_blends_with_straight_alpha() {
        // 2 x 1: opaque red, half-transparent green (BGRA in the buffer).
        let data = bgra(&[[0, 0, 255, 255], [0, 255, 0, 128]]);
        let shape = CursorShape::decode(SHAPE_COLOR, 2, 1, 8, &data).unwrap();
        assert_eq!(
            shape.pixels[0],
            CursorPixel {
                rgb: [255, 0, 0],
                alpha: 255,
                invert: false
            }
        );
        let layer = CursorLayer::at(&shape, 0, 0);
        assert_eq!(layer.apply([10.0, 20.0, 30.0], 0, 0), [255.0, 0.0, 0.0]);
        let half = layer.apply([0.0, 0.0, 200.0], 1, 0);
        let alpha = 128.0 / 255.0;
        assert!((half[1] - 255.0 * alpha).abs() < 0.01);
        assert!((half[2] - 200.0 * (1.0 - alpha)).abs() < 0.01);
    }

    #[test]
    fn a_masked_shape_copies_or_inverts() {
        // Copy white, XOR with white, XOR with black (no change).
        let data = bgra(&[[255, 255, 255, 0], [255, 255, 255, 255], [0, 0, 0, 255]]);
        let shape = CursorShape::decode(SHAPE_MASKED_COLOR, 3, 1, 12, &data).unwrap();
        let layer = CursorLayer::at(&shape, 0, 0);
        let base = [10.0, 100.0, 250.0];
        assert_eq!(layer.apply(base, 0, 0), [255.0, 255.0, 255.0]);
        assert_eq!(layer.apply(base, 1, 0), [245.0, 155.0, 5.0]);
        assert_eq!(layer.apply(base, 2, 0), base);
    }

    #[test]
    fn a_monochrome_shape_reads_both_masks() {
        // 4 wide, 1 row: AND mask 0b0011, XOR mask 0b0101 (MSB first).
        // Pixels: (and 0, xor 0) black, (0,1) white, (1,0) clear, (1,1) invert.
        let data = [0b0011_0000, 0b0101_0000];
        let shape = CursorShape::decode(SHAPE_MONOCHROME, 4, 2, 1, &data).unwrap();
        assert_eq!(shape.height, 1);
        let layer = CursorLayer::at(&shape, 0, 0);
        let base = [40.0, 80.0, 120.0];
        assert_eq!(layer.apply(base, 0, 0), [0.0, 0.0, 0.0]);
        assert_eq!(layer.apply(base, 1, 0), [255.0, 255.0, 255.0]);
        assert_eq!(layer.apply(base, 2, 0), base);
        assert_eq!(layer.apply(base, 3, 0), [215.0, 175.0, 135.0]);
    }

    #[test]
    fn bad_or_empty_shapes_are_refused() {
        assert!(CursorShape::decode(SHAPE_COLOR, 2, 2, 8, &[0; 10]).is_none());
        assert!(
            CursorShape::decode(SHAPE_COLOR, 1, 1, 4, &[9, 9, 9, 0]).is_none(),
            "nothing visible"
        );
        assert!(
            CursorShape::decode(SHAPE_MONOCHROME, 8, 2, 1, &[0xFF, 0x00]).is_none(),
            "all clear"
        );
        assert!(CursorShape::decode(99, 1, 1, 4, &[0, 0, 0, 255]).is_none());
        assert!(CursorShape::decode(SHAPE_COLOR, 0, 1, 4, &[]).is_none());
    }

    #[test]
    fn the_pointer_lands_at_its_place_minus_the_crop() {
        let data = bgra(&[[255, 255, 255, 255]; 4]);
        let shape = CursorShape::decode(SHAPE_COLOR, 2, 2, 8, &data).unwrap();
        let mut state = CursorState::default();
        state.reshaped(Some(shape));
        state.moved(110, 52, true);
        let layer = state.layer(100, 50).unwrap();
        let black = [0.0; 3];
        // The shape covers crop columns 10..12 and rows 2..4.
        assert_eq!(layer.apply(black, 10, 2), [255.0; 3]);
        assert_eq!(layer.apply(black, 11, 3), [255.0; 3]);
        assert_eq!(layer.apply(black, 9, 2), black);
        assert_eq!(layer.apply(black, 12, 2), black);
        assert_eq!(layer.apply(black, 10, 1), black);
        assert_eq!(layer.apply(black, 10, 4), black);
        assert!(layer.row(1).is_none() && layer.row(4).is_none());
    }

    #[test]
    fn a_pointer_partly_left_of_or_above_the_crop_is_clipped() {
        let data = bgra(&[[255, 255, 255, 255]; 9]);
        let shape = CursorShape::decode(SHAPE_COLOR, 3, 3, 12, &data).unwrap();
        let mut state = CursorState::default();
        state.reshaped(Some(shape));
        // One pixel left of and above the crop: only the last two of each show.
        state.moved(99, 49, true);
        let layer = state.layer(100, 50).unwrap();
        let black = [0.0; 3];
        assert_eq!(layer.apply(black, 0, 0), [255.0; 3]);
        assert_eq!(layer.apply(black, 1, 1), [255.0; 3]);
        assert_eq!(layer.apply(black, 2, 0), black);
        assert_eq!(layer.apply(black, 0, 2), black);
    }

    #[test]
    fn a_hidden_or_shapeless_pointer_draws_nothing() {
        let mut state = CursorState::default();
        state.moved(0, 0, true);
        assert!(state.layer(0, 0).is_none(), "no shape yet");
        let shape = CursorShape::decode(SHAPE_COLOR, 1, 1, 4, &[0, 0, 0, 255]).unwrap();
        state.reshaped(Some(shape));
        assert!(state.layer(0, 0).is_some());
        state.moved(0, 0, false);
        assert!(state.layer(0, 0).is_none(), "hidden");
    }
}

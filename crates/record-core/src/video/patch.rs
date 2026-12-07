//! The live parts of a scene overlay: rectangles of pixels that the
//! interface replaces while a recording runs, such as a camera, a moving
//! picture, or a clock. The still part of the scene stays in
//! [`super::VideoOverlay`]; the patches are blended after it.
//!
//! The interface writes a slot from its own thread. The capture thread reads
//! the slots only when their generation changed, and never waits for the
//! lock: a frame that finds it held keeps the patches it had.

use std::sync::{
    Arc, Mutex,
    atomic::{AtomicU64, Ordering},
};

use anyhow::{Result, bail};

/// Most patch slots that one recording takes.
pub const PATCH_SLOTS: usize = 8;

/// One rectangle of straight-alpha RGBA pixels over part of the recorded area.
pub struct VideoPatch {
    /// Width of the area that `x` and `width` measure, in pixels.
    pub frame_width: u32,
    /// Height of the area that `y` and `height` measure, in pixels.
    pub frame_height: u32,
    /// Left edge inside the area.
    pub x: u32,
    /// Top edge inside the area.
    pub y: u32,
    /// Width in pixels.
    pub width: u32,
    /// Height in pixels.
    pub height: u32,
    /// Row-major RGBA pixels of `width` × `height`.
    pixels: Vec<u8>,
    /// First and last visible column of every row, inside the patch; `None`
    /// for a fully transparent row.
    spans: Vec<Option<(u32, u32)>>,
}

impl std::fmt::Debug for VideoPatch {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("VideoPatch")
            .field("x", &self.x)
            .field("y", &self.y)
            .field("width", &self.width)
            .field("height", &self.height)
            .finish_non_exhaustive()
    }
}

/// Finds the visible span of every row of RGBA pixels.
fn spans_of(pixels: &[u8], width: usize) -> Vec<Option<(u32, u32)>> {
    pixels
        .chunks_exact(width * 4)
        .map(|row| {
            let (pixels, _) = row.as_chunks::<4>();
            let visible = |pixel: &[u8; 4]| pixel[3] > 0;
            let first = pixels.iter().position(visible)?;
            let last = pixels.iter().rposition(visible)?;
            Some((first as u32, last as u32))
        })
        .collect()
}

impl VideoPatch {
    /// Checks a patch and finds its visible spans.
    ///
    /// The patch must lie inside its area, and `pixels` must hold exactly
    /// `width` × `height` RGBA pixels.
    #[allow(clippy::too_many_arguments)]
    pub fn new(
        frame_width: u32,
        frame_height: u32,
        x: u32,
        y: u32,
        width: u32,
        height: u32,
        pixels: Vec<u8>,
    ) -> Result<Self> {
        if width == 0 || height == 0 || frame_width == 0 || frame_height == 0 {
            bail!("the patch has no pixels");
        }
        if u64::from(x) + u64::from(width) > u64::from(frame_width)
            || u64::from(y) + u64::from(height) > u64::from(frame_height)
        {
            bail!(
                "a patch of {width}×{height} at {x},{y} does not fit in {frame_width}×{frame_height}"
            );
        }
        if pixels.len() != width as usize * height as usize * 4 {
            bail!(
                "the patch holds {} bytes, not {} for {width}×{height} RGBA",
                pixels.len(),
                width as usize * height as usize * 4
            );
        }
        let spans = spans_of(&pixels, width as usize);
        Ok(Self {
            frame_width,
            frame_height,
            x,
            y,
            width,
            height,
            pixels,
            spans,
        })
    }

    /// True when any pixel shows.
    pub fn visible(&self) -> bool {
        self.spans.iter().any(Option::is_some)
    }

    /// Places the patch on a crop of `width` × `height`. When the crop has
    /// the size of the area the patch was drawn for, the same patch returns
    /// without a copy; otherwise it is scaled. `None` when nothing shows.
    pub(crate) fn fit(self: &Arc<Self>, width: u32, height: u32) -> Option<Arc<Self>> {
        if !self.visible() || width == 0 || height == 0 {
            return None;
        }
        if (self.frame_width, self.frame_height) == (width, height) {
            return Some(Arc::clone(self));
        }
        let scale_x = f64::from(width) / f64::from(self.frame_width);
        let scale_y = f64::from(height) / f64::from(self.frame_height);
        let left = (f64::from(self.x) * scale_x).floor() as u32;
        let top = (f64::from(self.y) * scale_y).floor() as u32;
        let right = ((f64::from(self.x + self.width) * scale_x).ceil() as u32).min(width);
        let bottom = ((f64::from(self.y + self.height) * scale_y).ceil() as u32).min(height);
        if right <= left || bottom <= top {
            return None;
        }
        let source = image::RgbaImage::from_raw(self.width, self.height, self.pixels.clone())?;
        let pixels = image::imageops::resize(
            &source,
            right - left,
            bottom - top,
            image::imageops::FilterType::Triangle,
        )
        .into_raw();
        Self::new(width, height, left, top, right - left, bottom - top, pixels)
            .ok()
            .filter(Self::visible)
            .map(Arc::new)
    }

    /// Returns the visible span of one crop row, in crop columns, with the
    /// column where the patch starts and its row of RGBA pixels.
    #[inline]
    pub(crate) fn row_span(&self, row: usize) -> Option<(usize, usize, usize, &[u8])> {
        let inside_row = row.checked_sub(self.y as usize)?;
        let (first, last) = (*self.spans.get(inside_row)?)?;
        let x = self.x as usize;
        let start = inside_row * self.width as usize * 4;
        let pixels = self.pixels.get(start..start + self.width as usize * 4)?;
        Some((x + first as usize, x + last as usize, x, pixels))
    }

    /// Returns the RGBA pixel over one crop position, when the patch shows there.
    #[cfg(test)]
    pub(crate) fn pixel_at(&self, row: usize, column: usize) -> Option<&[u8]> {
        let inside_row = row.checked_sub(self.y as usize)?;
        let (first, last) = (*self.spans.get(inside_row)?)?;
        let inside_column = column.checked_sub(self.x as usize)?;
        if inside_column < first as usize || inside_column > last as usize {
            return None;
        }
        let offset = (inside_row * self.width as usize + inside_column) * 4;
        self.pixels.get(offset..offset + 4)
    }
}

/// The patch slots of one recording, shared by the interface, which fills
/// them, and the capture thread, which reads them.
pub struct OverlayPatches {
    /// Counts every change, so the capture thread looks only after one.
    generation: AtomicU64,
    /// The last sequence number and patch of every slot.
    slots: Mutex<Vec<(u64, Option<Arc<VideoPatch>>)>>,
}

impl std::fmt::Debug for OverlayPatches {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter
            .debug_struct("OverlayPatches")
            .field("generation", &self.generation())
            .finish_non_exhaustive()
    }
}

impl OverlayPatches {
    /// Makes `count` empty slots, at most [`PATCH_SLOTS`].
    pub fn new(count: usize) -> Self {
        Self {
            generation: AtomicU64::new(0),
            slots: Mutex::new(vec![(0, None); count.clamp(1, PATCH_SLOTS)]),
        }
    }

    /// Number of slots.
    pub fn len(&self) -> usize {
        self.slots.lock().map_or(0, |slots| slots.len())
    }

    /// True when there are no slots; never, since `new` makes one at least.
    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// Puts a patch in a slot, or clears the slot with `None`. A patch whose
    /// sequence number is not above the one the slot holds is dropped, so
    /// a late delivery never replaces a newer picture. Returns whether the
    /// patch was taken.
    pub fn publish(&self, slot: usize, sequence: u64, patch: Option<VideoPatch>) -> Result<bool> {
        let mut slots = self
            .slots
            .lock()
            .map_err(|_| anyhow::anyhow!("the patch slots are poisoned"))?;
        let count = slots.len();
        let Some(held) = slots.get_mut(slot) else {
            bail!("slot {slot} is outside the {count} slots of this scene");
        };
        if sequence <= held.0 {
            return Ok(false);
        }
        *held = (sequence, patch.filter(VideoPatch::visible).map(Arc::new));
        self.generation.fetch_add(1, Ordering::Release);
        Ok(true)
    }

    /// The change counter.
    pub fn generation(&self) -> u64 {
        self.generation.load(Ordering::Acquire)
    }

    /// The patches and their generation, without waiting: `None` while the
    /// interface holds the lock.
    pub(crate) fn try_snapshot(&self) -> Option<(u64, Vec<Arc<VideoPatch>>)> {
        let slots = self.slots.try_lock().ok()?;
        let generation = self.generation.load(Ordering::Acquire);
        Some((
            generation,
            slots
                .iter()
                .filter_map(|(_, patch)| patch.clone())
                .collect(),
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn solid(width: u32, height: u32, rgba: [u8; 4]) -> Vec<u8> {
        rgba.repeat(width as usize * height as usize)
    }

    #[test]
    fn patch_checks_its_size_and_place() {
        assert!(VideoPatch::new(8, 6, 4, 2, 2, 2, solid(2, 2, [1, 2, 3, 255])).is_ok());
        assert!(VideoPatch::new(8, 6, 7, 2, 2, 2, solid(2, 2, [1, 2, 3, 255])).is_err());
        assert!(VideoPatch::new(8, 6, 0, 0, 2, 2, vec![0; 3]).is_err());
        assert!(VideoPatch::new(8, 6, 0, 0, 0, 2, Vec::new()).is_err());
    }

    #[test]
    fn patch_reads_pixels_at_its_offset() {
        let patch = VideoPatch::new(8, 6, 4, 2, 2, 2, solid(2, 2, [9, 8, 7, 255])).unwrap();
        assert_eq!(patch.pixel_at(2, 4), Some(&[9, 8, 7, 255][..]));
        assert_eq!(patch.pixel_at(3, 5), Some(&[9, 8, 7, 255][..]));
        assert_eq!(patch.pixel_at(1, 4), None);
        assert_eq!(patch.pixel_at(2, 3), None);
        assert_eq!(patch.pixel_at(4, 4), None);
        assert_eq!(patch.pixel_at(2, 6), None);
    }

    #[test]
    fn fit_keeps_the_same_patch_or_scales_it() {
        let patch =
            Arc::new(VideoPatch::new(4, 3, 2, 1, 1, 1, solid(1, 1, [0, 0, 0, 255])).unwrap());
        let same = patch.fit(4, 3).unwrap();
        assert!(Arc::ptr_eq(&same, &patch));
        let double = patch.fit(8, 6).unwrap();
        assert_eq!(
            (double.x, double.y, double.width, double.height),
            (4, 2, 2, 2)
        );
        assert!(double.pixel_at(3, 5).is_some());
        let clear = Arc::new(VideoPatch::new(4, 3, 0, 0, 1, 1, vec![0; 4]).unwrap());
        assert!(clear.fit(4, 3).is_none());
    }

    #[test]
    fn slots_drop_stale_patches_and_count_changes() {
        let slots = OverlayPatches::new(2);
        let patch =
            || Some(VideoPatch::new(4, 4, 0, 0, 1, 1, solid(1, 1, [1, 1, 1, 255])).unwrap());
        assert!(slots.publish(0, 2, patch()).unwrap());
        assert!(!slots.publish(0, 1, patch()).unwrap());
        assert!(slots.publish(1, 1, patch()).unwrap());
        assert!(slots.publish(5, 1, patch()).is_err());
        let (generation, patches) = slots.try_snapshot().unwrap();
        assert_eq!((generation, patches.len()), (2, 2));
        assert!(slots.publish(0, 3, None).unwrap());
        assert_eq!(slots.try_snapshot().unwrap().1.len(), 1);
    }
}

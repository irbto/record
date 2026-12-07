//! Signals: segment lists over immutable, shared sample buffers, with the
//! min/max pyramid that waveforms read.

use std::{
    ops::Range,
    sync::{Arc, OnceLock},
};

/// Values that one entry of the first pyramid level summarizes. Each higher
/// level groups this many entries of the level below.
const FAN: usize = 64;

/// Immutable samples with a lazily built min/max pyramid.
#[derive(Debug)]
pub(super) struct Buffer {
    pub(super) samples: Vec<f32>,
    pyramid: OnceLock<Vec<Vec<[f32; 2]>>>,
}

impl Buffer {
    fn new(samples: Vec<f32>) -> Arc<Self> {
        Arc::new(Self {
            samples,
            pyramid: OnceLock::new(),
        })
    }

    /// Returns the summary levels. Level `k` (from 0) groups `FAN^(k+1)` samples.
    fn pyramid(&self) -> &[Vec<[f32; 2]>] {
        self.pyramid.get_or_init(|| build_pyramid(&self.samples))
    }

    /// Folds the extent of `range` into `extent`.
    fn extent(&self, range: Range<usize>, extent: &mut [f32; 2]) {
        self.query(0, range.start, range.end, extent);
    }

    /// Folds entries `a..b` of one level (0 = raw samples) into `extent`,
    /// using the coarsest summary that covers whole blocks.
    fn query(&self, level: usize, a: usize, b: usize, extent: &mut [f32; 2]) {
        if a >= b {
            return;
        }
        let pyramid = self.pyramid();
        if level >= pyramid.len() || b - a < 2 * FAN {
            self.scan(level, a, b, extent);
            return;
        }
        let low = a.div_ceil(FAN);
        let high = b / FAN;
        if low >= high {
            self.scan(level, a, b, extent);
            return;
        }
        self.scan(level, a, low * FAN, extent);
        self.query(level + 1, low, high, extent);
        self.scan(level, high * FAN, b, extent);
    }

    /// Folds entries `a..b` of one level into `extent` one by one.
    fn scan(&self, level: usize, a: usize, b: usize, extent: &mut [f32; 2]) {
        if a >= b {
            return;
        }
        if level == 0 {
            for &sample in &self.samples[a..b] {
                extent[0] = extent[0].min(sample);
                extent[1] = extent[1].max(sample);
            }
        } else {
            for entry in &self.pyramid()[level - 1][a..b] {
                extent[0] = extent[0].min(entry[0]);
                extent[1] = extent[1].max(entry[1]);
            }
        }
    }
}

/// An extent that holds nothing yet.
const EMPTY_EXTENT: [f32; 2] = [f32::INFINITY, f32::NEG_INFINITY];

/// Returns `[0, 0]` for an extent that saw no sample.
fn settled(extent: [f32; 2]) -> [f32; 2] {
    if extent[0] > extent[1] {
        [0.0, 0.0]
    } else {
        extent
    }
}

/// Builds the min/max pyramid of a sample buffer.
fn build_pyramid(samples: &[f32]) -> Vec<Vec<[f32; 2]>> {
    let mut levels = Vec::new();
    if samples.len() < 2 * FAN {
        return levels;
    }
    let mut current: Vec<[f32; 2]> = samples
        .chunks(FAN)
        .map(|chunk| {
            chunk.iter().fold(EMPTY_EXTENT, |extent, &sample| {
                [extent[0].min(sample), extent[1].max(sample)]
            })
        })
        .collect();
    loop {
        let next = (current.len() >= 2 * FAN).then(|| {
            current
                .chunks(FAN)
                .map(|chunk| {
                    chunk.iter().fold(EMPTY_EXTENT, |extent, entry| {
                        [extent[0].min(entry[0]), extent[1].max(entry[1])]
                    })
                })
                .collect::<Vec<_>>()
        });
        levels.push(current);
        match next {
            Some(next) => current = next,
            None => break,
        }
    }
    levels
}

// ---------------------------------------------------------------- signals

/// One part of a signal: a range of a shared buffer, or silence.
#[derive(Clone, Debug)]
pub(super) struct Segment {
    /// The samples, or `None` for silence.
    pub(super) source: Option<Arc<Buffer>>,
    /// First sample of the range in the buffer.
    pub(super) start: usize,
    /// Length of the range.
    pub(super) len: usize,
}

impl Segment {
    /// Returns the part `range` of this segment, in segment coordinates.
    fn part(&self, range: Range<usize>) -> Self {
        Self {
            source: self.source.clone(),
            start: self.start + range.start,
            len: range.end - range.start,
        }
    }
}

/// One channel of audio as a list of shared segments.
///
/// Cloning a signal copies only the segment list.
#[derive(Clone, Debug, Default)]
pub struct Signal {
    pub(super) segments: Vec<Segment>,
    len: usize,
}

impl Signal {
    /// Wraps decoded samples.
    #[must_use]
    pub fn from_samples(samples: Vec<f32>) -> Self {
        let mut signal = Self::default();
        if !samples.is_empty() {
            signal.push(Segment {
                start: 0,
                len: samples.len(),
                source: Some(Buffer::new(samples)),
            });
        }
        signal
    }

    /// Returns `len` samples of silence. Silence takes no memory.
    #[must_use]
    pub fn silence(len: usize) -> Self {
        let mut signal = Self::default();
        signal.push(Segment {
            source: None,
            start: 0,
            len,
        });
        signal
    }

    /// Returns the number of samples.
    #[must_use]
    pub const fn len(&self) -> usize {
        self.len
    }

    /// Reports whether the signal holds no samples.
    #[must_use]
    pub const fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Appends one segment, merging neighbouring silence.
    fn push(&mut self, segment: Segment) {
        if segment.len == 0 {
            return;
        }
        self.len += segment.len;
        if let Some(last) = self.segments.last_mut()
            && last.source.is_none()
            && segment.source.is_none()
        {
            last.len += segment.len;
            return;
        }
        self.segments.push(segment);
    }

    /// Appends another signal.
    pub fn append(&mut self, other: &Self) {
        for segment in &other.segments {
            self.push(segment.clone());
        }
    }

    /// Visits each segment part inside `range` with its signal offset.
    fn visit(&self, range: Range<usize>, mut visit: impl FnMut(usize, &Segment)) {
        let range = range.start.min(self.len)..range.end.min(self.len);
        if range.is_empty() {
            return;
        }
        let mut offset = 0;
        for segment in &self.segments {
            let end = offset + segment.len;
            if end > range.start && offset < range.end {
                let from = range.start.max(offset) - offset;
                let to = range.end.min(end) - offset;
                visit(offset + from, &segment.part(from..to));
            }
            if end >= range.end {
                break;
            }
            offset = end;
        }
    }

    /// Returns the samples of `range` as a new signal that shares the buffers.
    /// The range is clipped to the signal.
    #[must_use]
    pub fn slice(&self, range: Range<usize>) -> Self {
        let mut slice = Self::default();
        self.visit(range, |_, part| slice.push(part.clone()));
        slice
    }

    /// Copies the samples of `range` into a vector. Samples past the end of
    /// the signal read as silence.
    #[must_use]
    pub fn read(&self, range: Range<usize>) -> Vec<f32> {
        let mut samples = vec![0.0; range.end.saturating_sub(range.start)];
        self.read_into(range.start, &mut samples);
        samples
    }

    /// Fills `out` with the samples from `start`. Past the end it writes silence.
    pub fn read_into(&self, start: usize, out: &mut [f32]) {
        out.fill(0.0);
        self.visit(start..start + out.len(), |at, part| {
            if let Some(buffer) = &part.source {
                out[at - start..at - start + part.len]
                    .copy_from_slice(&buffer.samples[part.start..part.start + part.len]);
            }
        });
    }

    /// Replaces `range` with `insert`. A range that starts past the end
    /// first pads the signal with silence.
    pub fn splice(&mut self, range: Range<usize>, insert: &Self) {
        let start = range.start;
        let end = range.end.max(start);
        let mut next = self.slice(0..start);
        if start > self.len {
            next.push(Segment {
                source: None,
                start: 0,
                len: start - self.len,
            });
        }
        next.append(insert);
        next.append(&self.slice(end..self.len));
        *self = next;
    }

    /// Returns the lowest and the highest sample of `range`, or `[0, 0]`.
    #[must_use]
    pub fn extent(&self, range: Range<usize>) -> [f32; 2] {
        let mut extent = EMPTY_EXTENT;
        self.visit(range, |_, part| match &part.source {
            Some(buffer) => buffer.extent(part.start..part.start + part.len, &mut extent),
            None => {
                extent[0] = extent[0].min(0.0);
                extent[1] = extent[1].max(0.0);
            }
        });
        settled(extent)
    }

    /// Returns the min/max of `bins` equal columns between two sample
    /// positions. Columns past the end of the signal are `[0, 0]`.
    #[must_use]
    pub fn peaks(&self, start: f64, end: f64, bins: usize) -> Vec<[f32; 2]> {
        let mut peaks = vec![[0.0, 0.0]; bins];
        if bins == 0 || !start.is_finite() || !end.is_finite() || end <= start {
            return peaks;
        }
        let width = (end - start) / bins as f64;
        // Offsets of the segments, so that each column finds its first
        // segment by bisection.
        let mut offsets = Vec::with_capacity(self.segments.len());
        let mut offset = 0;
        for segment in &self.segments {
            offsets.push(offset);
            offset += segment.len;
        }
        for (index, peak) in peaks.iter_mut().enumerate() {
            let from = (start + index as f64 * width).floor().max(0.0) as usize;
            let to = ((start + (index + 1) as f64 * width).floor().max(0.0) as usize).max(from + 1);
            let to = to.min(self.len);
            if from >= to {
                continue;
            }
            let mut extent = EMPTY_EXTENT;
            let first = offsets.partition_point(|&offset| offset <= from) - 1;
            for (segment, &offset) in self.segments[first..].iter().zip(&offsets[first..]) {
                if offset >= to {
                    break;
                }
                let a = from.max(offset) - offset;
                let b = to.min(offset + segment.len) - offset;
                match &segment.source {
                    Some(buffer) => {
                        buffer.extent(segment.start + a..segment.start + b, &mut extent);
                    }
                    None => {
                        extent[0] = extent[0].min(0.0);
                        extent[1] = extent[1].max(0.0);
                    }
                }
            }
            *peak = settled(extent);
        }
        peaks
    }

    /// Returns the number of segments. A test can watch fragmentation with it.
    #[must_use]
    pub const fn segment_count(&self) -> usize {
        self.segments.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn peaks_match_a_direct_scan_at_every_zoom() {
        let values: Vec<f32> = (0..300_000)
            .map(|index| ((index as f32) * 0.001).sin() * ((index % 977) as f32 / 977.0))
            .collect();
        let mut signal = Signal::from_samples(values.clone());
        let mut direct = values.clone();
        // Splice a gap of silence in to cross segment edges.
        signal.splice(100_000..100_500, &Signal::silence(500));
        direct[100_000..100_500].fill(0.0);
        for (start, end, bins) in [
            (0.0, 300_000.0, 640),
            (12_345.5, 13_000.25, 300),
            (99_000.0, 101_000.0, 7),
            (250_000.0, 400_000.0, 100),
        ] {
            let peaks = signal.peaks(start, end, bins);
            let width = (end - start) / bins as f64;
            for (index, peak) in peaks.iter().enumerate() {
                let from = (start + index as f64 * width).floor() as usize;
                let to = ((start + (index + 1) as f64 * width).floor() as usize)
                    .max(from + 1)
                    .min(direct.len());
                let expected = if from >= to {
                    [0.0, 0.0]
                } else {
                    direct[from..to]
                        .iter()
                        .fold(EMPTY_EXTENT, |extent, &sample| {
                            [extent[0].min(sample), extent[1].max(sample)]
                        })
                };
                assert_eq!(*peak, expected, "bin {index} of {start}..{end}");
            }
        }
    }
}

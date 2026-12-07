//! Keyframes with eases: the one evaluator of every animated value of a
//! timeline clip.
//!
//! The ease of a key shapes the segment from that key to the next. With `u`
//! running from 0 to 1 across the segment, the value is `a + (b - a) f(u)`.
//! Before the first key and after the last, the value holds.

/// How a segment between two keys moves.
#[derive(Clone, Copy, Debug, Default, Eq, PartialEq)]
pub enum Ease {
    /// `f(u) = u`.
    #[default]
    Linear,
    /// `f(u) = u²`: slow, then fast.
    EaseIn,
    /// `f(u) = 1 - (1 - u)²`: fast, then slow.
    EaseOut,
    /// `f(u) = u² (3 - 2u)`: slow at both ends.
    EaseInOut,
    /// `f(u) = 0`: the value stays until the next key, then jumps.
    Hold,
}

impl Ease {
    /// The eased progress across a segment.
    #[must_use]
    pub fn apply(self, progress: f64) -> f64 {
        let u = progress.clamp(0.0, 1.0);
        match self {
            Self::Linear => u,
            Self::EaseIn => u * u,
            Self::EaseOut => 1.0 - (1.0 - u) * (1.0 - u),
            Self::EaseInOut => u * u * (3.0 - 2.0 * u),
            Self::Hold => 0.0,
        }
    }
}

/// One keyframe: a time from the clip start, a value, and the ease of the
/// segment that follows it.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Key {
    /// Seconds from the clip start.
    pub at: f64,
    /// The value at that time.
    pub value: f64,
    /// The ease toward the next key.
    pub ease: Ease,
}

impl Key {
    /// A key with a linear segment after it.
    #[must_use]
    pub const fn linear(at: f64, value: f64) -> Self {
        Self {
            at,
            value,
            ease: Ease::Linear,
        }
    }
}

/// Linear keys from pairs of time and value.
#[must_use]
pub fn linear_keys(pairs: &[(f64, f64)]) -> Vec<Key> {
    pairs
        .iter()
        .map(|&(at, value)| Key::linear(at, value))
        .collect()
}

/// Where a time falls among keys in time order: the key before, the key
/// after, and the eased progress between them. A time outside the keys
/// gives the nearest key twice.
#[must_use]
pub fn segment(times: &[(f64, Ease)], seconds: f64) -> Option<(usize, usize, f64)> {
    let last = times.len().checked_sub(1)?;
    let Some(after) = times.iter().position(|(at, _)| *at > seconds) else {
        return Some((last, last, 0.0));
    };
    let Some(before) = after.checked_sub(1) else {
        return Some((0, 0, 0.0));
    };
    let (start, ease) = times[before];
    let span = times[after].0 - start;
    let progress = if span > 0.0 {
        (seconds - start) / span
    } else {
        1.0
    };
    Some((before, after, ease.apply(progress)))
}

/// The value of keys at a time, or `plain` without any. The keys must be in
/// time order.
#[must_use]
pub fn keyed_value(keys: &[Key], seconds: f64, plain: f64) -> f64 {
    let times: Vec<(f64, Ease)> = keys.iter().map(|key| (key.at, key.ease)).collect();
    segment(&times, seconds).map_or(plain, |(before, after, eased)| {
        let (from, to) = (keys[before].value, keys[after].value);
        from + (to - from) * eased
    })
}

/// The value of scale keys at a time: geometric between keys (in log space),
/// so a zoom from a pixel to the whole frame moves at an even rate. A key at
/// or below zero, or not finite, falls back to linear.
#[must_use]
pub fn keyed_scale(keys: &[Key], seconds: f64, plain: f64) -> f64 {
    let times: Vec<(f64, Ease)> = keys.iter().map(|key| (key.at, key.ease)).collect();
    segment(&times, seconds).map_or(plain, |(before, after, eased)| {
        let (from, to) = (keys[before].value, keys[after].value);
        if from > 0.0 && to > 0.0 && from.is_finite() && to.is_finite() {
            (from.ln() + (to.ln() - from.ln()) * eased).exp()
        } else {
            from + (to - from) * eased
        }
    })
}

/// The level of keys at a time, from 0 to 1, and 1 without any.
#[must_use]
pub fn keyframe_level(keys: &[Key], seconds: f64) -> f64 {
    keyed_value(keys, seconds, 1.0).clamp(0.0, 1.0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn close(left: f64, right: f64) -> bool {
        (left - right).abs() < 1e-9
    }

    fn eased(ease: Ease, seconds: f64) -> f64 {
        let keys = [
            Key {
                at: 1.0,
                value: 10.0,
                ease,
            },
            Key::linear(3.0, 30.0),
        ];
        keyed_value(&keys, seconds, -1.0)
    }

    #[test]
    fn each_ease_shapes_the_segment_after_its_key() {
        // A quarter of the way: u = 0.25.
        assert!(close(eased(Ease::Linear, 1.5), 15.0));
        assert!(close(eased(Ease::EaseIn, 1.5), 10.0 + 20.0 * 0.0625));
        assert!(close(eased(Ease::EaseOut, 1.5), 10.0 + 20.0 * 0.4375));
        assert!(close(eased(Ease::EaseInOut, 1.5), 10.0 + 20.0 * 0.15625));
        assert!(close(eased(Ease::EaseInOut, 2.0), 20.0));
        for ease in [Ease::Linear, Ease::EaseIn, Ease::EaseOut, Ease::EaseInOut] {
            // Before the first key and after the last the value holds.
            assert!(close(eased(ease, 0.0), 10.0));
            assert!(close(eased(ease, 3.0), 30.0));
            assert!(close(eased(ease, 9.0), 30.0));
        }
    }

    #[test]
    fn hold_keeps_the_value_until_the_next_key() {
        assert!(close(eased(Ease::Hold, 1.0), 10.0));
        assert!(close(eased(Ease::Hold, 2.999), 10.0));
        assert!(close(eased(Ease::Hold, 3.0), 30.0));
        // The ease of the last key changes nothing.
        let keys = [
            Key::linear(0.0, 1.0),
            Key {
                at: 1.0,
                value: 0.5,
                ease: Ease::Hold,
            },
        ];
        assert!(close(keyframe_level(&keys, 0.5), 0.75));
        assert!(close(keyframe_level(&keys, 2.0), 0.5));
    }

    #[test]
    fn no_keys_give_the_plain_value_and_one_key_a_constant() {
        assert!(close(keyed_value(&[], 2.0, 5.0), 5.0));
        assert!(close(
            keyed_value(&[Key::linear(4.0, -2.0)], 0.0, 5.0),
            -2.0
        ));
        assert!(close(keyframe_level(&[], 2.0), 1.0));
        assert!(close(keyframe_level(&[Key::linear(0.0, 3.0)], 2.0), 1.0));
    }
}

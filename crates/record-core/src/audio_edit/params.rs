//! Parameters of the effects, generators, and analysers.
//!
//! The interface sends a JSON object of values for each tool of its
//! catalogue (`ui/src/audio-effects.ts`). [`Params`] reads them by key with a
//! type, and falls back to the default of the catalogue when a key is
//! missing or holds the wrong type. The tables below mirror the catalogue:
//! every id and key there has the same default here, and numbers are clamped
//! to the range the dialog allows.

use std::collections::HashMap;

use anyhow::{Result, bail};

/// A point of an EQ curve: a frequency in Hz and a gain in dB.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct CurvePoint {
    /// Frequency in hertz.
    pub hz: f64,
    /// Gain in decibels.
    pub db: f64,
}

/// One value of a parameter as the interface sends it.
#[derive(Clone, Debug, PartialEq)]
pub enum ParamValue {
    /// A number in the unit of the parameter.
    Number(f64),
    /// A switch.
    Bool(bool),
    /// A choice or free text.
    Text(String),
    /// An EQ curve.
    Curve(Vec<CurvePoint>),
}

/// The default and the range of one parameter.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Spec {
    /// A number: default, lowest, highest.
    N(f64, f64, f64),
    /// A switch.
    B(bool),
    /// A choice or text.
    T(&'static str),
    /// A flat EQ curve.
    Flat,
}

type Table = &'static [(&'static str, &'static [(&'static str, Spec)])];

use Spec::{B, Flat, N, T};

const CURVE_CHOICE: Spec = T("equalPower");

/// The effects of the catalogue.
const EFFECTS: Table = &[
    (
        "amplify",
        &[("gain", N(0.0, -48.0, 48.0)), ("allowClip", B(false))],
    ),
    (
        "normalize",
        &[
            ("peak", N(-1.0, -24.0, 0.0)),
            ("removeDc", B(true)),
            ("independent", B(false)),
        ],
    ),
    ("loudness", &[("lufs", N(-16.0, -40.0, -5.0))]),
    (
        "compressor",
        &[
            ("threshold", N(-18.0, -60.0, 0.0)),
            ("ratio", N(4.0, 1.0, 20.0)),
            ("attack", N(10.0, 0.0, 500.0)),
            ("release", N(120.0, 1.0, 2000.0)),
            ("makeup", N(0.0, 0.0, 24.0)),
        ],
    ),
    (
        "limiter",
        &[
            ("ceiling", N(-1.0, -24.0, 0.0)),
            ("release", N(50.0, 1.0, 1000.0)),
        ],
    ),
    ("fadeIn", &[("curve", CURVE_CHOICE)]),
    ("fadeOut", &[("curve", CURVE_CHOICE)]),
    (
        "adjustableFade",
        &[
            ("from", N(0.0, 0.0, 100.0)),
            ("to", N(100.0, 0.0, 100.0)),
            ("shape", N(0.0, -100.0, 100.0)),
        ],
    ),
    ("crossfadeClips", &[("curve", CURVE_CHOICE)]),
    (
        "pitch",
        &[("semitones", N(0.0, -24.0, 24.0)), ("formant", B(true))],
    ),
    ("tempo", &[("percent", N(0.0, -50.0, 200.0))]),
    ("speed", &[("percent", N(0.0, -90.0, 400.0))]),
    ("eqCurve", &[("points", Flat), ("linearPhase", B(true))]),
    (
        "graphicEq",
        &[
            ("b31", N(0.0, -20.0, 20.0)),
            ("b62", N(0.0, -20.0, 20.0)),
            ("b125", N(0.0, -20.0, 20.0)),
            ("b250", N(0.0, -20.0, 20.0)),
            ("b500", N(0.0, -20.0, 20.0)),
            ("b1k", N(0.0, -20.0, 20.0)),
            ("b2k", N(0.0, -20.0, 20.0)),
            ("b4k", N(0.0, -20.0, 20.0)),
            ("b8k", N(0.0, -20.0, 20.0)),
            ("b16k", N(0.0, -20.0, 20.0)),
        ],
    ),
    (
        "parametricEq",
        &[
            ("on1", B(true)),
            ("type1", T("peaking")),
            ("freq1", N(100.0, 20.0, 20_000.0)),
            ("gain1", N(0.0, -24.0, 24.0)),
            ("q1", N(0.71, 0.1, 18.0)),
            ("on2", B(false)),
            ("type2", T("peaking")),
            ("freq2", N(500.0, 20.0, 20_000.0)),
            ("gain2", N(0.0, -24.0, 24.0)),
            ("q2", N(0.71, 0.1, 18.0)),
            ("on3", B(false)),
            ("type3", T("peaking")),
            ("freq3", N(2000.0, 20.0, 20_000.0)),
            ("gain3", N(0.0, -24.0, 24.0)),
            ("q3", N(0.71, 0.1, 18.0)),
            ("on4", B(false)),
            ("type4", T("peaking")),
            ("freq4", N(8000.0, 20.0, 20_000.0)),
            ("gain4", N(0.0, -24.0, 24.0)),
            ("q4", N(0.71, 0.1, 18.0)),
        ],
    ),
    (
        "highPass",
        &[("freq", N(80.0, 20.0, 20_000.0)), ("slope", T("24"))],
    ),
    (
        "lowPass",
        &[("freq", N(12_000.0, 20.0, 20_000.0)), ("slope", T("24"))],
    ),
    (
        "notch",
        &[
            ("freq", N(60.0, 20.0, 20_000.0)),
            ("q", N(10.0, 0.1, 100.0)),
        ],
    ),
    (
        "shelf",
        &[
            ("bass", N(0.0, -30.0, 30.0)),
            ("treble", N(0.0, -30.0, 30.0)),
            ("gain", N(0.0, -30.0, 30.0)),
        ],
    ),
    (
        "noiseReduction",
        &[
            ("reduce", N(12.0, 0.0, 48.0)),
            ("sensitivity", N(6.0, 0.0, 24.0)),
            ("smoothing", N(3.0, 0.0, 12.0)),
            ("profile", T("auto")),
        ],
    ),
    ("learnNoise", &[]),
    (
        "clickRemoval",
        &[
            ("threshold", N(200.0, 0.0, 900.0)),
            ("width", N(20.0, 0.0, 40.0)),
        ],
    ),
    (
        "gate",
        &[
            ("threshold", N(-40.0, -96.0, 0.0)),
            ("reduce", N(-24.0, -96.0, 0.0)),
            ("attack", N(10.0, 0.0, 1000.0)),
            ("hold", N(50.0, 0.0, 2000.0)),
            ("release", N(100.0, 0.0, 4000.0)),
        ],
    ),
    (
        "declip",
        &[
            ("threshold", N(95.0, 0.0, 100.0)),
            ("reduce", N(0.0, -12.0, 0.0)),
        ],
    ),
    ("dcRemove", &[]),
    (
        "truncateSilence",
        &[
            ("threshold", N(-40.0, -80.0, -20.0)),
            ("minimum", N(0.5, 0.001, 10.0)),
            ("keep", N(0.3, 0.0, 10.0)),
        ],
    ),
    (
        "echo",
        &[
            ("delay", N(350.0, 1.0, 5000.0)),
            ("decay", N(50.0, 0.0, 100.0)),
        ],
    ),
    (
        "delay",
        &[
            ("time", N(375.0, 1.0, 5000.0)),
            ("feedback", N(40.0, 0.0, 100.0)),
            ("mix", N(35.0, 0.0, 100.0)),
            ("pingPong", B(false)),
            ("tone", N(8000.0, 20.0, 20_000.0)),
        ],
    ),
    (
        "reverb",
        &[
            ("roomSize", N(70.0, 0.0, 100.0)),
            ("preDelay", N(10.0, 0.0, 200.0)),
            ("damping", N(50.0, 0.0, 100.0)),
            ("wet", N(30.0, 0.0, 100.0)),
            ("dry", N(100.0, 0.0, 100.0)),
            ("width", N(100.0, 0.0, 100.0)),
        ],
    ),
    (
        "distortion",
        &[
            ("type", T("soft")),
            ("drive", N(12.0, 0.0, 48.0)),
            ("mix", N(100.0, 0.0, 100.0)),
            ("bits", N(8.0, 1.0, 16.0)),
        ],
    ),
    (
        "phaser",
        &[
            ("stages", N(4.0, 2.0, 24.0)),
            ("rate", N(0.4, 0.01, 40.0)),
            ("depth", N(80.0, 0.0, 100.0)),
            ("feedback", N(40.0, 0.0, 100.0)),
            ("mix", N(50.0, 0.0, 100.0)),
        ],
    ),
    (
        "flanger",
        &[
            ("delay", N(3.0, 0.0, 20.0)),
            ("rate", N(0.25, 0.01, 10.0)),
            ("depth", N(70.0, 0.0, 100.0)),
            ("feedback", N(30.0, 0.0, 100.0)),
            ("mix", N(50.0, 0.0, 100.0)),
        ],
    ),
    (
        "chorus",
        &[
            ("voices", N(3.0, 1.0, 8.0)),
            ("delay", N(20.0, 5.0, 50.0)),
            ("rate", N(0.8, 0.01, 10.0)),
            ("depth", N(30.0, 0.0, 100.0)),
            ("mix", N(50.0, 0.0, 100.0)),
        ],
    ),
    (
        "tremolo",
        &[
            ("wave", T("sine")),
            ("rate", N(5.0, 0.1, 40.0)),
            ("depth", N(40.0, 0.0, 100.0)),
        ],
    ),
    (
        "wahwah",
        &[
            ("rate", N(1.5, 0.1, 10.0)),
            ("depth", N(70.0, 0.0, 100.0)),
            ("resonance", N(2.5, 0.1, 10.0)),
            ("freq", N(800.0, 200.0, 4000.0)),
        ],
    ),
    (
        "vocoder",
        &[
            ("carrier", T("saw")),
            ("bands", N(32.0, 4.0, 128.0)),
            ("carrierHz", N(110.0, 30.0, 1000.0)),
            ("mix", N(100.0, 0.0, 100.0)),
        ],
    ),
    (
        "autoTune",
        &[
            ("key", T("C")),
            ("scale", T("chromatic")),
            ("strength", N(80.0, 0.0, 100.0)),
        ],
    ),
    ("invert", &[]),
    ("reverse", &[]),
    ("repeat", &[("count", N(1.0, 1.0, 100.0))]),
    ("stereoWidth", &[("width", N(100.0, 0.0, 200.0))]),
    ("channelSwap", &[]),
    ("silence", &[]),
    (
        "spectralDelete",
        &[
            ("low", N(2000.0, 20.0, 20_000.0)),
            ("high", N(4000.0, 20.0, 20_000.0)),
        ],
    ),
    (
        "spectralEq",
        &[
            ("low", N(2000.0, 20.0, 20_000.0)),
            ("high", N(4000.0, 20.0, 20_000.0)),
            ("gain", N(-12.0, -48.0, 24.0)),
        ],
    ),
    (
        "spectralShelves",
        &[
            ("low", N(200.0, 20.0, 20_000.0)),
            ("high", N(8000.0, 20.0, 20_000.0)),
            ("gain", N(-12.0, -48.0, 24.0)),
        ],
    ),
];

/// Effects that the catalogue lists as not available yet.
const UNAVAILABLE: &[(&str, &str)] = &[
    (
        "separateStems",
        "Stem separation needs the OpenVINO runtime and a separation model",
    ),
    (
        "denoiseAi",
        "AI noise suppression needs the OpenVINO runtime and a denoise model",
    ),
];

const WAVE: Spec = T("sine");
const LENGTH: Spec = N(30.0, 0.01, 3600.0);

/// The generators of the catalogue.
const GENERATORS: Table = &[
    (
        "tone",
        &[
            ("wave", WAVE),
            ("freq", N(440.0, 1.0, 20_000.0)),
            ("amplitude", N(80.0, 0.0, 100.0)),
            ("seconds", LENGTH),
        ],
    ),
    (
        "chirp",
        &[
            ("wave", WAVE),
            ("fromHz", N(440.0, 1.0, 20_000.0)),
            ("toHz", N(1320.0, 1.0, 20_000.0)),
            ("fromAmp", N(80.0, 0.0, 100.0)),
            ("toAmp", N(10.0, 0.0, 100.0)),
            ("sweep", T("log")),
            ("seconds", LENGTH),
        ],
    ),
    (
        "dtmf",
        &[
            ("digits", T("0123456789")),
            ("amplitude", N(80.0, 0.0, 100.0)),
            ("tone", N(100.0, 10.0, 2000.0)),
            ("gap", N(50.0, 0.0, 2000.0)),
        ],
    ),
    (
        "noise",
        &[
            ("color", T("white")),
            ("amplitude", N(50.0, 0.0, 100.0)),
            ("seconds", LENGTH),
        ],
    ),
    ("silence", &[("seconds", N(5.0, 0.01, 3600.0))]),
    (
        "pluck",
        &[
            ("note", N(60.0, 0.0, 127.0)),
            ("fade", T("gradual")),
            ("seconds", N(1.0, 0.05, 30.0)),
        ],
    ),
    (
        "synth",
        &[
            ("note", N(57.0, 0.0, 127.0)),
            ("wave", T("sawtooth")),
            ("cutoff", N(2400.0, 20.0, 20_000.0)),
            ("attack", N(10.0, 0.0, 5000.0)),
            ("decay", N(300.0, 0.0, 5000.0)),
            ("sustain", N(60.0, 0.0, 100.0)),
            ("release", N(400.0, 0.0, 10_000.0)),
            ("seconds", N(2.0, 0.05, 60.0)),
        ],
    ),
    (
        "drums",
        &[
            ("bpm", N(100.0, 30.0, 300.0)),
            ("bars", N(4.0, 1.0, 64.0)),
            ("style", T("rock")),
            ("pattern", T("")),
            ("kit", T("analog")),
            ("swing", N(0.0, 0.0, 100.0)),
            ("amplitude", N(80.0, 0.0, 100.0)),
        ],
    ),
    (
        "rhythm",
        &[
            ("bpm", N(120.0, 30.0, 300.0)),
            ("beatsPerBar", N(4.0, 1.0, 20.0)),
            ("bars", N(16.0, 1.0, 1000.0)),
            ("sound", T("click")),
            ("accent", B(true)),
        ],
    ),
];

/// The analysers of the catalogue.
const ANALYZERS: Table = &[
    ("spectrum", &[("size", T("4096")), ("window", T("hann"))]),
    ("contrast", &[]),
    ("findClipping", &[("run", N(3.0, 1.0, 100.0))]),
    ("loudnessMeter", &[]),
    ("beatFinder", &[("threshold", N(65.0, 0.0, 100.0))]),
];

/// Typed parameters of one tool, with the defaults of the catalogue.
#[derive(Clone, Debug, PartialEq)]
pub struct Params {
    id: String,
    specs: &'static [(&'static str, Spec)],
    values: HashMap<String, ParamValue>,
}

fn find(table: Table, kind: &str, id: &str) -> Result<&'static [(&'static str, Spec)]> {
    if let Some((_, reason)) = UNAVAILABLE.iter().find(|(name, _)| *name == id) {
        bail!("{reason}");
    }
    match table.iter().find(|(name, _)| *name == id) {
        Some((_, specs)) => Ok(specs),
        None => bail!("{id} is not a known {kind}"),
    }
}

impl Params {
    /// Parameters of an effect.
    ///
    /// # Errors
    ///
    /// Fails for an id that the catalogue does not hold or marks unavailable.
    pub fn effect(id: &str, values: HashMap<String, ParamValue>) -> Result<Self> {
        Self::make(EFFECTS, "effect", id, values)
    }

    /// Parameters of a generator.
    ///
    /// # Errors
    ///
    /// Fails for an id that the catalogue does not hold.
    pub fn generator(id: &str, values: HashMap<String, ParamValue>) -> Result<Self> {
        Self::make(GENERATORS, "generator", id, values)
    }

    /// Parameters of an analyser.
    ///
    /// # Errors
    ///
    /// Fails for an id that the catalogue does not hold.
    pub fn analyzer(id: &str, values: HashMap<String, ParamValue>) -> Result<Self> {
        Self::make(ANALYZERS, "analyser", id, values)
    }

    fn make(
        table: Table,
        kind: &str,
        id: &str,
        values: HashMap<String, ParamValue>,
    ) -> Result<Self> {
        Ok(Self {
            id: id.to_owned(),
            specs: find(table, kind, id)?,
            values,
        })
    }

    /// The id of the tool.
    #[must_use]
    pub fn id(&self) -> &str {
        &self.id
    }

    fn spec(&self, key: &str) -> Option<Spec> {
        self.specs
            .iter()
            .find(|(name, _)| *name == key)
            .map(|(_, spec)| *spec)
    }

    /// Sets one value, as the interface would.
    pub fn set(&mut self, key: &str, value: ParamValue) {
        self.values.insert(key.to_owned(), value);
    }

    /// A number, clamped to the range of the catalogue. Numeric text, such
    /// as the value of a choice like "24", reads as a number.
    #[must_use]
    pub fn num(&self, key: &str) -> f64 {
        let spec = self.spec(key);
        let given = match self.values.get(key) {
            Some(ParamValue::Number(value)) => Some(*value),
            Some(ParamValue::Text(text)) => text.trim().parse().ok(),
            Some(ParamValue::Bool(value)) => Some(f64::from(u8::from(*value))),
            _ => None,
        }
        .filter(|value: &f64| value.is_finite());
        match spec {
            Some(N(default, low, high)) => given.unwrap_or(default).clamp(low, high),
            Some(T(text)) => given.or_else(|| text.parse().ok()).unwrap_or(0.0),
            Some(B(flag)) => given.unwrap_or(f64::from(u8::from(flag))),
            Some(Flat) | None => given.unwrap_or(0.0),
        }
    }

    /// Clamps a value of a number parameter, such as a keyframe, to the
    /// range of the catalogue. Other keys pass through.
    #[must_use]
    pub fn clamp(&self, key: &str, value: f64) -> f64 {
        match self.spec(key) {
            Some(N(default, low, high)) => {
                if value.is_finite() {
                    value.clamp(low, high)
                } else {
                    default
                }
            }
            _ => value,
        }
    }

    /// The keys of the number parameters, in catalogue order.
    #[must_use]
    pub fn number_keys(&self) -> Vec<&'static str> {
        self.specs
            .iter()
            .filter(|(_, spec)| matches!(spec, N(..)))
            .map(|(key, _)| *key)
            .collect()
    }

    /// Reports whether a key is a number parameter that can be animated.
    #[must_use]
    pub fn is_number(&self, key: &str) -> bool {
        matches!(self.spec(key), Some(N(..)))
    }

    /// The values the interface sent, by key.
    #[must_use]
    pub const fn values(&self) -> &HashMap<String, ParamValue> {
        &self.values
    }

    /// A number as `f32`.
    #[must_use]
    pub fn f(&self, key: &str) -> f32 {
        self.num(key) as f32
    }

    /// A switch.
    #[must_use]
    pub fn flag(&self, key: &str) -> bool {
        match self.values.get(key) {
            Some(ParamValue::Bool(value)) => *value,
            Some(ParamValue::Number(value)) => *value != 0.0,
            Some(ParamValue::Text(text)) => matches!(text.as_str(), "true" | "1" | "on"),
            _ => matches!(self.spec(key), Some(B(true))),
        }
    }

    /// A choice or text.
    #[must_use]
    pub fn text(&self, key: &str) -> String {
        match self.values.get(key) {
            Some(ParamValue::Text(text)) => text.clone(),
            Some(ParamValue::Number(value)) => format!("{value}"),
            _ => match self.spec(key) {
                Some(T(text)) => text.to_owned(),
                _ => String::new(),
            },
        }
    }

    /// An EQ curve, sorted by frequency. A missing curve is flat.
    #[must_use]
    pub fn curve(&self, key: &str) -> Vec<CurvePoint> {
        let mut points: Vec<CurvePoint> = match self.values.get(key) {
            Some(ParamValue::Curve(points)) => points
                .iter()
                .filter(|point| point.hz.is_finite() && point.db.is_finite() && point.hz > 0.0)
                .map(|point| CurvePoint {
                    hz: point.hz,
                    db: point.db.clamp(-60.0, 30.0),
                })
                .collect(),
            _ => Vec::new(),
        };
        points.sort_by(|a, b| a.hz.total_cmp(&b.hz));
        if points.is_empty() {
            points = vec![
                CurvePoint { hz: 20.0, db: 0.0 },
                CurvePoint {
                    hz: 20_000.0,
                    db: 0.0,
                },
            ];
        }
        points
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_keys_take_the_catalogue_defaults() {
        let mut params = Params::effect("compressor", HashMap::new()).unwrap();
        assert_eq!(params.num("ratio"), 4.0);
        params.set("ratio", ParamValue::Number(100.0));
        assert_eq!(params.num("ratio"), 20.0);
        let high = Params::effect("highPass", HashMap::new()).unwrap();
        assert_eq!(high.num("slope"), 24.0);
        assert!(Params::effect("separateStems", HashMap::new()).is_err());
        assert!(Params::effect("nothing", HashMap::new()).is_err());
        let drums = Params::generator("drums", HashMap::new()).unwrap();
        assert_eq!(drums.text("kit"), "analog");
        assert_eq!(
            Params::effect("eqCurve", HashMap::new())
                .unwrap()
                .curve("points")
                .len(),
            2
        );
    }
}

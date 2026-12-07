//! Track effect chains: live effects in order, each with keyframed
//! parameters, run as stateful block processors.
//!
//! # Timing
//!
//! Parameters change only at the start of a *cell* of [`CELL`] frames,
//! counted from the start of the project, and each processor smooths what
//! it derives from them per sample or per cell. A chain therefore gives the
//! same output for any way of cutting the audio into blocks: playback in
//! 10 ms buffers, a save in 64 k blocks, and a background render all sound
//! the same from the same start.
//!
//! # Latency
//!
//! Some processors (pitch shift, noise reduction, the spectral tools, the
//! FIR curve EQ, and the lookahead of the dynamics) delay their output. A
//! chain reports the sum, and [`TrackRenderer`] reads that far ahead of the
//! timeline, so the processed track stays aligned with the source. Each
//! stage evaluates its keyframes at the timeline time of the audio it is
//! processing, and delays its dry signal by its own latency before the
//! dry/wet mix.

use std::collections::BTreeMap;

use anyhow::{Result, bail};

use super::{
    Signal, Track,
    effects::NoiseProfile,
    live::{self, CELL, DEZIPPER_MS, Processor, Setup, Smooth},
    params::{CurvePoint, Params},
};

/// The longest pre-roll a chain gets to warm up its state, in seconds.
pub const WARMUP_LIMIT_SECONDS: f64 = 10.0;

/// How a value moves from one key to the next. The ease of a key governs
/// the segment that starts at it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub enum Ease {
    /// `f(u) = u`.
    #[default]
    Linear,
    /// Starts slowly: `f(u) = u²`.
    EaseIn,
    /// Ends slowly: `f(u) = 1 − (1 − u)²`.
    EaseOut,
    /// Slow at both ends: `f(u) = u²(3 − 2u)`.
    EaseInOut,
    /// Stays until the next key, then jumps: `f(u) = 0`.
    Hold,
}

impl Ease {
    /// Reads an ease of the interface; anything else is linear.
    #[must_use]
    pub fn parse(name: &str) -> Self {
        match name {
            "easeIn" => Self::EaseIn,
            "easeOut" => Self::EaseOut,
            "easeInOut" => Self::EaseInOut,
            "hold" => Self::Hold,
            _ => Self::Linear,
        }
    }

    /// The name the interface uses.
    #[must_use]
    pub const fn name(self) -> &'static str {
        match self {
            Self::Linear => "linear",
            Self::EaseIn => "easeIn",
            Self::EaseOut => "easeOut",
            Self::EaseInOut => "easeInOut",
            Self::Hold => "hold",
        }
    }

    /// The share of the way from one key to the next at `u` (0 to 1).
    #[must_use]
    pub fn shape(self, u: f64) -> f64 {
        let u = u.clamp(0.0, 1.0);
        match self {
            Self::Linear => u,
            Self::EaseIn => u * u,
            Self::EaseOut => 1.0 - (1.0 - u) * (1.0 - u),
            Self::EaseInOut => u * u * (3.0 - 2.0 * u),
            Self::Hold => 0.0,
        }
    }
}

/// One keyframe: a time, a value, and the ease to the next key.
pub type Key = (f64, f64, Ease);

/// The value of keys sorted by time at `time`: eased between keys, held
/// before the first and after the last. The one evaluator of keyframes,
/// for effect automation and the volume envelope alike.
#[must_use]
pub fn evaluate(keys: &[Key], time: f64) -> Option<f64> {
    let first = keys.first()?;
    let after = keys.partition_point(|key| key.0 <= time);
    Some(if after == 0 {
        first.1
    } else if after == keys.len() {
        keys[after - 1].1
    } else {
        let (a, b) = (keys[after - 1], keys[after]);
        let span = b.0 - a.0;
        if span <= 0.0 {
            b.1
        } else {
            a.1 + (b.1 - a.1) * a.2.shape((time - a.0) / span)
        }
    })
}

/// Keyframes per number parameter: seconds from the project start, a
/// value, and an ease, sorted by time.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Automation(pub BTreeMap<String, Vec<Key>>);

impl Automation {
    /// Builds automation from keys in any order, dropping non-finite ones.
    #[must_use]
    pub fn new(keys: impl IntoIterator<Item = (String, Vec<Key>)>) -> Self {
        let mut map = BTreeMap::new();
        for (key, mut points) in keys {
            points.retain(|(time, value, _)| time.is_finite() && value.is_finite());
            points.sort_by(|a, b| a.0.total_cmp(&b.0));
            if !points.is_empty() {
                map.insert(key, points);
            }
        }
        Self(map)
    }

    /// The animated value of a key at a time, or `None` without keys.
    #[must_use]
    pub fn value(&self, key: &str, seconds: f64) -> Option<f64> {
        evaluate(self.0.get(key)?, seconds)
    }

    /// Reports whether there are no keys.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }
}

/// The parameters of one effect at one moment: the plain values with the
/// keyframed ones in their place.
#[derive(Clone, Copy, Debug)]
pub struct ParamView<'a> {
    /// The plain values.
    pub params: &'a Params,
    /// The keyframes.
    pub automation: &'a Automation,
    /// Seconds from the project start.
    pub seconds: f64,
}

/// The automation key of the dry/wet mix of a chain effect. An effect's
/// own parameter of that name stays at its plain value.
pub const MIX_KEY: &str = "mix";

impl<'a> ParamView<'a> {
    /// A view of plain values without keyframes.
    #[must_use]
    pub fn plain(params: &'a Params) -> Self {
        static NONE: std::sync::OnceLock<Automation> = std::sync::OnceLock::new();
        Self {
            params,
            automation: NONE.get_or_init(Automation::default),
            seconds: 0.0,
        }
    }

    /// The id of the effect.
    #[must_use]
    pub fn id(&self) -> &str {
        self.params.id()
    }

    /// A number, keyframed when it has keys, clamped to its range.
    #[must_use]
    pub fn num(&self, key: &str) -> f64 {
        if key != MIX_KEY
            && let Some(value) = self.automation.value(key, self.seconds)
        {
            return self.params.clamp(key, value);
        }
        self.params.num(key)
    }

    /// A switch; switches are not keyframed.
    #[must_use]
    pub fn flag(&self, key: &str) -> bool {
        self.params.flag(key)
    }

    /// A choice or text; these are not keyframed.
    #[must_use]
    pub fn text(&self, key: &str) -> String {
        self.params.text(key)
    }

    /// An EQ curve; curves are not keyframed.
    #[must_use]
    pub fn curve(&self, key: &str) -> Vec<CurvePoint> {
        self.params.curve(key)
    }
}

/// One effect of a track chain.
#[derive(Clone, Debug, PartialEq)]
pub struct TrackEffect {
    /// Identity in the chain, kept while the effect stays.
    pub id: String,
    /// Off effects stay in the list but out of the sound.
    pub enabled: bool,
    /// The catalogue id (as `params.id()`) and the plain values.
    pub params: Params,
    /// Keyframes per number parameter, and [`MIX_KEY`] for the mix.
    pub automation: Automation,
    /// The share of the effect in the output, 0 to 1.
    pub mix: f64,
    /// Where on the timeline the effect works, in seconds (start, end);
    /// outside it the effect is bypassed. None covers the whole track.
    pub range: Option<(f64, f64)>,
}

impl TrackEffect {
    /// Makes a chain effect, refusing effects that cannot run live.
    ///
    /// # Errors
    ///
    /// Fails for an effect that only renders over a selection.
    pub fn new(
        id: String,
        enabled: bool,
        params: Params,
        automation: Automation,
        mix: f64,
    ) -> Result<Self> {
        if !live::is_live(params.id()) {
            bail!(
                "{} cannot run in a track's chain; apply it to a selection instead",
                super::effects::effect_name(params.id())
            );
        }
        Ok(Self {
            id,
            enabled,
            params,
            automation,
            mix: if mix.is_finite() {
                mix.clamp(0.0, 1.0)
            } else {
                1.0
            },
            range: None,
        })
    }

    /// Limits the effect to a stretch of the timeline, in seconds.
    #[must_use]
    pub fn with_range(mut self, range: Option<(f64, f64)>) -> Self {
        self.range =
            range.filter(|(start, end)| start.is_finite() && end.is_finite() && end > start);
        self
    }

    /// Whether the effect works at a time.
    fn covers(&self, seconds: f64) -> bool {
        self.range
            .is_none_or(|(start, end)| seconds >= start && seconds < end)
    }

    /// The catalogue id.
    #[must_use]
    pub fn kind(&self) -> &str {
        self.params.id()
    }

    fn view(&self, seconds: f64) -> ParamView<'_> {
        ParamView {
            params: &self.params,
            automation: &self.automation,
            seconds,
        }
    }
}

/// Delays the dry signal of a stage by the latency of its processor.
#[derive(Debug)]
struct DryLine {
    buffer: Vec<f32>,
    at: usize,
}

impl DryLine {
    fn new(latency: usize) -> Self {
        Self {
            buffer: vec![0.0; latency],
            at: 0,
        }
    }

    #[inline]
    fn pass(&mut self, sample: f32) -> f32 {
        if self.buffer.is_empty() {
            return sample;
        }
        let out = std::mem::replace(&mut self.buffer[self.at], sample);
        self.at = (self.at + 1) % self.buffer.len();
        out
    }
}

/// One effect running in a chain.
struct Stage {
    effect: TrackEffect,
    processor: Box<dyn Processor>,
    latency: usize,
    /// Latency of the stages before this one.
    before: usize,
    dry: Vec<DryLine>,
    mix: Smooth,
    primed: bool,
}

impl std::fmt::Debug for Stage {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Stage")
            .field("effect", &self.effect.id)
            .field("latency", &self.latency)
            .finish_non_exhaustive()
    }
}

/// A processor made ahead of time for a chain update, so that the audio
/// thread only moves it into place.
pub type Fresh = Vec<(String, Box<dyn Processor>)>;

/// The effects of one track, ready to process audio.
pub struct Chain {
    stages: Vec<Stage>,
    rate: u32,
    channels: usize,
    noise: Option<NoiseProfile>,
}

impl std::fmt::Debug for Chain {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Chain")
            .field("stages", &self.stages)
            .finish_non_exhaustive()
    }
}

/// Makes the processor of one effect.
fn processor(
    effect: &TrackEffect,
    channels: usize,
    rate: u32,
    noise: Option<&NoiseProfile>,
) -> Box<dyn Processor> {
    let setup = Setup {
        rate,
        channels,
        noise,
    };
    live::make(&setup, &effect.view(0.0))
}

impl Chain {
    /// Builds the chain of the enabled effects.
    #[must_use]
    pub fn new(
        effects: &[TrackEffect],
        channels: usize,
        rate: u32,
        noise: Option<&NoiseProfile>,
    ) -> Self {
        let mut chain = Self {
            stages: Vec::new(),
            rate,
            channels: channels.max(1),
            noise: noise.cloned(),
        };
        let garbage = chain.update(effects, Vec::new());
        drop(garbage);
        chain
    }

    /// Makes the processors that [`Chain::update`] will need for `new`
    /// when the chain holds `old`, away from the audio thread.
    #[must_use]
    pub fn fresh(
        old: &[TrackEffect],
        new: &[TrackEffect],
        channels: usize,
        rate: u32,
        noise: Option<&NoiseProfile>,
    ) -> Fresh {
        new.iter()
            .filter(|effect| effect.enabled)
            .filter(|effect| {
                !old.iter().any(|before| {
                    before.enabled && before.id == effect.id && before.kind() == effect.kind()
                })
            })
            .map(|effect| (effect.id.clone(), processor(effect, channels, rate, noise)))
            .collect()
    }

    /// Changes the effects. A processor whose effect keeps its id and
    /// catalogue id keeps its state, so a dragged knob or keyframe does not
    /// restart a reverb tail or a delay. Missing processors come from
    /// `fresh`, or are made here. Returns the processors no longer used, to
    /// free elsewhere.
    pub fn update(&mut self, effects: &[TrackEffect], mut fresh: Fresh) -> Vec<Box<dyn Processor>> {
        let mut old: Vec<Stage> = std::mem::take(&mut self.stages);
        let mut before = 0;
        for effect in effects.iter().filter(|effect| effect.enabled) {
            let reused = old
                .iter()
                .position(|stage| {
                    stage.effect.id == effect.id && stage.effect.kind() == effect.kind()
                })
                .map(|index| old.swap_remove(index));
            let mut stage = match reused {
                Some(mut stage) => {
                    stage.effect = effect.clone();
                    stage
                }
                None => {
                    let processor = match fresh.iter().position(|(id, _)| *id == effect.id) {
                        Some(index) => fresh.swap_remove(index).1,
                        None => processor(effect, self.channels, self.rate, self.noise.as_ref()),
                    };
                    Stage {
                        effect: effect.clone(),
                        processor,
                        latency: 0,
                        before: 0,
                        dry: Vec::new(),
                        mix: Smooth::new(f64::from(self.rate), DEZIPPER_MS),
                        primed: false,
                    }
                }
            };
            let latency = stage.processor.latency();
            if latency != stage.latency || stage.dry.len() != self.channels {
                stage.dry = (0..self.channels).map(|_| DryLine::new(latency)).collect();
                stage.latency = latency;
            }
            stage.before = before;
            before += latency;
            // New values take effect at the next cell.
            stage.primed = false;
            self.stages.push(stage);
        }
        old.into_iter()
            .map(|stage| stage.processor)
            .chain(fresh.into_iter().map(|(_, processor)| processor))
            .collect()
    }

    /// Reports whether no effect runs.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.stages.is_empty()
    }

    /// The delay of the whole chain in frames.
    #[must_use]
    pub fn latency(&self) -> usize {
        self.stages.iter().map(|stage| stage.latency).sum()
    }

    /// Frames of pre-roll that bring the state of every processor close to
    /// where it would be after playing from the start.
    #[must_use]
    pub fn warmup(&self) -> usize {
        let limit = (WARMUP_LIMIT_SECONDS * f64::from(self.rate)) as usize;
        self.stages
            .iter()
            .map(|stage| stage.processor.warmup() + stage.latency)
            .sum::<usize>()
            .min(limit)
    }

    /// Processes frames in place. `clock` is the timeline frame of the
    /// first input frame; every channel slice is equally long.
    pub fn process(&mut self, channels: &mut [&mut [f32]], clock: i64) {
        let frames = channels.first().map_or(0, |channel| channel.len());
        let rate = f64::from(self.rate);
        for stage in &mut self.stages {
            let mut done = 0;
            while done < frames {
                let frame = clock + done as i64 - stage.before as i64;
                let into_cell = frame.rem_euclid(CELL as i64) as usize;
                if into_cell == 0 || !stage.primed {
                    let seconds = (frame - into_cell as i64) as f64 / rate;
                    let view = stage.effect.view(seconds);
                    stage.processor.set(&view);
                    let mix = stage
                        .effect
                        .automation
                        .value(MIX_KEY, seconds)
                        .unwrap_or(stage.effect.mix);
                    let mix = if stage.effect.covers(seconds) {
                        mix
                    } else {
                        0.0
                    };
                    stage.mix.to(mix.clamp(0.0, 1.0));
                    stage.primed = true;
                }
                let length = (CELL - into_cell).min(frames - done);
                run_stage(stage, channels, done..done + length);
                done += length;
            }
        }
    }
}

/// Runs one stage over a part of a block of at most one cell, with its
/// dry/wet mix.
fn run_stage(stage: &mut Stage, channels: &mut [&mut [f32]], range: std::ops::Range<usize>) {
    let length = range.len();
    let mut dry = [[0.0_f32; CELL]; 2];
    for (copy, channel) in dry.iter_mut().zip(channels.iter()) {
        copy[..length].copy_from_slice(&channel[range.clone()]);
    }
    {
        let count = channels_len(channels);
        let mut parts = split(channels, range.clone());
        stage.processor.process(&mut parts[..count]);
    }
    let mut mixes = [0.0_f32; CELL];
    for slot in &mut mixes[..length] {
        *slot = stage.mix.step() as f32;
    }
    for ((channel, line), dry) in channels.iter_mut().zip(&mut stage.dry).zip(&dry) {
        for ((sample, &input), &mix) in channel[range.clone()]
            .iter_mut()
            .zip(&dry[..length])
            .zip(&mixes)
        {
            let delayed = line.pass(input);
            if mix < 1.0 {
                *sample = delayed * (1.0 - mix) + *sample * mix;
            }
        }
    }
}

fn channels_len(channels: &[&mut [f32]]) -> usize {
    channels.len().min(2)
}

/// Borrows the same range of up to two channels.
fn split<'a>(channels: &'a mut [&mut [f32]], range: std::ops::Range<usize>) -> [&'a mut [f32]; 2] {
    match channels {
        [] => [&mut [], &mut []],
        [one] => [&mut one[range], &mut []],
        [first, second, ..] => [&mut first[range.clone()], &mut second[range]],
    }
}

/// Runs a track's source through its chain, aligned to the timeline.
pub struct TrackRenderer {
    channels: Vec<Signal>,
    chain: Chain,
    /// The timeline frame of the next input frame.
    clock: i64,
    latency: usize,
    input: Vec<Vec<f32>>,
}

impl std::fmt::Debug for TrackRenderer {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TrackRenderer")
            .field("clock", &self.clock)
            .field("latency", &self.latency)
            .finish_non_exhaustive()
    }
}

/// Frames a renderer processes at a time.
const RENDER_BLOCK: usize = 4096;

impl TrackRenderer {
    /// Prepares to render from timeline frame `start`. The chain first
    /// runs over up to its warm-up length of audio before `start` (never
    /// before the project start), so effects with memory sound as they
    /// would after playing from the start.
    #[must_use]
    pub fn new(track: &Track, rate: u32, noise: Option<&NoiseProfile>, start: usize) -> Self {
        let chain = Chain::new(&track.effects, track.channels.len(), rate, noise);
        let latency = chain.latency();
        let warmup = chain.warmup();
        let from = start.saturating_sub(warmup);
        let mut renderer = Self {
            channels: track.channels.clone(),
            chain,
            clock: from as i64,
            latency,
            input: vec![Vec::with_capacity(RENDER_BLOCK); track.channels.len().max(1)],
        };
        // Run up to the point where the output reaches `start`.
        let mut skip = start + latency - from;
        while skip > 0 {
            let step = skip.min(RENDER_BLOCK);
            renderer.feed(step);
            skip -= step;
        }
        renderer
    }

    /// The number of channels.
    #[must_use]
    pub fn channels(&self) -> usize {
        self.channels.len().max(1)
    }

    /// The timeline frame of the next output frame.
    #[must_use]
    pub fn position(&self) -> i64 {
        self.clock - self.latency as i64
    }

    /// The delay of the chain in frames.
    #[must_use]
    pub const fn latency(&self) -> usize {
        self.latency
    }

    /// Reads and processes the next `frames` input frames into `input`.
    fn feed(&mut self, frames: usize) {
        for (buffer, signal) in self.input.iter_mut().zip(
            self.channels
                .iter()
                .chain(std::iter::repeat(&Signal::default())),
        ) {
            buffer.clear();
            buffer.resize(frames, 0.0);
            let skip = usize::try_from(-self.clock).unwrap_or(0).min(frames);
            if skip < frames {
                let from = (self.clock + skip as i64) as usize;
                signal.read_into(from, &mut buffer[skip..]);
            }
        }
        if !self.chain.is_empty() {
            let mut parts: Vec<&mut [f32]> = self.input.iter_mut().map(Vec::as_mut_slice).collect();
            self.chain.process(&mut parts, self.clock);
        }
        self.clock += frames as i64;
    }

    /// Renders the next frames of the processed track into `out`, one
    /// slice per channel, all equally long.
    pub fn render(&mut self, out: &mut [&mut [f32]]) {
        let frames = out.first().map_or(0, |channel| channel.len());
        let mut done = 0;
        while done < frames {
            let step = (frames - done).min(RENDER_BLOCK);
            self.feed(step);
            for (target, source) in out.iter_mut().zip(&self.input) {
                target[done..done + step].copy_from_slice(&source[..step]);
            }
            done += step;
        }
    }

    /// Changes the chain while rendering. When the latency changes, the
    /// input jumps so that the output stays aligned to the timeline.
    pub fn update(&mut self, effects: &[TrackEffect], fresh: Fresh) -> Vec<Box<dyn Processor>> {
        let position = self.position();
        let garbage = self.chain.update(effects, fresh);
        self.latency = self.chain.latency();
        self.clock = position + self.latency as i64;
        garbage
    }
}

/// Renders frames `range` of a track through its chain, as playback would
/// from `range.start`. Returns one vector per channel.
#[must_use]
pub fn render_track(
    track: &Track,
    rate: u32,
    noise: Option<&NoiseProfile>,
    range: std::ops::Range<usize>,
) -> Vec<Vec<f32>> {
    let mut renderer = TrackRenderer::new(track, rate, noise, range.start);
    let mut out: Vec<Vec<f32>> = vec![vec![0.0; range.len()]; renderer.channels()];
    let mut parts: Vec<&mut [f32]> = out.iter_mut().map(Vec::as_mut_slice).collect();
    renderer.render(&mut parts);
    out
}

/// Frames that one processed peak summarizes.
pub const PEAK_BIN: usize = 64;

/// Renders frames `range` of a track through its chain and returns, per
/// channel, the lowest and highest sample of each [`PEAK_BIN`] frames.
#[must_use]
pub fn render_peaks(
    track: &Track,
    rate: u32,
    noise: Option<&NoiseProfile>,
    range: std::ops::Range<usize>,
) -> Vec<Vec<[f32; 2]>> {
    render_track(track, rate, noise, range)
        .iter()
        .map(|channel| {
            channel
                .chunks(PEAK_BIN)
                .map(|bin| {
                    bin.iter()
                        .fold([f32::INFINITY, f32::NEG_INFINITY], |[low, high], &s| {
                            [low.min(s), high.max(s)]
                        })
                })
                .collect()
        })
        .collect()
}

/// Runs one live effect over whole channels, as the `effect` edit does:
/// the same processor as a chain, with its latency taken out.
#[must_use]
pub fn run_offline(
    params: &Params,
    channels: Vec<Vec<f32>>,
    rate: u32,
    noise: Option<&NoiseProfile>,
) -> Vec<Vec<f32>> {
    let effect = TrackEffect {
        id: "offline".to_owned(),
        enabled: true,
        params: params.clone(),
        automation: Automation::default(),
        mix: 1.0,
        range: None,
    };
    let len = channels.iter().map(Vec::len).max().unwrap_or(0);
    let count = channels.len().max(1);
    let mut chain = Chain::new(std::slice::from_ref(&effect), count, rate, noise);
    let latency = chain.latency();
    let mut out: Vec<Vec<f32>> = vec![Vec::with_capacity(len); count];
    let mut block: Vec<Vec<f32>> = vec![Vec::with_capacity(RENDER_BLOCK); count];
    let total = len + latency;
    let mut clock = 0;
    while clock < total {
        let step = (total - clock).min(RENDER_BLOCK);
        for (buffer, channel) in block
            .iter_mut()
            .zip(channels.iter().chain(std::iter::repeat(&Vec::new())))
        {
            buffer.clear();
            buffer.extend(
                (clock..clock + step).map(|index| channel.get(index).copied().unwrap_or(0.0)),
            );
        }
        let mut parts: Vec<&mut [f32]> = block.iter_mut().map(Vec::as_mut_slice).collect();
        chain.process(&mut parts, clock as i64);
        for (target, source) in out.iter_mut().zip(&block) {
            // Drop the first `latency` frames of output.
            let skip = latency.saturating_sub(clock).min(step);
            target.extend_from_slice(&source[skip..]);
        }
        clock += step;
    }
    for channel in &mut out {
        channel.truncate(len);
    }
    out
}

/// The earliest timeline frame whose sound differs between two chains, or
/// `None` when they sound the same. A change of structure, a plain value,
/// or a mix changes everything; a keyframe change starts at the key before
/// the first differing key, where the interpolation starts to differ.
#[must_use]
pub fn earliest_change(old: &[TrackEffect], new: &[TrackEffect], rate: u32) -> Option<usize> {
    let enabled = |list: &[TrackEffect]| -> Vec<TrackEffect> {
        list.iter().filter(|e| e.enabled).cloned().collect()
    };
    let (old, new) = (enabled(old), enabled(new));
    if old.len() != new.len() {
        return Some(0);
    }
    let mut earliest: Option<f64> = None;
    let mut note =
        |seconds: f64| earliest = Some(earliest.map_or(seconds, |e: f64| e.min(seconds)));
    for (a, b) in old.iter().zip(&new) {
        if a.id != b.id || a.kind() != b.kind() {
            return Some(0);
        }
        // Plain values of keys without keyframes.
        let keys: std::collections::BTreeSet<&String> = a
            .params
            .values()
            .keys()
            .chain(b.params.values().keys())
            .collect();
        for key in keys {
            let animated = a.automation.0.contains_key(key.as_str())
                && b.automation.0.contains_key(key.as_str())
                && key != MIX_KEY;
            if !animated && a.params.values().get(key) != b.params.values().get(key) {
                return Some(0);
            }
        }
        if a.range != b.range {
            // A whole-track side changes everything; two ranges change from the earlier start.
            match (a.range, b.range) {
                (Some((x, _)), Some((y, _))) => note(x.min(y)),
                _ => return Some(0),
            }
        }
        let a_mix_keys = a.automation.0.contains_key(MIX_KEY);
        if !a_mix_keys && !b.automation.0.contains_key(MIX_KEY) && (a.mix - b.mix).abs() > 1e-12 {
            return Some(0);
        }
        let names: std::collections::BTreeSet<&String> =
            a.automation.0.keys().chain(b.automation.0.keys()).collect();
        for name in names {
            match (a.automation.0.get(name), b.automation.0.get(name)) {
                (Some(x), Some(y)) => {
                    let first = x
                        .iter()
                        .zip(y)
                        .position(|(p, q)| p != q)
                        .unwrap_or(x.len().min(y.len()));
                    if first < x.len().max(y.len()) {
                        if first == 0 {
                            return Some(0);
                        }
                        let previous = x[first - 1].0.min(y[first - 1].0);
                        note(previous);
                    }
                }
                _ => return Some(0),
            }
        }
    }
    earliest.map(|seconds| (seconds.max(0.0) * f64::from(rate)) as usize)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::audio_edit::{
        dsp::Noise,
        params::{ParamValue, Params},
    };

    const RATE: u32 = 48_000;

    fn lin(points: &[(f64, f64)]) -> Vec<Key> {
        points
            .iter()
            .map(|&(time, value)| (time, value, Ease::Linear))
            .collect()
    }

    #[test]
    fn every_ease_shapes_its_segment_and_hold_jumps() {
        let at = |ease: Ease, time: f64| {
            evaluate(&[(1.0, 0.0, ease), (3.0, 10.0, Ease::Linear)], time).unwrap()
        };
        for ease in [
            Ease::Linear,
            Ease::EaseIn,
            Ease::EaseOut,
            Ease::EaseInOut,
            Ease::Hold,
        ] {
            // Held before the first key and after the last.
            assert_eq!(at(ease, 0.0), 0.0);
            assert_eq!(at(ease, 1.0), 0.0);
            assert_eq!(at(ease, 3.0), 10.0);
            assert_eq!(at(ease, 9.0), 10.0);
        }
        assert!((at(Ease::Linear, 1.5) - 2.5).abs() < 1e-12);
        assert!((at(Ease::EaseIn, 1.5) - 0.625).abs() < 1e-12);
        assert!((at(Ease::EaseOut, 1.5) - 4.375).abs() < 1e-12);
        assert!((at(Ease::EaseInOut, 1.5) - 1.5625).abs() < 1e-12);
        assert!((at(Ease::EaseInOut, 2.0) - 5.0).abs() < 1e-12);
        assert_eq!(at(Ease::Hold, 2.999), 0.0);
        assert_eq!(Ease::parse("easeInOut"), Ease::EaseInOut);
        assert_eq!(Ease::parse("nonsense"), Ease::Linear);
        assert_eq!(Ease::Hold.name(), "hold");
    }

    #[test]
    fn a_held_gain_jumps_within_the_de_zipper_time() {
        let mut fx = effect("amplify", "gain");
        fx.params.set("allowClip", ParamValue::Bool(true));
        fx.automation = Automation::new([(
            "gain".to_owned(),
            vec![(0.0, 0.0, Ease::Hold), (0.5, -20.0, Ease::Linear)],
        )]);
        let mut chain = Chain::new(std::slice::from_ref(&fx), 1, RATE, None);
        let input = vec![vec![1.0_f32; RATE as usize]];
        let out = run_blocks(&mut chain, &input, &mut || 480);
        let jump = RATE as usize / 2;
        // Full level up to the key; the 2 ms de-zipper settles within 20 ms.
        assert!((out[0][jump - 1] - 1.0).abs() < 1e-6);
        assert!(
            (out[0][jump + 960] - 0.1).abs() < 0.001,
            "{}",
            out[0][jump + 960]
        );
    }

    fn noise(len: usize, seed: u64) -> Vec<f32> {
        let mut source = Noise::new(seed);
        (0..len).map(|_| (source.sample() * 0.4) as f32).collect()
    }

    fn effect(kind: &str, id: &str) -> TrackEffect {
        TrackEffect::new(
            id.to_owned(),
            true,
            Params::effect(kind, HashMap::new()).unwrap(),
            Automation::default(),
            1.0,
        )
        .unwrap()
    }

    /// Runs a chain over channels in blocks of the given sizes.
    fn run_blocks(
        chain: &mut Chain,
        input: &[Vec<f32>],
        sizes: &mut dyn FnMut() -> usize,
    ) -> Vec<Vec<f32>> {
        let len = input[0].len();
        let mut out = input.to_vec();
        let mut at = 0;
        while at < len {
            let step = sizes().clamp(1, len - at);
            let mut parts: Vec<&mut [f32]> =
                out.iter_mut().map(|c| &mut c[at..at + step]).collect();
            chain.process(&mut parts, at as i64);
            at += step;
        }
        out
    }

    #[test]
    fn every_live_effect_is_the_same_for_any_block_size() {
        let input = vec![noise(30_000, 1), noise(30_000, 2)];
        for kind in live::LIVE_EFFECTS {
            let mut fx = effect(kind, "a");
            // Animate one number parameter, when there is one, to cover
            // keyframes too.
            if let Some(key) = fx
                .params
                .number_keys()
                .into_iter()
                .find(|key| *key != MIX_KEY)
            {
                let range = (
                    fx.params.num(key),
                    fx.params.clamp(key, fx.params.num(key) * 0.5 + 1.0),
                );
                fx.automation =
                    Automation::new([(key.to_owned(), lin(&[(0.1, range.0), (0.5, range.1)]))]);
            }
            fx.automation
                .0
                .insert(MIX_KEY.to_owned(), lin(&[(0.0, 0.2), (0.6, 1.0)]));
            let mut whole = Chain::new(std::slice::from_ref(&fx), 2, RATE, None);
            let expected = run_blocks(&mut whole, &input, &mut || 30_000);
            let mut seed = Noise::new(9);
            let mut chain = Chain::new(std::slice::from_ref(&fx), 2, RATE, None);
            let got = run_blocks(&mut chain, &input, &mut || {
                1 + ((seed.sample() + 1.0) * 700.0) as usize
            });
            for (a, b) in expected.iter().flatten().zip(got.iter().flatten()) {
                assert!((a - b).abs() < 1e-6, "{kind}: {a} vs {b}");
            }
            assert!(expected.iter().flatten().all(|s| s.is_finite()), "{kind}");
        }
    }

    #[test]
    fn automation_interpolates_and_holds() {
        let automation = Automation::new([("gain".to_owned(), lin(&[(2.0, 6.0), (1.0, -6.0)]))]);
        assert_eq!(automation.value("gain", 0.0), Some(-6.0));
        assert_eq!(automation.value("gain", 1.5), Some(0.0));
        assert_eq!(automation.value("gain", 9.0), Some(6.0));
        assert_eq!(automation.value("other", 1.0), None);
        let params = Params::effect("amplify", HashMap::new()).unwrap();
        let big = Automation::new([("gain".to_owned(), lin(&[(0.0, 500.0)]))]);
        let view = ParamView {
            params: &params,
            automation: &big,
            seconds: 0.0,
        };
        assert_eq!(view.num("gain"), 48.0);
    }

    #[test]
    fn a_keyframed_gain_moves_without_steps() {
        let mut fx = effect("amplify", "gain");
        fx.params.set("allowClip", ParamValue::Bool(true));
        // A jump of 24 dB within one cell.
        fx.automation = Automation::new([("gain".to_owned(), lin(&[(0.5, -12.0), (0.501, 12.0)]))]);
        let mut chain = Chain::new(std::slice::from_ref(&fx), 1, RATE, None);
        let input = vec![vec![0.1_f32; RATE as usize]];
        let out = run_blocks(&mut chain, &input, &mut || 512);
        let largest = out[0]
            .windows(2)
            .map(|w| (w[1] - w[0]).abs())
            .fold(0.0_f32, f32::max);
        // The full jump is 0.1 * (3.98 - 0.25) = 0.37; the smoothing
        // spreads it over about 10 ms.
        assert!(largest < 0.005, "{largest}");
        assert!((out[0][RATE as usize - 1] - 0.1 * 3.981).abs() < 0.01);
    }

    #[test]
    fn a_chain_update_keeps_the_state_of_kept_effects() {
        let mut echo = effect("echo", "echo");
        echo.params.set("delay", ParamValue::Number(100.0));
        let mut chain = Chain::new(std::slice::from_ref(&echo), 1, RATE, None);
        let mut impulse = vec![vec![0.0_f32; 4800]];
        impulse[0][0] = 1.0;
        let _ = run_blocks(&mut chain, &impulse, &mut || 4800);
        // Change a value and add an effect after it: the echo of the
        // impulse still sounds at 100 ms.
        echo.params.set("decay", ParamValue::Number(40.0));
        let gain = effect("invert", "flip");
        let garbage = chain.update(&[echo.clone(), gain], Vec::new());
        assert!(garbage.is_empty());
        let silent = vec![vec![0.0_f32; 9600]];
        let mut at = 4800;
        let mut out = silent.clone();
        {
            let mut parts: Vec<&mut [f32]> = out.iter_mut().map(Vec::as_mut_slice).collect();
            chain.process(&mut parts, at);
            at += 9600;
        }
        assert!(at > 0);
        // The second repeat at 200 ms: 0.5 (old decay) * 0.4 (new), inverted.
        let repeat = out[0][4800 - 1..4800 + 2]
            .iter()
            .fold(0.0_f32, |m, s| m.max(s.abs()));
        assert!(repeat > 0.15, "{repeat}");
        // A replaced effect is handed back.
        let garbage = chain.update(&[effect("invert", "flip")], Vec::new());
        assert_eq!(garbage.len(), 1);
    }

    #[test]
    fn latency_is_compensated() {
        let input = vec![noise(20_000, 4)];
        for kind in [
            "pitch",
            "noiseReduction",
            "spectralEq",
            "eqCurve",
            "compressor",
            "limiter",
            "gate",
        ] {
            let mut params = Params::effect(kind, HashMap::new()).unwrap();
            // Settings that leave the sound as it is.
            params.set("semitones", ParamValue::Number(0.0));
            params.set("reduce", ParamValue::Number(0.0));
            params.set("gain", ParamValue::Number(0.0));
            params.set(
                "threshold",
                ParamValue::Number(if kind == "gate" { -96.0 } else { 0.0 }),
            );
            params.set("ceiling", ParamValue::Number(0.0));
            let out = run_offline(&params, input.clone(), RATE, None);
            assert_eq!(out[0].len(), input[0].len());
            // The output lines up with the input: correlation peaks at lag 0.
            let correlate = |lag: usize| -> f64 {
                (5000..15_000)
                    .map(|i| f64::from(out[0][i]) * f64::from(input[0][i + lag]))
                    .sum()
            };
            let at_zero = correlate(0);
            for lag in [1, 2, 64, 256, 2048] {
                assert!(at_zero > correlate(lag).abs() * 2.0, "{kind} lag {lag}");
            }
            assert!(at_zero > 0.0, "{kind}");
        }
    }

    #[test]
    fn earliest_change_finds_the_first_moved_key() {
        let mut a = effect("amplify", "x");
        a.automation = Automation::new([(
            "gain".to_owned(),
            lin(&[(1.0, 0.0), (2.0, 3.0), (3.0, 0.0)]),
        )]);
        let mut b = a.clone();
        b.automation.0.get_mut("gain").unwrap()[2].1 = 6.0;
        assert_eq!(earliest_change(&[a.clone()], &[b], 100), Some(200));
        assert_eq!(earliest_change(&[a.clone()], &[a.clone()], 100), None);
        let mut c = a.clone();
        c.mix = 0.5;
        assert_eq!(earliest_change(&[a.clone()], &[c], 100), Some(0));
        assert_eq!(earliest_change(&[a], &[], 100), Some(0));
    }
}

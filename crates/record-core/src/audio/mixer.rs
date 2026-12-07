//! Mixing several audio sources into one stereo stream.
//!
//! Each source (a playback device in loopback, a microphone, or one
//! application) runs its own capture thread. That thread converts its sound
//! to stereo at the session rate and pushes it into a [`SourceRing`]. One
//! clock thread pulls the same number of frames from every ring, applies
//! the live [`SourceLevel`] of each source, and sums them.
//!
//! Sync: the clock runs on the system timer, not on any one device. A ring
//! starts to play only after it holds [`RING_TARGET_MS`] of sound, so
//! sources that start at different times line up within one packet. A
//! source whose device clock runs fast slowly grows its ring; the ring then
//! drops one frame every [`SLIP_INTERVAL`] frames, and above
//! [`RING_MAX_MS`] it drops the oldest sound at once. A slow source repeats
//! one frame instead, and an empty ring plays silence until it is primed
//! again. The output skips its first [`RING_TARGET_MS`], so the mix is not
//! late against the video timeline.

use std::{
    collections::{HashMap, VecDeque},
    fs::File,
    io::{BufWriter, Seek, SeekFrom, Write},
    path::{Path, PathBuf},
    sync::{Arc, Mutex, PoisonError},
};

use anyhow::{Context, Result};

use crate::audio_edit::chain::{Chain, TrackEffect};

/// Sample rate of every mix, in frames per second.
pub const SESSION_RATE: u32 = 48_000;
/// Sound a ring holds before it plays, and the level it keeps.
pub const RING_TARGET_MS: u32 = 60;
/// Distance from the target level at which a ring starts to slip frames.
pub const RING_BAND_MS: u32 = 20;
/// Most sound a ring holds before it drops the oldest at once.
pub const RING_MAX_MS: u32 = 300;
/// Frames between two slips of one ring.
pub const SLIP_INTERVAL: u32 = 480;
/// Lowest fader position in decibels. It means silence.
pub const MIN_DB: f32 = -60.0;
/// Highest fader position in decibels.
pub const MAX_DB: f32 = 12.0;
/// Level above which the sum is bent softly toward full scale.
const CLIP_KNEE: f32 = 0.9;
/// Id of the meter of the whole mix.
pub const MASTER_ID: &str = "master";

/// What one mix source captures.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SourceKind {
    /// What a playback device plays (loopback).
    Output,
    /// What a microphone or line input hears.
    Input,
    /// What one application and its child processes play.
    App,
    /// What every application plays except one and its child processes.
    ExceptApp,
}

impl SourceKind {
    /// The name used in settings files and by the interface.
    #[must_use]
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Output => "output",
            Self::Input => "input",
            Self::App => "app",
            Self::ExceptApp => "exceptApp",
        }
    }

    /// Reads a name written by [`Self::as_str`].
    #[must_use]
    pub fn parse(text: &str) -> Option<Self> {
        match text {
            "output" => Some(Self::Output),
            "input" => Some(Self::Input),
            "app" => Some(Self::App),
            "exceptApp" => Some(Self::ExceptApp),
            _ => None,
        }
    }

    /// Reports whether the source needs per-process loopback.
    #[must_use]
    pub const fn is_process(self) -> bool {
        matches!(self, Self::App | Self::ExceptApp)
    }
}

/// The live settings of one source: they change while a recording runs.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct SourceLevel {
    /// Fader position in decibels, from [`MIN_DB`] to [`MAX_DB`].
    pub gain_db: f32,
    /// Silences the source in the mix and in its own track.
    pub muted: bool,
    /// While any source is soloed, only soloed sources reach the mix.
    pub solo: bool,
    /// Balance from -1 (left) through 0 (center) to 1 (right).
    pub pan: f32,
}

impl Default for SourceLevel {
    fn default() -> Self {
        Self {
            gain_db: 0.0,
            muted: false,
            solo: false,
            pan: 0.0,
        }
    }
}

impl SourceLevel {
    /// Returns the same level with every value in its range.
    #[must_use]
    pub fn clamped(self) -> Self {
        Self {
            gain_db: if self.gain_db.is_finite() {
                self.gain_db.clamp(MIN_DB, MAX_DB)
            } else {
                0.0
            },
            muted: self.muted,
            solo: self.solo,
            pan: if self.pan.is_finite() {
                self.pan.clamp(-1.0, 1.0)
            } else {
                0.0
            },
        }
    }
}

/// One source of a mix.
#[derive(Clone, Debug, PartialEq)]
pub struct MixSource {
    /// Stable id chosen by the interface.
    pub id: String,
    /// What the source captures.
    pub kind: SourceKind,
    /// The endpoint id of a device (`None` is the default device of its
    /// kind), or the executable file name of an application.
    pub target: Option<String>,
    /// The name shown on the channel strip and given to its own track.
    pub name: String,
    /// Gain, mute, solo, and pan when the recording starts.
    pub level: SourceLevel,
    /// Also writes this source alone to its own file.
    pub own_track: bool,
    /// Insert effects, run live after the fader and before pan and the sum.
    pub effects: Vec<TrackEffect>,
}

/// The sources of one recording.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct MixPlan {
    /// Sources in strip order.
    pub sources: Vec<MixSource>,
}

impl MixPlan {
    /// A mix of one device. `None` records what the default playback
    /// device plays.
    #[must_use]
    pub fn single_device(id: Option<String>, input: bool, name: &str) -> Self {
        Self {
            sources: vec![MixSource {
                id: "main".to_owned(),
                kind: if input {
                    SourceKind::Input
                } else {
                    SourceKind::Output
                },
                target: id,
                name: name.to_owned(),
                level: SourceLevel::default(),
                own_track: false,
                effects: Vec::new(),
            }],
        }
    }

    /// What the recorders did before mixes existed: the default playback
    /// device in loopback.
    #[must_use]
    pub fn default_loopback() -> Self {
        Self::single_device(None, false, "Desktop audio")
    }
}

/// Live levels shared by the interface and every running mixer.
#[derive(Clone, Debug, Default)]
pub struct MixControls(Arc<Mutex<Live>>);

/// What the interface changes while a mix runs.
#[derive(Debug, Default)]
struct Live {
    /// Gain, mute, solo, and pan per source.
    levels: HashMap<String, SourceLevel>,
    /// Insert effects per source.
    effects: HashMap<String, Vec<TrackEffect>>,
    /// Counts changes of `effects`, so mixers rebuild only after one.
    generation: u64,
}

impl MixControls {
    /// Creates controls that hold the starting levels of a plan.
    #[must_use]
    pub fn from_plan(plan: &MixPlan) -> Self {
        let controls = Self::default();
        controls.load(plan);
        controls
    }

    /// Replaces every level with the starting levels of a plan.
    pub fn load(&self, plan: &MixPlan) {
        let mut live = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        live.levels.clear();
        live.effects.clear();
        for source in &plan.sources {
            live.levels
                .insert(source.id.clone(), source.level.clamped());
            live.effects
                .insert(source.id.clone(), source.effects.clone());
        }
        live.generation += 1;
    }

    /// Sets the level of one source. Running mixers use it on their next tick.
    pub fn set(&self, id: &str, level: SourceLevel) {
        self.0
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .levels
            .insert(id.to_owned(), level.clamped());
    }

    /// Sets the insert effects of one source. Running mixers take them on
    /// their next tick; an effect that keeps its id keeps its state.
    pub fn set_effects(&self, id: &str, effects: Vec<TrackEffect>) {
        let mut live = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        live.effects.insert(id.to_owned(), effects);
        live.generation += 1;
    }

    /// The effects of each id when they changed since `seen`, with the new
    /// generation; `None` when nothing changed.
    #[must_use]
    pub fn effects_since(&self, seen: u64, ids: &[String]) -> Option<(u64, Vec<Vec<TrackEffect>>)> {
        let live = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        (live.generation != seen).then(|| {
            (
                live.generation,
                ids.iter()
                    .map(|id| live.effects.get(id).cloned().unwrap_or_default())
                    .collect(),
            )
        })
    }

    /// Returns the level of each id, or the default for an unknown id.
    #[must_use]
    pub fn levels(&self, ids: &[String]) -> Vec<SourceLevel> {
        let live = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        ids.iter()
            .map(|id| live.levels.get(id).copied().unwrap_or_default())
            .collect()
    }
}

/// One running program that has an audio session.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AudioApp {
    /// Process id of the top process of the program (its children are captured too).
    pub pid: u32,
    /// The name the program gives itself, or its file name.
    pub name: String,
    /// Executable file name such as `Spotify.exe`. Mixes store this.
    pub exe: String,
    /// Reports whether one of its sessions plays sound now.
    pub playing: bool,
    /// The title of its main window, when it has one.
    pub title: Option<String>,
}

/// The level of one source over the last meter window.
#[derive(Clone, Debug, PartialEq)]
pub struct SourceMeter {
    /// The source id, or [`MASTER_ID`] for the whole mix.
    pub id: String,
    /// Highest absolute left and right sample, after the fader.
    pub peak: [f32; 2],
    /// Root mean square of left and right, after the fader.
    pub rms: [f32; 2],
}

/// Receives meters about 30 times each second.
pub type MeterSink = Arc<dyn Fn(&[SourceMeter]) + Send + Sync>;

/// Converts a fader position to a linear gain. [`MIN_DB`] and below is silence.
#[must_use]
pub fn db_to_gain(db: f32) -> f32 {
    if !db.is_finite() || db <= MIN_DB {
        0.0
    } else {
        10_f32.powf(db.min(MAX_DB) / 20.0)
    }
}

/// Left and right gains of a balance control.
///
/// The center leaves both sides at unity. Turning toward one side lowers
/// the other side along a cosine, so a stereo source never gets louder
/// than its fader and a hard pan silences the far side.
#[must_use]
pub fn pan_gains(pan: f32) -> (f32, f32) {
    let pan = if pan.is_finite() {
        pan.clamp(-1.0, 1.0)
    } else {
        0.0
    };
    let fade = |amount: f32| (amount * std::f32::consts::FRAC_PI_2).cos();
    if pan >= 0.0 {
        (fade(pan), 1.0)
    } else {
        (1.0, fade(-pan))
    }
}

/// Left and right gains of a source given whether any source is soloed.
#[must_use]
pub fn channel_gains(level: SourceLevel, any_solo: bool) -> (f32, f32) {
    let level = level.clamped();
    if level.muted || (any_solo && !level.solo) {
        return (0.0, 0.0);
    }
    let gain = db_to_gain(level.gain_db);
    let (left, right) = pan_gains(level.pan);
    (gain * left, gain * right)
}

/// Keeps a summed sample inside full scale. Below the knee it is unchanged;
/// above it the sample bends smoothly toward 1 and never reaches past it.
#[must_use]
pub fn soft_clip(sample: f32) -> f32 {
    if !sample.is_finite() {
        return 0.0;
    }
    let magnitude = sample.abs();
    if magnitude <= CLIP_KNEE {
        sample
    } else {
        let room = 1.0 - CLIP_KNEE;
        let bent = CLIP_KNEE + room * ((magnitude - CLIP_KNEE) / room).tanh();
        bent.min(1.0).copysign(sample)
    }
}

/// Frames in a span of milliseconds at a rate.
#[must_use]
pub const fn frames_in(ms: u32, rate: u32) -> usize {
    (rate as u64 * ms as u64 / 1_000) as usize
}

/// The sound of one source between its capture thread and the mix clock.
#[derive(Debug)]
pub struct SourceRing {
    /// Stereo frames in arrival order.
    frames: VecDeque<[f32; 2]>,
    /// The ring plays; until then it gives silence.
    primed: bool,
    /// Level the ring keeps, in frames.
    target: usize,
    /// Distance from the target at which slipping starts, in frames.
    band: usize,
    /// Level above which the oldest frames drop at once.
    max: usize,
    /// Frames pulled since the last slip check.
    since_slip: u32,
    /// Frames dropped or repeated to follow the clock, for tests and reports.
    slipped: i64,
    /// Frames of silence given because the ring ran dry.
    starved: u64,
}

/// A ring shared by one capture thread and the clock thread.
pub type SharedRing = Arc<Mutex<SourceRing>>;

impl SourceRing {
    /// Creates an empty ring for a session rate.
    #[must_use]
    pub fn new(rate: u32) -> Self {
        let target = frames_in(RING_TARGET_MS, rate).max(1);
        Self {
            frames: VecDeque::with_capacity(frames_in(RING_MAX_MS, rate) + 4_096),
            primed: false,
            target,
            band: frames_in(RING_BAND_MS, rate).max(1),
            max: frames_in(RING_MAX_MS, rate).max(target * 2),
            since_slip: 0,
            slipped: 0,
            starved: 0,
        }
    }

    /// Creates a ring that a capture thread and the clock share.
    #[must_use]
    pub fn shared(rate: u32) -> SharedRing {
        Arc::new(Mutex::new(Self::new(rate)))
    }

    /// Frames waiting in the ring.
    #[must_use]
    pub fn len(&self) -> usize {
        self.frames.len()
    }

    /// Reports whether the ring is empty.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.frames.is_empty()
    }

    /// Frames dropped (positive) or repeated (negative) to follow the clock.
    #[must_use]
    pub const fn slipped(&self) -> i64 {
        self.slipped
    }

    /// Frames of silence given because the ring ran dry.
    #[must_use]
    pub const fn starved(&self) -> u64 {
        self.starved
    }

    /// Adds converted stereo sound from the capture thread.
    pub fn push(&mut self, left: &[f32], right: &[f32]) {
        self.frames
            .extend(left.iter().zip(right).map(|(left, right)| [*left, *right]));
        if self.frames.len() > self.max {
            // The source runs far ahead of the clock: drop to the target.
            let extra = self.frames.len() - self.target;
            self.frames.drain(..extra);
            self.slipped += extra as i64;
        }
    }

    /// Drops everything, for a pause.
    pub fn clear(&mut self) {
        self.frames.clear();
        self.primed = false;
    }

    /// Pulls exactly `count` frames into `out`, which it clears first.
    /// Missing sound becomes silence.
    pub fn pull(&mut self, count: usize, out: &mut Vec<[f32; 2]>) {
        out.clear();
        if !self.primed {
            if self.frames.len() >= self.target {
                self.primed = true;
            } else {
                out.resize(count, [0.0; 2]);
                return;
            }
        }
        while out.len() < count {
            if self.since_slip >= SLIP_INTERVAL {
                // Follow the clock by one frame when the level strays.
                self.since_slip = 0;
                let level = self.frames.len();
                if level > self.target + self.band {
                    self.frames.pop_front();
                    self.slipped += 1;
                } else if level + self.band < self.target
                    && let Some(last) = out.last().or(self.frames.front()).copied()
                {
                    out.push(last);
                    self.slipped -= 1;
                    continue;
                }
            }
            let Some(frame) = self.frames.pop_front() else {
                // The source fell behind or stopped sending: wait for it.
                self.primed = false;
                self.starved += (count - out.len()) as u64;
                out.resize(count, [0.0; 2]);
                return;
            };
            out.push(frame);
            self.since_slip += 1;
        }
    }
}

/// Sums of one meter window.
#[derive(Clone, Copy, Debug, Default)]
struct MeterSums {
    /// Highest absolute sample of each side.
    peak: [f32; 2],
    /// Sum of squares of each side.
    squares: [f64; 2],
}

impl MeterSums {
    /// Adds one frame.
    fn add(&mut self, frame: [f32; 2]) {
        for ((peak, squares), sample) in self.peak.iter_mut().zip(&mut self.squares).zip(frame) {
            *peak = peak.max(sample.abs());
            *squares += f64::from(sample) * f64::from(sample);
        }
    }

    /// Closes the window into a meter.
    fn take(&mut self, id: &str, frames: u64) -> SourceMeter {
        let rms = |squares: f64| {
            if frames == 0 {
                0.0
            } else {
                (squares / frames as f64).sqrt() as f32
            }
        };
        let meter = SourceMeter {
            id: id.to_owned(),
            peak: self.peak,
            rms: [rms(self.squares[0]), rms(self.squares[1])],
        };
        *self = Self::default();
        meter
    }
}

/// One mixed block: the sum, and each source after its fader.
#[derive(Clone, Debug, Default)]
pub struct MixBlock {
    /// Left samples of the sum.
    pub left: Vec<f32>,
    /// Right samples of the sum.
    pub right: Vec<f32>,
    /// Each source after its gain, pan, and mute, in plan order.
    pub sources: Vec<Vec<[f32; 2]>>,
}

impl MixBlock {
    /// Interleaved PCM16 of the sum.
    #[must_use]
    pub fn pcm(&self) -> Vec<i16> {
        let mut pcm = Vec::with_capacity(self.left.len() * 2);
        for (left, right) in self.left.iter().zip(&self.right) {
            pcm.push(to_i16(*left));
            pcm.push(to_i16(*right));
        }
        pcm
    }

    /// Frames in the block.
    #[must_use]
    pub fn frames(&self) -> usize {
        self.left.len()
    }
}

/// Converts one normalized sample to PCM16.
#[must_use]
pub fn to_i16(sample: f32) -> i16 {
    let sample = if sample.is_finite() {
        sample.clamp(-1.0, 1.0)
    } else {
        0.0
    };
    (sample * f32::from(i16::MAX)).round() as i16
}

/// A sample, or silence for one an effect broke.
#[inline]
fn finite(sample: f32) -> f32 {
    if sample.is_finite() { sample } else { 0.0 }
}

/// Ids of sources that only write their own track and stay out of the sum:
/// the apps and the microphone split out of a video, whose sound the mix
/// already has through the desktop loopback.
pub const TRACK_ONLY_PREFIX: &str = "split:";

/// Reports whether a source id is one of [`TRACK_ONLY_PREFIX`].
#[must_use]
pub fn is_track_only(id: &str) -> bool {
    id.starts_with(TRACK_ONLY_PREFIX)
}

/// Sums sources with their levels and keeps their meters.
#[derive(Debug)]
pub struct Mixer {
    /// Source ids in plan order.
    ids: Vec<String>,
    /// Meter sums of each source, then the master.
    meters: Vec<MeterSums>,
    /// Frames in the open meter window.
    meter_frames: u64,
    /// Session rate, for the insert effects.
    rate: u32,
    /// The insert chain of each source, in plan order.
    chains: Vec<Option<Chain>>,
    /// The effects each chain holds now.
    held: Vec<Vec<TrackEffect>>,
    /// Frames mixed so far: the clock of effect automation.
    clock: i64,
    /// Left and right of one source while its chain runs.
    scratch: [Vec<f32>; 2],
}

impl Mixer {
    /// Creates a mixer for sources in this order.
    #[must_use]
    pub fn new(ids: Vec<String>) -> Self {
        Self::with_rate(ids, SESSION_RATE)
    }

    /// Creates a mixer whose insert effects run at `rate`.
    #[must_use]
    pub fn with_rate(ids: Vec<String>, rate: u32) -> Self {
        let meters = vec![MeterSums::default(); ids.len() + 1];
        let count = ids.len();
        Self {
            ids,
            meters,
            meter_frames: 0,
            rate,
            chains: (0..count).map(|_| None).collect(),
            held: vec![Vec::new(); count],
            clock: 0,
            scratch: [Vec::new(), Vec::new()],
        }
    }

    /// Sets the insert effects of the source at `index`. Effects that keep
    /// their id keep their state (a reverb tail, a compressor's envelope).
    pub fn set_effects(&mut self, index: usize, effects: &[TrackEffect]) {
        let (Some(slot), Some(held)) = (self.chains.get_mut(index), self.held.get_mut(index))
        else {
            return;
        };
        if *held == effects {
            return;
        }
        match slot {
            Some(chain) => drop(chain.update(effects, Vec::new())),
            None if effects.iter().any(|effect| effect.enabled) => {
                *slot = Some(Chain::new(effects, 2, self.rate, None));
            }
            None => {}
        }
        *held = effects.to_vec();
    }

    /// Source ids in plan order.
    #[must_use]
    pub fn ids(&self) -> &[String] {
        &self.ids
    }

    /// Mixes one block. `inputs` and `levels` follow plan order and each
    /// input holds `frames` frames.
    pub fn mix(
        &mut self,
        inputs: &[Vec<[f32; 2]>],
        levels: &[SourceLevel],
        frames: usize,
    ) -> MixBlock {
        let any_solo = levels.iter().any(|level| level.solo && !level.muted);
        let mut sum = vec![[0.0_f32; 2]; frames];
        let mut sources = Vec::with_capacity(inputs.len());
        for (index, input) in inputs.iter().enumerate() {
            let level = levels.get(index).copied().unwrap_or_default().clamped();
            // The fader, then the inserts, then pan and the switches. A
            // soloed-out source keeps its own track; only mute silences it.
            let gain = db_to_gain(level.gain_db);
            let [left, right] = &mut self.scratch;
            left.clear();
            right.clear();
            for frame in input.iter().take(frames) {
                left.push(frame[0] * gain);
                right.push(frame[1] * gain);
            }
            left.resize(frames, 0.0);
            right.resize(frames, 0.0);
            if let Some(Some(chain)) = self.chains.get_mut(index)
                && !chain.is_empty()
            {
                chain.process(&mut [left.as_mut_slice(), right.as_mut_slice()], self.clock);
            }
            let (pan_left, pan_right) = pan_gains(level.pan);
            let (track_left, track_right) = if level.muted {
                (0.0, 0.0)
            } else {
                (pan_left, pan_right)
            };
            let track_only = self.ids.get(index).is_some_and(|id| is_track_only(id));
            let (mix_left, mix_right) = if level.muted || track_only || (any_solo && !level.solo) {
                (0.0, 0.0)
            } else {
                (pan_left, pan_right)
            };
            let mut track = Vec::with_capacity(frames);
            for ((l, r), slot) in left.iter().zip(right.iter()).zip(sum.iter_mut()) {
                let (l, r) = (finite(*l), finite(*r));
                slot[0] += l * mix_left;
                slot[1] += r * mix_right;
                let alone = [l * track_left, r * track_right];
                self.meters[index].add(alone);
                track.push(alone);
            }
            sources.push(track);
        }
        let master = self.ids.len();
        let mut block = MixBlock {
            left: Vec::with_capacity(frames),
            right: Vec::with_capacity(frames),
            sources,
        };
        for frame in sum {
            let clipped = [soft_clip(frame[0]), soft_clip(frame[1])];
            self.meters[master].add(clipped);
            block.left.push(clipped[0]);
            block.right.push(clipped[1]);
        }
        self.meter_frames += frames as u64;
        self.clock += frames as i64;
        block
    }

    /// Frames since the last meters.
    #[must_use]
    pub const fn meter_frames(&self) -> u64 {
        self.meter_frames
    }

    /// Closes the meter window: one meter per source, then the master.
    pub fn take_meters(&mut self) -> Vec<SourceMeter> {
        let frames = self.meter_frames;
        self.meter_frames = 0;
        let mut meters = Vec::with_capacity(self.meters.len());
        for (index, sums) in self.meters.iter_mut().enumerate() {
            let id = self.ids.get(index).map_or(MASTER_ID, String::as_str);
            meters.push(sums.take(id, frames));
        }
        meters
    }
}

/// One source written alone to its own file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TrackFile {
    /// The source id.
    pub source_id: String,
    /// The source name.
    pub name: String,
    /// The finished WAV file.
    pub path: PathBuf,
    /// Stereo frames in the file.
    pub frames: u64,
}

/// Writes 16-bit stereo PCM to a WAV file and fixes its sizes on close.
pub struct WavWriter {
    /// The open file.
    file: BufWriter<File>,
    /// Where the file is.
    path: PathBuf,
    /// Stereo frames written.
    frames: u64,
}

impl WavWriter {
    /// Bytes of the canonical WAV header.
    const HEADER: u64 = 44;

    /// Creates a new file; an existing file is never replaced.
    pub fn create(path: &Path, rate: u32) -> Result<Self> {
        let file = File::options()
            .write(true)
            .create_new(true)
            .open(path)
            .with_context(|| format!("could not create {}", path.display()))?;
        let mut writer = Self {
            file: BufWriter::with_capacity(64 * 1_024, file),
            path: path.to_path_buf(),
            frames: 0,
        };
        writer.header(rate, 0)?;
        Ok(writer)
    }

    /// Writes the header for a data size.
    fn header(&mut self, rate: u32, data_bytes: u32) -> Result<()> {
        let channels: u16 = 2;
        let bits: u16 = 16;
        let align = channels * bits / 8;
        let file = &mut self.file;
        file.write_all(b"RIFF")?;
        file.write_all(&(36_u32.saturating_add(data_bytes)).to_le_bytes())?;
        file.write_all(b"WAVEfmt ")?;
        file.write_all(&16_u32.to_le_bytes())?;
        file.write_all(&1_u16.to_le_bytes())?;
        file.write_all(&channels.to_le_bytes())?;
        file.write_all(&rate.to_le_bytes())?;
        file.write_all(&(rate * u32::from(align)).to_le_bytes())?;
        file.write_all(&align.to_le_bytes())?;
        file.write_all(&bits.to_le_bytes())?;
        file.write_all(b"data")?;
        file.write_all(&data_bytes.to_le_bytes())?;
        Ok(())
    }

    /// Appends stereo frames.
    pub fn write(&mut self, frames: &[[f32; 2]]) -> Result<()> {
        let mut bytes = Vec::with_capacity(frames.len() * 4);
        for frame in frames {
            bytes.extend_from_slice(&to_i16(frame[0]).to_le_bytes());
            bytes.extend_from_slice(&to_i16(frame[1]).to_le_bytes());
        }
        self.file
            .write_all(&bytes)
            .with_context(|| format!("could not write {}", self.path.display()))?;
        self.frames += frames.len() as u64;
        Ok(())
    }

    /// Stereo frames written so far.
    #[must_use]
    pub const fn frames(&self) -> u64 {
        self.frames
    }

    /// Fixes the sizes in the header and closes the file.
    pub fn finish(mut self, rate: u32) -> Result<(PathBuf, u64)> {
        let data = u32::try_from(self.frames * 4).unwrap_or(u32::MAX - 36);
        self.file.flush()?;
        self.file.seek(SeekFrom::Start(0))?;
        self.header(rate, data)?;
        self.file
            .seek(SeekFrom::Start(Self::HEADER + u64::from(data)))?;
        self.file
            .flush()
            .with_context(|| format!("could not finish {}", self.path.display()))?;
        Ok((self.path, self.frames))
    }
}

/// A file name part made from a source name: letters, digits, dashes.
#[must_use]
pub fn file_stem(name: &str) -> String {
    let mut stem = String::new();
    for character in name.chars() {
        if character.is_alphanumeric() {
            stem.extend(character.to_lowercase());
        } else if !stem.ends_with('-') && !stem.is_empty() {
            stem.push('-');
        }
        if stem.len() >= 40 {
            break;
        }
    }
    let stem = stem.trim_end_matches('-').to_owned();
    if stem.is_empty() {
        "source".to_owned()
    } else {
        stem
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn level(gain_db: f32, pan: f32) -> SourceLevel {
        SourceLevel {
            gain_db,
            pan,
            ..SourceLevel::default()
        }
    }

    fn ramp(frames: usize, value: f32) -> Vec<[f32; 2]> {
        vec![[value, value]; frames]
    }

    #[test]
    fn decibels_map_to_linear_gain() {
        assert!((db_to_gain(0.0) - 1.0).abs() < 1e-6);
        assert!((db_to_gain(-6.0) - 0.501_187).abs() < 1e-4);
        assert!((db_to_gain(6.0) - 1.995_262).abs() < 1e-4);
        assert_eq!(db_to_gain(MIN_DB), 0.0);
        assert_eq!(db_to_gain(f32::NAN), 0.0);
        assert!((db_to_gain(40.0) - db_to_gain(MAX_DB)).abs() < 1e-6);
    }

    #[test]
    fn the_balance_law_keeps_the_center_at_unity_and_silences_the_far_side() {
        assert_eq!(pan_gains(0.0), (1.0, 1.0));
        let (left, right) = pan_gains(1.0);
        assert!(left.abs() < 1e-6 && (right - 1.0).abs() < 1e-6);
        let (left, right) = pan_gains(-1.0);
        assert!((left - 1.0).abs() < 1e-6 && right.abs() < 1e-6);
        // Half way the far side is down 3 dB: cos(45 degrees).
        let (left, right) = pan_gains(0.5);
        assert!((left - std::f32::consts::FRAC_1_SQRT_2).abs() < 1e-6);
        assert_eq!(right, 1.0);
        assert_eq!(pan_gains(f32::INFINITY), (1.0, 1.0));
        assert_eq!(pan_gains(7.0), pan_gains(1.0));
    }

    #[test]
    fn mute_and_solo_select_what_reaches_the_mix() {
        let muted = SourceLevel {
            muted: true,
            ..SourceLevel::default()
        };
        assert_eq!(channel_gains(muted, false), (0.0, 0.0));
        let plain = SourceLevel::default();
        assert_eq!(channel_gains(plain, true), (0.0, 0.0));
        let soloed = SourceLevel {
            solo: true,
            ..SourceLevel::default()
        };
        assert_eq!(channel_gains(soloed, true), (1.0, 1.0));

        let mut mixer = Mixer::new(vec!["a".into(), "b".into()]);
        let inputs = [ramp(4, 0.25), ramp(4, 0.5)];
        let block = mixer.mix(&inputs, &[soloed, plain], 4);
        assert!(block.left.iter().all(|sample| (sample - 0.25).abs() < 1e-6));
        // The soloed-out source still writes its own track.
        assert!(
            block.sources[1]
                .iter()
                .all(|frame| (frame[0] - 0.5).abs() < 1e-6)
        );
        let block = mixer.mix(&inputs, &[muted, plain], 4);
        assert!(block.left.iter().all(|sample| (sample - 0.5).abs() < 1e-6));
        assert!(block.sources[0].iter().all(|frame| frame == &[0.0, 0.0]));
    }

    #[test]
    fn sources_sum_with_gain_and_pan() {
        let mut mixer = Mixer::new(vec!["a".into(), "b".into()]);
        let inputs = [ramp(8, 0.2), ramp(8, 0.4)];
        let block = mixer.mix(&inputs, &[level(-6.0, 0.0), level(0.0, -1.0)], 8);
        let expected_left = 0.2 * db_to_gain(-6.0) + 0.4;
        let expected_right = 0.2 * db_to_gain(-6.0);
        assert!((block.left[0] - expected_left).abs() < 1e-5);
        assert!((block.right[0] - expected_right).abs() < 1e-5);
        assert_eq!(block.frames(), 8);
    }

    #[test]
    fn a_loud_sum_never_passes_full_scale() {
        assert_eq!(soft_clip(0.5), 0.5);
        assert_eq!(soft_clip(-0.9), -0.9);
        assert!(soft_clip(1.5) <= 1.0 && soft_clip(1.5) > 0.9);
        assert!(soft_clip(-40.0) >= -1.0);
        assert!(soft_clip(0.95) < 0.95 && soft_clip(0.95) > 0.9);
        assert_eq!(soft_clip(f32::NAN), 0.0);
        let mut mixer = Mixer::new(vec!["a".into(), "b".into(), "c".into()]);
        let inputs = [ramp(16, 0.9), ramp(16, 0.9), ramp(16, -0.2)];
        let levels = [level(MAX_DB, 0.0), level(MAX_DB, 0.0), level(0.0, 0.0)];
        let block = mixer.mix(&inputs, &levels, 16);
        assert!(
            block
                .left
                .iter()
                .all(|sample| *sample <= 1.0 && *sample > 0.9)
        );
        assert!(block.pcm().iter().all(|sample| *sample > 29_000));
    }

    #[test]
    fn meters_report_peak_and_rms_after_the_fader() {
        let mut mixer = Mixer::new(vec!["a".into()]);
        let input = vec![[0.5, -0.5], [-0.5, 0.5]];
        mixer.mix(&[input], &[level(-6.0, 0.0)], 2);
        let meters = mixer.take_meters();
        assert_eq!(meters.len(), 2);
        assert_eq!(meters[0].id, "a");
        assert_eq!(meters[1].id, MASTER_ID);
        let expected = 0.5 * db_to_gain(-6.0);
        assert!((meters[0].peak[0] - expected).abs() < 1e-5);
        assert!((meters[0].rms[1] - expected).abs() < 1e-5);
        assert_eq!(mixer.take_meters()[0].peak, [0.0, 0.0]);
    }

    #[test]
    fn a_ring_waits_for_its_target_before_it_plays() {
        let mut ring = SourceRing::new(1_000);
        let mut out = Vec::new();
        ring.push(&[0.5; 30], &[0.5; 30]);
        ring.pull(10, &mut out);
        assert_eq!(out, vec![[0.0; 2]; 10]);
        ring.push(&[0.5; 40], &[0.5; 40]);
        ring.pull(10, &mut out);
        assert_eq!(out, vec![[0.5; 2]; 10]);
    }

    #[test]
    fn a_ring_that_runs_dry_gives_silence_and_primes_again() {
        let mut ring = SourceRing::new(1_000);
        let mut out = Vec::new();
        ring.push(&[0.25; 60], &[0.25; 60]);
        ring.pull(70, &mut out);
        assert_eq!(out.len(), 70);
        assert_eq!(out[59], [0.25; 2]);
        assert_eq!(out[60], [0.0; 2]);
        assert_eq!(ring.starved(), 10);
        ring.push(&[0.25; 10], &[0.25; 10]);
        ring.pull(5, &mut out);
        assert_eq!(out, vec![[0.0; 2]; 5], "below target the ring waits");
    }

    /// Runs a source faster or slower than the clock and returns the ring.
    fn drift(source_rate: f64) -> SourceRing {
        let clock = 48_000_u32;
        let mut ring = SourceRing::new(clock);
        let mut out = Vec::new();
        let mut produced = 0.0_f64;
        let mut produced_frames = 0_usize;
        // Ten minutes in 10 ms ticks.
        for tick in 1..=60_000_u32 {
            produced += source_rate / 100.0;
            let due = produced as usize - produced_frames;
            produced_frames += due;
            ring.push(&vec![0.1; due], &vec![0.1; due]);
            ring.pull(480, &mut out);
            assert_eq!(out.len(), 480);
            if tick > 100 {
                let level = ring.len();
                assert!(
                    level <= frames_in(RING_MAX_MS, clock),
                    "the ring grew to {level} frames"
                );
            }
        }
        ring
    }

    #[test]
    fn a_fast_source_slips_frames_instead_of_growing_late() {
        // 0.1 % fast: 48 extra frames each second.
        let ring = drift(48_048.0);
        assert!(ring.slipped() > 0, "slipped {}", ring.slipped());
        assert_eq!(ring.starved(), 0);
        let target = frames_in(RING_TARGET_MS, 48_000);
        let band = frames_in(RING_BAND_MS, 48_000);
        assert!(ring.len() <= target + band + 960, "level {}", ring.len());
    }

    #[test]
    fn a_slow_source_repeats_frames_instead_of_starving() {
        let ring = drift(47_952.0);
        assert!(ring.slipped() < 0, "slipped {}", ring.slipped());
        assert_eq!(ring.starved(), 0, "the ring never ran dry");
    }

    #[test]
    fn a_ring_far_ahead_drops_to_its_target() {
        let mut ring = SourceRing::new(1_000);
        ring.push(&[0.1; 400], &[0.1; 400]);
        assert_eq!(ring.len(), frames_in(RING_TARGET_MS, 1_000));
        assert_eq!(ring.slipped(), 400 - 60);
    }

    #[test]
    fn controls_hold_clamped_live_levels() {
        let plan = MixPlan::default_loopback();
        let controls = MixControls::from_plan(&plan);
        let ids = vec!["main".to_owned(), "missing".to_owned()];
        assert_eq!(controls.levels(&ids), vec![SourceLevel::default(); 2]);
        controls.set("main", level(99.0, -4.0));
        assert_eq!(controls.levels(&ids)[0], level(MAX_DB, -1.0));
    }

    #[test]
    fn wav_files_have_a_correct_header() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("track.wav");
        let mut writer = WavWriter::create(&path, 48_000).unwrap();
        writer
            .write(&[[0.5, -0.5], [1.0, -1.0], [0.0, 0.0]])
            .unwrap();
        let (path, frames) = writer.finish(48_000).unwrap();
        assert_eq!(frames, 3);
        let bytes = std::fs::read(path).unwrap();
        assert_eq!(bytes.len(), 44 + 12);
        assert_eq!(&bytes[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(bytes[4..8].try_into().unwrap()), 36 + 12);
        assert_eq!(
            u32::from_le_bytes(bytes[24..28].try_into().unwrap()),
            48_000
        );
        assert_eq!(u32::from_le_bytes(bytes[40..44].try_into().unwrap()), 12);
        assert_eq!(i16::from_le_bytes([bytes[48], bytes[49]]), i16::MAX);
        assert!(WavWriter::create(directory.path().join("track.wav").as_path(), 48_000).is_err());
    }

    fn insert(kind: &str, id: &str, mix: f64) -> TrackEffect {
        use crate::audio_edit::{chain::Automation, params::Params};
        TrackEffect::new(
            id.to_owned(),
            true,
            Params::effect(kind, HashMap::new()).unwrap(),
            Automation::default(),
            mix,
        )
        .unwrap()
    }

    #[test]
    fn an_insert_changes_only_its_own_source() {
        let mut mixer = Mixer::new(vec!["a".into(), "b".into()]);
        mixer.set_effects(0, &[insert("invert", "flip", 1.0)]);
        let inputs = [ramp(4_800, 0.25), ramp(4_800, 0.25)];
        let levels = [SourceLevel::default(); 2];
        let mut block = mixer.mix(&inputs, &levels, 4_800);
        for _ in 0..4 {
            block = mixer.mix(&inputs, &levels, 4_800);
        }
        let last = 4_799;
        assert!(
            (block.sources[0][last][0] + 0.25).abs() < 1e-3,
            "a is inverted: {:?}",
            block.sources[0][last]
        );
        assert!(
            (block.sources[1][last][0] - 0.25).abs() < 1e-6,
            "b is untouched"
        );
        assert!(
            block.left[last].abs() < 1e-3,
            "the two cancel in the sum: {}",
            block.left[last]
        );
        // Taking the insert out gives the plain sum again.
        mixer.set_effects(0, &[]);
        for _ in 0..4 {
            block = mixer.mix(&inputs, &levels, 4_800);
        }
        assert!(
            (block.left[last] - 0.5).abs() < 1e-3,
            "{}",
            block.left[last]
        );
    }

    /// Sends one click through a reverb insert, changes the insert at
    /// frame 4800, and answers the loudest sample after the change.
    fn tail_after_change(next: TrackEffect) -> f32 {
        let mut mixer = Mixer::new(vec!["a".into()]);
        mixer.set_effects(0, &[insert("reverb", "room", 1.0)]);
        let level = [SourceLevel::default()];
        let mut click = ramp(4_800, 0.0);
        click[10] = [0.9, 0.9];
        mixer.mix(&[click], &level, 4_800);
        mixer.set_effects(0, &[next]);
        let quiet = [ramp(4_800, 0.0)];
        let block = mixer.mix(&quiet, &level, 4_800);
        block.sources[0]
            .iter()
            .map(|frame| frame[0].abs())
            .fold(0.0, f32::max)
    }

    #[test]
    fn a_live_change_to_an_insert_keeps_its_state() {
        // The same insert with a new mix keeps ringing after the change.
        let kept = tail_after_change(insert("reverb", "room", 0.8));
        assert!(kept > 1e-4, "the reverb tail went on: {kept}");
        // A new insert in its place starts from silence.
        let fresh = tail_after_change(insert("reverb", "other", 0.8));
        assert!(
            fresh < kept * 0.1,
            "a new reverb has no tail: {fresh} vs {kept}"
        );
    }

    #[test]
    fn controls_hand_out_effects_only_after_a_change() {
        let plan = MixPlan::default_loopback();
        let controls = MixControls::from_plan(&plan);
        let ids = vec!["main".to_owned()];
        let (seen, lists) = controls.effects_since(u64::MAX, &ids).unwrap();
        assert!(lists[0].is_empty());
        assert!(controls.effects_since(seen, &ids).is_none());
        controls.set_effects("main", vec![insert("invert", "x", 1.0)]);
        let (_, lists) = controls.effects_since(seen, &ids).unwrap();
        assert_eq!(lists[0].len(), 1);
    }

    #[test]
    fn source_names_become_safe_file_stems() {
        assert_eq!(file_stem("Spotify"), "spotify");
        assert_eq!(file_stem("Mic (USB) / Line 2"), "mic-usb-line-2");
        assert_eq!(file_stem("..\\..\\"), "source");
        assert_eq!(
            SourceKind::parse(SourceKind::ExceptApp.as_str()),
            Some(SourceKind::ExceptApp)
        );
    }
}

#[cfg(test)]
mod track_only_tests {
    use super::*;

    #[test]
    fn a_track_only_source_writes_its_track_but_stays_out_of_the_mix() {
        let mut mixer = Mixer::new(vec!["desktop".into(), "split:app:a.exe".into()]);
        let inputs = [vec![[0.25_f32; 2]; 4], vec![[0.5_f32; 2]; 4]];
        let plain = SourceLevel::default();
        let block = mixer.mix(&inputs, &[plain, plain], 4);
        let (pan, _) = pan_gains(0.0);
        assert!(
            block
                .left
                .iter()
                .all(|sample| (sample - 0.25 * pan).abs() < 1e-6)
        );
        assert!(
            block.sources[1]
                .iter()
                .all(|frame| (frame[0] - 0.5 * pan).abs() < 1e-6)
        );
        assert!(is_track_only("split:mic"));
        assert!(!is_track_only("main"));
    }
}

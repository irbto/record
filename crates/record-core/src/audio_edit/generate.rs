//! The generators of the Generate menu. Each makes mono samples; the
//! drum machine and the rhythm track synthesise every sound, so no sample
//! files (and no sample licences) are involved.

use std::f64::consts::PI;

use anyhow::{Result, bail};

use super::{
    dsp::{Biquad, Noise, Pass, Svf, Wave, wave_at},
    params::Params,
};

/// The longest a generator may make, in seconds.
const LONGEST_SECONDS: f64 = 3600.0;

/// The name of a generator, for a new track and the undo history.
#[must_use]
pub fn generator_name(id: &str) -> &'static str {
    match id {
        "tone" => "Tone",
        "chirp" => "Chirp",
        "dtmf" => "DTMF Tones",
        "noise" => "Noise",
        "silence" => "Silence",
        "pluck" => "Pluck",
        "synth" => "Synth Note",
        "drums" => "Drum Machine",
        "rhythm" => "Rhythm Track",
        _ => "Generated",
    }
}

/// Makes the samples of one generator at a rate. With `frames`, the result
/// is exactly that long: generators with a length fill it, DTMF scales its
/// tones and gaps to it, and the rhythm generators are cut or padded.
///
/// # Errors
///
/// Fails for an unknown generator or a result longer than an hour.
pub fn generate(params: &Params, rate: u32, frames: Option<usize>) -> Result<Vec<f32>> {
    let rate_f = f64::from(rate);
    let seconds = frames.map_or_else(|| params.num("seconds"), |frames| frames as f64 / rate_f);
    let length = |seconds: f64| -> Result<usize> {
        if seconds > LONGEST_SECONDS + 1.0 {
            bail!("A generated sound can be at most an hour long");
        }
        Ok((seconds * rate_f).round().max(1.0) as usize)
    };
    let mut samples = match params.id() {
        "tone" => {
            let wave = Wave::parse(&params.text("wave"));
            let amplitude = params.num("amplitude") / 100.0;
            let dt = params.num("freq") / rate_f;
            (0..length(seconds)?)
                .map(|i| (amplitude * wave_at(wave, (i as f64 * dt).fract(), dt)) as f32)
                .collect()
        }
        "chirp" => chirp(params, rate_f, length(seconds)?),
        "dtmf" => dtmf(params, rate_f, frames)?,
        "noise" => noise(params, length(seconds)?),
        "silence" => vec![0.0; length(seconds)?],
        "pluck" => pluck(params, rate_f, length(seconds)?),
        "synth" => synth(params, rate_f, length(seconds)?),
        "drums" => drums(params, rate_f)?,
        "rhythm" => rhythm(params, rate_f)?,
        other => bail!("{other} is not a generator"),
    };
    if let Some(frames) = frames {
        samples.resize(frames, 0.0);
    }
    Ok(samples)
}

fn chirp(params: &Params, rate: f64, len: usize) -> Vec<f32> {
    let wave = Wave::parse(&params.text("wave"));
    let (from, to) = (params.num("fromHz"), params.num("toHz"));
    let (from_amp, to_amp) = (params.num("fromAmp") / 100.0, params.num("toAmp") / 100.0);
    let log = params.text("sweep") != "linear";
    let mut phase = 0.0_f64;
    (0..len)
        .map(|i| {
            let u = i as f64 / len.max(2).saturating_sub(1) as f64;
            let hz = if log {
                from * (to / from).powf(u)
            } else {
                from + (to - from) * u
            };
            let dt = hz / rate;
            let value = wave_at(wave, phase, dt) * (from_amp + (to_amp - from_amp) * u);
            phase = (phase + dt).fract();
            value as f32
        })
        .collect()
}

/// The two frequencies of a keypad key, low (row) then high (column).
#[must_use]
pub fn dtmf_frequencies(key: char) -> Option<(f64, f64)> {
    const ROWS: [f64; 4] = [697.0, 770.0, 852.0, 941.0];
    const COLUMNS: [f64; 4] = [1209.0, 1336.0, 1477.0, 1633.0];
    const KEYS: [&str; 4] = ["123A", "456B", "789C", "*0#D"];
    let key = key.to_ascii_uppercase();
    KEYS.iter().enumerate().find_map(|(row, keys)| {
        keys.chars()
            .position(|other| other == key)
            .map(|column| (ROWS[row], COLUMNS[column]))
    })
}

fn dtmf(params: &Params, rate: f64, frames: Option<usize>) -> Result<Vec<f32>> {
    let keys: Vec<(f64, f64)> = params
        .text("digits")
        .chars()
        .filter_map(dtmf_frequencies)
        .collect();
    if keys.is_empty() {
        bail!("Type the digits to dial: 0-9, A-D, * and #");
    }
    let amplitude = params.num("amplitude") / 100.0;
    let (mut tone, mut gap) = (
        params.num("tone") / 1000.0 * rate,
        params.num("gap") / 1000.0 * rate,
    );
    let count = keys.len() as f64;
    let natural = count * tone + (count - 1.0) * gap;
    if let Some(frames) = frames {
        let fit = frames as f64 / natural.max(1.0);
        tone *= fit;
        gap *= fit;
    }
    let total = (count * tone + (count - 1.0) * gap).round() as usize;
    if total as f64 > LONGEST_SECONDS * rate {
        bail!("A generated sound can be at most an hour long");
    }
    let mut out = vec![0.0_f32; total];
    let edge = (0.003 * rate).max(1.0);
    for (number, (low, high)) in keys.into_iter().enumerate() {
        let start = (number as f64 * (tone + gap)).round() as usize;
        let len = tone.round() as usize;
        for i in 0..len {
            let t = i as f64 / rate;
            let ramp = (i as f64 / edge).min((len - i) as f64 / edge).min(1.0);
            let value =
                0.5 * amplitude * ramp * ((2.0 * PI * low * t).sin() + (2.0 * PI * high * t).sin());
            if let Some(slot) = out.get_mut(start + i) {
                *slot = value as f32;
            }
        }
    }
    Ok(out)
}

/// Scales samples so that the peak reaches `level`.
fn to_peak(samples: &mut [f32], level: f64) {
    let peak = samples.iter().fold(0.0_f32, |peak, s| peak.max(s.abs()));
    if peak > 0.0 {
        let gain = (level / f64::from(peak)) as f32;
        for sample in samples {
            *sample *= gain;
        }
    }
}

fn noise(params: &Params, len: usize) -> Vec<f32> {
    let amplitude = params.num("amplitude") / 100.0;
    let mut source = Noise::new(0x00c0_ffee);
    match params.text("color").as_str() {
        "pink" => {
            // Voss-McCartney: row k changes every 2^k samples.
            const ROWS: usize = 16;
            let mut rows = [0.0_f64; ROWS];
            for row in &mut rows {
                *row = source.sample();
            }
            let mut sum: f64 = rows.iter().sum();
            let mut out: Vec<f32> = (0..len)
                .map(|i| {
                    let row = (i + 1).trailing_zeros() as usize;
                    if row < ROWS {
                        let fresh = source.sample();
                        sum += fresh - rows[row];
                        rows[row] = fresh;
                    }
                    ((sum + source.sample()) / (ROWS + 1) as f64) as f32
                })
                .collect();
            to_peak(&mut out, amplitude);
            out
        }
        "brown" => {
            let mut level = 0.0_f64;
            let mut out: Vec<f32> = (0..len)
                .map(|_| {
                    level = (level * 0.998 + source.sample() * 0.05).clamp(-1.0, 1.0);
                    level as f32
                })
                .collect();
            to_peak(&mut out, amplitude);
            out
        }
        _ => (0..len)
            .map(|_| (source.sample() * amplitude) as f32)
            .collect(),
    }
}

fn midi_hz(note: f64) -> f64 {
    440.0 * 2_f64.powf((note - 69.0) / 12.0)
}

/// Karplus-Strong: a burst of noise circulates in a delay line of one
/// period through an averaging filter, tuned by a first-order allpass.
fn pluck(params: &Params, rate: f64, len: usize) -> Vec<f32> {
    let period = rate / midi_hz(params.num("note"));
    let whole = (period - 0.5).floor().max(2.0);
    let fraction = period - 0.5 - whole;
    let c = (1.0 - fraction) / (1.0 + fraction);
    let size = whole as usize;
    let mut source = Noise::new(0x0bad_cafe);
    let mut line: Vec<f64> = (0..size).map(|_| source.sample()).collect();
    let (mut index, mut x1, mut y1) = (0, 0.0_f64, 0.0_f64);
    let gradual = params.text("fade") != "abrupt";
    let mut out: Vec<f32> = (0..len)
        .map(|i| {
            let current = line[index];
            let next = line[(index + 1) % size];
            let averaged = 0.5 * (current + next) * 0.9995;
            let tuned = c * averaged + x1 - c * y1;
            x1 = averaged;
            y1 = tuned;
            line[index] = tuned;
            index = (index + 1) % size;
            let envelope = if gradual {
                10_f64.powf(-3.0 * i as f64 / len as f64)
            } else {
                1.0
            };
            (current * envelope) as f32
        })
        .collect();
    let fade = ((0.01 * rate) as usize).min(len);
    for (step, sample) in out[len - fade..].iter_mut().enumerate() {
        *sample *= 1.0 - step as f32 / fade as f32;
    }
    to_peak(&mut out, 0.8);
    out
}

/// An ADSR envelope value at sample `i` of a note held for `gate` samples.
fn adsr(i: usize, gate: usize, attack: f64, decay: f64, sustain: f64, release: f64) -> f64 {
    let held = |t: f64| {
        if t < attack {
            t / attack
        } else if t < attack + decay {
            1.0 - (1.0 - sustain) * (t - attack) / decay
        } else {
            sustain
        }
    };
    let t = i as f64;
    if i < gate {
        held(t)
    } else {
        let from = held(gate as f64);
        (from * (1.0 - (t - gate as f64) / release)).max(0.0)
    }
}

/// A subtractive voice: a band-limited oscillator through a state-variable
/// low pass, shaped by an ADSR envelope.
fn synth(params: &Params, rate: f64, len: usize) -> Vec<f32> {
    let wave = Wave::parse(&params.text("wave"));
    let dt = midi_hz(params.num("note")) / rate;
    let cutoff = params.num("cutoff");
    let to_samples = |key: &str| (params.num(key) / 1000.0 * rate).max(1.0);
    let (attack, decay, release) = (
        to_samples("attack"),
        to_samples("decay"),
        to_samples("release"),
    );
    let sustain = params.num("sustain") / 100.0;
    let gate = (len as f64 - release).max(len as f64 * 0.5) as usize;
    let release = (len - gate).max(1) as f64;
    let mut filter = Svf::default();
    (0..len)
        .map(|i| {
            let envelope = adsr(i, gate, attack, decay, sustain, release);
            let raw = wave_at(wave, (i as f64 * dt).fract(), dt);
            // The envelope opens the filter a little, as on most synths.
            let hz = cutoff * (0.6 + 0.4 * envelope);
            let out = filter.tick(raw, rate, hz, 0.9);
            (0.7 * envelope * out.low) as f32
        })
        .collect()
}

// ---------------------------------------------------------------- drums

/// The voices of the drum machine.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Drum {
    Kick,
    Snare,
    Hat,
    OpenHat,
    Clap,
    LowTom,
    MidTom,
    HighTom,
}

const DRUMS: [Drum; 8] = [
    Drum::Kick,
    Drum::Snare,
    Drum::Hat,
    Drum::OpenHat,
    Drum::Clap,
    Drum::LowTom,
    Drum::MidTom,
    Drum::HighTom,
];

/// The voicing of the kit.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum Kit {
    /// 808 style: long sine kick, soft snare, square-wave metal hats.
    Analog,
    /// Shorter, noisier, more natural.
    Acoustic,
    /// 909 style: punchy kick with a click, bright snare.
    Electro,
}

/// A sound of `seconds` made by `voice(t, noise)` for each sample.
fn render(rate: f64, seconds: f64, mut voice: impl FnMut(f64, f64) -> f64) -> Vec<f32> {
    let mut source = Noise::new(0x0d20_0005);
    (0..(seconds * rate) as usize)
        .map(|i| voice(i as f64 / rate, source.sample()) as f32)
        .collect()
}

/// A sine whose pitch falls from `high` to `low` with time constant `drop`.
fn swept(rate: f64, seconds: f64, high: f64, low: f64, drop: f64, decay: f64) -> Vec<f32> {
    let mut phase = 0.0_f64;
    render(rate, seconds, |t, _| {
        let hz = low + (high - low) * (-t / drop).exp();
        phase += hz / rate;
        (2.0 * PI * phase).sin() * (-t / decay).exp()
    })
}

fn filtered(samples: &mut [f32], mut filters: Vec<Biquad>) {
    for filter in &mut filters {
        filter.run(samples);
    }
}

/// The metallic noise of 808 hats: six detuned square waves.
fn metal(t: f64) -> f64 {
    const PARTIALS: [f64; 6] = [205.3, 304.4, 369.6, 522.7, 540.0, 800.0];
    PARTIALS
        .iter()
        .map(|hz| if (hz * t).fract() < 0.5 { 1.0 } else { -1.0 })
        .sum::<f64>()
        / 6.0
}

fn voice(drum: Drum, kit: Kit, rate: f64) -> Vec<f32> {
    match drum {
        Drum::Kick => {
            let mut kick = match kit {
                Kit::Analog => swept(rate, 0.7, 150.0, 45.0, 0.04, 0.3),
                Kit::Acoustic => swept(rate, 0.4, 120.0, 55.0, 0.03, 0.12),
                Kit::Electro => swept(rate, 0.5, 230.0, 50.0, 0.02, 0.2),
            };
            let click = match kit {
                Kit::Analog => 0.1,
                Kit::Acoustic => 0.35,
                Kit::Electro => 0.5,
            };
            let mut source = Noise::new(5);
            for (i, sample) in kick.iter_mut().enumerate() {
                let t = i as f64 / rate;
                let burst = source.sample() * click * (-t / 0.002).exp();
                *sample = ((f64::from(*sample) + burst) * 1.2).tanh() as f32;
            }
            kick
        }
        Drum::Snare => {
            let (tones, tone_decay, noise_decay, noise_level, high): (&[f64], f64, f64, f64, f64) =
                match kit {
                    Kit::Analog => (&[180.0, 330.0], 0.08, 0.15, 0.6, 1500.0),
                    Kit::Acoustic => (&[190.0], 0.06, 0.22, 0.9, 2500.0),
                    Kit::Electro => (&[185.0, 330.0], 0.1, 0.18, 0.75, 2000.0),
                };
            let mut noise = render(rate, 0.35, |t, n| {
                n * noise_level * (-t / noise_decay).exp()
            });
            filtered(&mut noise, vec![Biquad::highpass(rate, high, 0.7)]);
            let body = render(rate, 0.35, |t, _| {
                tones
                    .iter()
                    .map(|hz| (2.0 * PI * hz * t).sin())
                    .sum::<f64>()
                    / tones.len() as f64
                    * (-t / tone_decay).exp()
            });
            noise.iter().zip(&body).map(|(a, b)| a + 0.7 * b).collect()
        }
        Drum::Hat | Drum::OpenHat => {
            let decay = match (drum, kit) {
                (Drum::Hat, Kit::Acoustic) => 0.035,
                (Drum::Hat, _) => 0.05,
                (_, Kit::Acoustic) => 0.45,
                _ => 0.3,
            };
            let metallic = if kit == Kit::Acoustic { 0.3 } else { 0.8 };
            let mut hat = render(rate, decay * 5.0, |t, n| {
                (metal(t) * metallic + n * (1.0 - metallic)) * (-t / decay).exp()
            });
            filtered(
                &mut hat,
                vec![
                    Biquad::bandpass(rate, 10_000.0, 1.0),
                    Biquad::highpass(rate, 7000.0, 0.7),
                ],
            );
            for sample in &mut hat {
                *sample *= 2.5;
            }
            hat
        }
        Drum::Clap => {
            let mut clap = render(rate, 0.35, |t, n| {
                let bursts = [0.0, 0.011, 0.022]
                    .iter()
                    .filter(|&&at| t >= at)
                    .map(|&at| (-(t - at) / 0.004).exp())
                    .sum::<f64>();
                let tail = if t >= 0.022 {
                    0.6 * (-(t - 0.022) / 0.12).exp()
                } else {
                    0.0
                };
                n * (bursts + tail)
            });
            filtered(&mut clap, vec![Biquad::bandpass(rate, 1200.0, 1.2)]);
            for sample in &mut clap {
                *sample *= 3.0;
            }
            clap
        }
        Drum::LowTom | Drum::MidTom | Drum::HighTom => {
            let pitch = match drum {
                Drum::LowTom => 90.0,
                Drum::MidTom => 130.0,
                _ => 180.0,
            };
            let decay = if kit == Kit::Acoustic { 0.2 } else { 0.3 };
            let body = swept(rate, decay * 3.0, pitch * 1.5, pitch, 0.05, decay);
            let skin = if kit == Kit::Acoustic { 0.15 } else { 0.05 };
            let mut source = Noise::new(9);
            body.iter()
                .enumerate()
                .map(|(i, &s)| {
                    let t = i as f64 / rate;
                    s + (source.sample() * skin * (-t / 0.03).exp()) as f32
                })
                .collect()
        }
    }
}

/// The built-in patterns: one line of 16 steps per drum; `X` is accented.
fn pattern(style: &str) -> Vec<(Drum, &'static str)> {
    match style {
        "fourOnFloor" => vec![
            (Drum::Kick, "x...x...x...x..."),
            (Drum::Clap, "....x.......x..."),
            (Drum::Hat, "x.x.x.x.x.x.x.x."),
            (Drum::OpenHat, "..x...x...x...x."),
        ],
        "hipHop" => vec![
            (Drum::Kick, "X......x..x....."),
            (Drum::Snare, "....X.......X..."),
            (Drum::Hat, "x.x.x.x.x.x.x.xx"),
        ],
        "breakbeat" => vec![
            (Drum::Kick, "X.x.......xx...."),
            (Drum::Snare, "....X..x.x..X..x"),
            (Drum::Hat, "x.x.x.x.x.x.x.x."),
        ],
        "trap" => vec![
            (Drum::Kick, "X......x..x....."),
            (Drum::Snare, "........X......."),
            (Drum::Clap, "........x......."),
            (Drum::Hat, "x.x.x.xxx.x.x.xx"),
            (Drum::OpenHat, "...............x"),
        ],
        _ => vec![
            (Drum::Kick, "X.......x.x....."),
            (Drum::Snare, "....X.......X..."),
            (Drum::Hat, "x.x.x.x.x.x.x.x."),
        ],
    }
}

/// Reads a custom pattern: one line per drum, `x` for a hit and `X` for an
/// accent, anything else a rest. A line may start with a name and a colon
/// (kick, snare, hat, open, clap, tom1, tom2, tom3); otherwise the lines
/// follow that order.
fn custom(text: &str) -> Vec<(Drum, String)> {
    let lines = text
        .split(['\n', '|', ';'])
        .map(str::trim)
        .filter(|line| !line.is_empty());
    let mut out = Vec::new();
    for (order, line) in lines.enumerate() {
        let (drum, steps) = match line.split_once(':') {
            Some((name, steps)) => {
                let drum = match name.trim().to_ascii_lowercase().as_str() {
                    "kick" | "bd" => Drum::Kick,
                    "snare" | "sd" => Drum::Snare,
                    "hat" | "hh" | "ch" | "closed" => Drum::Hat,
                    "open" | "oh" | "openhat" => Drum::OpenHat,
                    "clap" | "cp" => Drum::Clap,
                    "tom1" | "lt" | "low" => Drum::LowTom,
                    "tom2" | "mt" | "mid" => Drum::MidTom,
                    "tom3" | "ht" | "high" => Drum::HighTom,
                    _ => continue,
                };
                (drum, steps.trim())
            }
            None => match DRUMS.get(order) {
                Some(&drum) => (drum, line),
                None => continue,
            },
        };
        let steps: String = steps.chars().filter(|c| !c.is_whitespace()).collect();
        if !steps.is_empty() {
            out.push((drum, steps));
        }
    }
    out
}

/// The drum machine: 16 steps per bar, each a sixteenth note. Swing delays
/// every second sixteenth, up to a triplet feel at 100 %. Built-in
/// patterns add a tom fill at the end of every fourth bar.
fn drums(params: &Params, rate: f64) -> Result<Vec<f32>> {
    let bpm = params.num("bpm");
    let bars = params.num("bars").round().max(1.0) as usize;
    let step = 60.0 / bpm / 4.0 * rate;
    let kit = match params.text("kit").as_str() {
        "acoustic" => Kit::Acoustic,
        "electro" => Kit::Electro,
        _ => Kit::Analog,
    };
    let style = params.text("style");
    let (lines, builtin): (Vec<(Drum, String)>, bool) = {
        let text = params.text("pattern");
        let lines = if style == "custom" {
            custom(&text)
        } else {
            Vec::new()
        };
        if lines.is_empty() {
            let style = if style == "custom" {
                "rock"
            } else {
                style.as_str()
            };
            (
                pattern(style)
                    .into_iter()
                    .map(|(drum, steps)| (drum, steps.to_owned()))
                    .collect(),
                true,
            )
        } else {
            (lines, false)
        }
    };
    let total = (bars as f64 * 16.0 * step).round() as usize;
    if total as f64 > LONGEST_SECONDS * rate {
        bail!("A generated sound can be at most an hour long");
    }
    let swing = params.num("swing") / 100.0 * step / 3.0;
    let voices: Vec<(Drum, Vec<f32>)> = DRUMS
        .iter()
        .map(|&drum| (drum, voice(drum, kit, rate)))
        .collect();
    let sound = |drum: Drum| {
        voices
            .iter()
            .find(|(d, _)| *d == drum)
            .map(|(_, s)| s.as_slice())
    };
    let mut out = vec![0.0_f32; total];
    let mut hit = |drum: Drum, at: usize, velocity: f32| {
        if let Some(samples) = sound(drum) {
            for (slot, &sample) in out.iter_mut().skip(at).zip(samples) {
                *slot += sample * velocity;
            }
        }
    };
    for bar in 0..bars {
        let fill =
            builtin && matches!(style.as_str(), "rock" | "breakbeat" | "custom") && bar % 4 == 3;
        for index in 0..16 {
            let global = bar * 16 + index;
            let at =
                (global as f64 * step + if index % 2 == 1 { swing } else { 0.0 }).round() as usize;
            if fill && index >= 12 {
                let drum = [Drum::HighTom, Drum::HighTom, Drum::MidTom, Drum::LowTom][index - 12];
                hit(drum, at, 0.9);
                continue;
            }
            for (drum, steps) in &lines {
                let chars: Vec<char> = steps.chars().collect();
                let symbol = chars[global % chars.len()];
                let velocity = match symbol {
                    'X' => 1.0,
                    'x' | 'o' | '1' => match drum {
                        Drum::Hat => {
                            if index % 4 == 0 {
                                0.75
                            } else {
                                0.55
                            }
                        }
                        _ => 0.8,
                    },
                    _ => continue,
                };
                hit(*drum, at, velocity);
            }
        }
    }
    to_peak(&mut out, params.num("amplitude") / 100.0);
    Ok(out)
}

/// A click track: one sound per beat, the first of each bar accented.
fn rhythm(params: &Params, rate: f64) -> Result<Vec<f32>> {
    let bpm = params.num("bpm");
    let per_bar = params.num("beatsPerBar").round().max(1.0) as usize;
    let bars = params.num("bars").round().max(1.0) as usize;
    let beat = 60.0 / bpm * rate;
    let total = (bars as f64 * per_bar as f64 * beat).round() as usize;
    if total as f64 > LONGEST_SECONDS * rate {
        bail!("A generated sound can be at most an hour long");
    }
    let accent = params.flag("accent");
    let kind = params.text("sound");
    let make = |accented: bool| -> Vec<f32> {
        let lift = if accented { 1.5 } else { 1.0 };
        match kind.as_str() {
            "woodblock" => render(rate, 0.12, |t, _| {
                let hz = 880.0 * lift;
                ((2.0 * PI * hz * t).sin() + 0.5 * (2.0 * PI * hz * 1.5 * t).sin()) / 1.5
                    * (-t / 0.025).exp()
            }),
            "cowbell" => {
                let mut bell = render(rate, 0.3, |t, _| {
                    let a = if (540.0 * lift * t).fract() < 0.5 {
                        1.0
                    } else {
                        -1.0
                    };
                    let b = if (800.0 * lift * t).fract() < 0.5 {
                        1.0
                    } else {
                        -1.0
                    };
                    (a + b) * 0.5 * (-t / 0.08).exp()
                });
                filtered(&mut bell, vec![Biquad::bandpass(rate, 800.0 * lift, 2.0)]);
                to_peak(&mut bell, 1.0);
                bell
            }
            "ping" => render(rate, 0.6, |t, _| {
                (2.0 * PI * 1760.0 * lift * t).sin() * (-t / 0.12).exp()
            }),
            _ => render(rate, 0.03, |t, n| {
                ((2.0 * PI * 2000.0 * lift * t).sin() * 0.8 + n * 0.2) * (-t / 0.004).exp()
            }),
        }
    };
    let (strong, weak) = (make(accent), make(false));
    let mut out = vec![0.0_f32; total];
    let mut dc = Biquad::first_order(Pass::High, rate, 20.0);
    for index in 0..bars * per_bar {
        let first = index % per_bar == 0 && accent;
        let (sound, level) = if first { (&strong, 1.0) } else { (&weak, 0.7) };
        let at = (index as f64 * beat).round() as usize;
        for (slot, &sample) in out.iter_mut().skip(at).zip(sound) {
            *slot += sample * level;
        }
    }
    dc.run(&mut out);
    to_peak(&mut out, 0.8);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use super::*;
    use crate::audio_edit::params::ParamValue;

    fn params(id: &str, values: &[(&str, ParamValue)]) -> Params {
        let mut params = Params::generator(id, HashMap::new()).unwrap();
        for (key, value) in values {
            params.set(key, value.clone());
        }
        params
    }

    /// The strength of one frequency in samples (Goertzel).
    fn strength(samples: &[f32], hz: f64, rate: f64) -> f64 {
        let w = 2.0 * PI * hz / rate;
        let (mut s1, mut s2) = (0.0, 0.0);
        for &x in samples {
            let s = f64::from(x) + 2.0 * w.cos() * s1 - s2;
            s2 = s1;
            s1 = s;
        }
        (s1 * s1 + s2 * s2 - 2.0 * w.cos() * s1 * s2).sqrt() / samples.len() as f64
    }

    #[test]
    fn dtmf_keys_have_their_frequencies() {
        assert_eq!(dtmf_frequencies('1'), Some((697.0, 1209.0)));
        assert_eq!(dtmf_frequencies('5'), Some((770.0, 1336.0)));
        assert_eq!(dtmf_frequencies('9'), Some((852.0, 1477.0)));
        assert_eq!(dtmf_frequencies('0'), Some((941.0, 1336.0)));
        assert_eq!(dtmf_frequencies('#'), Some((941.0, 1477.0)));
        assert_eq!(dtmf_frequencies('d'), Some((941.0, 1633.0)));
        assert_eq!(dtmf_frequencies('x'), None);
        let rate = 48_000.0;
        let out = generate(
            &params("dtmf", &[("digits", ParamValue::Text("5".to_owned()))]),
            48_000,
            None,
        )
        .unwrap();
        assert_eq!(out.len(), 4800);
        for hz in [770.0, 1336.0] {
            assert!(strength(&out, hz, rate) > 0.15, "{hz}");
        }
        assert!(strength(&out, 697.0, rate) < 0.05);
        let two = generate(
            &params("dtmf", &[("digits", ParamValue::Text("12".to_owned()))]),
            48_000,
            None,
        )
        .unwrap();
        assert_eq!(two.len(), 4800 * 2 + 2400);
        let fitted = generate(&params("dtmf", &[]), 48_000, Some(10_000)).unwrap();
        assert_eq!(fitted.len(), 10_000);
    }

    #[test]
    fn the_drum_machine_fills_its_bars() {
        for kit in ["analog", "acoustic", "electro"] {
            for style in ["rock", "fourOnFloor", "hipHop", "breakbeat", "trap"] {
                let out = generate(
                    &params(
                        "drums",
                        &[
                            ("kit", ParamValue::Text(kit.to_owned())),
                            ("style", ParamValue::Text(style.to_owned())),
                            ("swing", ParamValue::Number(50.0)),
                        ],
                    ),
                    48_000,
                    None,
                )
                .unwrap();
                // Four bars of four beats at 100 BPM.
                assert_eq!(out.len(), (4.0 * 4.0 * 60.0 / 100.0 * 48_000.0) as usize);
                let peak = out.iter().fold(0.0_f32, |p, s| p.max(s.abs()));
                assert!((peak - 0.8).abs() < 1e-3, "{kit} {style}");
            }
        }
        let custom = generate(
            &params(
                "drums",
                &[
                    ("style", ParamValue::Text("custom".to_owned())),
                    (
                        "pattern",
                        ParamValue::Text("x...\nkick: ..x.\nclap: X".to_owned()),
                    ),
                    ("bars", ParamValue::Number(1.0)),
                    ("bpm", ParamValue::Number(120.0)),
                ],
            ),
            48_000,
            None,
        )
        .unwrap();
        assert_eq!(custom.len(), 96_000);
        let rhythm = generate(
            &params("rhythm", &[("bars", ParamValue::Number(2.0))]),
            48_000,
            None,
        )
        .unwrap();
        assert_eq!(rhythm.len(), 2 * 4 * 24_000);
    }

    #[test]
    fn generators_make_their_length() {
        for id in ["tone", "chirp", "noise", "silence", "pluck", "synth"] {
            for color in ["white", "pink", "brown"] {
                let mut p = params(id, &[]);
                p.set("seconds", ParamValue::Number(0.5));
                p.set("color", ParamValue::Text(color.to_owned()));
                let out = generate(&p, 48_000, None).unwrap();
                assert_eq!(out.len(), 24_000, "{id}");
                assert!(out.iter().all(|s| s.is_finite() && s.abs() <= 1.0), "{id}");
                assert_eq!(generate(&p, 48_000, Some(1234)).unwrap().len(), 1234);
            }
        }
        let tone = generate(
            &params("tone", &[("seconds", ParamValue::Number(1.0))]),
            48_000,
            None,
        )
        .unwrap();
        assert!(strength(&tone, 440.0, 48_000.0) > 0.3);
    }
}

// The catalogue of the audio workspace: every effect, generator and
// analysis the menus offer, with the parameters their dialogs show.
//
// This file is the contract between the interface and the Rust engine
// (record-core `audio_edit`). Each `id` and each parameter `key` must match
// the Rust side exactly; the engine reads the same names from the
// `AudioEdit` `effect` and `generate` edits. Values are numbers in the unit
// shown, booleans, or one of the listed choices.

export type ParamKind = "number" | "boolean" | "choice" | "text" | "curve";

export interface Param {
  key: string;
  label: string;
  kind: ParamKind;
  /** For numbers. */
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  /** A logarithmic slider, for frequencies and times. */
  log?: boolean;
  /** For choices. Text params are free text, such as DTMF digits. */
  choices?: { value: string; label: string }[];
  default: number | boolean | string | CurvePoint[];
  hint?: string;
}

/** A point of an EQ curve: a frequency in Hz and a gain in dB. */
export interface CurvePoint {
  hz: number;
  db: number;
}

export type ParamValues = Record<string, number | boolean | string | CurvePoint[]>;

export interface EffectInfo {
  id: string;
  name: string;
  group: string;
  /** One line for the menu and the dialog. */
  about: string;
  params: Param[];
  /** Needs a selection of at least this many seconds, e.g. a noise profile. */
  minSeconds?: number;
  /** Not available yet; the menu shows it greyed out with this reason. */
  unavailable?: string;
  /**
   * How the effect can run. "live": in a track's effect chain, in real time,
   * with every number parameter keyframeable. "render": only applied to the
   * audio once (it changes the length, or needs the whole selection).
   * The engine decides; the catalogue only says so. Missing means "live".
   */
  mode?: "live" | "render";
}

const hz = (key: string, label: string, def: number, min = 20, max = 20000): Param => ({ key, label, kind: "number", min, max, step: 1, unit: "Hz", log: true, default: def });
const db = (key: string, label: string, def: number, min = -48, max = 24): Param => ({ key, label, kind: "number", min, max, step: 0.1, unit: "dB", default: def });
const ms = (key: string, label: string, def: number, min = 0, max = 2000): Param => ({ key, label, kind: "number", min, max, step: 1, unit: "ms", log: max > 500, default: def });
const pct = (key: string, label: string, def: number): Param => ({ key, label, kind: "number", min: 0, max: 100, step: 1, unit: "%", default: def });
const num = (key: string, label: string, def: number, min: number, max: number, step = 0.01, unit = ""): Param => ({ key, label, kind: "number", min, max, step, unit, default: def });
const choice = (key: string, label: string, def: string, choices: [string, string][]): Param => ({ key, label, kind: "choice", default: def, choices: choices.map(([value, text]) => ({ value, label: text })) });
const flag = (key: string, label: string, def: boolean): Param => ({ key, label, kind: "boolean", default: def });

const filterTypes: [string, string][] = [
  ["lowpass", "Low pass"],
  ["highpass", "High pass"],
  ["bandpass", "Band pass"],
  ["notch", "Notch"],
  ["lowshelf", "Low shelf"],
  ["highshelf", "High shelf"],
  ["peaking", "Peaking"],
];

/** The effects, grouped as the Effect menu shows them. */
export const effects: EffectInfo[] = [
  // Volume and compression.
  { id: "amplify", name: "Amplify", group: "Volume", about: "Raise or lower the level by a fixed amount", params: [db("gain", "Gain", 0, -48, 48), flag("allowClip", "Allow clipping", false)] },
  { id: "normalize", mode: "render", name: "Normalize", group: "Volume", about: "Bring the peak to a level, and remove DC offset", params: [db("peak", "Peak", -1, -24, 0), flag("removeDc", "Remove DC offset", true), flag("independent", "Each channel on its own", false)] },
  { id: "loudness", mode: "render", name: "Loudness Normalization", group: "Volume", about: "Match a perceived loudness (LUFS)", params: [num("lufs", "Target", -16, -40, -5, 0.1, "LUFS")] },
  { id: "compressor", name: "Compressor", group: "Volume", about: "Even out loud and quiet parts", params: [db("threshold", "Threshold", -18, -60, 0), num("ratio", "Ratio", 4, 1, 20, 0.1, ":1"), ms("attack", "Attack", 10, 0, 500), ms("release", "Release", 120, 1, 2000), db("makeup", "Make-up", 0, 0, 24)] },
  { id: "limiter", name: "Limiter", group: "Volume", about: "Stop peaks from going over a ceiling", params: [db("ceiling", "Ceiling", -1, -24, 0), ms("release", "Release", 50, 1, 1000)] },
  { id: "fadeIn", mode: "render", name: "Fade In", group: "Fading", about: "Rise from silence over the selection", params: [choice("curve", "Curve", "equalPower", [["linear", "Linear"], ["equalPower", "Equal power"], ["exponential", "Exponential"], ["sCurve", "S-curve"]])] },
  { id: "fadeOut", mode: "render", name: "Fade Out", group: "Fading", about: "Fall to silence over the selection", params: [choice("curve", "Curve", "equalPower", [["linear", "Linear"], ["equalPower", "Equal power"], ["exponential", "Exponential"], ["sCurve", "S-curve"]])] },
  { id: "adjustableFade", mode: "render", name: "Adjustable Fade", group: "Fading", about: "Fade between two levels with a shape", params: [pct("from", "Start level", 0), pct("to", "End level", 100), num("shape", "Shape", 0, -100, 100, 1, "%")] },
  { id: "crossfadeClips", mode: "render", name: "Crossfade Tracks", group: "Fading", about: "Fade the selected tracks into each other", params: [choice("curve", "Curve", "equalPower", [["linear", "Linear"], ["equalPower", "Equal power"]])] },

  // Pitch and tempo.
  { id: "pitch", name: "Change Pitch", group: "Pitch and Tempo", about: "Shift the pitch, keep the length", params: [num("semitones", "Semitones", 0, -24, 24, 0.01, "st"), flag("formant", "Keep formants", true)] },
  { id: "tempo", mode: "render", name: "Change Tempo", group: "Pitch and Tempo", about: "Change the length, keep the pitch", params: [num("percent", "Change", 0, -50, 200, 0.1, "%")] },
  { id: "speed", mode: "render", name: "Change Speed and Pitch", group: "Pitch and Tempo", about: "Play faster or slower, like a tape", params: [num("percent", "Change", 0, -90, 400, 0.1, "%")] },

  // EQ and filters.
  {
    id: "eqCurve",
    name: "Filter Curve EQ",
    group: "EQ and Filters",
    about: "Draw any EQ curve",
    params: [{ key: "points", label: "Curve", kind: "curve", default: [{ hz: 20, db: 0 }, { hz: 20000, db: 0 }] }, flag("linearPhase", "Linear phase", true)],
  },
  { id: "graphicEq", name: "Graphic EQ", group: "EQ and Filters", about: "Ten bands from 31 Hz to 16 kHz", params: ["31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"].map((band) => db(`b${band}`, band, 0, -20, 20)) },
  { id: "parametricEq", name: "Parametric EQ", group: "EQ and Filters", about: "Up to four bands with type, frequency, gain and Q", params: [1, 2, 3, 4].flatMap((n) => [flag(`on${n}`, `Band ${n}`, n === 1), choice(`type${n}`, "Type", "peaking", filterTypes), hz(`freq${n}`, "Frequency", [100, 500, 2000, 8000][n - 1]!), db(`gain${n}`, "Gain", 0, -24, 24), num(`q${n}`, "Q", 0.71, 0.1, 18, 0.01)]) },
  { id: "highPass", name: "High-Pass Filter", group: "EQ and Filters", about: "Remove rumble below a frequency", params: [hz("freq", "Cutoff", 80), choice("slope", "Roll-off", "24", [["6", "6 dB/oct"], ["12", "12 dB/oct"], ["24", "24 dB/oct"], ["48", "48 dB/oct"]])] },
  { id: "lowPass", name: "Low-Pass Filter", group: "EQ and Filters", about: "Remove hiss above a frequency", params: [hz("freq", "Cutoff", 12000), choice("slope", "Roll-off", "24", [["6", "6 dB/oct"], ["12", "12 dB/oct"], ["24", "24 dB/oct"], ["48", "48 dB/oct"]])] },
  { id: "notch", name: "Notch Filter", group: "EQ and Filters", about: "Cut one narrow frequency, like mains hum", params: [hz("freq", "Frequency", 60), num("q", "Q", 10, 0.1, 100, 0.1)] },
  { id: "shelf", name: "Bass and Treble", group: "EQ and Filters", about: "Low and high shelves", params: [db("bass", "Bass", 0, -30, 30), db("treble", "Treble", 0, -30, 30), db("gain", "Volume", 0, -30, 30)] },

  // Noise removal and repair.
  { id: "noiseReduction", name: "Noise Reduction", group: "Noise Removal and Repair", about: "Learn the noise from a quiet part, then remove it", params: [db("reduce", "Reduction", 12, 0, 48), num("sensitivity", "Sensitivity", 6, 0, 24, 0.1), num("smoothing", "Frequency smoothing", 3, 0, 12, 1, "bands"), choice("profile", "Noise profile", "auto", [["auto", "Quietest part"], ["learned", "Learned profile"]])] },
  { id: "learnNoise", mode: "render", name: "Learn Noise Profile", group: "Noise Removal and Repair", about: "Use the selection as the noise to remove", params: [], minSeconds: 0.05 },
  { id: "clickRemoval", mode: "render", name: "Click Removal", group: "Noise Removal and Repair", about: "Find and repair clicks and pops", params: [num("threshold", "Threshold", 200, 0, 900, 1), num("width", "Max spike width", 20, 0, 40, 1, "ms")] },
  { id: "gate", name: "Noise Gate", group: "Noise Removal and Repair", about: "Silence what is quieter than a threshold", params: [db("threshold", "Threshold", -40, -96, 0), db("reduce", "Reduce by", -24, -96, 0), ms("attack", "Attack", 10, 0, 1000), ms("hold", "Hold", 50, 0, 2000), ms("release", "Release", 100, 0, 4000)] },
  { id: "declip", mode: "render", name: "Clip Fix", group: "Noise Removal and Repair", about: "Rebuild peaks that were cut off", params: [pct("threshold", "Clipped above", 95), db("reduce", "Reduce by", 0, -12, 0)] },
  { id: "dcRemove", mode: "render", name: "Remove DC Offset", group: "Noise Removal and Repair", about: "Centre the waveform on zero", params: [] },
  { id: "truncateSilence", mode: "render", name: "Truncate Silence", group: "Noise Removal and Repair", about: "Shorten long pauses", params: [db("threshold", "Below", -40, -80, -20), num("minimum", "Longer than", 0.5, 0.001, 10, 0.001, "s"), num("keep", "Shorten to", 0.3, 0, 10, 0.001, "s")] },

  // Delay and reverb.
  { id: "echo", name: "Echo", group: "Delay and Reverb", about: "Repeats that fade away", params: [ms("delay", "Delay", 350, 1, 5000), pct("decay", "Decay", 50)] },
  { id: "delay", name: "Delay", group: "Delay and Reverb", about: "A delay with feedback, ping-pong and tone", params: [ms("time", "Time", 375, 1, 5000), pct("feedback", "Feedback", 40), pct("mix", "Mix", 35), flag("pingPong", "Ping-pong", false), hz("tone", "Tone", 8000)] },
  { id: "reverb", name: "Reverb", group: "Delay and Reverb", about: "Room, hall or plate space", params: [pct("roomSize", "Room size", 70), ms("preDelay", "Pre-delay", 10, 0, 200), pct("damping", "Damping", 50), pct("wet", "Wet", 30), pct("dry", "Dry", 100), pct("width", "Stereo width", 100)] },

  // Distortion and modulation.
  { id: "distortion", name: "Distortion", group: "Distortion and Modulation", about: "Soft clip, hard clip, fold or bit crush", params: [choice("type", "Type", "soft", [["soft", "Soft clip"], ["hard", "Hard clip"], ["fold", "Wave fold"], ["tube", "Tube"], ["crush", "Bit crush"]]), db("drive", "Drive", 12, 0, 48), pct("mix", "Mix", 100), num("bits", "Bits", 8, 1, 16, 1)] },
  { id: "phaser", name: "Phaser", group: "Distortion and Modulation", about: "Sweeping notches", params: [num("stages", "Stages", 4, 2, 24, 2), num("rate", "Rate", 0.4, 0.01, 40, 0.01, "Hz"), pct("depth", "Depth", 80), pct("feedback", "Feedback", 40), pct("mix", "Mix", 50)] },
  { id: "flanger", name: "Flanger", group: "Distortion and Modulation", about: "A short sweeping delay", params: [ms("delay", "Delay", 3, 0, 20), num("rate", "Rate", 0.25, 0.01, 10, 0.01, "Hz"), pct("depth", "Depth", 70), pct("feedback", "Feedback", 30), pct("mix", "Mix", 50)] },
  { id: "chorus", name: "Chorus", group: "Distortion and Modulation", about: "Thicken with detuned copies", params: [num("voices", "Voices", 3, 1, 8, 1), ms("delay", "Delay", 20, 5, 50), num("rate", "Rate", 0.8, 0.01, 10, 0.01, "Hz"), pct("depth", "Depth", 30), pct("mix", "Mix", 50)] },
  { id: "tremolo", name: "Tremolo", group: "Distortion and Modulation", about: "Pulse the volume", params: [choice("wave", "Wave", "sine", [["sine", "Sine"], ["triangle", "Triangle"], ["square", "Square"]]), num("rate", "Rate", 5, 0.1, 40, 0.1, "Hz"), pct("depth", "Depth", 40)] },
  { id: "wahwah", name: "Wahwah", group: "Distortion and Modulation", about: "A swept resonant filter", params: [num("rate", "Rate", 1.5, 0.1, 10, 0.1, "Hz"), pct("depth", "Depth", 70), num("resonance", "Resonance", 2.5, 0.1, 10, 0.1), hz("freq", "Centre", 800, 200, 4000)] },
  { id: "vocoder", name: "Vocoder", group: "Distortion and Modulation", about: "Shape a carrier with the voice of the left channel or another track", params: [choice("carrier", "Carrier", "saw", [["saw", "Saw synth"], ["noise", "White noise"], ["right", "Right channel"], ["track", "Next track"]]), num("bands", "Bands", 32, 4, 128, 1), hz("carrierHz", "Carrier pitch", 110, 30, 1000), pct("mix", "Mix", 100)] },
  { id: "autoTune", name: "Pitch Correct", group: "Distortion and Modulation", about: "Snap the pitch of a voice to a scale", params: [choice("key", "Key", "C", ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"].map((k) => [k, k])), choice("scale", "Scale", "chromatic", [["chromatic", "Chromatic"], ["major", "Major"], ["minor", "Minor"]]), pct("strength", "Strength", 80)] },

  // Special.
  { id: "invert", name: "Invert", group: "Special", about: "Flip the waveform upside down", params: [] },
  { id: "reverse", mode: "render", name: "Reverse", group: "Special", about: "Play the selection backwards", params: [] },
  { id: "repeat", mode: "render", name: "Repeat", group: "Special", about: "Repeat the selection a number of times", params: [num("count", "Times", 1, 1, 100, 1)] },
  { id: "stereoWidth", name: "Stereo Width", group: "Special", about: "Narrow or widen the stereo image", params: [pct("width", "Width", 100)] },
  { id: "channelSwap", name: "Swap Channels", group: "Special", about: "Swap left and right", params: [] },
  { id: "silence", name: "Silence", group: "Special", about: "Make the selection silent", params: [] },

  // Spectral tools: act on the frequency band of a spectral selection.
  { id: "spectralDelete", name: "Spectral Delete", group: "Spectral Tools", about: "Remove a frequency band over the selection", params: [hz("low", "From", 2000), hz("high", "To", 4000)] },
  { id: "spectralEq", name: "Spectral Edit Parametric EQ", group: "Spectral Tools", about: "Boost or cut a band over the selection", params: [hz("low", "From", 2000), hz("high", "To", 4000), db("gain", "Gain", -12, -48, 24)] },
  { id: "spectralShelves", name: "Spectral Edit Shelves", group: "Spectral Tools", about: "Shelve below or above a band", params: [hz("low", "From", 200), hz("high", "To", 8000), db("gain", "Gain", -12, -48, 24)] },

  // Machine learning.
  { id: "separateStems", mode: "render", name: "Separate Stems (OpenVINO)", group: "AI", about: "Split vocals, drums, bass and other into tracks", params: [choice("stems", "Stems", "4", [["2", "Vocals + rest"], ["4", "Vocals, drums, bass, other"]])], unavailable: "Needs the OpenVINO runtime and a separation model" },
  { id: "denoiseAi", mode: "render", name: "AI Noise Suppression (OpenVINO)", group: "AI", about: "Remove background noise from speech", params: [pct("strength", "Strength", 80)], unavailable: "Needs the OpenVINO runtime and a denoise model" },
];

/** The generators of the Generate menu. They write into the selection, or a new track. */
export const generators: EffectInfo[] = [
  { id: "tone", name: "Tone", group: "Tones", about: "A steady sine, square, saw or triangle wave", params: [choice("wave", "Wave", "sine", [["sine", "Sine"], ["square", "Square"], ["sawtooth", "Sawtooth"], ["triangle", "Triangle"]]), hz("freq", "Frequency", 440, 1, 20000), pct("amplitude", "Amplitude", 80), num("seconds", "Length", 30, 0.01, 3600, 0.01, "s")] },
  { id: "chirp", name: "Chirp", group: "Tones", about: "A tone that sweeps in pitch and level", params: [choice("wave", "Wave", "sine", [["sine", "Sine"], ["square", "Square"], ["sawtooth", "Sawtooth"], ["triangle", "Triangle"]]), hz("fromHz", "From", 440, 1, 20000), hz("toHz", "To", 1320, 1, 20000), pct("fromAmp", "From level", 80), pct("toAmp", "To level", 10), choice("sweep", "Sweep", "log", [["linear", "Linear"], ["log", "Logarithmic"]]), num("seconds", "Length", 30, 0.01, 3600, 0.01, "s")] },
  { id: "dtmf", name: "DTMF Tones", group: "Tones", about: "Telephone keypad tones", params: [{ key: "digits", label: "Digits", kind: "text", default: "0123456789", hint: "0-9, A-D, * and #" }, pct("amplitude", "Amplitude", 80), ms("tone", "Tone length", 100, 10, 2000), ms("gap", "Gap", 50, 0, 2000)] },
  { id: "noise", name: "Noise", group: "Noise", about: "White, pink or brown noise", params: [choice("color", "Colour", "white", [["white", "White"], ["pink", "Pink"], ["brown", "Brown"]]), pct("amplitude", "Amplitude", 50), num("seconds", "Length", 30, 0.01, 3600, 0.01, "s")] },
  { id: "silence", name: "Silence", group: "Noise", about: "Silence of a length", params: [num("seconds", "Length", 5, 0.01, 3600, 0.01, "s")] },
  { id: "pluck", name: "Pluck", group: "Instruments", about: "A plucked string", params: [num("note", "MIDI note", 60, 0, 127, 1), choice("fade", "Fade", "gradual", [["abrupt", "Abrupt"], ["gradual", "Gradual"]]), num("seconds", "Length", 1, 0.05, 30, 0.01, "s")] },
  { id: "synth", name: "Synth Note", group: "Instruments", about: "A simple subtractive synth voice with an envelope", params: [num("note", "MIDI note", 57, 0, 127, 1), choice("wave", "Oscillator", "sawtooth", [["sine", "Sine"], ["square", "Square"], ["sawtooth", "Sawtooth"], ["triangle", "Triangle"]]), hz("cutoff", "Filter", 2400), ms("attack", "Attack", 10, 0, 5000), ms("decay", "Decay", 300, 0, 5000), pct("sustain", "Sustain", 60), ms("release", "Release", 400, 0, 10000), num("seconds", "Length", 2, 0.05, 60, 0.01, "s")] },
  {
    id: "drums",
    name: "Drum Machine",
    group: "Rhythm",
    about: "A synthesised kit: kick, snare, hats, clap, toms, on a step pattern",
    params: [
      num("bpm", "Tempo", 100, 30, 300, 1, "BPM"),
      num("bars", "Bars", 4, 1, 64, 1),
      choice("style", "Pattern", "rock", [["rock", "Rock"], ["fourOnFloor", "Four on the floor"], ["hipHop", "Hip-hop"], ["breakbeat", "Breakbeat"], ["trap", "Trap"], ["custom", "Custom"]]),
      { key: "pattern", label: "Steps", kind: "text", default: "", hint: "Custom: one line per drum, x for a hit, 16 steps (kick, snare, hat, open hat, clap)" },
      choice("kit", "Kit", "analog", [["analog", "Analog (808 style)"], ["acoustic", "Acoustic"], ["electro", "Electro (909 style)"]]),
      pct("swing", "Swing", 0),
      pct("amplitude", "Level", 80),
    ],
  },
  { id: "rhythm", name: "Rhythm Track", group: "Rhythm", about: "A click track for tempo", params: [num("bpm", "Tempo", 120, 30, 300, 1, "BPM"), num("beatsPerBar", "Beats per bar", 4, 1, 20, 1), num("bars", "Bars", 16, 1, 1000, 1), choice("sound", "Sound", "click", [["click", "Click"], ["woodblock", "Wood block"], ["cowbell", "Cowbell"], ["ping", "Ping"]]), flag("accent", "Accent the first beat", true)] },
];

/** The analysers of the Analyze menu: they report, and change nothing. */
export const analyzers: EffectInfo[] = [
  { id: "spectrum", name: "Plot Spectrum", group: "Analyze", about: "Frequency content of the selection", params: [choice("size", "Size", "4096", [["1024", "1024"], ["2048", "2048"], ["4096", "4096"], ["16384", "16384"]]), choice("window", "Window", "hann", [["hann", "Hann"], ["blackman", "Blackman"], ["rect", "Rectangular"]])] },
  { id: "contrast", name: "Contrast", group: "Analyze", about: "Loudness of speech against the background (WCAG)", params: [] },
  { id: "findClipping", name: "Find Clipping", group: "Analyze", about: "Mark where the signal clipped", params: [num("run", "Samples in a row", 3, 1, 100, 1)] },
  { id: "loudnessMeter", name: "Loudness", group: "Analyze", about: "Integrated LUFS, peak, RMS and range", params: [] },
  { id: "beatFinder", name: "Beat Finder", group: "Analyze", about: "Mark the beats", params: [pct("threshold", "Threshold", 65)] },
];

/** The defaults of an effect, as its dialog first shows them. */
export function defaults(info: EffectInfo): ParamValues {
  return Object.fromEntries(info.params.map((param) => [param.key, param.default]));
}

/** The groups of a list in their order. */
export function groupsOf(list: EffectInfo[]): { group: string; items: EffectInfo[] }[] {
  const out: { group: string; items: EffectInfo[] }[] = [];
  for (const info of list) {
    const last = out.find((one) => one.group === info.group);
    if (last) last.items.push(info);
    else out.push({ group: info.group, items: [info] });
  }
  return out;
}

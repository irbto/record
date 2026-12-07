// The audio editor is the audio workspace now (audio-workspace.ts): one page
// that records into tracks and edits them. This file keeps a thin wrapper
// that opens a file there, and the demo engine that stands in for the Rust
// engine in a plain browser.

import { biquad, fft, runFilters, windowOf, type Biquad, type BiquadType } from "./audio-dsp";
import { effects as effectCatalogue, generators as generatorCatalogue, type CurvePoint, type ParamValues } from "./audio-effects";
import { standInSample } from "./draw";
import type { AudioAnalysis, AudioDocInfo, AudioEdit, AudioLabel, AudioSpan, Bridge, Ease, EnvelopePoint, Key, TrackEffect } from "./types";

export interface AudioEditorOptions {
  /** Called with the written path after a save. */
  onSaved(path: string): void;
  /** Shows a short message in the program. */
  say(text: string, tone?: "" | "good" | "bad"): void;
  bridge?: Bridge;
}

declare global {
  interface Window {
    /** Opens a file in the audio workspace from the console of the browser preview. */
    __openAudioEditor?: (path?: string) => void;
  }
}

let opener: ((path: string) => void) | null = null;

/** The workspace registers how it opens a file. */
export function setAudioOpener(open: (path: string) => void): void {
  opener = open;
}

/** Opens one audio file in the audio workspace (the page #/audio). */
export function openAudioEditor(path: string, _options?: AudioEditorOptions): void {
  if (location.hash.replace(/^#\/?/, "") !== "audio") location.hash = "/audio";
  opener?.(path);
}

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

// ---------------------------------------------------------------- demo engine

/** The lengths of the files the simulation recorded, so an import has the same length. */
const demoFiles = new Map<string, number>();

/** Tells the demo engine how long a recorded file is. */
export function noteDemoAudioFile(path: string, seconds: number): void {
  demoFiles.set(path, seconds);
}

const desktopOnly = (name: string) => `${name} runs in the desktop app`;

/** The live effects the demo engine runs in a track chain; the others pass the sound through. */
export const demoLiveEffects = new Set(["amplify", "highPass", "lowPass", "notch", "shelf", "graphicEq", "parametricEq", "eqCurve", "tremolo", "echo", "invert", "stereoWidth", "channelSwap"]);

/** A deep copy of a chain, as the engine keeps its own. */
export function cloneChain(chain: TrackEffect[] | undefined): TrackEffect[] {
  return (chain ?? []).map((fx) => ({
    ...fx,
    params: JSON.parse(JSON.stringify(fx.params)) as ParamValues,
    automation: fx.automation ? Object.fromEntries(Object.entries(fx.automation).map(([key, keys]) => [key, keys.map((key) => [...key] as Key)])) : undefined,
  }));
}

/** The shape of a segment between two keys: u from 0 to 1, as types.ts `Ease` defines it. */
export function easeShape(ease: Ease | undefined, u: number): number {
  u = Math.min(1, Math.max(0, u));
  switch (ease) {
    case "easeIn":
      return u * u;
    case "easeOut":
      return 1 - (1 - u) * (1 - u);
    case "easeInOut":
      return u * u * (3 - 2 * u);
    case "hold":
      return u >= 1 ? 1 : 0;
    default:
      return u;
  }
}

/** The value of keyframes at a time: each key's ease shapes the way to the next one; values hold before the first and after the last. */
export function keyValue(keys: Key[] | undefined, seconds: number, fallback: number): number {
  if (!keys?.length) return fallback;
  if (seconds <= keys[0]![0]) return keys[0]![1];
  for (let i = 1; i < keys.length; i++) {
    const [t1, v1] = keys[i]!;
    if (seconds < t1 || (seconds === t1 && i === keys.length - 1)) {
      const [t0, v0, ease] = keys[i - 1]!;
      if (seconds >= t1) return v1;
      return t1 > t0 ? v0 + (v1 - v0) * easeShape(ease, (seconds - t0) / (t1 - t0)) : v1;
    }
  }
  return keys[keys.length - 1]![1];
}

/**
 * A stand-in for the audio engine in a plain browser. It edits real samples
 * in memory with the same rules as the engine, runs the cheap effects,
 * generators and analysers, and plays through WebAudio, so the workspace can
 * be tried in the preview. The rest answers that it runs in the desktop app.
 */
export function demoAudioDocBridge(): Pick<
  Bridge,
  "audioDocOpen" | "audioDocClose" | "audioDocEdit" | "audioDocPeaks" | "audioDocPlay" | "audioDocStop" | "audioDocSave" | "audioDocPreview" | "audioDocAnalyze" | "audioDocLiveEffects" | "audioDocProcessedPeaks" | "audioDocDropStep"
> {
  interface Track {
    id: number;
    name: string;
    type: "audio" | "label";
    channels: Float32Array[];
    mute: boolean;
    solo: boolean;
    gainDb: number;
    pan: number;
    labels: AudioLabel[];
    envelope: EnvelopePoint[];
    /** The live effect chain, run when the track plays or shows its processed waveform. */
    effects: TrackEffect[];
    /** The chain output, kept while the samples and the chain stay the same. */
    processed?: { key: string; source: Float32Array[]; channels: Float32Array[] };
  }
  interface Step {
    label: string;
    tracks: Track[];
  }
  let rate = 48000;
  let path = "";
  let tracks: Track[] = [];
  let undo: Step[] = [];
  let redo: Step[] = [];
  let clipboard: Float32Array[][] = [];
  let nextId = 1;
  let dirty = false;
  let audio: AudioContext | null = null;
  let source: AudioBufferSourceNode | null = null;

  const frames = (track: Track) =>
    track.type === "label" ? Math.max(0, ...track.labels.map((l) => l.end)) : Math.max(0, ...track.channels.map((c) => c.length));
  const copyTrack = (track: Track): Track => ({ ...track, channels: [...track.channels], labels: track.labels.map((l) => ({ ...l })), envelope: track.envelope.map((p) => ({ ...p })), effects: cloneChain(track.effects), processed: undefined });
  const info = (made: number[] = []): AudioDocInfo => ({
    path,
    name: path ? fileName(path) : "Untitled",
    sampleRate: rate,
    frames: Math.max(0, ...tracks.map(frames)),
    tracks: tracks.map((t) => ({
      id: t.id,
      name: t.name,
      channels: t.type === "label" ? 0 : t.channels.length,
      frames: frames(t),
      mute: t.mute,
      solo: t.solo,
      gainDb: t.gainDb,
      pan: t.pan,
      type: t.type,
      labels: t.labels.map((l) => ({ ...l })),
      envelope: t.envelope.map((p) => ({ ...p })),
      effects: cloneChain(t.effects),
    })),
    dirty,
    undo: undo.at(-1)?.label ?? null,
    redo: redo.at(-1)?.label ?? null,
    clipboard: Math.max(0, ...clipboard.flatMap((t) => t.map((c) => c.length))),
    made,
  });
  const begin = (label: string) => {
    undo.push({ label, tracks: tracks.map(copyTrack) });
    if (undo.length > 100) undo.shift();
    redo = [];
    dirty = true;
  };
  const make = (name: string, channels: Float32Array[], type: "audio" | "label" = "audio"): Track => ({
    id: nextId++,
    name,
    type,
    channels,
    mute: false,
    solo: false,
    gainDb: 0,
    pan: 0,
    labels: [],
    envelope: [],
    effects: [],
  });
  const concat = (...parts: Float32Array[]) => {
    const out = new Float32Array(parts.reduce((sum, p) => sum + p.length, 0));
    let at = 0;
    for (const p of parts) {
      out.set(p, at);
      at += p.length;
    }
    return out;
  };
  /** Replaces `a..b` with `insert`, padding with silence past the end. */
  const splice = (signal: Float32Array, a: number, b: number, insert: Float32Array) => {
    const head = a > signal.length ? concat(signal, new Float32Array(a - signal.length)) : signal.subarray(0, a);
    return concat(head, insert, signal.subarray(Math.min(Math.max(a, b), signal.length)));
  };
  const audioTracks = (ids: number[]) => tracks.filter((t) => ids.includes(t.id) && t.type === "audio");
  const targets = (ids: number[]) => {
    const list = audioTracks(ids);
    if (!list.length) throw "No audio track is selected";
    return list;
  };
  const need = (s: AudioSpan) => {
    if (!(s.end > s.start)) throw "Select a range first";
  };
  const remove = (s: AudioSpan, label: string) => {
    need(s);
    const list = targets(s.tracks);
    begin(label);
    for (const t of list) t.channels = t.channels.map((c) => splice(c, s.start, s.end, new Float32Array(0)));
  };
  /** Runs `fn` over a copy of the selected part of each channel, and puts the result back. */
  const process = (s: AudioSpan, label: string, fn: (parts: Float32Array[], track: Track) => Float32Array[]) => {
    need(s);
    const list = targets(s.tracks);
    begin(label);
    for (const t of list) {
      const end = Math.min(s.end, Math.max(...t.channels.map((c) => c.length)));
      if (s.start >= end) continue;
      const parts = t.channels.map((c) => c.slice(s.start, end));
      const out = fn(parts, t);
      t.channels = t.channels.map((c, i) => splice(c, s.start, end, out[i] ?? parts[i]!));
    }
  };

  // ---- signals

  /** A recorded file of the simulation: the bursts the live waveform showed, over a soft chord. */
  function synthFile(file: string, seconds: number): Float32Array[] {
    const n = Math.max(1, Math.round(seconds * rate));
    const seed = [...file].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 997, 3);
    const out = [new Float32Array(n), new Float32Array(n)];
    const root = [110, 131, 147, 165][seed % 4]!;
    for (let i = 0; i < n; i++) {
      const t = i / rate;
      for (let ear = 0; ear < 2; ear++) {
        const burst = standInSample(seed + t, ear) * 0.5;
        const swell = 0.5 + 0.5 * Math.sin(2 * Math.PI * 0.21 * t + ear);
        const chord = (Math.sin(2 * Math.PI * root * t) + 0.6 * Math.sin(2 * Math.PI * root * 1.5 * t) + 0.4 * Math.sin(2 * Math.PI * root * 2 * t)) * 0.12 * swell;
        out[ear]![i] = burst + chord;
      }
    }
    return out;
  }

  const waveAt = (wave: string, phase: number) => {
    const p = phase - Math.floor(phase);
    switch (wave) {
      case "square":
        return p < 0.5 ? 1 : -1;
      case "sawtooth":
        return 2 * p - 1;
      case "triangle":
        return 1 - 4 * Math.abs(p - 0.5);
      default:
        return Math.sin(2 * Math.PI * p);
    }
  };

  let noiseSeed = 1234567;
  const white = () => ((noiseSeed = (noiseSeed * 16807) % 2147483647) / 2147483647) * 2 - 1;
  const num = (params: ParamValues, key: string, fallback: number) => {
    const value = Number(params[key]);
    return Number.isFinite(value) ? value : fallback;
  };

  /** One generator of the catalogue, as channels. */
  function generate(id: string, params: ParamValues, length: number | undefined): Float32Array[] {
    const seconds = (fallback: number) => (length !== undefined ? length / rate : num(params, "seconds", fallback));
    switch (id) {
      case "tone": {
        const n = Math.round(seconds(30) * rate);
        const out = new Float32Array(n);
        const f = num(params, "freq", 440);
        const amp = num(params, "amplitude", 80) / 100;
        for (let i = 0; i < n; i++) out[i] = waveAt(String(params.wave), (f * i) / rate) * amp;
        return [out];
      }
      case "chirp": {
        const n = Math.round(seconds(30) * rate);
        const out = new Float32Array(n);
        const f0 = num(params, "fromHz", 440);
        const f1 = num(params, "toHz", 1320);
        const a0 = num(params, "fromAmp", 80) / 100;
        const a1 = num(params, "toAmp", 10) / 100;
        const log = params.sweep !== "linear";
        let phase = 0;
        for (let i = 0; i < n; i++) {
          const x = i / Math.max(1, n - 1);
          const f = log ? f0 * Math.pow(f1 / f0, x) : f0 + (f1 - f0) * x;
          phase += f / rate;
          out[i] = waveAt(String(params.wave), phase) * (a0 + (a1 - a0) * x);
        }
        return [out];
      }
      case "noise": {
        const n = Math.round(seconds(30) * rate);
        const out = new Float32Array(n);
        const amp = num(params, "amplitude", 50) / 100;
        let b0 = 0, b1 = 0, b2 = 0, brown = 0;
        for (let i = 0; i < n; i++) {
          const w = white();
          if (params.color === "pink") {
            b0 = 0.99765 * b0 + w * 0.099046;
            b1 = 0.963 * b1 + w * 0.2965164;
            b2 = 0.57 * b2 + w * 1.0526913;
            out[i] = (b0 + b1 + b2 + w * 0.1848) * 0.2 * amp;
          } else if (params.color === "brown") {
            brown = clamp(brown + w * 0.02, -1, 1);
            out[i] = brown * amp;
          } else out[i] = w * amp;
        }
        return [out];
      }
      case "silence":
        return [new Float32Array(Math.round(seconds(5) * rate))];
      case "drums":
        return drums(params, length);
      default:
        throw desktopOnly(generatorNames[id] ?? `The ${id} generator`);
    }
  }

  const styles: Record<string, string[]> = {
    rock: ["x.......x.x.....", "....x.......x...", "x.x.x.x.x.x.x.x.", "................", "................"],
    fourOnFloor: ["x...x...x...x...", "....x.......x...", "..x...x...x...x.", "..x...x...x...x.", "................"],
    hipHop: ["x......x..x.....", "....x.......x...", "x.x.x.x.x.x.x.xx", "................", "............x..."],
    breakbeat: ["x.........x.....", "....x..x.x..x..x", "x.x.x.x.x.x.x.x.", "..............x.", "................"],
    trap: ["x......x...x....", "........x.......", "xxx.x.xxx.xxx.xx", "................", "........x......."],
  };

  /** A synthesised kit on a 16-step pattern: kick, snare, closed hat, open hat, clap. Stereo. */
  function drums(params: ParamValues, length: number | undefined): Float32Array[] {
    const bpm = clamp(num(params, "bpm", 100), 30, 300);
    const bars = clamp(Math.round(num(params, "bars", 4)), 1, 64);
    const stepFrames = (60 / bpm / 4) * rate;
    const n = length ?? Math.round(stepFrames * 16 * bars);
    const out = [new Float32Array(n), new Float32Array(n)];
    const style = String(params.style ?? "rock");
    let rows = styles[style] ?? styles.rock!;
    if (style === "custom" && String(params.pattern ?? "").trim()) rows = String(params.pattern).split(/\r?\n/);
    const kit = String(params.kit ?? "analog");
    const swing = num(params, "swing", 0) / 100;
    const level = num(params, "amplitude", 80) / 100;
    const hit = (start: number, voice: number) => {
      const len = Math.round(rate * [0.45, 0.22, 0.05, 0.3, 0.2][voice]!);
      let lp = 0;
      for (let i = 0; i < len && start + i < n; i++) {
        const t = i / rate;
        let v = 0;
        if (voice === 0) {
          const f = (kit === "acoustic" ? 70 : 52) + 120 * Math.exp(-t * (kit === "electro" ? 40 : 28));
          v = Math.sin(2 * Math.PI * f * t) * Math.exp(-t * (kit === "analog" ? 6 : 9)) * 1.1;
        } else if (voice === 1) {
          lp += (white() - lp) * 0.6;
          v = (lp * 0.8 + Math.sin(2 * Math.PI * 190 * t) * 0.4) * Math.exp(-t * 18) * 0.8;
        } else if (voice === 2 || voice === 3) {
          const w = white();
          v = (w - lp) * Math.exp(-t * (voice === 2 ? 70 : 9)) * 0.35;
          lp = w;
        } else {
          const env = [0, 0.012, 0.024].reduce((sum, d) => sum + (t >= d ? Math.exp(-(t - d) * 60) : 0), 0);
          v = white() * env * 0.35;
        }
        const pan = [0, 0.05, 0.35, -0.35, -0.1][voice]!;
        out[0]![start + i]! += v * level * (1 - Math.max(0, pan));
        out[1]![start + i]! += v * level * (1 + Math.min(0, pan));
      }
    };
    for (let bar = 0; bar * 16 * stepFrames < n; bar++) {
      for (let s = 0; s < 16; s++) {
        const at = Math.round((bar * 16 + s) * stepFrames + (s % 2 ? swing * stepFrames * 0.5 : 0));
        if (at >= n) break;
        rows.forEach((row, voice) => {
          if (voice < 5 && row[s % Math.max(1, row.length)]?.toLowerCase() === "x") hit(at, voice);
        });
      }
    }
    return out;
  }

  const fadeShape = (curve: string, x: number) => {
    switch (curve) {
      case "linear":
        return x;
      case "exponential":
        return x <= 0 ? 0 : Math.pow(10, (60 * (x - 1)) / 20);
      case "sCurve":
        return 0.5 - 0.5 * Math.cos(Math.PI * x);
      default:
        return Math.sin((x * Math.PI) / 2);
    }
  };

  /** Filters of the EQ effects, for the rate of the project. */
  function eqChain(id: string, params: ParamValues): Biquad[] {
    const slope = (key: string) => Math.max(1, Math.round(num(params, key, 24) / 12));
    switch (id) {
      case "highPass":
      case "lowPass": {
        const type: BiquadType = id === "highPass" ? "highpass" : "lowpass";
        const order = Number(params.slope ?? 24);
        if (order === 6) {
          // One pole as a gentle biquad.
          return [biquad(type, num(params, "freq", 80), 0.5, 0, rate)];
        }
        return Array.from({ length: slope("slope") }, () => biquad(type, num(params, "freq", id === "highPass" ? 80 : 12000), Math.SQRT1_2, 0, rate));
      }
      case "notch":
        return [biquad("notch", num(params, "freq", 60), num(params, "q", 10), 0, rate)];
      case "shelf":
        return [biquad("lowshelf", 250, Math.SQRT1_2, num(params, "bass", 0), rate), biquad("highshelf", 4000, Math.SQRT1_2, num(params, "treble", 0), rate)];
      case "graphicEq":
        return [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].map((hz, i) => {
          const key = `b${["31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"][i]}`;
          return biquad("peaking", hz, 1.4, num(params, key, 0), rate);
        });
      case "parametricEq":
        return [1, 2, 3, 4].filter((n) => params[`on${n}`] === true).map((n) => biquad(String(params[`type${n}`] ?? "peaking") as BiquadType, num(params, `freq${n}`, 1000), num(params, `q${n}`, 0.71), num(params, `gain${n}`, 0), rate));
      case "eqCurve": {
        // The curve as peaking filters at its points: close to the drawn curve, not exact.
        const points = ((params.points as CurvePoint[] | undefined) ?? []).filter((p) => Math.abs(p.db) > 0.05);
        return points.map((p) => biquad("peaking", p.hz, 1.2, p.db, rate));
      }
    }
    return [];
  }

  /** One effect of the catalogue over the parts of one track. */
  function effect(id: string, params: ParamValues, parts: Float32Array[]): Float32Array[] {
    switch (id) {
      case "amplify": {
        let g = Math.pow(10, num(params, "gain", 0) / 20);
        if (!params.allowClip) {
          const peak = Math.max(0, ...parts.map((p) => p.reduce((m, v) => Math.max(m, Math.abs(v)), 0)));
          if (peak * g > 1 && peak > 0) g = 1 / peak;
        }
        return parts.map((p) => p.map((v) => v * g));
      }
      case "normalize": {
        const target = Math.pow(10, num(params, "peak", -1) / 20);
        const centred = parts.map((p) => {
          if (!params.removeDc) return p.slice();
          const mean = p.reduce((s, v) => s + v, 0) / Math.max(1, p.length);
          return p.map((v) => v - mean);
        });
        const peakOf = (p: Float32Array) => p.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
        const all = Math.max(0, ...centred.map(peakOf));
        return centred.map((p) => {
          const peak = params.independent ? peakOf(p) : all;
          return peak > 0 ? p.map((v) => (v * target) / peak) : p;
        });
      }
      case "fadeIn":
      case "fadeOut":
        return parts.map((p) => {
          const n = p.length;
          return p.map((v, i) => v * fadeShape(String(params.curve ?? "equalPower"), (id === "fadeIn" ? i : n - 1 - i) / Math.max(1, n - 1)));
        });
      case "adjustableFade": {
        const from = num(params, "from", 0) / 100;
        const to = num(params, "to", 100) / 100;
        const shape = num(params, "shape", 0) / 100;
        return parts.map((p) => {
          const n = p.length;
          return p.map((v, i) => {
            let x = i / Math.max(1, n - 1);
            x = shape >= 0 ? Math.pow(x, 1 + shape * 3) : 1 - Math.pow(1 - x, 1 - shape * 3);
            return v * (from + (to - from) * x);
          });
        });
      }
      case "invert":
        return parts.map((p) => p.map((v) => -v));
      case "reverse":
        return parts.map((p) => p.slice().reverse());
      case "silence":
        return parts.map((p) => new Float32Array(p.length));
      case "dcRemove":
        return parts.map((p) => {
          const mean = p.reduce((s, v) => s + v, 0) / Math.max(1, p.length);
          return p.map((v) => v - mean);
        });
      case "channelSwap":
        return parts.length === 2 ? [parts[1]!.slice(), parts[0]!.slice()] : parts;
      case "stereoWidth": {
        if (parts.length !== 2) return parts;
        const width = num(params, "width", 100) / 100;
        const [l, r] = parts as [Float32Array, Float32Array];
        const outL = new Float32Array(l.length);
        const outR = new Float32Array(l.length);
        for (let i = 0; i < l.length; i++) {
          const mid = (l[i]! + r[i]!) / 2;
          const side = ((l[i]! - r[i]!) / 2) * width;
          outL[i] = mid + side;
          outR[i] = mid - side;
        }
        return [outL, outR];
      }
      case "echo": {
        const delay = Math.max(1, Math.round((num(params, "delay", 350) / 1000) * rate));
        const decay = num(params, "decay", 50) / 100;
        return parts.map((p) => {
          const out = p.slice();
          for (let i = delay; i < out.length; i++) out[i]! += out[i - delay]! * decay;
          return out;
        });
      }
      case "tremolo": {
        const f = num(params, "rate", 5);
        const depth = num(params, "depth", 40) / 100;
        const wave = String(params.wave ?? "sine");
        return parts.map((p) => p.map((v, i) => v * (1 - depth * (0.5 + 0.5 * waveAt(wave, (f * i) / rate)))));
      }
      case "repeat": {
        const count = clamp(Math.round(num(params, "count", 1)), 1, 100);
        return parts.map((p) => concat(...Array.from({ length: count + 1 }, () => p)));
      }
      case "highPass":
      case "lowPass":
      case "notch":
      case "shelf":
      case "graphicEq":
      case "parametricEq":
      case "eqCurve": {
        const chain = eqChain(id, params);
        const g = id === "shelf" ? Math.pow(10, num(params, "gain", 0) / 20) : 1;
        return parts.map((p) => {
          const out = p.slice();
          runFilters(out, chain);
          if (g !== 1) for (let i = 0; i < out.length; i++) out[i]! *= g;
          return out;
        });
      }
      default:
        throw desktopOnly(effectNames[id] ?? `The ${id} effect`);
    }
  }

  const effectNames: Record<string, string> = Object.fromEntries(effectCatalogue.map((one) => [one.id, one.name]));
  const generatorNames: Record<string, string> = Object.fromEntries(generatorCatalogue.map((one) => [one.id, one.name]));
  const gainAt = (track: Track, frame: number) => {
    const points = track.envelope;
    if (!points.length) return 1;
    if (frame <= points[0]!.frame) return points[0]!.gain;
    for (let i = 1; i < points.length; i++) {
      const b = points[i]!;
      if (frame <= b.frame) {
        const a = points[i - 1]!;
        return a.gain + (b.gain - a.gain) * easeShape(a.ease, (frame - a.frame) / Math.max(1, b.frame - a.frame));
      }
    }
    return points[points.length - 1]!.gain;
  };

  function mixdown(from: number, to: number, list = tracks, override?: Map<number, Float32Array[]>): [Float32Array, Float32Array] {
    const n = Math.max(0, to - from);
    const out: [Float32Array, Float32Array] = [new Float32Array(n), new Float32Array(n)];
    const anySolo = list.some((t) => t.solo);
    for (const t of list) {
      if (t.type !== "audio" || !t.channels.length) continue;
      if (t.mute || (anySolo && !t.solo)) continue;
      const g = Math.pow(10, t.gainDb / 20);
      const pan = clamp(t.pan, -1, 1);
      const factors = [Math.min(1, 1 - pan) * g, Math.min(1, 1 + pan) * g];
      const parts = override?.get(t.id);
      const flat = !t.envelope.length;
      for (let side = 0; side < 2; side++) {
        const ch = Math.min(side, t.channels.length - 1);
        const f = factors[side]!;
        const o = out[side as 0 | 1];
        if (parts) {
          const p = parts[ch]!;
          for (let i = 0; i < Math.min(n, p.length); i++) o[i]! += p[i]! * f * (flat ? 1 : gainAt(t, from + i));
        } else {
          // What plays is the track after its live effect chain.
          const channel = liveChannels(t)[ch] ?? t.channels[ch]!;
          for (let i = 0; i < n; i++) o[i]! += (channel[from + i] ?? 0) * f * (flat ? 1 : gainAt(t, from + i));
        }
      }
    }
    return out;
  }

  const stop = () => {
    try {
      source?.stop();
    } catch {
      /* already stopped */
    }
    source = null;
  };

  async function play(l: Float32Array, r: Float32Array, range: { from: number; to: number } | null = null): Promise<number> {
    stop();
    if (!l.length) throw "There is nothing to play here";
    audio ??= new AudioContext();
    await audio.resume();
    const buffer = audio.createBuffer(2, l.length, rate);
    buffer.copyToChannel(l as Float32Array<ArrayBuffer>, 0);
    buffer.copyToChannel(r as Float32Array<ArrayBuffer>, 1);
    const node = audio.createBufferSource();
    node.buffer = buffer;
    node.connect(audio.destination);
    node.start();
    source = node;
    // A play of the project can follow live changes of a chain; a preview cannot.
    playing = range ? { ...range, startedAt: audio.currentTime } : null;
    node.addEventListener("ended", () => {
      if (source === node) playing = null;
    });
    return l.length / rate;
  }

  // ---- live effect chains

  let playing: { from: number; to: number; startedAt: number } | null = null;
  let liveTimer = 0;

  /** Starts the sound again from where it is, with the chains of now: a dragged knob is heard at once. */
  function replayLive(): void {
    if (!playing || !audio || liveTimer) return;
    liveTimer = window.setTimeout(() => {
      liveTimer = 0;
      if (!playing || !audio) return;
      const now = Math.round(playing.from + (audio.currentTime - playing.startedAt) * rate);
      if (now >= playing.to) return;
      const to = playing.to;
      const [l, r] = mixdown(now, to);
      void play(l, r, { from: now, to });
    }, 90);
  }

  /** The samples of a track after its chain, cached while the samples and the chain stay the same. */
  function liveChannels(t: Track): Float32Array[] {
    const active = t.effects.filter((fx) => fx.enabled && demoLiveEffects.has(fx.effect));
    if (!active.length || t.type !== "audio") return t.channels;
    const key = JSON.stringify(active);
    const cached = t.processed;
    if (cached && cached.key === key && cached.source.length === t.channels.length && cached.source.every((c, i) => c === t.channels[i])) return cached.channels;
    let out = t.channels;
    for (const fx of active) out = runLive(fx, out);
    t.processed = { key, source: t.channels, channels: out };
    return out;
  }

  /** One effect of a chain over whole channels, in blocks, each block with the keyframed values of its time. */
  function runLive(fx: TrackEffect, input: Float32Array[]): Float32Array[] {
    const info = effectCatalogue.find((one) => one.id === fx.effect);
    const block = 256;
    const n = Math.max(0, ...input.map((c) => c.length));
    const out = input.map((c) => new Float32Array(c.length));
    const automated = Object.entries(fx.automation ?? {}).filter(([, keys]) => keys.length);
    const valuesAt = (frame: number): ParamValues => {
      const values: ParamValues = { ...fx.params };
      for (const [key, keys] of automated) if (key !== "mix") values[key] = keyValue(keys, frame / rate, Number(fx.params[key] ?? 0));
      return values;
    };
    for (const param of info?.params ?? []) if (!(param.key in fx.params)) fx.params[param.key] = param.default;
    const mixKeys = fx.automation?.mix;
    // Filter state per channel and per filter, so the coefficients can change between blocks.
    const states = input.map(() => [] as number[][]);
    let chain: Biquad[] = [];
    let chainKey = "";
    let phase = 0;
    for (let start = 0; start < n; start += block) {
      const end = Math.min(n, start + block);
      const p = valuesAt(start + block / 2);
      const t = (start + block / 2) / rate;
      // Outside its range the effect passes the sound untouched.
      const inside = !fx.range || (t >= fx.range.start && t < fx.range.end);
      const mix = inside ? clamp(keyValue(mixKeys, t, fx.mix), 0, 1) : 0;
      const num = (key: string, d: number) => (Number.isFinite(Number(p[key])) ? Number(p[key]) : d);
      switch (fx.effect) {
        case "amplify": {
          const g = Math.pow(10, num("gain", 0) / 20);
          input.forEach((c, ch) => {
            for (let i = start; i < end; i++) out[ch]![i] = (c[i] ?? 0) * g;
          });
          break;
        }
        case "invert":
          input.forEach((c, ch) => {
            for (let i = start; i < end; i++) out[ch]![i] = -(c[i] ?? 0);
          });
          break;
        case "channelSwap":
        case "stereoWidth":
          input.forEach((c, ch) => {
            const other = input[input.length - 1 - ch] ?? c;
            const width = fx.effect === "channelSwap" ? -1 : num("width", 100) / 100;
            for (let i = start; i < end; i++) {
              if (input.length < 2) out[ch]![i] = c[i] ?? 0;
              else {
                const mid = ((c[i] ?? 0) + (other[i] ?? 0)) / 2;
                const side = ((c[i] ?? 0) - (other[i] ?? 0)) / 2;
                out[ch]![i] = mid + side * width;
              }
            }
          });
          break;
        case "tremolo": {
          const f = num("rate", 5);
          const depth = num("depth", 40) / 100;
          const wave = String(p.wave ?? "sine");
          for (let i = start; i < end; i++) {
            phase += f / rate;
            const gain = 1 - depth * (0.5 + 0.5 * waveAt(wave, phase));
            input.forEach((c, ch) => (out[ch]![i] = (c[i] ?? 0) * gain));
          }
          break;
        }
        case "echo": {
          const delay = Math.max(1, Math.round((num("delay", 350) / 1000) * rate));
          const decay = num("decay", 50) / 100;
          input.forEach((c, ch) => {
            const o = out[ch]!;
            for (let i = start; i < end; i++) o[i] = (c[i] ?? 0) + (i >= delay ? o[i - delay]! * decay : 0);
          });
          break;
        }
        default: {
          if (!demoLiveEffects.has(fx.effect)) {
            input.forEach((c, ch) => out[ch]!.set(c.subarray(start, end), start));
            break;
          }
          const key = JSON.stringify(p);
          if (key !== chainKey) {
            chain = eqChain(fx.effect, p);
            chainKey = key;
          }
          const g = fx.effect === "shelf" ? Math.pow(10, num("gain", 0) / 20) : 1;
          input.forEach((c, ch) => {
            const o = out[ch]!;
            for (let i = start; i < end; i++) o[i] = c[i] ?? 0;
            chain.forEach((f, k) => {
              const s = (states[ch]![k] ??= [0, 0, 0, 0]);
              for (let i = start; i < end; i++) {
                const x = o[i]!;
                const y = f.b0 * x + f.b1 * s[0]! + f.b2 * s[1]! - f.a1 * s[2]! - f.a2 * s[3]!;
                s[1] = s[0]!;
                s[0] = x;
                s[3] = s[2]!;
                s[2] = y;
                o[i] = y;
              }
            });
            if (g !== 1) for (let i = start; i < end; i++) o[i]! *= g;
          });
        }
      }
      // Dry and wet by the mix of this block.
      if (mix < 1) input.forEach((c, ch) => {
        const o = out[ch]!;
        for (let i = start; i < end; i++) o[i] = (c[i] ?? 0) * (1 - mix) + o[i]! * mix;
      });
    }
    return out;
  }

  /** Min/max columns of channels between two frames. */
  function peaksOf(channels: Float32Array[], start: number, end: number, bins: number): Float32Array {
    bins = Math.max(1, Math.round(bins));
    const out = new Float32Array(channels.length * bins * 2);
    const width = (end - start) / bins;
    channels.forEach((c, ch) => {
      for (let b = 0; b < bins; b++) {
        const from = Math.max(0, Math.floor(start + b * width));
        const to = Math.min(c.length, Math.max(from + 1, Math.floor(start + (b + 1) * width)));
        let low = Infinity;
        let high = -Infinity;
        for (let i = from; i < to; i++) {
          const v = c[i]!;
          if (v < low) low = v;
          if (v > high) high = v;
        }
        const o = (ch * bins + b) * 2;
        out[o] = low <= high ? low : 0;
        out[o + 1] = low <= high ? high : 0;
      }
    });
    return out;
  }

  /** Puts generated channels into a track at a frame, over `frames` frames or inserted. */
  function placeGenerated(target: Track, out: Float32Array[], at: number, replace: number | undefined): void {
    target.channels = target.channels.map((c, i) => splice(c, at, at + (replace ?? 0), out[Math.min(i, out.length - 1)]!));
  }

  return {
    async audioDocOpen(file) {
      path = file;
      nextId = 1;
      undo = [];
      redo = [];
      clipboard = [];
      dirty = false;
      if (!file) {
        rate = 48000;
        tracks = [];
        return info();
      }
      rate = 48000;
      const stem = fileName(file).replace(/\.[^.]+$/, "");
      tracks = [make(stem, synthFile(file, demoFiles.get(file) ?? 24))];
      return info();
    },
    async audioDocDropStep(step, track, cascade) {
      // The redo steps go first; then state j is undo[j].tracks (j < n) or the current tracks (j = n).
      redo = [];
      const n = undo.length;
      if (!Number.isInteger(step) || step < 1 || step > n) throw new Error(`There is no step ${step} to delete`);
      if (track === null) {
        tracks = undo[step - 1]!.tracks.map(copyTrack);
        undo = undo.slice(0, step - 1);
        dirty = true;
        return info();
      }
      const states = [...undo.map((s) => s.tracks), tracks].map((list) => list.map(copyTrack));
      const before = states[step - 1]!;
      const oldIndex = before.findIndex((t) => t.id === track);
      const old = oldIndex >= 0 ? before[oldIndex]! : null;
      // Every state from the step on gets the track as it was before it, or loses it.
      for (let j = step; j <= n; j++) {
        const list = states[j]!;
        const at = list.findIndex((t) => t.id === track);
        if (!old) {
          if (at >= 0) list.splice(at, 1);
        } else if (at >= 0) list[at] = copyTrack(old);
        else list.splice(Math.min(oldIndex, list.length), 0, copyTrack(old));
      }
      const gone = new Set([step, ...cascade.filter((k) => k > step && k <= n)]);
      // The states that stay: those up to the step, then the state after each step that stays.
      const kept: Track[][] = states.slice(0, step);
      const labels: string[] = undo.slice(0, step - 1).map((s) => s.label);
      for (let k = step + 1; k <= n; k++) {
        if (gone.has(k)) continue;
        labels.push(undo[k - 1]!.label);
        kept.push(states[k]!);
      }
      tracks = kept.at(-1)!;
      undo = labels.map((label, i) => ({ label, tracks: kept[i]! }));
      dirty = true;
      return info();
    },
    async audioDocClose() {
      stop();
      tracks = [];
      undo = [];
      redo = [];
    },
    async audioDocEdit(edit: AudioEdit) {
      let made: number[] = [];
      switch (edit.kind) {
        case "undo": {
          const step = undo.pop();
          if (step) {
            redo.push({ label: step.label, tracks });
            tracks = step.tracks;
            dirty = true;
          }
          break;
        }
        case "redo": {
          const step = redo.pop();
          if (step) {
            undo.push({ label: step.label, tracks });
            tracks = step.tracks;
            dirty = true;
          }
          break;
        }
        case "copy":
        case "cut": {
          need(edit);
          clipboard = targets(edit.tracks).map((t) =>
            t.channels.map((c) => {
              const part = c.slice(edit.start, Math.min(edit.end, c.length));
              return concat(part, new Float32Array(edit.end - edit.start - part.length));
            }),
          );
          if (edit.kind === "cut") remove(edit, "Cut");
          break;
        }
        case "delete":
          remove(edit, "Delete");
          break;
        case "silence":
          process(edit, "Silence", (parts) => parts.map((p) => new Float32Array(p.length)));
          break;
        case "trim": {
          need(edit);
          const list = targets(edit.tracks);
          begin("Trim");
          for (const t of list) t.channels = t.channels.map((c) => c.slice(edit.start, edit.end));
          break;
        }
        case "paste": {
          if (!clipboard.length) throw "The clipboard is empty";
          const list = audioTracks(edit.tracks);
          begin("Paste");
          list.forEach((t, order) => {
            const clip = clipboard[Math.min(order, clipboard.length - 1)]!;
            const adapted = clip.length === t.channels.length ? clip : clip.length === 1 ? t.channels.map(() => clip[0]!) : [clip[0]!.map((v, i) => (v + (clip[1]![i] ?? 0)) / 2)];
            t.channels = t.channels.map((c, i) => splice(c, edit.start, edit.end, adapted[i]!));
          });
          for (const clip of clipboard.slice(list.length)) {
            const t = make("Pasted", clip.map((c) => concat(new Float32Array(edit.start), c)));
            tracks.push(t);
            made.push(t.id);
          }
          break;
        }
        case "duplicate": {
          need(edit);
          const list = targets(edit.tracks);
          begin("Duplicate");
          for (const t of list) {
            const copy = make(`${t.name} copy`, t.channels.map((c) => concat(new Float32Array(Math.min(edit.start, c.length)), c.slice(edit.start, edit.end))));
            copy.gainDb = t.gainDb;
            copy.pan = t.pan;
            tracks.push(copy);
            made.push(copy.id);
          }
          break;
        }
        case "reverse":
          process(edit, "Reverse", (parts) => effect("reverse", {}, parts));
          break;
        case "gain": {
          const g = Math.pow(10, edit.db / 20);
          process(edit, `Gain ${edit.db >= 0 ? "+" : ""}${edit.db.toFixed(1)} dB`, (parts) => parts.map((p) => p.map((v) => v * g)));
          break;
        }
        case "normalize":
          process(edit, "Normalize", (parts) => effect("normalize", { peak: edit.db ?? -1, removeDc: false }, parts));
          break;
        case "fadeIn":
        case "fadeOut":
          process(edit, edit.kind === "fadeIn" ? "Fade in" : "Fade out", (parts) => effect(edit.kind, { curve: edit.curve }, parts));
          break;
        case "effect": {
          if (edit.spectral) throw desktopOnly("Spectral editing");
          // Run first, so an effect that only runs in the desktop app changes nothing.
          effect(edit.effect, edit.params, [new Float32Array(16)]);
          process(edit, effectNames[edit.effect] ?? edit.effect, (parts) => effect(edit.effect, edit.params, parts));
          break;
        }
        case "generate": {
          const out = generate(edit.generator, edit.params, edit.frames);
          const into = edit.track === null ? undefined : tracks.find((t) => t.id === edit.track && t.type === "audio");
          begin(generatorNames[edit.generator] ?? edit.generator);
          if (into) placeGenerated(into, out, edit.at, edit.frames);
          else {
            const t = make(generatorNames[edit.generator] ?? edit.generator, out.map((c) => concat(new Float32Array(edit.at), c)));
            tracks.push(t);
            made = [t.id];
          }
          break;
        }
        case "addTrack": {
          begin(`New ${edit.type} track`);
          const count = tracks.filter((t) => t.type === (edit.type === "label" ? "label" : "audio")).length + 1;
          const t =
            edit.type === "label"
              ? make(edit.name ?? `Labels ${count}`, [], "label")
              : make(edit.name ?? `Audio ${count}`, edit.type === "stereo" ? [new Float32Array(0), new Float32Array(0)] : [new Float32Array(0)]);
          tracks.push(t);
          made = [t.id];
          break;
        }
        case "importFile": {
          const channels = synthFile(edit.path, demoFiles.get(edit.path) ?? 8);
          const into = edit.track === null ? undefined : tracks.find((t) => t.id === edit.track && t.type === "audio");
          begin(`Import ${fileName(edit.path)}`);
          if (into) {
            const adapted = into.channels.length === 1 ? [channels[0]!.map((v, i) => (v + channels[1]![i]!) / 2)] : channels;
            if (edit.mode === "overwrite") {
              // Over the old audio: it replaces what lies under it, and where the old audio
              // goes on after it, the two cross over a few milliseconds so nothing clicks.
              const fade = Math.max(0, Math.round(((edit.crossfadeMs ?? 10) / 1000) * rate));
              into.channels = into.channels.map((c, i) => {
                const take = adapted[i]!;
                const end = edit.at + take.length;
                const out = splice(c, edit.at, Math.max(edit.at, Math.min(end, c.length)), take);
                const n = Math.min(fade, take.length, Math.max(0, c.length - end));
                for (let k = 0; k < n; k++) {
                  const at = end - n + k;
                  const x = (k + 1) / (n + 1);
                  out[at] = take[take.length - n + k]! * (1 - x) + c[at]! * x;
                }
                return out;
              });
            } else into.channels = into.channels.map((c, i) => splice(c, edit.at, edit.at, adapted[i]!));
            made = [into.id];
          } else {
            const t = make(fileName(edit.path).replace(/\.[^.]+$/, ""), channels.map((c) => concat(new Float32Array(Math.max(0, edit.at)), c)));
            tracks.push(t);
            made = [t.id];
          }
          break;
        }
        case "mixDown": {
          const list = audioTracks(edit.tracks);
          if (!list.length) throw "Select the tracks to mix";
          begin(edit.replace ? "Mix and render" : "Mix and render to new track");
          const length = Math.max(...list.map(frames));
          const [l, r] = mixdown(0, length, list.map((t) => ({ ...t, mute: false, solo: false })));
          const mixed = make(edit.to === "mono" ? "Mono mix" : "Mix", edit.to === "mono" ? [l.map((v, i) => (v + r[i]!) / 2)] : [l, r]);
          if (edit.replace) {
            const first = tracks.indexOf(list[0]!);
            tracks = tracks.filter((t) => !list.includes(t));
            tracks.splice(Math.min(first, tracks.length), 0, mixed);
          } else tracks.push(mixed);
          made = [mixed.id];
          break;
        }
        case "alignTracks": {
          const list = audioTracks(edit.tracks);
          begin("Align tracks");
          const lead = (t: Track) => {
            const c = t.channels[0];
            if (!c) return 0;
            let i = 0;
            while (i < c.length && Math.abs(c[i]!) < 1e-4) i++;
            return i;
          };
          const at = Math.max(0, Math.round(edit.at ?? 0));
          for (const t of list) {
            const skip = lead(t);
            const body = t.channels.map((c) => c.slice(skip));
            if (edit.mode === "zero") t.channels = body;
            else if (edit.mode === "cursor") t.channels = body.map((c) => concat(new Float32Array(at), c));
            else if (edit.mode === "end") {
              const len = body[0]?.length ?? 0;
              t.channels = body.map((c) => (at >= len ? concat(new Float32Array(at - len), c) : c.slice(len - at)));
            }
          }
          if (edit.mode === "together") {
            const start = Math.min(...list.map(lead));
            for (const t of list) {
              const skip = lead(t) - start;
              t.channels = t.channels.map((c) => c.slice(skip));
            }
          }
          break;
        }
        case "moveTrack": {
          const from = tracks.findIndex((t) => t.id === edit.track);
          if (from < 0) throw "The track no longer exists";
          begin("Move track");
          const [t] = tracks.splice(from, 1);
          tracks.splice(clamp(edit.to, 0, tracks.length), 0, t!);
          break;
        }
        case "setEnvelope": {
          const t = tracks.find((one) => one.id === edit.track);
          if (!t) throw "The track no longer exists";
          begin("Envelope");
          t.envelope = edit.points.map((p) => ({ frame: Math.max(0, Math.round(p.frame)), gain: clamp(p.gain, 0, 4), ...(p.ease && p.ease !== "linear" ? { ease: p.ease } : {}) })).sort((a, b) => a.frame - b.frame);
          break;
        }
        case "drawSamples": {
          const t = tracks.find((one) => one.id === edit.track && one.type === "audio");
          if (!t) throw "The track no longer exists";
          begin("Draw");
          t.channels = t.channels.map((c, i) => {
            if (i !== edit.channel) return c;
            const out = c.length < edit.start + edit.samples.length ? concat(c, new Float32Array(edit.start + edit.samples.length - c.length)) : c.slice();
            edit.samples.forEach((v, k) => (out[edit.start + k] = clamp(v, -1, 1)));
            return out;
          });
          break;
        }
        case "setLabels": {
          const t = tracks.find((one) => one.id === edit.track && one.type === "label");
          if (!t) throw "The label track no longer exists";
          begin("Labels");
          t.labels = edit.labels.map((l) => ({ start: Math.max(0, Math.round(Math.min(l.start, l.end))), end: Math.max(0, Math.round(Math.max(l.start, l.end))), text: l.text })).sort((a, b) => a.start - b.start);
          break;
        }
        case "setEffects": {
          const t = tracks.find((one) => one.id === edit.track && one.type === "audio");
          if (!t) throw "The track no longer exists";
          begin(edit.name ?? "Effects");
          t.effects = cloneChain(edit.effects);
          replayLive();
          break;
        }
        case "splitNew": {
          const index = tracks.findIndex((t) => t.id === edit.track && t.type === "audio");
          const t = tracks[index];
          if (!t) throw "Pick an audio track";
          begin("Split new");
          const rest = make(`${t.name} (split)`, t.channels.map((c) => concat(new Float32Array(Math.min(edit.at, c.length)), c.slice(edit.at))));
          rest.gainDb = t.gainDb;
          rest.pan = t.pan;
          t.channels = t.channels.map((c) => c.slice(0, edit.at));
          tracks.splice(index + 1, 0, rest);
          made = [rest.id];
          break;
        }
        case "splitStereo": {
          const index = tracks.findIndex((t) => t.id === edit.track);
          const t = tracks[index];
          if (!t) throw "The track no longer exists";
          if (t.channels.length !== 2) throw "Only a stereo track can be split";
          const [l, r] = t.channels as [Float32Array, Float32Array];
          if (edit.mode === "leftRight") {
            begin("Split stereo");
            const a = { ...make(`${t.name} L`, [l]), pan: -1, gainDb: t.gainDb };
            const b = { ...make(`${t.name} R`, [r]), pan: 1, gainDb: t.gainDb };
            tracks.splice(index, 1, a, b);
            made = [a.id, b.id];
          } else {
            begin("Split Mid/Side");
            const mid = l.map((v, i) => 0.5 * (v + r[i]!));
            const side = l.map((v, i) => 0.5 * (v - r[i]!));
            t.mute = true;
            const a = make(`${t.name} Mid`, [mid]);
            const b = make(`${t.name} Side`, [side]);
            tracks.splice(index + 1, 0, a, b);
            made = [a.id, b.id];
          }
          break;
        }
        case "deleteTrack": {
          if (!tracks.some((t) => t.id === edit.track)) throw "The track no longer exists";
          begin("Delete track");
          tracks = tracks.filter((t) => t.id !== edit.track);
          break;
        }
        case "setTrack": {
          const t = tracks.find((one) => one.id === edit.track);
          if (!t) throw "The track no longer exists";
          if (edit.name?.trim()) t.name = edit.name.trim().slice(0, 80);
          if (edit.mute !== undefined) t.mute = edit.mute;
          if (edit.solo !== undefined) t.solo = edit.solo;
          if (edit.gainDb !== undefined) t.gainDb = clamp(edit.gainDb, -60, 24);
          if (edit.pan !== undefined) t.pan = clamp(edit.pan, -1, 1);
          break;
        }
      }
      return info(made);
    },
    async audioDocPeaks(id, start, end, bins) {
      const t = tracks.find((one) => one.id === id);
      if (!t) throw "The track no longer exists";
      return peaksOf(t.channels, start, end, bins);
    },
    async audioDocProcessedPeaks(id, start, end, bins) {
      const t = tracks.find((one) => one.id === id);
      if (!t) throw "The track no longer exists";
      return peaksOf(liveChannels(t), start, end, bins);
    },
    async audioDocLiveEffects(id, chain) {
      const t = tracks.find((one) => one.id === id);
      if (!t) throw "The track no longer exists";
      // No undo step: the sound follows the drag, and the edit that ends it is setEffects.
      t.effects = cloneChain(chain);
      replayLive();
    },
    async audioDocPlay(from, to) {
      const total = Math.max(0, ...tracks.map(frames));
      to = Math.min(to, total);
      if (from >= to) throw "There is nothing to play here";
      const [l, r] = mixdown(from, to);
      return play(l, r, { from, to });
    },
    async audioDocStop() {
      stop();
    },
    async audioDocSave(format, copy) {
      if (!tracks.length) throw "The project is empty";
      dirty = false;
      if (!path) return `C:\\Users\\you\\Music\\record\\untitled-edited.${format}`;
      const stem = path.replace(/\.[^.\\/]+$/, "");
      const same = path.toLowerCase().endsWith(`.${format}`);
      return copy || !same ? `${stem}-edited.${format}` : path;
    },
    async audioDocPreview(edit, seconds) {
      const length = Math.round(seconds * rate);
      if (edit.kind === "generate") {
        const out = generate(edit.generator, edit.params, edit.frames ? Math.min(edit.frames, length) : undefined);
        const l = out[0]!.slice(0, length);
        return play(l, (out[1] ?? out[0]!).slice(0, length));
      }
      if (edit.kind !== "effect") throw "Only effects have a preview";
      if (edit.spectral) throw desktopOnly("Spectral preview");
      need(edit);
      const end = Math.min(edit.end, edit.start + length);
      const override = new Map<number, Float32Array[]>();
      for (const t of targets(edit.tracks)) override.set(t.id, effect(edit.effect, edit.params, t.channels.map((c) => c.slice(edit.start, end))));
      const [l, r] = mixdown(edit.start, end, tracks, override);
      // An effect that makes the part longer (echo tails, repeat) is cut to the preview.
      return play(l, r);
    },
    async audioDocAnalyze(analyzer, params, span): Promise<AudioAnalysis> {
      need(span);
      const [l, r] = mixdown(span.start, span.end, targets(span.tracks).map((t) => ({ ...t, mute: false, solo: false })));
      const mono = l.map((v, i) => (v + r[i]!) / 2);
      const dbfs = (v: number) => (v > 0 ? `${(20 * Math.log10(v)).toFixed(1)} dBFS` : "-inf dBFS");
      switch (analyzer) {
        case "spectrum": {
          const size = Number(params.size ?? 4096);
          const win = windowOf(size, String(params.window ?? "hann"));
          const power = new Float32Array(size / 2);
          const re = new Float32Array(size);
          const im = new Float32Array(size);
          let count = 0;
          const hop = size / 2;
          const limit = Math.min(mono.length, rate * 60);
          for (let at = 0; at + size <= Math.max(size, limit); at += hop) {
            for (let i = 0; i < size; i++) {
              re[i] = (mono[at + i] ?? 0) * win[i]!;
              im[i] = 0;
            }
            fft(re, im);
            for (let k = 0; k < size / 2; k++) power[k]! += re[k]! * re[k]! + im[k]! * im[k]!;
            count++;
          }
          const gain = win.reduce((s, v) => s + v, 0);
          const plot: { x: number; y: number }[] = [];
          let peakHz = 0;
          let peakDb = -Infinity;
          for (let k = 1; k < size / 2; k++) {
            const db = 10 * Math.log10(power[k]! / Math.max(1, count) / ((gain * gain) / 4) + 1e-12);
            const hz = (k * rate) / size;
            plot.push({ x: hz, y: Math.max(-120, db) });
            if (db > peakDb) {
              peakDb = db;
              peakHz = hz;
            }
          }
          return { title: "Spectrum", lines: [{ label: "Peak", value: `${peakHz.toFixed(1)} Hz at ${peakDb.toFixed(1)} dB` }, { label: "Size", value: `${size} points, ${count} windows` }], plot };
        }
        case "findClipping": {
          const run = Math.max(1, Math.round(num(params, "run", 3)));
          const marks: number[] = [];
          let streak = 0;
          for (let i = 0; i < l.length; i++) {
            const clipped = Math.abs(l[i]!) >= 0.999 || Math.abs(r[i]!) >= 0.999;
            streak = clipped ? streak + 1 : 0;
            if (streak === run && (!marks.length || span.start + i - marks[marks.length - 1]! > rate * 0.05)) marks.push(span.start + i - run + 1);
          }
          return { title: "Find Clipping", lines: [{ label: "Clipped places", value: String(marks.length) }], marks };
        }
        case "loudnessMeter": {
          let peak = 0;
          let sum = 0;
          for (let i = 0; i < l.length; i++) {
            peak = Math.max(peak, Math.abs(l[i]!), Math.abs(r[i]!));
            sum += l[i]! * l[i]! + r[i]! * r[i]!;
          }
          const rms = Math.sqrt(sum / Math.max(1, l.length * 2));
          const lufs = rms > 0 ? -0.691 + 10 * Math.log10(rms * rms * 2) : -Infinity;
          return {
            title: "Loudness",
            lines: [
              { label: "Peak", value: dbfs(peak) },
              { label: "RMS", value: dbfs(rms) },
              { label: "Loudness (approx.)", value: Number.isFinite(lufs) ? `${lufs.toFixed(1)} LUFS` : "-inf" },
              { label: "Length", value: `${(l.length / rate).toFixed(2)} s` },
            ],
          };
        }
        case "beatFinder": {
          const hop = Math.round(rate * 0.01);
          const energy: number[] = [];
          for (let at = 0; at + hop <= mono.length; at += hop) {
            let e = 0;
            for (let i = 0; i < hop; i++) e += mono[at + i]! * mono[at + i]!;
            energy.push(e);
          }
          const top = Math.max(1e-9, ...energy);
          const threshold = (num(params, "threshold", 65) / 100) * top;
          const marks: number[] = [];
          let last = -Infinity;
          energy.forEach((e, i) => {
            const rising = e > (energy[i - 1] ?? 0) * 1.5;
            if (e >= threshold && rising && i - last > 15) {
              marks.push(span.start + i * hop);
              last = i;
            }
          });
          return { title: "Beat Finder", lines: [{ label: "Beats", value: String(marks.length) }], marks };
        }
        default:
          throw desktopOnly(`The ${analyzer} analysis`);
      }
    },
  };
}

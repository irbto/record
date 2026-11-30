// The look of sound, shared across the program: the scrolling stereo wave of
// a live source (left cyan, right green, peaks faint with the RMS solid
// inside them, clipped columns red), and the level meters with their held
// peaks and clip lights. The audio screen's tracks and its Levels panel set
// this look; the Source viewer of the video editor draws with it, so a
// source sounds and looks the same wherever it shows.
//
// The wave follows `drawWave` and `drawSketch` of audio-workspace.ts; the
// meters are `Level` and `meters` of draw.ts, re-exported here so the parts
// of the program take them from one place.

import { token } from "./draw";

export { Level, meters, miniMeters } from "./draw";

/** A sample at or above this counts as clipped. */
export const CLIP = 0.999;

/**
 * The last seconds of a stereo source: for each block its time, and for each
 * channel the lowest and highest sample and the RMS.
 */
export class StereoHistory {
  t: number[] = [];
  lo: [number[], number[]] = [[], []];
  hi: [number[], number[]] = [[], []];
  rms: [number[], number[]] = [[], []];

  constructor(public seconds = 8) {}

  push(time: number, left: { lo: number; hi: number; rms: number }, right: { lo: number; hi: number; rms: number }): void {
    this.t.push(time);
    for (const [side, one] of [[0, left], [1, right]] as const) {
      this.lo[side].push(one.lo);
      this.hi[side].push(one.hi);
      this.rms[side].push(one.rms);
    }
    // Keeps a little more than the seconds shown.
    const keepFrom = time - this.seconds * 1.25;
    let cut = 0;
    while (cut < this.t.length && this.t[cut]! < keepFrom) cut++;
    if (cut > 64) {
      this.t.splice(0, cut);
      for (const side of [0, 1] as const) {
        this.lo[side].splice(0, cut);
        this.hi[side].splice(0, cut);
        this.rms[side].splice(0, cut);
      }
    }
  }

  clear(): void {
    this.t = [];
    this.lo = [[], []];
    this.hi = [[], []];
    this.rms = [[], []];
  }

  get size(): number {
    return this.t.length;
  }
}

function fit(canvas: HTMLCanvasElement): [CanvasRenderingContext2D, number, number] {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, canvas.clientWidth);
  const height = Math.max(1, canvas.clientHeight);
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const g = canvas.getContext("2d")!;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  return [g, width, height];
}

export interface WaveLook {
  /** The time at the right edge, in the clock of the history. */
  now: number;
  /** Faint while muted, as a silent track is. */
  muted?: boolean;
  /** A red tint behind the wave while it records. */
  recording?: boolean;
  rms?: boolean;
  clipping?: boolean;
}

/**
 * Draws the last seconds of a stereo source in two lanes, newest at the
 * right: the peaks in the lane's tone, faint; the RMS inside them, solid; a
 * clipped column red. A middle line per lane, L and R in the corner, and a
 * faint line each second.
 */
export function drawStereoWave(canvas: HTMLCanvasElement, history: StereoHistory, look: WaveLook): void {
  const [g, w, h] = fit(canvas);
  const muted = token("--muted");
  const tones = look.muted ? [muted, muted] : [token("--cyan"), token("--green")];
  const red = token("--red");
  const span = history.seconds;
  const xOf = (time: number) => w - ((look.now - time) / span) * w;
  g.fillStyle = "#0c0f14";
  g.fillRect(0, 0, w, h);
  if (look.recording) {
    g.fillStyle = "rgb(247 75 103 / 0.07)";
    g.fillRect(0, 0, w, h);
  }
  // A faint line each second, as the scopes have.
  g.fillStyle = muted;
  g.globalAlpha = 0.08;
  for (let second = 1; second < span; second++) g.fillRect(Math.round(w - (second / span) * w), 0, 1, h);
  g.globalAlpha = 1;
  const half = h / 2;
  for (const side of [0, 1] as const) {
    const top = side * half;
    const mid = top + half / 2;
    const amp = half / 2 - 3;
    g.fillStyle = token("--dim");
    g.fillRect(0, Math.round(mid), w, 1);
    const tone = tones[side]!;
    const count = history.size;
    // Peaks, faint; RMS inside, solid; clipped, red.
    for (const pass of ["peak", "rms", "clip"] as const) {
      if (pass === "rms" && look.rms === false) continue;
      if (pass === "clip" && look.clipping === false) continue;
      g.fillStyle = pass === "clip" ? red : tone;
      g.globalAlpha = pass === "peak" ? (look.rms === false ? 0.9 : 0.45) : 1;
      for (let index = 0; index < count; index++) {
        const x0 = xOf(history.t[index]!);
        const x1 = index + 1 < count ? xOf(history.t[index + 1]!) : w;
        if (x1 < 0) continue;
        const lo = Math.max(-1, history.lo[side][index]!);
        const hi = Math.min(1, history.hi[side][index]!);
        const width = Math.max(1, x1 - x0);
        if (pass === "peak") {
          if (lo === 0 && hi === 0) continue;
          g.fillRect(x0, mid - hi * amp, width, Math.max(1, (hi - lo) * amp));
        } else if (pass === "rms") {
          const r = Math.min(Math.max(-lo, hi), history.rms[side][index]!) * amp;
          if (r > 0) g.fillRect(x0, mid - r, width, Math.max(1, 2 * r));
        } else if (hi >= CLIP || lo <= -CLIP) g.fillRect(x0, mid - hi * amp, width, Math.max(1, (hi - lo) * amp));
      }
    }
    g.globalAlpha = 1;
    g.fillStyle = muted;
    g.font = `10px ${token("--mono")}`;
    g.textBaseline = "top";
    g.fillText(side === 0 ? "L" : "R", 6, top + 4);
  }
  // The seconds along the foot, faint.
  g.fillStyle = muted;
  g.globalAlpha = 0.6;
  g.textBaseline = "bottom";
  for (let second = 2; second < span; second += 2) g.fillText(`-${second}s`, w - (second / span) * w + 3, h - 2);
  g.globalAlpha = 1;
}

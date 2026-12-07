// The audio workspace: the geometry of the view, the selection, zoom, and the ruler, overview and heads.

import type { AudioSpan, AudioTrackInfo } from "../types";
import { clamp, COLLAPSED_H, HEAD_W, MIN_SPP, rulerText, TICKS } from "./core";
import { collapsed, colors, heights, options, OVERVIEW_MIN, rec, selTracks, ws } from "./state";
import { buildRows } from "./rows";
import { dirtyAll } from "./lanes";

// ---------------------------------------------------------------- geometry

export const rate = () => ws.doc?.sampleRate ?? 48000;
const recEnd = () => (rec.phase === "live" ? rec.at + rec.frames : 0);
export const totalFrames = () => Math.max(1, ws.doc?.frames ?? 0, recEnd(), rate() * 10);
export const maxSpp = () => Math.max(MIN_SPP, (totalFrames() / Math.max(1, ws.laneWidth)) * 1.04);
export const frameToX = (frame: number) => (frame - ws.viewStart) / ws.spp;
export const laneLeft = () => ws.rulerCanvas.getBoundingClientRect().left;
export const frameAtClient = (clientX: number) => clamp(Math.round(ws.viewStart + (clientX - laneLeft()) * ws.spp), 0, totalFrames());
export const audioTracks = () => ws.doc?.tracks.filter((t) => t.type !== "label") ?? [];
export const isLabel = (track: AudioTrackInfo | null | undefined) => track?.type === "label";
export const trackById = (id: number | null) => (id === null ? undefined : ws.doc?.tracks.find((t) => t.id === id));

export function clampView(): void {
  ws.spp = clamp(ws.spp, MIN_SPP, maxSpp());
  ws.viewStart = clamp(ws.viewStart, 0, Math.max(0, totalFrames() - ws.spp * ws.laneWidth));
}

export function measure(): void {
  const gutter = ws.tracksNode.offsetWidth - ws.tracksNode.clientWidth;
  ws.root.style.setProperty("--aw-gutter", `${gutter}px`);
  ws.laneWidth = Math.max(1, Math.round(ws.rulerCanvas.getBoundingClientRect().width));
}

export function fitCanvas(canvas: HTMLCanvasElement): [CanvasRenderingContext2D, number, number] {
  const rect = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(rect.width * ratio));
  const h = Math.max(1, Math.round(rect.height * ratio));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const c = canvas.getContext("2d")!;
  c.setTransform(ratio, 0, 0, ratio, 0, 0);
  return [c, rect.width, rect.height];
}

/** The minor step of the ruler, in seconds, for this zoom. */
function rulerStep(): number {
  return TICKS.find((s) => s / (ws.spp / rate()) >= 90) ?? 3600;
}

export function snapFrame(frame: number): number {
  if (!ws.snap) return frame;
  const minor = (rulerStep() / 5) * rate();
  return Math.round(frame / minor) * minor;
}

// ---------------------------------------------------------------- selection

export const hasRange = () => ws.selEnd > ws.selStart;
/** The audio tracks an edit acts on: the selected ones, or all. */
export function targetTracks(): number[] {
  const ids = audioTracks().map((t) => t.id);
  const chosen = ids.filter((id) => selTracks.has(id));
  return chosen.length ? chosen : ids;
}
export const span = (): AudioSpan => ({ tracks: targetTracks(), start: Math.round(ws.selStart), end: Math.round(ws.selEnd) });

export function setSelection(start: number, end: number, tracks?: Iterable<number>): void {
  ws.selStart = clamp(Math.round(Math.min(start, end)), 0, totalFrames());
  ws.selEnd = clamp(Math.round(Math.max(start, end)), 0, totalFrames());
  if (tracks) {
    selTracks.clear();
    for (const id of tracks) selTracks.add(id);
    const first = [...selTracks][0];
    if (first !== undefined) ws.focusTrack = first;
  }
  if (!hasRange()) ws.spectral = null;
  dirtyAll();
}

export function moveCursor(frame: number, extend = false): void {
  if (extend) setSelection(frame < ws.selStart ? ws.selEnd : ws.selStart, frame);
  else setSelection(frame, frame);
  ensureVisible(frame);
}

export function ensureVisible(frame: number): void {
  const x = frameToX(frame);
  if (x < 0 || x > ws.laneWidth) {
    ws.viewStart = frame - (ws.spp * ws.laneWidth) / 2;
    clampView();
    dirtyAll();
  }
}

export function requireRange(): boolean {
  if (hasRange()) return true;
  toast("Select a range first", "bad");
  return false;
}

export function requireTracks(): boolean {
  if (audioTracks().length) return true;
  toast("The project has no audio track yet. Record or generate one.", "bad");
  return false;
}

// ---------------------------------------------------------------- edits

export function toast(text: string, tone: "" | "good" | "bad" = ""): void {
  ws.host.say(text, tone);
  ws.toastNode.textContent = text;
  ws.toastNode.className = `aw-toast show ${tone}`;
  window.clearTimeout(Number(ws.toastNode.dataset.timer ?? 0));
  ws.toastNode.dataset.timer = String(window.setTimeout(() => ws.toastNode.classList.remove("show"), 3600));
}

// ---- ruler, overview, heads

export function drawRuler(): void {
  const [c, w, h] = fitCanvas(ws.rulerCanvas);
  c.fillStyle = colors.bar;
  c.fillRect(0, 0, w, h);
  const r = rate();
  if (hasRange()) {
    const a = clamp(frameToX(ws.selStart), 0, w);
    const b = clamp(frameToX(ws.selEnd), 0, w);
    c.fillStyle = "rgb(65 214 224 / 0.22)";
    c.fillRect(a, 0, Math.max(1, b - a), h);
  }
  const step = rulerStep();
  const minor = step / 5;
  const first = Math.floor(ws.viewStart / r / minor) * minor;
  const last = (ws.viewStart + ws.spp * w) / r;
  c.font = `10.5px ${colors.mono}`;
  c.textBaseline = "top";
  for (let n = Math.round(first / minor), t = n * minor; t <= last + minor; n++, t = n * minor) {
    const x = Math.round(frameToX(t * r)) + 0.5;
    if (x < 0 || x > w) continue;
    const major = n % 5 === 0;
    c.fillStyle = major ? colors.muted : colors.dim;
    c.fillRect(x - 0.5, major ? h - 10 : h - 5, 1, major ? 10 : 5);
    if (major) {
      c.fillStyle = colors.muted;
      c.fillText(rulerText(t, step), x + 3, 4);
    }
  }
  c.fillStyle = colors.line;
  c.fillRect(0, h - 1, w, 1);
  if (!ws.playing && !hasRange()) {
    const x = frameToX(ws.selStart);
    if (x >= -4 && x <= w + 4) {
      c.fillStyle = colors.text;
      c.beginPath();
      c.moveTo(x - 5, h - 8);
      c.lineTo(x + 5, h - 8);
      c.lineTo(x, h - 1);
      c.closePath();
      c.fill();
    }
  }
}

export function drawOverview(): void {
  if (!options.overview) return;
  const [c, w, h] = fitCanvas(ws.overviewCanvas);
  c.fillStyle = colors.ground;
  c.fillRect(0, 0, w, h);
  const frames = totalFrames();
  const mid = h / 2;
  if (ws.overview && ws.overview.version === ws.version) {
    const { width, data } = ws.overview;
    const scale = (w / width) * ((ws.doc?.frames ?? 0) > 0 ? 1 : 0);
    c.fillStyle = colors.purple;
    c.globalAlpha = 0.8;
    for (let i = 0; i < width; i++) {
      const y0 = mid - clamp(data[i * 2 + 1]!, -1, 1) * (mid - 2);
      const y1 = mid - clamp(data[i * 2]!, -1, 1) * (mid - 2);
      c.fillRect(i * scale, y0, Math.max(1, scale), Math.max(1, y1 - y0));
    }
    c.globalAlpha = 1;
  }
  // A recording: its part of the project, growing, and its head.
  if (rec.phase === "live" && rec.pos.length) {
    const a = (rec.at / frames) * w;
    const b = ((rec.at + rec.frames) / frames) * w;
    c.fillStyle = "rgb(247 75 103 / 0.22)";
    c.fillRect(a, 0, Math.max(2, b - a), h);
    c.fillStyle = colors.red;
    for (let i = 0; i < rec.pos.length; i += Math.max(1, Math.floor(rec.pos.length / w))) {
      const x = ((rec.at + rec.pos[i]!) / frames) * w;
      const hi = Math.max(rec.hi[0]![i]!, rec.hi[1]![i]!);
      const lo = Math.min(rec.lo[0]![i]!, rec.lo[1]![i]!);
      c.fillRect(x, mid - hi * (mid - 2), 1, Math.max(1, (hi - lo) * (mid - 2)));
    }
    c.fillRect(Math.round(b), 0, 2, h);
  }
  if (hasRange()) {
    c.fillStyle = "rgb(65 214 224 / 0.25)";
    c.fillRect((ws.selStart / frames) * w, 0, Math.max(1, ((ws.selEnd - ws.selStart) / frames) * w), h);
  }
  // The visible window is a box over the canvas, with grips to size it.
  const a = (ws.viewStart / frames) * w;
  const b = ((ws.viewStart + ws.spp * ws.laneWidth) / frames) * w;
  // Inside the strip, and never narrower than its grips.
  const width = Math.max(OVERVIEW_MIN, Math.min(w, b) - Math.max(0, a));
  const left = clamp(a, 0, Math.max(0, w - width));
  ws.overviewWindow.style.left = `${left}px`;
  ws.overviewWindow.style.width = `${width}px`;
  if (ws.playing) {
    c.fillStyle = colors.amber;
    c.fillRect(Math.round((ws.playFrame / frames) * w), 0, 1, h);
  }
}

export function placeHeads(): void {
  const put = (node: HTMLElement, frame: number | null) => {
    if (frame === null) {
      node.hidden = true;
      return;
    }
    const x = frameToX(frame);
    node.hidden = x < 0 || x > ws.laneWidth;
    node.style.transform = `translateX(${HEAD_W + x}px)`;
  };
  put(ws.playhead, ws.playing ? ws.playFrame : null);
  put(ws.recHead, rec.phase === "live" ? rec.at + rec.frames : null);
}

// ---------------------------------------------------------------- zoom

export function zoomAt(factor: number, frame: number): void {
  const x = frameToX(frame);
  ws.spp = clamp(ws.spp * factor, MIN_SPP, maxSpp());
  ws.viewStart = frame - x * ws.spp;
  clampView();
  dirtyAll();
}

export function zoomBy(factor: number): void {
  const centre = ws.playing ? ws.playFrame : hasRange() ? (ws.selStart + ws.selEnd) / 2 : ws.selStart;
  const inView = frameToX(centre) >= 0 && frameToX(centre) <= ws.laneWidth;
  zoomAt(factor, inView ? centre : ws.viewStart + (ws.spp * ws.laneWidth) / 2);
}

export function zoomFit(): void {
  measure();
  ws.spp = maxSpp();
  ws.viewStart = 0;
  clampView();
  dirtyAll();
}

export function zoomNormal(): void {
  const centre = hasRange() ? ws.selStart : ws.selStart;
  ws.spp = rate() / 100;
  ws.viewStart = centre - (ws.spp * ws.laneWidth) / 3;
  clampView();
  dirtyAll();
}

export function zoomToSelection(): void {
  if (!hasRange()) return;
  const length = ws.selEnd - ws.selStart;
  ws.spp = clamp((length * 1.1) / ws.laneWidth, MIN_SPP, maxSpp());
  ws.viewStart = ws.selStart - length * 0.05;
  clampView();
  dirtyAll();
}

let toggled = false;
export function zoomToggle(): void {
  toggled = !toggled;
  if (toggled) {
    ws.spp = clamp(rate() / 1000, MIN_SPP, maxSpp());
    ws.viewStart = ws.selStart - (ws.spp * ws.laneWidth) / 2;
    clampView();
    dirtyAll();
  } else zoomFit();
}

export function scrollBy(px: number): void {
  ws.viewStart += px * ws.spp;
  clampView();
  dirtyAll();
}

export function fitTrackHeights(): void {
  const list = ws.rows.filter((r) => r.track);
  if (!list.length) return;
  const avail = ws.tracksNode.clientHeight - 2;
  const each = clamp(Math.floor(avail / list.length / 8) * 8, COLLAPSED_H, 600);
  for (const r of list) {
    collapsed.delete(r.id);
    heights.set(r.id, each);
  }
  ws.rowsKey = "";
  buildRows();
  dirtyAll();
}

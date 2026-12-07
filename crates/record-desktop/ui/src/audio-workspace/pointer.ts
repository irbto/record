// The audio workspace: the pointer over the lanes and the ruler.

import { clamp, MIN_SPP, type Row, ZOOM_STEP } from "./core";
import { OVERVIEW_MIN, views, ws } from "./state";
import { audioTracks, clampView, frameAtClient, isLabel, laneLeft, maxSpp, rate, scrollBy, setSelection, snapFrame, toast, totalFrames, zoomAt } from "./view";
import { run } from "./document";
import { dirtyAll, requestDraw } from "./lanes";
import { beginEnvelope, endEnvelope, envHit, moveEnvelope } from "./envelope";
import { yToFreq } from "./spectrogram";
import { addLabelAt, editLabel, labelAt } from "./labels";

// ---------------------------------------------------------------- pointer

let drag: { kind: "lanes" | "ruler"; anchor: number; anchorRow: number; pointer: number; spec: { top: number; h: number; y0: number } | null } | null = null;
let press: { x: number; y: number; row: Row; moved: boolean } | null = null;

const rowAt = (clientY: number) => {
  let found = ws.rows[0];
  for (const row of ws.rows) if (clientY >= row.root.getBoundingClientRect().top) found = row;
  return found;
};

export function laneGeometry(row: Row): { waveTop: number; waveH: number; specTop: number; specH: number } {
  const h = row.canvas.getBoundingClientRect().height;
  const view = row.track ? (views.get(row.track.id) ?? "wave") : "wave";
  const waveH = view === "multi" ? Math.round(h / 2) : view === "spec" ? 0 : h;
  return { waveTop: 0, waveH, specTop: waveH, specH: h - waveH };
}

function beginPencil(event: PointerEvent, row: Row): void {
  const track = row.track!;
  if (ws.spp >= 1) {
    toast("Zoom in until you see the samples to draw them (Ctrl+wheel or =)", "bad");
    return;
  }
  const rect = row.canvas.getBoundingClientRect();
  const { waveH } = laneGeometry(row);
  const h = waveH || rect.height;
  const channel = clamp(Math.floor(((event.clientY - rect.top) / h) * track.channels), 0, track.channels - 1);
  ws.drawStroke = { track: track.id, channel, samples: new Map(), last: null };
  ws.tracksNode.setPointerCapture(event.pointerId);
  movePencil(event, row);
}

function movePencil(event: PointerEvent, row: Row): void {
  if (!ws.drawStroke || !row.track) return;
  const rect = row.canvas.getBoundingClientRect();
  const { waveH } = laneGeometry(row);
  const h = waveH || rect.height;
  const half = h / row.track.channels;
  const mid = rect.top + ws.drawStroke.channel * half + half / 2;
  const value = clamp((mid - event.clientY) / (half / 2 - 2), -1, 1);
  const frame = Math.round(ws.viewStart + (event.clientX - rect.left) * ws.spp);
  const last = ws.drawStroke.last;
  if (last !== null && last !== frame) {
    const from = ws.drawStroke.samples.get(last) ?? value;
    const steps = Math.abs(frame - last);
    for (let k = 1; k < steps; k++) ws.drawStroke.samples.set(last + Math.sign(frame - last) * k, from + ((value - from) * k) / steps);
  }
  ws.drawStroke.samples.set(frame, value);
  ws.drawStroke.last = frame;
  row.dirty = true;
  requestDraw();
}

function endPencil(): void {
  if (!ws.drawStroke) return;
  const stroke = ws.drawStroke;
  ws.drawStroke = null;
  const frames = [...stroke.samples.keys()].sort((a, b) => a - b);
  if (!frames.length) return;
  const start = Math.max(0, frames[0]!);
  const samples = frames.filter((f) => f >= 0).map((f) => stroke.samples.get(f)!);
  void run({ kind: "drawSamples", track: stroke.track, channel: stroke.channel, start, samples });
}

function beginSelect(event: PointerEvent, kind: "lanes" | "ruler", target: HTMLElement): void {
  if (!ws.doc || event.button !== 0) return;
  event.preventDefault();
  const frame = snapFrame(frameAtClient(event.clientX));
  const row = kind === "lanes" ? rowAt(event.clientY) : undefined;
  const rowIndex = row ? ws.rows.indexOf(row) : 0;
  let anchor = frame;
  if (event.shiftKey) anchor = Math.abs(frame - ws.selStart) < Math.abs(frame - ws.selEnd) ? ws.selEnd : ws.selStart;
  // In a spectrogram, the drag also picks a frequency band.
  let spec: { top: number; h: number; y0: number } | null = null;
  if (row?.track && !isLabel(row.track) && (views.get(row.track.id) ?? "wave") !== "wave") {
    const g = laneGeometry(row);
    const rect = row.canvas.getBoundingClientRect();
    const y = event.clientY - rect.top;
    if (y >= g.specTop) spec = { top: rect.top + g.specTop, h: g.specH, y0: event.clientY };
  }
  ws.spectral = null;
  drag = { kind, anchor, anchorRow: rowIndex, pointer: event.pointerId, spec };
  target.setPointerCapture(event.pointerId);
  if (row?.track) ws.focusTrack = row.id;
  updateSelect(event);
}

function updateSelect(event: PointerEvent): void {
  if (!drag || !ws.doc) return;
  const left = laneLeft();
  if (event.clientX > left + ws.laneWidth) scrollBy(Math.min(40, event.clientX - left - ws.laneWidth));
  else if (event.clientX < left) scrollBy(-Math.min(40, left - event.clientX));
  const frame = snapFrame(frameAtClient(event.clientX));
  let tracks: number[] | undefined;
  if (drag.kind === "lanes") {
    const now = ws.rows.indexOf(rowAt(event.clientY)!);
    const [a, b] = [Math.min(drag.anchorRow, now), Math.max(drag.anchorRow, now)];
    tracks = ws.rows.slice(a, b + 1).filter((r) => r.track).map((r) => r.id);
  }
  setSelection(drag.anchor, frame, tracks);
  if (drag.spec) {
    const f0 = yToFreq(drag.spec.y0 - drag.spec.top, 0, drag.spec.h);
    const f1 = yToFreq(event.clientY - drag.spec.top, 0, drag.spec.h);
    ws.spectral = Math.abs(event.clientY - drag.spec.y0) > 3 ? { low: Math.round(Math.min(f0, f1)), high: Math.round(Math.max(f0, f1)) } : null;
  }
}

function endSelect(event: PointerEvent): void {
  if (!drag || event.pointerId !== drag.pointer) return;
  updateSelect(event);
  drag = null;
  if (ws.spectral) toast(`Spectral selection ${ws.spectral.low}–${ws.spectral.high} Hz · the Spectral tools act on it`);
}

export function setupPointer(): void {
  ws.tracksNode.addEventListener("pointerdown", (event) => {
    const lane = (event.target as HTMLElement).closest(".aw-lane");
    if (!lane || event.button !== 0) return;
    if ((event.target as HTMLElement).closest(".aw-label-input")) return;
    const row = ws.rows.find((r) => r.lane === lane);
    if (!row?.track) return beginSelect(event, "lanes", ws.tracksNode);
    if (isLabel(row.track)) {
      press = { x: event.clientX, y: event.clientY, row, moved: false };
      return beginSelect(event, "lanes", ws.tracksNode);
    }
    if (ws.tool === "envelope") {
      const hit = envHit(row, event.clientX, event.clientY);
      event.preventDefault();
      return beginEnvelope(event, row, hit.index);
    }
    if (ws.tool === "multi") {
      const hit = envHit(row, event.clientX, event.clientY);
      if (hit.index >= 0 || hit.near) {
        event.preventDefault();
        return beginEnvelope(event, row, hit.index);
      }
    }
    if (ws.tool === "draw") {
      event.preventDefault();
      return beginPencil(event, row);
    }
    beginSelect(event, "lanes", ws.tracksNode);
  });
  ws.tracksNode.addEventListener("pointermove", (event) => {
    if (ws.envDrag) return moveEnvelope(event);
    if (ws.drawStroke) {
      const row = ws.rows.find((r) => r.id === ws.drawStroke!.track);
      if (row) movePencil(event, row);
      return;
    }
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) press.moved = true;
    if (drag?.kind === "lanes") updateSelect(event);
    else if (ws.tool === "multi" || ws.tool === "envelope") {
      const lane = (event.target as HTMLElement).closest(".aw-lane");
      const row = ws.rows.find((r) => r.lane === lane);
      const near = row?.track && !isLabel(row.track) && (ws.tool === "envelope" || envHit(row, event.clientX, event.clientY).near);
      ws.tracksNode.classList.toggle("env-hover", Boolean(near));
    }
  });
  const end = (event: PointerEvent) => {
    if (ws.envDrag) return endEnvelope();
    if (ws.drawStroke) return endPencil();
    endSelect(event);
    if (press && !press.moved && press.row.track && isLabel(press.row.track)) {
      const row = press.row;
      const track = row.track!;
      const hit = labelAt(track, event.clientX);
      press = null;
      if (hit >= 0) return;
      // A click on an empty part adds a label there, or over the selection it was in.
      const frame = frameAtClient(event.clientX);
      void addLabelAt(frame, frame);
      return;
    }
    press = null;
  };
  ws.tracksNode.addEventListener("pointerup", end);
  ws.tracksNode.addEventListener("pointercancel", end);
  ws.tracksNode.addEventListener("dblclick", (event) => {
    const lane = (event.target as HTMLElement).closest<HTMLElement>(".aw-lane");
    const row = ws.rows.find((r) => r.lane === lane);
    if (!row?.track) return;
    if (isLabel(row.track)) {
      const hit = labelAt(row.track, event.clientX);
      if (hit >= 0) editLabel(row, hit, false);
      return;
    }
    if (ws.tool === "select" || ws.tool === "multi") setSelection(0, row.track.frames, [row.track.id]);
  });

  ws.rulerCanvas.addEventListener("pointerdown", (event) => {
    if (ws.scrub) {
      ws.rulerCanvas.setPointerCapture(event.pointerId);
      scrubAt(event.clientX);
      return;
    }
    beginSelect(event, "ruler", ws.rulerCanvas);
  });
  ws.rulerCanvas.addEventListener("pointermove", (event) => {
    if (ws.scrub && event.buttons & 1) return scrubAt(event.clientX);
    if (drag?.kind === "ruler") updateSelect(event);
  });
  ws.rulerCanvas.addEventListener("pointerup", endSelect);
  ws.rulerCanvas.addEventListener("pointercancel", endSelect);

  // The overview: the box of the visible window pans by its body and zooms by its edges;
  // a press outside it centres the view there and pans on from there.
  let overviewDrag: { pointer: number; mode: "pan" | "left" | "right"; offset: number } | null = null;
  const area = ws.overviewCanvas.parentElement!;
  const frameAt = (clientX: number) => {
    const rect = area.getBoundingClientRect();
    return ((clientX - rect.left) / Math.max(1, rect.width)) * totalFrames();
  };
  const minFrames = () => Math.max(MIN_SPP * ws.laneWidth, (OVERVIEW_MIN / Math.max(1, area.getBoundingClientRect().width)) * totalFrames());
  const overviewMove = (event: PointerEvent) => {
    if (!overviewDrag) return;
    const frame = clamp(frameAt(event.clientX), 0, totalFrames());
    const end = ws.viewStart + ws.spp * ws.laneWidth;
    if (overviewDrag.mode === "pan") ws.viewStart = frame - overviewDrag.offset;
    else if (overviewDrag.mode === "left") {
      const start = Math.min(frame, end - minFrames());
      ws.spp = clamp((end - start) / ws.laneWidth, MIN_SPP, maxSpp());
      ws.viewStart = end - ws.spp * ws.laneWidth;
    } else {
      const right = Math.max(frame, ws.viewStart + minFrames());
      ws.spp = clamp((right - ws.viewStart) / ws.laneWidth, MIN_SPP, maxSpp());
    }
    clampView();
    dirtyAll();
  };
  area.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const target = event.target as HTMLElement;
    const grip = target.closest<HTMLElement>(".aw-over-grip");
    let mode: "pan" | "left" | "right" = grip ? (grip.dataset.side === "left" ? "left" : "right") : "pan";
    if (!grip && !target.closest(".aw-over-win")) {
      // Outside the box: centre the view there, then the drag pans.
      ws.viewStart = frameAt(event.clientX) - (ws.spp * ws.laneWidth) / 2;
      clampView();
      dirtyAll();
      mode = "pan";
    }
    overviewDrag = { pointer: event.pointerId, mode, offset: frameAt(event.clientX) - ws.viewStart };
    area.setPointerCapture(event.pointerId);
    area.classList.add(mode === "pan" ? "panning" : "sizing");
  });
  area.addEventListener("pointermove", (event) => overviewDrag?.pointer === event.pointerId && overviewMove(event));
  const overviewEnd = () => {
    overviewDrag = null;
    area.classList.remove("panning", "sizing");
  };
  area.addEventListener("pointerup", overviewEnd);
  area.addEventListener("pointercancel", overviewEnd);

  ws.root.addEventListener(
    "wheel",
    (event) => {
      if (!ws.doc) return;
      const inLanes = (event.target as HTMLElement).closest(".aw-lane, .aw-ruler, .aw-over-area");
      if (!inLanes) return;
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        zoomAt(Math.pow(ZOOM_STEP, clamp(delta / 100, -3, 3)), frameAtClient(event.clientX));
      } else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY) || !(event.target as HTMLElement).closest(".aw-lane")) {
        event.preventDefault();
        scrollBy(event.deltaX || delta);
      }
      // A plain wheel over the lanes scrolls the tracks up and down.
    },
    { passive: false },
  );
}

let lastScrub = 0;
function scrubAt(clientX: number): void {
  const now = performance.now();
  if (now - lastScrub < 90 || !audioTracks().length) return;
  lastScrub = now;
  const frame = frameAtClient(clientX);
  setSelection(frame, frame);
  void ws.bridge.audioDocPlay(frame, frame + Math.round(rate() * 0.12)).catch(() => {});
}

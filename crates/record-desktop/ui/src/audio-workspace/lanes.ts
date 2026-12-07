// The audio workspace: waveform columns and the drawing of the lanes.

import { inPlaceTracks } from "./inplace";
import type { AudioTrackInfo } from "../types";
import { drawLanes, pendingFrom, processedOn, rendered } from "../audio-chain";
import { clamp, CLIP, type Peaks, type Row, SUB } from "./core";
import { base, colors, inflight, options, peaks, rec, selTracks, spectra, views, ws } from "./state";
import { audioTracks, drawOverview, drawRuler, fitCanvas, frameToX, hasRange, isLabel, placeHeads, rate, totalFrames } from "./view";
import { drawEnvelope } from "./envelope";
import { drawSpectrogram } from "./spectrogram";
import { drawLabelLane } from "./labels";
import { followFocus } from "./panels";
import { refreshControls, refreshPosition } from "./toolbar";

// ---------------------------------------------------------------- peaks

/** The columns of a track as it shows: after its effect chain, or raw. */
function peakSource(track: AudioTrackInfo): (id: number, start: number, end: number, bins: number) => Promise<Float32Array> {
  // A track shows its processed sound with a live chain, or while an effect is edited in place on it.
  return processedOn(track) || inPlaceTracks().has(track.id) ? (id, start, end, bins) => ws.bridge.audioDocProcessedPeaks(id, start, end, bins) : (id, start, end, bins) => ws.bridge.audioDocPeaks(id, start, end, bins);
}

/** The processed sound of a track changed: every view asks for its columns again. */
export function invalidateTrack(id: number): void {
  ws.version++;
  ws.overview = null;
  spectra.clear();
  markTrack(id);
  dirtyAll();
}

export function dirtyPending(): void {
  for (const t of ws.doc?.tracks ?? []) if (pendingFrom(t.id) !== null) markTrack(t.id);
}

function fetchPeaks(): void {
  if (!ws.doc) return;
  const width = Math.max(1, Math.round(ws.laneWidth));
  let want: { start: number; end: number; bins: number };
  if (ws.spp <= 1) {
    const start = Math.max(0, Math.floor(ws.viewStart));
    const end = Math.ceil(ws.viewStart + ws.spp * width) + 2;
    want = { start, end, bins: Math.max(1, end - start) };
  } else {
    const sub = clamp(Math.floor(ws.spp), 1, SUB);
    want = { start: ws.viewStart, end: ws.viewStart + ws.spp * width, bins: width * sub };
  }
  for (const track of audioTracks()) {
    const key = `v${track.id}`;
    const have = peaks.get(track.id);
    if (!inflight.has(key) && !(have && have.version === ws.version && have.start === want.start && have.end === want.end && have.bins === want.bins)) {
      inflight.add(key);
      const asked = ws.version;
      peakSource(track)(track.id, want.start, want.end, want.bins)
        .then((data) => {
          const channels = data.length / (want.bins * 2);
          if (Number.isInteger(channels) && channels > 0) peaks.set(track.id, { ...want, version: asked, channels, data });
          // Without render events from the engine, fresh processed columns mean the render is done.
          if (asked === ws.version && !ws.engineRenders) rendered(track.id);
        })
        .catch(() => {})
        .finally(() => {
          inflight.delete(key);
          markTrack(track.id);
        });
    }
    // The whole track at a fixed size: what shows at once while a new view loads.
    const whole = base.get(track.id);
    const bkey = `b${track.id}`;
    if (!inflight.has(bkey) && !(whole && whole.version === ws.version) && track.frames > 0) {
      inflight.add(bkey);
      const asked = ws.version;
      const bins = 4096;
      peakSource(track)(track.id, 0, track.frames, bins)
        .then((data) => {
          const channels = data.length / (bins * 2);
          if (Number.isInteger(channels) && channels > 0) base.set(track.id, { start: 0, end: track.frames, bins, version: asked, channels, data });
        })
        .catch(() => {})
        .finally(() => {
          inflight.delete(bkey);
          markTrack(track.id);
        });
    }
  }
  if (!ws.overview || ws.overview.version !== ws.version || ws.overview.width !== width) fetchOverview(width);
}

function fetchOverview(width: number): void {
  if (!ws.doc || ws.overviewBusy) return;
  ws.overviewBusy = true;
  const asked = ws.version;
  const frames = totalFrames();
  void Promise.all(audioTracks().map((t) => peakSource(t)(t.id, 0, frames, width).catch(() => new Float32Array(0))))
    .then((all) => {
      const data = new Float32Array(width * 2);
      for (const one of all) {
        const channels = one.length / (width * 2);
        for (let c = 0; c < channels; c++)
          for (let i = 0; i < width; i++) {
            const o = (c * width + i) * 2;
            data[i * 2] = Math.min(data[i * 2]!, one[o]!);
            data[i * 2 + 1] = Math.max(data[i * 2 + 1]!, one[o + 1]!);
          }
      }
      ws.overview = { version: asked, width, data };
    })
    .finally(() => {
      ws.overviewBusy = false;
      requestDraw();
    });
}

export function markTrack(id: number): void {
  const row = ws.rows.find((r) => r.id === id);
  if (row) row.dirty = true;
  requestDraw();
}

// ---------------------------------------------------------------- drawing

export function dirtyAll(): void {
  for (const row of ws.rows) row.dirty = true;
  ws.rulerDirty = true;
  requestDraw();
}

export function requestDraw(): void {
  if (ws.drawRequested) return;
  ws.drawRequested = true;
  requestAnimationFrame(() => {
    ws.drawRequested = false;
    if (!ws.root.isConnected || ws.root.offsetParent === null) return;
    refreshControls();
    refreshPosition();
    if (ws.rulerDirty) drawRuler();
    ws.rulerDirty = false;
    drawOverview();
    for (const row of ws.rows) {
      if (!row.dirty) continue;
      row.dirty = false;
      if (!row.track) drawLiveLane(row);
      else if (isLabel(row.track)) drawLabelLane(row);
      else drawLane(row);
    }
    if (ws.laneRows.length) drawLanes();
    followFocus();
    // A part still rendering shimmers: draw again until the engine is done.
    if (ws.doc?.tracks.some((t) => pendingFrom(t.id) !== null)) window.setTimeout(() => dirtyPending(), 70);
    placeHeads();
    fetchPeaks();
  });
}

/** The extent and energy of the columns of one channel between two frames, from the best data at hand. */
function columnsOf(track: AudioTrackInfo, ch: number, width: number): { lo: Float32Array; hi: Float32Array; rms: Float32Array; exact: boolean } | null {
  const lo = new Float32Array(width);
  const hi = new Float32Array(width);
  const rms = new Float32Array(width);
  const fresh = peaks.get(track.id);
  const sources = [fresh, base.get(track.id)].filter((p): p is Peaks => Boolean(p && p.version === ws.version && ch < p.channels));
  if (!sources.length) return null;
  const exact = Boolean(fresh && fresh.version === ws.version && fresh.start <= ws.viewStart && fresh.end >= ws.viewStart + ws.spp * width - 2);
  for (let x = 0; x < width; x++) {
    const f0 = ws.viewStart + x * ws.spp;
    const f1 = f0 + ws.spp;
    let source = sources[0]!;
    if (!(source.start <= f0 && source.end >= f1) && sources[1]) source = sources[1];
    const bf = (source.end - source.start) / source.bins;
    let b0 = Math.floor((f0 - source.start) / bf);
    let b1 = Math.max(b0 + 1, Math.ceil((f1 - source.start) / bf));
    b0 = clamp(b0, 0, source.bins);
    b1 = clamp(b1, 0, source.bins);
    let l = Infinity;
    let h = -Infinity;
    let energy = 0;
    const base0 = ch * source.bins * 2;
    for (let b = b0; b < b1; b++) {
      const a = source.data[base0 + b * 2]!;
      const z = source.data[base0 + b * 2 + 1]!;
      if (a < l) l = a;
      if (z > h) h = z;
      const mid = (a + z) / 2;
      const half = (z - a) / 2;
      energy += half * half * 0.5 + mid * mid;
    }
    if (l > h || f0 >= track.frames) {
      lo[x] = 0;
      hi[x] = 0;
      continue;
    }
    lo[x] = l;
    hi[x] = h;
    rms[x] = Math.min(Math.max(-l, h), Math.sqrt(energy / Math.max(1, b1 - b0)));
  }
  return { lo, hi, rms, exact };
}

function drawLane(row: Row): void {
  const [c, w, h] = fitCanvas(row.canvas);
  const track = row.track!;
  const selected = selTracks.size === 0 || selTracks.has(track.id);
  const view = views.get(track.id) ?? "wave";
  // Every other track sits on a slightly lighter ground.
  const alt = row.root.classList.contains("alt");
  c.fillStyle = alt ? "#11151c" : colors.ground;
  c.fillRect(0, 0, w, h);
  const endX = frameToX(track.frames);
  if (endX < w) {
    c.fillStyle = alt ? "#161b24" : colors.bar;
    c.fillRect(Math.max(0, endX), 0, w - Math.max(0, endX), h);
  }
  if (hasRange() && selected) {
    const a = clamp(frameToX(ws.selStart), 0, w);
    const b = clamp(frameToX(ws.selEnd), 0, w);
    c.fillStyle = "rgb(65 214 224 / 0.13)";
    c.fillRect(a, 0, Math.max(1, b - a), h);
  }
  const waveH = view === "multi" ? Math.round(h / 2) : view === "spec" ? 0 : h;
  if (waveH > 0) drawWave(c, row, track, w, 0, waveH);
  if (view !== "wave") drawSpectrogram(c, track, w, waveH, h - waveH, selected);
  if (track.envelope?.length || ws.tool === "envelope" || ws.tool === "multi") drawEnvelope(c, track, w, waveH || h);
  if (ws.drawStroke && ws.drawStroke.track === track.id) drawPencil(c, track, w, waveH || h);
  // Recording that appends to this track.
  if (rec.phase === "live" && rec.mode !== "new" && rec.track === track.id) drawSketch(c, w, waveH || h, track.channels);
  // The part the engine still renders after a change of the chain shimmers.
  const renderFrom = pendingFrom(track.id);
  if (renderFrom !== null) drawShimmer(c, frameToX(renderFrom * rate()), w, h);
  // The cursor of an empty selection.
  if (!hasRange() && selected) {
    const x = Math.round(frameToX(ws.selStart)) + 0.5;
    if (x >= 0 && x <= w) {
      c.fillStyle = colors.text;
      c.fillRect(x - 0.5, 0, 1, h);
    }
  }
}

function drawWave(c: CanvasRenderingContext2D, row: Row, track: AudioTrackInfo, w: number, top0: number, h: number): void {
  const channels = Math.max(1, track.channels);
  const half = h / channels;
  const silent = row.root.classList.contains("silent");
  const tones = channels === 2 ? [colors.cyan, colors.green] : [colors.cyan];
  const width = Math.max(1, Math.round(w));
  for (let ch = 0; ch < channels; ch++) {
    const top = top0 + ch * half;
    const mid = top + half / 2;
    const amp = half / 2 - 2;
    c.fillStyle = colors.dim;
    c.fillRect(0, Math.round(mid), w, 1);
    if (ch > 0) {
      c.fillStyle = colors.line;
      c.fillRect(0, Math.round(top), w, 1);
    }
    const tone = silent ? colors.muted : tones[ch]!;
    const fresh = peaks.get(track.id);
    if (ws.spp <= 1 && fresh && fresh.version === ws.version && fresh.bins === fresh.end - fresh.start && ch < fresh.channels) {
      // Close enough to see samples: a line through them, and dots when they are far apart.
      const base0 = ch * fresh.bins * 2;
      c.strokeStyle = tone;
      c.lineWidth = 1.3;
      c.beginPath();
      for (let i = 0; i < fresh.bins; i++) {
        const frame = fresh.start + i;
        if (frame >= track.frames) break;
        const x = frameToX(frame);
        const y = mid - clamp(fresh.data[base0 + i * 2]!, -1, 1) * amp;
        if (i === 0) c.moveTo(x, y);
        else c.lineTo(x, y);
      }
      c.stroke();
      if (ws.spp < 1 / 6) {
        c.fillStyle = tone;
        for (let i = 0; i < fresh.bins; i++) {
          const frame = fresh.start + i;
          if (frame >= track.frames) break;
          const v = fresh.data[base0 + i * 2]!;
          const x = frameToX(frame);
          c.fillRect(x - 1.5, mid - clamp(v, -1, 1) * amp - 1.5, 3, 3);
          if (options.clipping && Math.abs(v) >= CLIP) {
            c.fillStyle = colors.red;
            c.fillRect(x - 2, mid - clamp(v, -1, 1) * amp - 2, 4, 4);
            c.fillStyle = tone;
          }
        }
      }
      continue;
    }
    const cols = columnsOf(track, ch, width);
    if (!cols) continue;
    // Peaks: the tone, faint; RMS inside: the tone, full; clipped columns: red.
    c.fillStyle = tone;
    c.globalAlpha = options.rms ? 0.45 : 0.9;
    for (let x = 0; x < width; x++) {
      const l = cols.lo[x]!;
      const z = cols.hi[x]!;
      if (l === 0 && z === 0) continue;
      const y0 = mid - clamp(z, -1, 1) * amp;
      const y1 = mid - clamp(l, -1, 1) * amp;
      c.fillRect(x, y0, 1, Math.max(1, y1 - y0));
    }
    c.globalAlpha = 1;
    if (options.rms) {
      for (let x = 0; x < width; x++) {
        const r = cols.rms[x]!;
        if (r <= 0) continue;
        const y = r * amp;
        c.fillRect(x, mid - y, 1, Math.max(1, 2 * y));
      }
    }
    if (options.clipping) {
      // Clipping is a small red cap at the edge it hits, so the wave keeps its colour.
      c.fillStyle = colors.red;
      for (let x = 0; x < width; x++) {
        if (cols.hi[x]! >= CLIP) c.fillRect(x, mid - amp, 1, 2);
        if (cols.lo[x]! <= -CLIP) c.fillRect(x, mid + amp - 2, 1, 2);
      }
    }
    if (channels === 2) {
      c.fillStyle = colors.muted;
      c.font = `10px ${colors.mono}`;
      c.textBaseline = "top";
      c.fillText(ch === 0 ? "L" : "R", 4, top + 3);
    }
  }
}

function drawPencil(c: CanvasRenderingContext2D, track: AudioTrackInfo, _w: number, h: number): void {
  if (!ws.drawStroke) return;
  const half = h / Math.max(1, track.channels);
  const mid = ws.drawStroke.channel * half + half / 2;
  const amp = half / 2 - 2;
  c.fillStyle = colors.amber;
  for (const [frame, v] of ws.drawStroke.samples) c.fillRect(frameToX(frame) - 2, mid - v * amp - 2, 4, 4);
}

// ---- recording sketch

function drawSketch(c: CanvasRenderingContext2D, w: number, h: number, channels: number): void {
  const count = rec.pos.length;
  if (!count) return;
  const lanesN = Math.max(1, Math.min(2, channels || 2));
  const half = h / lanesN;
  const tones = [colors.cyan, colors.green];
  for (let ch = 0; ch < lanesN; ch++) {
    const mid = ch * half + half / 2;
    const amp = half / 2 - 2;
    c.fillStyle = tones[ch]!;
    for (let i = 0; i < count; i++) {
      const x0 = frameToX(rec.at + rec.pos[i]!);
      const x1 = frameToX(rec.at + (rec.pos[i + 1] ?? rec.frames));
      if (x1 < 0 || x0 > w) continue;
      const lo = lanesN === 1 ? Math.min(rec.lo[0]![i]!, rec.lo[1]![i]!) : rec.lo[ch]![i]!;
      const hi = lanesN === 1 ? Math.max(rec.hi[0]![i]!, rec.hi[1]![i]!) : rec.hi[ch]![i]!;
      c.fillStyle = tones[ch]!;
      const y0 = mid - clamp(hi, -1, 1) * amp;
      const y1 = mid - clamp(lo, -1, 1) * amp;
      c.fillRect(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
      if (options.clipping && (hi >= CLIP || lo <= -CLIP)) {
        c.fillStyle = colors.red;
        if (hi >= CLIP) c.fillRect(x0, mid - amp, Math.max(1, x1 - x0), 2);
        if (lo <= -CLIP) c.fillRect(x0, mid + amp - 2, Math.max(1, x1 - x0), 2);
      }
    }
  }
  // The part being recorded, tinted.
  const a = frameToX(rec.at);
  const b = frameToX(rec.at + rec.frames);
  c.fillStyle = "rgb(247 75 103 / 0.07)";
  c.fillRect(a, 0, b - a, h);
}

function drawLiveLane(row: Row): void {
  const [c, w, h] = fitCanvas(row.canvas);
  c.fillStyle = colors.ground;
  c.fillRect(0, 0, w, h);
  drawSketch(c, w, h, 2);
}

/** A soft moving sheen over the part of a lane that is still rendering. */
function drawShimmer(c: CanvasRenderingContext2D, fromX: number, w: number, h: number): void {
  const a = Math.max(0, fromX);
  if (a >= w) return;
  c.fillStyle = "rgb(12 12 12 / 0.28)";
  c.fillRect(a, 0, w - a, h);
  const period = 1400;
  const phase = (performance.now() % period) / period;
  const band = 140;
  const x = a + phase * (w - a + band) - band;
  const sheen = c.createLinearGradient(x, 0, x + band, 0);
  sheen.addColorStop(0, "rgb(65 214 224 / 0)");
  sheen.addColorStop(0.5, "rgb(65 214 224 / 0.16)");
  sheen.addColorStop(1, "rgb(65 214 224 / 0)");
  c.fillStyle = sheen;
  c.fillRect(Math.max(a, x), 0, Math.min(band, w - Math.max(a, x)), h);
  c.fillStyle = "rgb(226 232 240 / 0.55)";
  c.font = `10px ${colors.mono}`;
  c.textBaseline = "top";
  if (w - a > 90) c.fillText("rendering…", a + 6, 4);
}

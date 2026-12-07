// The audio workspace: the volume envelope of a track.

import type { AudioTrackInfo, EnvelopePoint } from "../types";
import { easeShape } from "../audio-editor";
import { drawKeyShape, easeEntries } from "../audio-chain";
import { popMenu } from "../audio-dialogs";
import { clamp, type Row } from "./core";
import { colors, ws } from "./state";
import { frameAtClient, frameToX, isLabel, toast } from "./view";
import { run } from "./document";
import { markTrack, requestDraw } from "./lanes";
import { laneGeometry } from "./pointer";
import { playFrameNow } from "./transport";

// ---- envelope

/** Where an envelope gain sits from the middle of a lane: 1 (unity) near the edge, 4 at it. */
const envReach = (gain: number) => (gain <= 1 ? gain * 0.85 : 0.85 + ((Math.min(gain, 4) - 1) / 3) * 0.15);
const envGain = (reach: number) => (reach <= 0.85 ? Math.max(0, reach / 0.85) : 1 + ((Math.min(reach, 1) - 0.85) / 0.15) * 3);

function envPoints(track: AudioTrackInfo): EnvelopePoint[] {
  if (ws.envDrag && ws.envDrag.track === track.id) return ws.envDrag.points;
  return track.envelope ?? [];
}

function gainAt(points: EnvelopePoint[], frame: number): number {
  if (!points.length) return 1;
  if (frame <= points[0]!.frame) return points[0]!.gain;
  for (let i = 1; i < points.length; i++) {
    const b = points[i]!;
    if (frame <= b.frame) {
      const a = points[i - 1]!;
      // The ease of a point shapes the way to the next one (types.ts `Ease`).
      return a.gain + (b.gain - a.gain) * easeShape(a.ease, (frame - a.frame) / Math.max(1, b.frame - a.frame));
    }
  }
  return points[points.length - 1]!.gain;
}

export function drawEnvelope(c: CanvasRenderingContext2D, track: AudioTrackInfo, w: number, h: number): void {
  const points = envPoints(track);
  const mid = h / 2;
  const amp = h / 2 - 2;
  c.strokeStyle = colors.amber;
  c.lineWidth = 1.5;
  for (const side of [-1, 1]) {
    c.beginPath();
    for (let x = 0; x <= w; x += 1) {
      const y = mid + side * envReach(gainAt(points, ws.viewStart + x * ws.spp)) * amp;
      if (x === 0) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.stroke();
  }
  // Each point by the shape of its ease; the hovered and selected ones a little larger.
  for (const [index, p] of points.entries()) {
    const x = frameToX(p.frame);
    if (x < -6 || x > w + 6) continue;
    const lit = envHover?.track === track.id && envHover.index === index;
    c.fillStyle = lit ? "#ffd27d" : colors.amber;
    for (const side of [-1, 1]) drawKeyShape(c, x, mid + side * envReach(p.gain) * amp, p.ease, lit ? 5.5 : 4.5);
  }
}

/** The envelope point under the pointer, lit. */
let envHover: { track: number; index: number } | null = null;

/** Right-click on an envelope point: its ease, hold until the playhead, delete. */
function envelopeMenu(row: Row, index: number, at: { x: number; y: number }): void {
  const track = row.track!;
  const points = (track.envelope ?? []).map((p) => ({ ...p }));
  const point = points[index];
  if (!point) return;
  const write = (label: string, next: EnvelopePoint[]) => {
    // Heard at once while it plays: the envelope is part of the mix.
    void run({ kind: "setEnvelope", track: track.id, points: next.sort((a, b) => a.frame - b.frame) }, label);
  };
  popMenu(at, [
    ...easeEntries(point.ease ?? "linear", (ease, label) => {
      if (ease === "linear") delete point.ease;
      else point.ease = ease;
      write(`Ease: ${label}`, points);
    }),
    {
      label: "Hold until next point",
      title: "Adds a point at the playhead with this point's gain: the gain holds until there",
      run: () => {
        const head = Math.round(ws.playing ? playFrameNow() : ws.selStart);
        if (head <= point.frame) return toast("Put the playhead after the point first", "bad");
        write("Envelope: hold until next point", [...points, { frame: head, gain: point.gain }]);
      },
    },
    "separator",
    { label: "Delete", key: "Delete", run: () => write("Envelope: delete a point", points.filter((_, i) => i !== index)) },
  ]);
}

export function envHit(row: Row, clientX: number, clientY: number): { index: number; near: boolean } {
  const track = row.track!;
  const rect = row.canvas.getBoundingClientRect();
  const { waveH } = laneGeometry(row);
  const h = waveH || rect.height;
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  const mid = h / 2;
  const amp = h / 2 - 2;
  const points = track.envelope ?? [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const px = frameToX(p.frame);
    const py = envReach(p.gain) * amp;
    if (Math.abs(px - x) < 7 && (Math.abs(mid - py - y) < 7 || Math.abs(mid + py - y) < 7)) return { index: i, near: true };
  }
  const line = envReach(gainAt(points, ws.viewStart + x * ws.spp)) * amp;
  return { index: -1, near: Math.abs(Math.abs(y - mid) - line) < 6 };
}

function gainFromY(row: Row, clientY: number): number {
  const rect = row.canvas.getBoundingClientRect();
  const { waveH } = laneGeometry(row);
  const h = waveH || rect.height;
  const reach = Math.abs(clientY - rect.top - h / 2) / (h / 2 - 2);
  return clamp(envGain(reach), 0, 4);
}

export function beginEnvelope(event: PointerEvent, row: Row, hitIndex: number): void {
  const track = row.track!;
  const points = (track.envelope ?? []).map((p) => ({ ...p }));
  let index = hitIndex;
  if (index < 0) {
    const frame = frameAtClient(event.clientX);
    points.push({ frame, gain: gainFromY(row, event.clientY) });
    points.sort((a, b) => a.frame - b.frame);
    index = points.findIndex((p) => p.frame === frame);
  }
  ws.envDrag = { track: track.id, points, index, row };
  ws.tracksNode.setPointerCapture(event.pointerId);
  row.dirty = true;
  requestDraw();
}

export function moveEnvelope(event: PointerEvent): void {
  if (!ws.envDrag) return;
  const rect = ws.envDrag.row.canvas.getBoundingClientRect();
  const point = ws.envDrag.points[ws.envDrag.index];
  const outside = event.clientY < rect.top - 24 || event.clientY > rect.bottom + 24;
  if (outside) {
    // Dragged off the lane: the point goes.
    if (point) {
      ws.envDrag.points.splice(ws.envDrag.index, 1);
      ws.envDrag.index = -1;
    }
  } else if (point) {
    const prev = ws.envDrag.points[ws.envDrag.index - 1]?.frame ?? 0;
    const next = ws.envDrag.points[ws.envDrag.index + 1]?.frame ?? Infinity;
    point.frame = clamp(frameAtClient(event.clientX), prev, next);
    point.gain = gainFromY(ws.envDrag.row, event.clientY);
  }
  ws.envDrag.row.dirty = true;
  requestDraw();
}

export function endEnvelope(): void {
  if (!ws.envDrag) return;
  const { track, points } = ws.envDrag;
  ws.envDrag = null;
  void run({ kind: "setEnvelope", track, points });
}

/** Envelope points light under the pointer, and a right-click on one opens its menu. */
export function setupEnvelopeMenu(): void {
  const rowOf = (target: EventTarget | null) => {
    const lane = (target as HTMLElement | null)?.closest?.(".aw-lane");
    return ws.rows.find((r) => r.lane === lane && r.track && !isLabel(r.track));
  };
  ws.tracksNode.addEventListener("pointermove", (event) => {
    const row = rowOf(event.target);
    const visible = row?.track && (row.track.envelope?.length || ws.tool === "envelope" || ws.tool === "multi");
    const index = row && visible ? envHit(row, event.clientX, event.clientY).index : -1;
    const next = row && index >= 0 ? { track: row.id, index } : null;
    if (next?.track === envHover?.track && next?.index === envHover?.index) return;
    const before = envHover;
    envHover = next;
    if (before) markTrack(before.track);
    if (next) markTrack(next.track);
  });
  ws.tracksNode.addEventListener("contextmenu", (event) => {
    const row = rowOf(event.target);
    if (!row?.track || !row.track.envelope?.length) return;
    const { index } = envHit(row, event.clientX, event.clientY);
    if (index < 0) return;
    event.preventDefault();
    event.stopPropagation();
    envelopeMenu(row, index, { x: event.clientX, y: event.clientY });
  });
}

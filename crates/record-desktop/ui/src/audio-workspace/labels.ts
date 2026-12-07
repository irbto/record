// The audio workspace: label tracks.

import type { AudioLabel, AudioTrackInfo } from "../types";
import { clamp, el, type Row } from "./core";
import { colors, selTracks, ws } from "./state";
import { fitCanvas, frameToX, hasRange, isLabel, laneLeft, trackById } from "./view";
import { addTrack, run } from "./document";
import { requestDraw } from "./lanes";

// ---- labels

export function drawLabelLane(row: Row): void {
  const [c, w, h] = fitCanvas(row.canvas);
  const track = row.track!;
  c.fillStyle = "#0e1016";
  c.fillRect(0, 0, w, h);
  if (hasRange() && (selTracks.size === 0 || selTracks.has(track.id))) {
    const a = clamp(frameToX(ws.selStart), 0, w);
    const b = clamp(frameToX(ws.selEnd), 0, w);
    c.fillStyle = "rgb(65 214 224 / 0.12)";
    c.fillRect(a, 0, Math.max(1, b - a), h);
  }
  c.font = `12px ${colors.mono}`;
  c.textBaseline = "middle";
  const labels = track.labels ?? [];
  labels.forEach((label, index) => {
    const x0 = frameToX(label.start);
    const x1 = frameToX(label.end);
    if (x1 < -200 || x0 > w + 10) return;
    const editing = labelEdit?.track === track.id && labelEdit.index === index;
    if (x1 - x0 > 1) {
      c.fillStyle = "rgb(172 122 255 / 0.18)";
      c.fillRect(x0, 4, x1 - x0, h - 8);
      c.fillStyle = colors.purple;
      c.fillRect(x1 - 0.5, 4, 1, h - 8);
    }
    c.fillStyle = colors.purple;
    c.fillRect(Math.round(x0) - 0.5, 2, 1.5, h - 4);
    if (!editing) {
      const text = label.text || "(label)";
      const tw = c.measureText(text).width;
      c.fillStyle = "#1a1530";
      c.fillRect(x0 + 2, h / 2 - 10, tw + 12, 20);
      c.fillStyle = label.text ? colors.text : colors.muted;
      c.fillText(text, x0 + 8, h / 2);
    }
  });
  if (!hasRange() && (selTracks.size === 0 || selTracks.has(track.id))) {
    const x = Math.round(frameToX(ws.selStart)) + 0.5;
    c.fillStyle = colors.text;
    if (x >= 0 && x <= w) c.fillRect(x - 0.5, 0, 1, h);
  }
}

let labelEdit: { track: number; index: number } | null = null;

export function labelAt(track: AudioTrackInfo, clientX: number): number {
  const x = clientX - laneLeft();
  const c = document.createElement("canvas").getContext("2d")!;
  c.font = `12px ${colors.mono}`;
  const labels = track.labels ?? [];
  for (let i = labels.length - 1; i >= 0; i--) {
    const l = labels[i]!;
    const x0 = frameToX(l.start);
    const x1 = Math.max(frameToX(l.end), x0 + c.measureText(l.text || "(label)").width + 14);
    if (x >= x0 - 4 && x <= x1 + 4) return i;
  }
  return -1;
}

async function writeLabels(track: AudioTrackInfo, labels: AudioLabel[]): Promise<void> {
  await run({ kind: "setLabels", track: track.id, labels });
}

export function editLabel(row: Row, index: number, fresh: boolean): void {
  const track = row.track!;
  const labels = (track.labels ?? []).map((l) => ({ ...l }));
  const label = labels[index];
  if (!label) return;
  labelEdit = { track: track.id, index };
  row.dirty = true;
  requestDraw();
  const input = el("input", "aw-label-input");
  input.value = label.text;
  input.placeholder = "Label";
  input.spellcheck = false;
  input.style.left = `${clamp(frameToX(label.start), 0, ws.laneWidth - 160)}px`;
  row.lane.append(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keepIt: boolean) => {
    if (done) return;
    done = true;
    input.remove();
    labelEdit = null;
    row.dirty = true;
    requestDraw();
    const text = input.value.trim();
    if (!keepIt) {
      if (fresh) {
        track.labels = labels.filter((_, i) => i !== index);
        row.dirty = true;
        requestDraw();
      }
      return;
    }
    if (!text && !fresh) void writeLabels(track, labels.filter((_, i) => i !== index));
    else if (text !== label.text || fresh) {
      label.text = text;
      void writeLabels(track, labels);
    }
  };
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") finish(true);
    else if (event.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

/** Adds a label to the focused label track (or a new one) at the selection, and opens it to type. */
export async function addLabelAt(start: number, end: number): Promise<void> {
  let track = trackById(ws.focusTrack);
  if (!isLabel(track)) track = ws.doc?.tracks.find((t) => isLabel(t));
  if (!track) {
    const id = await addTrack("label");
    track = trackById(id);
  }
  if (!track) return;
  // The label shows at once; it reaches the engine with its text, as one step.
  const label = { start, end, text: "" };
  const labels = [...(track.labels ?? []), label].sort((a, b) => a.start - b.start);
  track.labels = labels;
  const row = ws.rows.find((r) => r.id === track!.id);
  if (row) editLabel(row, labels.indexOf(label), true);
}

/** Puts marks of an analysis on a label track named after it. */
export async function addMarks(marks: number[], title: string): Promise<void> {
  if (!marks.length) return;
  let track = ws.doc?.tracks.find((t) => isLabel(t) && t.name === title);
  if (!track) {
    const id = await addTrack("label", title);
    track = trackById(id);
  }
  if (!track) return;
  const labels = [...(track.labels ?? []), ...marks.map((m, i) => ({ start: m, end: m, text: `${title} ${i + 1}` }))];
  await run({ kind: "setLabels", track: track.id, labels });
}

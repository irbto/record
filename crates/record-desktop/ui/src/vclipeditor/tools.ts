// The tools on the canvas of the Pan/Crop editor: the handles of the output
// frame, the crop and the masks, the hit test, the drags that write the
// transform, the crop and the mask points, and the making of masks.

import type { ClipMask, KeyedProperty, TimelineClip } from "../types";
import { setValue } from "../vkeys";
import { maskPointsAt, uid } from "../vmodel";
import { clipStateAt, mapPoint, traceMask, type ClipState } from "../vrender";
import { commit, dirty, ed } from "../vstate";
import { buildSide } from "./panel";
import { type Point, ce, stage, found, fps, timeIn, withAuto, edit, geometry, frameToSource, frameQuad, toCanvas, toSource, resultBox } from "./view";

// ---- Handles. ----

export type Handle =
  | { kind: "frame-move" }
  | { kind: "frame-corner"; index: number }
  | { kind: "frame-rotate" }
  | { kind: "crop"; sides: string }
  | { kind: "mask-point"; index: number }
  | { kind: "mask-move" }
  | { kind: "mask-pick"; id: string };

const ROTATE = 24;

export function frameHandles(clip: TimelineClip, state: ClipState) {
  const quad = frameQuad(clip, state).map(toCanvas);
  const top = { x: (quad[0]!.x + quad[1]!.x) / 2, y: (quad[0]!.y + quad[1]!.y) / 2 };
  const centre = { x: (quad[0]!.x + quad[2]!.x) / 2, y: (quad[0]!.y + quad[2]!.y) / 2 };
  const length = Math.hypot(top.x - centre.x, top.y - centre.y) || 1;
  const rotate = { x: top.x + ((top.x - centre.x) / length) * ROTATE, y: top.y + ((top.y - centre.y) / length) * ROTATE };
  return { quad, centre, rotate, top };
}

/**
 * The clip's handles in the result view: its picture (after the crop) as the
 * program shows it, through the same projection the picture is drawn with, so
 * position, zoom, roll and the 3D turns all count.
 */
export function resultHandles(clip: TimelineClip, state: ClipState) {
  const geo = geometry(clip);
  const box = resultBox();
  const at = (sx: number, sy: number) => mapPoint(state, geo, ed.project, box, sx, sy);
  const [l, t, r, b] = [state.cropLeft, state.cropTop, geo.srcW - state.cropRight, geo.srcH - state.cropBottom];
  const quad: Point[] = [at(l, t), at(r, t), at(r, b), at(l, b)];
  const centre = at(geo.srcW / 2, geo.srcH / 2);
  const top = at((l + r) / 2, t);
  const length = Math.hypot(top.x - centre.x, top.y - centre.y) || 1;
  const rotate = { x: top.x + ((top.x - centre.x) / length) * ROTATE, y: top.y + ((top.y - centre.y) / length) * ROTATE };
  return { quad, centre, rotate, top };
}

/** The handles Transform works with in the view shown. */
export const transformHandles = (clip: TimelineClip, state: ClipState) => (ce.show === "result" ? resultHandles(clip, state) : frameHandles(clip, state));

export function cropBox(clip: TimelineClip, state: ClipState) {
  const geo = geometry(clip);
  const a = toCanvas({ x: state.cropLeft, y: state.cropTop });
  const b = toCanvas({ x: geo.srcW - state.cropRight, y: geo.srcH - state.cropBottom });
  return { left: a.x, top: a.y, right: b.x, bottom: b.y };
}

/** The corners a rectangle or an ellipse mask shows: from its two points. */
function maskCorners(points: [number, number][]): [number, number][] {
  const a: [number, number] = points[0] ?? [0.3, 0.3];
  const b: [number, number] = points[1] ?? [0.7, 0.7];
  return [
    [a[0], a[1]],
    [b[0], a[1]],
    [b[0], b[1]],
    [a[0], b[1]],
  ];
}

export function maskHandlePoints(mask: ClipMask, t: number): [number, number][] {
  const points = maskPointsAt(mask, t);
  return mask.shape === "path" ? points : maskCorners(points);
}

export const fracToCanvas = (clip: TimelineClip, point: [number, number]): Point => {
  const geo = geometry(clip);
  return toCanvas({ x: point[0] * geo.srcW, y: point[1] * geo.srcH });
};

function insideQuad(quad: Point[], p: Point): boolean {
  let sign = 0;
  for (let index = 0; index < quad.length; index++) {
    const a = quad[index]!;
    const b = quad[(index + 1) % quad.length]!;
    const cross = (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
    if (cross === 0) continue;
    if (sign === 0) sign = Math.sign(cross);
    else if (Math.sign(cross) !== sign) return false;
  }
  return true;
}

function insideMask(clip: TimelineClip, mask: ClipMask, t: number, p: Point): boolean {
  const g = stage.getContext("2d")!;
  const geo = geometry(clip);
  const origin = toCanvas({ x: 0, y: 0 });
  const ratio = window.devicePixelRatio || 1;
  g.save();
  // The path is traced in CSS pixels; the test point is in canvas pixels.
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  traceMask(g, mask.shape, maskPointsAt(mask, t), geo.srcW * ce.zoom, geo.srcH * ce.zoom, origin.x, origin.y);
  const hit = g.isPointInPath(p.x * ratio, p.y * ratio);
  g.restore();
  return hit;
}

function hitTest(p: Point): Handle | null {
  const now = found();
  if (!now) return null;
  // In the result view only Transform has handles: crop and masks work on the source.
  if (ce.show === "result" && ce.tab !== "transform") return null;
  const { clip } = now;
  const t = timeIn(clip);
  const near = (q: Point, reach = 7) => Math.abs(q.x - p.x) <= reach && Math.abs(q.y - p.y) <= reach;
  if (ce.tab === "mask") {
    const mask = (clip.masks ?? []).find((one) => one.id === ce.mask);
    if (mask) {
      const points = maskHandlePoints(mask, t).map((one) => fracToCanvas(clip, one));
      const index = points.findIndex((one) => near(one));
      if (index >= 0) return { kind: "mask-point", index };
      if (insideMask(clip, mask, t, p)) return { kind: "mask-move" };
    }
    const other = [...(clip.masks ?? [])].reverse().find((one) => one.id !== ce.mask && insideMask(clip, one, t, p));
    return other ? { kind: "mask-pick", id: other.id } : null;
  }
  const state = clipStateAt(clip, t);
  const frame = transformHandles(clip, state);
  if (ce.tab === "transform") {
    if (near(frame.rotate)) return { kind: "frame-rotate" };
    const corner = frame.quad.findIndex((one) => near(one));
    if (corner >= 0) return { kind: "frame-corner", index: corner };
    return insideQuad(frame.quad, p) ? { kind: "frame-move" } : null;
  }
  // The crop box: its corners, then its edges within a few pixels.
  const box = cropBox(clip, state);
  const reach = 6;
  const betweenX = p.x >= box.left - reach && p.x <= box.right + reach;
  const betweenY = p.y >= box.top - reach && p.y <= box.bottom + reach;
  let sides = "";
  if (betweenX && Math.abs(p.y - box.top) <= reach) sides += "n";
  if (betweenX && Math.abs(p.y - box.bottom) <= reach) sides += "s";
  if (betweenY && Math.abs(p.x - box.left) <= reach) sides += "w";
  if (betweenY && Math.abs(p.x - box.right) <= reach) sides += "e";
  if (sides) return { kind: "crop", sides };
  return null;
}

const cursorOf = (handle: Handle | null): string => {
  if (!handle) return ce.placing ? "crosshair" : "grab";
  switch (handle.kind) {
    case "frame-move":
    case "mask-move":
      return "move";
    case "frame-corner":
      return handle.index % 2 === 0 ? "nwse-resize" : "nesw-resize";
    case "frame-rotate":
      return "grab";
    case "crop":
      return handle.sides === "n" || handle.sides === "s" ? "ns-resize" : handle.sides === "w" || handle.sides === "e" ? "ew-resize" : handle.sides === "nw" || handle.sides === "se" ? "nwse-resize" : "nesw-resize";
    case "mask-point":
      return "crosshair";
    case "mask-pick":
      return "pointer";
  }
};

// ---- Dragging on the canvas. ----

interface Held {
  handle: Handle | { kind: "view" };
  start: Point;
  base: import("../types").VideoProject;
  state: ClipState;
  points: [number, number][];
  pan: Point;
  /** A rotate drag in the result view: the last angle and the turn so far, so it can go round and round. */
  spin?: { last: number; total: number };
}
export let held: Held | null = null;

export function setHeld(next: Held | null): void {
  held = next;
}

export function writeProps(clip: TimelineClip, values: Partial<Record<KeyedProperty, number>>, from: ClipState): void {
  // Sync cursor: only what changed is keyed.
  for (const [property, value] of Object.entries(values) as [KeyedProperty, number][]) {
    if (Math.abs(value - from[property as keyof ClipState]) > 1e-6) setValue(clip, property, value);
  }
}

/** Writes the points of a mask: a keyframe where it has keys or with Auto key, else its points. */
function writeMask(clip: TimelineClip, maskId: string, points: [number, number][]): void {
  const mask = clip.masks?.find((one) => one.id === maskId);
  if (!mask) return;
  const t = timeIn(clip);
  if (mask.keys?.length || ce.autoKey) {
    const keys = [...(mask.keys ?? [])];
    if (!keys.length) mask.points = points;
    const at = keys.findIndex((key) => Math.abs(key.t - t) < 0.5 / fps());
    if (at >= 0) keys[at] = { t: keys[at]!.t, points };
    else keys.push({ t, points });
    mask.keys = keys.sort((a, b) => a.t - b.t);
  } else mask.points = points;
}

export function onDown(event: PointerEvent): void {
  const p = canvasPoint(event);
  if (event.button === 1) {
    event.preventDefault();
    stage.setPointerCapture(event.pointerId);
    held = { handle: { kind: "view" }, start: p, base: ed.history.current(), state: {} as ClipState, points: [], pan: viewPan() };
    return;
  }
  if (event.button !== 0) return;
  const now = found();
  if (!now) return;
  const { clip } = now;
  // Placing a path: each click adds a point; the first point closes it.
  if (ce.placing) {
    const geo = geometry(clip);
    const s = toSource(p);
    const point: [number, number] = [s.x / geo.srcW, s.y / geo.srcH];
    const first = ce.placing[0];
    if (first && ce.placing.length >= 3) {
      const at = fracToCanvas(clip, first);
      if (Math.hypot(at.x - p.x, at.y - p.y) <= 8) {
        finishPath();
        return;
      }
    }
    ce.placing.push(point);
    dirty("clip");
    return;
  }
  const handle = hitTest(p);
  if (handle?.kind === "mask-pick") {
    ce.mask = handle.id;
    buildSide();
    dirty("clip");
    return;
  }
  stage.setPointerCapture(event.pointerId);
  // An edit keeps the view where it is; Fit fits again.
  if (handle) ce.fitted = false;
  const t = timeIn(clip);
  const mask = clip.masks?.find((one) => one.id === ce.mask);
  held = { handle: handle ?? { kind: "view" }, start: p, base: ed.history.current(), state: clipStateAt(clip, t), points: mask ? maskPointsAt(mask, t).map((one): [number, number] => [one[0], one[1]]) : [], pan: viewPan() };
}

export function onMove(event: PointerEvent): void {
  const p = canvasPoint(event);
  if (!held) {
    const handle = hitTest(p);
    stage.style.cursor = cursorOf(handle);
    const key = handle ? JSON.stringify(handle) : null;
    if (key !== ce.hover) {
      ce.hover = key;
      dirty("clip");
    }
    return;
  }
  const { handle, start } = held;
  if (handle.kind === "view") {
    if (ce.show === "result") {
      ce.rx = held.pan.x + p.x - start.x;
      ce.ry = held.pan.y + p.y - start.y;
    } else {
      ce.panX = held.pan.x + p.x - start.x;
      ce.panY = held.pan.y + p.y - start.y;
    }
    ce.fitted = false;
    stage.style.cursor = "grabbing";
    dirty("clip");
    return;
  }
  ed.project = structuredClone(held.base);
  const now = found();
  if (!now) return;
  const { clip } = now;
  const from = held.state;
  const geo = geometry(clip);
  const { project } = ed;
  const unitOf = (scale: number) => geo.fit * scale;
  const s0 = toSource(start);
  const s1 = toSource(p);
  if (ce.show === "result" && (handle.kind === "frame-move" || handle.kind === "frame-corner" || handle.kind === "frame-rotate")) {
    withAuto(() => dragResult(clip, handle.kind as ResultKind, start, p, event.shiftKey));
    dirty("clip", "viewer", "inspector", "timeline");
    return;
  }
  withAuto(() => {
    switch (handle.kind) {
      case "frame-move": {
        // The frame moves over the source; the picture moves the other way in the frame.
        const dx = (s1.x - s0.x) * unitOf(from.scale);
        const dy = (s1.y - s0.y) * unitOf(from.scale);
        const turn = (from.rotation * Math.PI) / 180;
        const px = dx * Math.cos(turn) - dy * Math.sin(turn);
        const py = dx * Math.sin(turn) + dy * Math.cos(turn);
        writeProps(clip, { x: round(from.x - px / project.width), y: round(from.y - py / project.height) }, from);
        break;
      }
      case "frame-corner":
      case "frame-rotate": {
        const centre = frameToSource(clip, from, { x: project.width / 2, y: project.height / 2 });
        let scale = from.scale;
        let rotation = from.rotation;
        if (handle.kind === "frame-corner") {
          // A bigger frame takes more of the source: the picture gets smaller.
          const ratio = Math.hypot(s1.x - centre.x, s1.y - centre.y) / Math.max(1e-6, Math.hypot(s0.x - centre.x, s0.y - centre.y));
          scale = Math.max(1e-6, from.scale / Math.max(1e-9, ratio));
          if (!event.shiftKey && Math.abs(scale - 1) < 0.02) scale = 1;
        } else {
          const angle = (a: Point) => (Math.atan2(a.y - centre.y, a.x - centre.x) * 180) / Math.PI;
          rotation = from.rotation - (angle(s1) - angle(s0));
          rotation = ((((rotation + 180) % 360) + 360) % 360) - 180;
          if (event.shiftKey) rotation = Math.round(rotation / 15) * 15;
        }
        // The frame keeps its centre on the source.
        const unit = unitOf(scale);
        const turn = (rotation * Math.PI) / 180;
        const lx = (centre.x - geo.srcW / 2) * unit;
        const ly = (centre.y - geo.srcH / 2) * unit;
        const cx = project.width / 2 - (lx * Math.cos(turn) - ly * Math.sin(turn));
        const cy = project.height / 2 - (lx * Math.sin(turn) + ly * Math.cos(turn));
        writeProps(clip, { scale: Number(scale.toPrecision(6)), rotation: Math.round(rotation * 10) / 10, x: round(cx / project.width - 0.5), y: round(cy / project.height - 0.5) }, from);
        break;
      }
      case "crop": {
        const dx = s1.x - s0.x;
        const dy = s1.y - s0.y;
        const even = (value: number) => Math.round(value / 2) * 2;
        const clamp = (value: number, most: number) => even(Math.min(Math.max(0, most), Math.max(0, value)));
        const next: Partial<Record<KeyedProperty, number>> = {};
        if (handle.sides.includes("w")) next.cropLeft = clamp(from.cropLeft + dx, geo.srcW - from.cropRight - 16);
        if (handle.sides.includes("e")) next.cropRight = clamp(from.cropRight - dx, geo.srcW - from.cropLeft - 16);
        if (handle.sides.includes("n")) next.cropTop = clamp(from.cropTop + dy, geo.srcH - from.cropBottom - 16);
        if (handle.sides.includes("s")) next.cropBottom = clamp(from.cropBottom - dy, geo.srcH - from.cropTop - 16);
        writeProps(clip, next, from);
        break;
      }
      case "mask-point": {
        const mask = clip.masks?.find((one) => one.id === ce.mask);
        if (!mask) break;
        const fx = Math.min(1.5, Math.max(-0.5, s1.x / geo.srcW));
        const fy = Math.min(1.5, Math.max(-0.5, s1.y / geo.srcH));
        let points = held!.points.map((one): [number, number] => [one[0], one[1]]);
        if (mask.shape === "path") points[handle.index] = [fx, fy];
        else {
          // A corner of a box moves one side of each point.
          const corners = maskCorners(points);
          corners[handle.index] = [fx, fy];
          const opposite = corners[(handle.index + 2) % 4]!;
          points = [[fx, fy], [opposite[0], opposite[1]]];
        }
        writeMask(clip, mask.id, points);
        break;
      }
      case "mask-move": {
        const mask = clip.masks?.find((one) => one.id === ce.mask);
        if (!mask) break;
        const dx = (s1.x - s0.x) / geo.srcW;
        const dy = (s1.y - s0.y) / geo.srcH;
        writeMask(clip, mask.id, held!.points.map(([x, y]): [number, number] => [x + dx, y + dy]));
        break;
      }
      default:
        break;
    }
  });
  dirty("clip", "viewer", "inspector", "timeline");
}

const round = (value: number) => Math.round(value * 10000) / 10000;

const viewPan = (): Point => (ce.show === "result" ? { x: ce.rx, y: ce.ry } : { x: ce.panX, y: ce.panY });

type ResultKind = "frame-move" | "frame-corner" | "frame-rotate";

/** A drag of the Transform handles in the result view: the picture follows the pointer. */
function dragResult(clip: TimelineClip, kind: ResultKind, start: Point, p: Point, shift: boolean): void {
  const from = held!.state;
  const { project } = ed;
  const k = resultBox().k;
  if (kind === "frame-move") {
    writeProps(clip, { x: round(from.x + (p.x - start.x) / k / project.width), y: round(from.y + (p.y - start.y) / k / project.height) }, from);
    return;
  }
  const centre = resultHandles(clip, from).centre;
  if (kind === "frame-corner") {
    const ratio = Math.hypot(p.x - centre.x, p.y - centre.y) / Math.max(1e-6, Math.hypot(start.x - centre.x, start.y - centre.y));
    let scale = Math.max(1e-6, from.scale * ratio);
    if (!shift && Math.abs(scale - 1) < 0.02) scale = 1;
    writeProps(clip, { scale: Number(scale.toPrecision(6)) }, from);
    return;
  }
  // The canvas runs down, so a growing angle turns clockwise, as the roll does.
  const angle = (Math.atan2(p.y - centre.y, p.x - centre.x) * 180) / Math.PI;
  const spin = (held!.spin ??= { last: (Math.atan2(start.y - centre.y, start.x - centre.x) * 180) / Math.PI, total: 0 });
  spin.total += ((((angle - spin.last + 180) % 360) + 360) % 360) - 180;
  spin.last = angle;
  let rotation = from.rotation + spin.total;
  if (shift) rotation = Math.round(rotation / 15) * 15;
  writeProps(clip, { rotation: Math.round(rotation * 10) / 10 }, from);
}

const heldNames: Record<string, string> = { "frame-move": "Pan", "frame-corner": "Zoom", "frame-rotate": "Rotate", crop: "Crop", "mask-point": "Mask point", "mask-move": "Move mask" };

export function onUp(): void {
  if (!held) return;
  const kind = held.handle.kind;
  held = null;
  stage.style.cursor = "";
  if (kind === "view") return;
  commit(heldNames[kind] ?? "Pan/Crop", () => undefined);
}

export function canvasPoint(event: { clientX: number; clientY: number }): Point {
  const box = stage.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}

// ---- Masks. ----

export function addMask(shape: ClipMask["shape"]): void {
  if (shape === "path") {
    ce.placing = [];
    ed.host.say("Click on the picture to place the points of the path; click the first point to close it · Esc cancels");
    dirty("clip");
    return;
  }
  createMask(shape, [[0.3, 0.3], [0.7, 0.7]]);
}

function createMask(shape: ClipMask["shape"], points: [number, number][]): void {
  const id = uid();
  edit("Add mask", (clip) => {
    const count = (clip.masks?.length ?? 0) + 1;
    clip.masks = [...(clip.masks ?? []), { id, name: `Mask ${count}`, shape, points, feather: 0, invert: false, opacity: 1, mode: "add", enabled: true }];
  });
  ce.mask = id;
  buildSide();
}

export function finishPath(): void {
  const points = ce.placing;
  ce.placing = null;
  if (points && points.length >= 3) createMask("path", points);
  dirty("clip");
}

export function changeMask(name: string, change: (mask: ClipMask) => void, merge = ""): void {
  const id = ce.mask;
  edit(name, (clip) => {
    const mask = clip.masks?.find((one) => one.id === id);
    if (mask) change(mask);
  }, merge);
}

export function deleteMask(id: string): void {
  edit("Delete mask", (clip) => {
    clip.masks = (clip.masks ?? []).filter((one) => one.id !== id);
    if (!clip.masks.length) delete clip.masks;
  });
  if (ce.mask === id) ce.mask = found()?.clip.masks?.[0]?.id ?? null;
  buildSide();
}

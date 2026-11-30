// The Pan/Crop editor: one video clip, full screen, as the event editor of
// an NLE has it. The canvas shows the clip's source picture; over it the
// output frame (the part of the source that fills the program's frame) and
// the crop, each with handles: drag the frame to pan, its corners to zoom, its
// round handle to turn; drag the crop's edges to cut. A tilt pad turns the
// picture in 3D. The Mask tab draws rectangles, ellipses and paths on the
// picture. Under it, the clip's own keyframe strip: its pictures, a playhead,
// and a row of diamonds for every property.
//
// Everything edits the project through the same history as the timeline,
// and Auto key is on: a change at the playhead writes a keyframe there for
// each property it changes.

import { token } from "./draw";
import type { ClipMask, Ease, KeyedProperty, TimelineClip } from "./types";
import { frameAt, nearestFrame, quantize, want } from "./vframes";
import { animated, channelNames, drawKeyShape, evaluate, keyHere, setValue, toggleKeyAt, valueAt } from "./vkeys";
import { openKeyMenu, type KeyTarget } from "./vkeymenu";
import { clipEnd, clipFrames, easeOf, findClip, maskPointsAt, setPlain, sourceAt, sourceLength, uid } from "./vmodel";
import { seek, tc } from "./vops";
import { clipStateAt, drawClipPicture, geometryOf, maskAlpha, traceMask, type ClipState } from "./vrender";
import { commit, dirty, ed, onPaint, redo, restore, undo } from "./vstate";
import { playForward, playReverse, setShuttle, step, togglePlay } from "./vviewer";

type Tab = "transform" | "mask";
type Point = { x: number; y: number };

const ce = {
  open: false,
  id: "",
  tab: "transform" as Tab,
  /** The canvas view of the source: canvas pixels per source pixel, and where the source's top left sits. */
  zoom: 1,
  panX: 0,
  panY: 0,
  fitted: true,
  show: "source" as "source" | "result",
  autoKey: true,
  mask: null as string | null,
  /** The points of a path being placed, in source fractions. */
  placing: null as [number, number][] | null,
  /** The keyframe strip: seconds at its left edge, pixels per second, and the scroll of its rows. */
  strip: { first: 0, scale: 0, scrollY: 0 },
  key: null as null | { row: string; index: number },
  /** The keys picked in the strip, as "row|index": a right-click acts on all of them. */
  picked: new Set<string>(),
  /** The property row under the pointer, in the panel or the strip: both light up, and its handle. */
  hotRow: null as string | null,
  /** The key under the pointer in the strip. */
  stripHover: null as null | { row: string; index: number },
  hover: null as string | null,
};

let root: HTMLElement | null = null;
let stage: HTMLCanvasElement;
let keysCanvas: HTMLCanvasElement;
let side: HTMLElement;
let preview: HTMLCanvasElement;
let tilt: HTMLElement;


function found(): { clip: TimelineClip; track: import("./types").TimelineTrack } | null {
  return ce.id ? findClip(ed.project, ce.id) : null;
}

const fps = () => ed.project.fps;
/** Seconds from the clip start to the playhead, held inside the clip. */
function timeIn(clip: TimelineClip): number {
  const frame = Math.min(clipEnd(clip, fps()) - 1, Math.max(clip.start, ed.playhead));
  return (frame - clip.start) / fps();
}
const lengthOf = (clip: TimelineClip) => clipFrames(clip, fps()) / fps();

/** Runs a change with this editor's Auto key. */
function withAuto(change: () => void): void {
  const before = ed.autoKey;
  ed.autoKey = ce.autoKey;
  try {
    change();
  } finally {
    ed.autoKey = before;
  }
}

/** One change of the clip, one step of the history; changes of a drag of the same name merge. */
function edit(name: string, change: (clip: TimelineClip) => void, merge = ""): void {
  commit(
    name,
    (project) => {
      for (const track of project.tracks) {
        const clip = track.clips.find((one) => one.id === ce.id);
        if (clip && !track.locked) {
          withAuto(() => change(clip));
          return true;
        }
      }
      return false;
    },
    merge,
  );
}

function fit(canvas: HTMLCanvasElement): [CanvasRenderingContext2D, number, number] {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, canvas.clientWidth);
  const height = Math.max(1, canvas.clientHeight);
  const [w, h] = [Math.round(width * ratio), Math.round(height * ratio)];
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const g = canvas.getContext("2d")!;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  return [g, width, height];
}

// ---- Geometry of the source view. ----

function geometry(clip: TimelineClip) {
  return geometryOf(ed.media.get(clip.source), ed.project);
}

/** A point of the program frame (frame pixels) in source pixels, through the 2D transform. */
function frameToSource(clip: TimelineClip, state: ClipState, p: Point): Point {
  const { project } = ed;
  const geo = geometry(clip);
  const unit = geo.fit * state.scale;
  const cx = project.width / 2 + state.x * project.width;
  const cy = project.height / 2 + state.y * project.height;
  const turn = (-state.rotation * Math.PI) / 180;
  const dx = p.x - cx;
  const dy = p.y - cy;
  return { x: geo.srcW / 2 + (dx * Math.cos(turn) - dy * Math.sin(turn)) / unit, y: geo.srcH / 2 + (dx * Math.sin(turn) + dy * Math.cos(turn)) / unit };
}

/** The corners of the program frame on the source, in source pixels. */
function frameQuad(clip: TimelineClip, state: ClipState): Point[] {
  const { width, height } = ed.project;
  return [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ].map((corner) => frameToSource(clip, state, corner));
}

const toCanvas = (p: Point): Point => ({ x: ce.panX + p.x * ce.zoom, y: ce.panY + p.y * ce.zoom });
const toSource = (p: Point): Point => ({ x: (p.x - ce.panX) / ce.zoom, y: (p.y - ce.panY) / ce.zoom });

/** Fits the source and the output frame into the canvas, and draws again. */
function fitView(): void {
  computeFit();
  dirty("clip");
}

function computeFit(): void {
  const now = found();
  if (!now || !stage) return;
  const geo = geometry(now.clip);
  const state = clipStateAt(now.clip, timeIn(now.clip));
  const points = [{ x: 0, y: 0 }, { x: geo.srcW, y: geo.srcH }, ...frameQuad(now.clip, state)];
  const minX = Math.min(...points.map((one) => one.x));
  const maxX = Math.max(...points.map((one) => one.x));
  const minY = Math.min(...points.map((one) => one.y));
  const maxY = Math.max(...points.map((one) => one.y));
  const width = stage.clientWidth;
  const height = stage.clientHeight;
  ce.zoom = Math.max(0.02, Math.min((width - 60) / Math.max(1, maxX - minX), (height - 60) / Math.max(1, maxY - minY)));
  ce.panX = (width - (maxX - minX) * ce.zoom) / 2 - minX * ce.zoom;
  ce.panY = (height - (maxY - minY) * ce.zoom) / 2 - minY * ce.zoom;
  ce.fitted = true;
}

function zoomAt(factor: number, around: Point): void {
  const before = toSource(around);
  ce.zoom = Math.min(16, Math.max(0.02, ce.zoom * factor));
  ce.panX = around.x - before.x * ce.zoom;
  ce.panY = around.y - before.y * ce.zoom;
  ce.fitted = false;
  dirty("clip");
}

function actualSize(): void {
  const centre = { x: stage.clientWidth / 2, y: stage.clientHeight / 2 };
  zoomAt(1 / ce.zoom, centre);
}

// ---- Handles. ----

type Handle =
  | { kind: "frame-move" }
  | { kind: "frame-corner"; index: number }
  | { kind: "frame-rotate" }
  | { kind: "crop"; sides: string }
  | { kind: "mask-point"; index: number }
  | { kind: "mask-move" }
  | { kind: "mask-pick"; id: string };

const ROTATE = 24;

function frameHandles(clip: TimelineClip, state: ClipState) {
  const quad = frameQuad(clip, state).map(toCanvas);
  const top = { x: (quad[0]!.x + quad[1]!.x) / 2, y: (quad[0]!.y + quad[1]!.y) / 2 };
  const centre = { x: (quad[0]!.x + quad[2]!.x) / 2, y: (quad[0]!.y + quad[2]!.y) / 2 };
  const length = Math.hypot(top.x - centre.x, top.y - centre.y) || 1;
  const rotate = { x: top.x + ((top.x - centre.x) / length) * ROTATE, y: top.y + ((top.y - centre.y) / length) * ROTATE };
  return { quad, centre, rotate, top };
}

function cropBox(clip: TimelineClip, state: ClipState) {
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

function maskHandlePoints(mask: ClipMask, t: number): [number, number][] {
  const points = maskPointsAt(mask, t);
  return mask.shape === "path" ? points : maskCorners(points);
}

const fracToCanvas = (clip: TimelineClip, point: [number, number]): Point => {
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
  if (!now || ce.show === "result") return null;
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
  const frame = frameHandles(clip, state);
  if (near(frame.rotate)) return { kind: "frame-rotate" };
  const corner = frame.quad.findIndex((one) => near(one));
  if (corner >= 0) return { kind: "frame-corner", index: corner };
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
  if (insideQuad(frame.quad, p)) return { kind: "frame-move" };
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
  base: import("./types").VideoProject;
  state: ClipState;
  points: [number, number][];
  pan: Point;
}
let held: Held | null = null;

function writeProps(clip: TimelineClip, values: Partial<Record<KeyedProperty, number>>, from: ClipState): void {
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

function onDown(event: PointerEvent): void {
  const p = canvasPoint(event);
  if (event.button === 1) {
    event.preventDefault();
    stage.setPointerCapture(event.pointerId);
    held = { handle: { kind: "view" }, start: p, base: ed.history.current(), state: {} as ClipState, points: [], pan: { x: ce.panX, y: ce.panY } };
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
  held = { handle: handle ?? { kind: "view" }, start: p, base: ed.history.current(), state: clipStateAt(clip, t), points: mask ? maskPointsAt(mask, t).map((one): [number, number] => [one[0], one[1]]) : [], pan: { x: ce.panX, y: ce.panY } };
}

function onMove(event: PointerEvent): void {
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
    ce.panX = held.pan.x + p.x - start.x;
    ce.panY = held.pan.y + p.y - start.y;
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
          scale = Math.min(8, Math.max(0.02, from.scale / Math.max(0.01, ratio)));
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
        writeProps(clip, { scale: round(scale), rotation: Math.round(rotation * 10) / 10, x: round(cx / project.width - 0.5), y: round(cy / project.height - 0.5) }, from);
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

const heldNames: Record<string, string> = { "frame-move": "Pan", "frame-corner": "Zoom", "frame-rotate": "Rotate", crop: "Crop", "mask-point": "Mask point", "mask-move": "Move mask" };

function onUp(): void {
  if (!held) return;
  const kind = held.handle.kind;
  held = null;
  stage.style.cursor = "";
  if (kind === "view") return;
  commit(heldNames[kind] ?? "Pan/Crop", () => undefined);
}

function canvasPoint(event: { clientX: number; clientY: number }): Point {
  const box = stage.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}

// ---- Masks. ----

function addMask(shape: ClipMask["shape"]): void {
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

function finishPath(): void {
  const points = ce.placing;
  ce.placing = null;
  if (points && points.length >= 3) createMask("path", points);
  dirty("clip");
}

function changeMask(name: string, change: (mask: ClipMask) => void, merge = ""): void {
  const id = ce.mask;
  edit(name, (clip) => {
    const mask = clip.masks?.find((one) => one.id === id);
    if (mask) change(mask);
  }, merge);
}

function deleteMask(id: string): void {
  edit("Delete mask", (clip) => {
    clip.masks = (clip.masks ?? []).filter((one) => one.id !== id);
    if (!clip.masks.length) delete clip.masks;
  });
  if (ce.mask === id) ce.mask = found()?.clip.masks?.[0]?.id ?? null;
  buildSide();
}

// ---- Painting the canvas. ----

function sourcePicture(clip: TimelineClip, width: number): ImageBitmap | undefined {
  const item = ed.media.get(clip.source);
  const at = clip.start + Math.round(timeIn(clip) * fps());
  const longest = sourceLength(item);
  let seconds = item?.kind === "image" ? 0 : sourceAt(clip, at, fps());
  if (Number.isFinite(longest)) seconds = Math.min(seconds, Math.max(0, longest - 1 / fps()));
  seconds = quantize(seconds, 1 / Math.min(ed.shuttle ? 30 : 240, item?.fps || 30));
  const size = width <= 640 ? 640 : width <= 960 ? 960 : 1280;
  const picture = frameAt(clip.source, seconds, size);
  if (picture) return picture;
  want(clip.source, seconds, size, 0);
  return nearestFrame(clip.source, seconds, size);
}

let dim: HTMLCanvasElement | null = null;

function paintStage(): void {
  const now = found();
  if (!now) return;
  const { clip } = now;
  const [g, width, height] = fit(stage);
  // A fitted view stays fitted while the canvas changes size; a drag of the frame does not refit it.
  if (ce.fitted && !held) computeFit();
  const t = timeIn(clip);
  const state = clipStateAt(clip, t);
  const geo = geometry(clip);
  const picture = sourcePicture(clip, geo.srcW * ce.zoom * (window.devicePixelRatio || 1));
  g.fillStyle = "#090b10";
  g.fillRect(0, 0, width, height);
  if (ce.show === "result") {
    // The program frame with this clip alone, as the export draws it.
    const { project } = ed;
    const k = Math.min((width - 40) / project.width, (height - 40) / project.height);
    const box = { x: (width - project.width * k) / 2, y: (height - project.height * k) / 2, k };
    g.fillStyle = "#000";
    g.fillRect(box.x, box.y, project.width * k, project.height * k);
    g.save();
    g.beginPath();
    g.rect(box.x, box.y, project.width * k, project.height * k);
    g.clip();
    drawClipPicture(g, picture ?? null, picture?.width ?? 0, picture?.height ?? 0, clip, ed.media.get(clip.source), project, box, t, { alpha: 1 });
    g.restore();
    return;
  }
  const origin = toCanvas({ x: 0, y: 0 });
  const sw = geo.srcW * ce.zoom;
  const sh = geo.srcH * ce.zoom;
  // The checkerboard shows where the picture is transparent.
  g.save();
  g.beginPath();
  g.rect(origin.x, origin.y, sw, sh);
  g.clip();
  const cell = 10;
  for (let y = Math.floor(origin.y / cell) * cell; y < origin.y + sh; y += cell) {
    for (let x = Math.floor(origin.x / cell) * cell; x < origin.x + sw; x += cell) {
      g.fillStyle = (x / cell + y / cell) % 2 === 0 ? "#1b212b" : "#141922";
      g.fillRect(x, y, cell, cell);
    }
  }
  if (picture) g.drawImage(picture, origin.x, origin.y, sw, sh);
  g.restore();
  // The masks: what they remove is dimmed.
  const masks = (clip.masks ?? []).filter((one) => one.enabled);
  if (masks.length) {
    const mw = Math.max(2, Math.min(900, Math.round(sw)));
    const mh = Math.max(2, Math.round((mw * geo.srcH) / geo.srcW));
    const featherScale = mw / geo.srcW / (geo.fit * state.scale);
    const alpha = maskAlpha(clip.masks ?? [], t, mw, mh, featherScale);
    if (alpha) {
      dim ??= document.createElement("canvas");
      dim.width = mw;
      dim.height = mh;
      const d = dim.getContext("2d")!;
      d.globalCompositeOperation = "source-over";
      d.fillStyle = ce.tab === "mask" ? "rgb(4 6 10 / 0.78)" : "rgb(4 6 10 / 0.6)";
      d.fillRect(0, 0, mw, mh);
      d.globalCompositeOperation = "destination-out";
      d.drawImage(alpha, 0, 0);
      g.drawImage(dim, origin.x, origin.y, sw, sh);
    }
  }
  // The crop: what it removes is shaded, its box has handles in Crop & Transform.
  const box = cropBox(clip, state);
  g.fillStyle = "rgb(4 6 10 / 0.55)";
  g.beginPath();
  g.rect(origin.x, origin.y, sw, sh);
  g.rect(box.right, box.top, box.left - box.right, box.bottom - box.top);
  g.fill("evenodd");
  const purple = token("--purple");
  const cyan = token("--cyan");
  // What the pointer is over, and the property row that is hot, light their handles.
  const lit = ce.hover ? (JSON.parse(ce.hover) as Handle) : null;
  const hot = ce.hotRow;
  const square = (x: number, y: number, size: number, on: boolean, tone: string) => {
    const s = on ? size + 4 : size;
    g.fillStyle = on ? "#fff" : tone;
    if (on) {
      g.shadowColor = tone;
      g.shadowBlur = 8;
    }
    g.fillRect(x - s / 2, y - s / 2, s, s);
    g.shadowBlur = 0;
  };
  if (ce.tab === "transform") {
    const cropHot = hot === "cropLeft" || hot === "cropRight" || hot === "cropTop" || hot === "cropBottom";
    g.strokeStyle = purple;
    g.lineWidth = cropHot || lit?.kind === "crop" ? 2.5 : 1.5;
    g.strokeRect(box.left, box.top, box.right - box.left, box.bottom - box.top);
    const midX = (box.left + box.right) / 2;
    const midY = (box.top + box.bottom) / 2;
    const sideOf: Record<string, string> = { cropLeft: "w", cropRight: "e", cropTop: "n", cropBottom: "s" };
    for (const [sides, x, y] of [["nw", box.left, box.top], ["ne", box.right, box.top], ["se", box.right, box.bottom], ["sw", box.left, box.bottom], ["n", midX, box.top], ["s", midX, box.bottom], ["w", box.left, midY], ["e", box.right, midY]] as const) {
      const on = (lit?.kind === "crop" && lit.sides === sides) || (hot !== null && sideOf[hot] !== undefined && sides.includes(sideOf[hot]!));
      square(x, y, 7, on, purple);
    }
    // The output frame: the part of the source the program shows.
    const frame = frameHandles(clip, state);
    g.strokeStyle = cyan;
    g.lineWidth = 1.5;
    g.beginPath();
    frame.quad.forEach((one, index) => (index ? g.lineTo(one.x, one.y) : g.moveTo(one.x, one.y)));
    g.closePath();
    g.stroke();
    // Thirds, as a framing guide.
    g.strokeStyle = "rgb(65 214 224 / 0.25)";
    g.lineWidth = 1;
    const [a, b, c, d] = frame.quad as [Point, Point, Point, Point];
    for (const f of [1 / 3, 2 / 3]) {
      g.beginPath();
      g.moveTo(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f);
      g.lineTo(d.x + (c.x - d.x) * f, d.y + (c.y - d.y) * f);
      g.moveTo(a.x + (d.x - a.x) * f, a.y + (d.y - a.y) * f);
      g.lineTo(b.x + (c.x - b.x) * f, b.y + (c.y - b.y) * f);
      g.stroke();
    }
    g.strokeStyle = cyan;
    g.beginPath();
    g.moveTo(frame.top.x, frame.top.y);
    g.lineTo(frame.rotate.x, frame.rotate.y);
    g.stroke();
    frame.quad.forEach((one, index) => square(one.x, one.y, 9, (lit?.kind === "frame-corner" && lit.index === index) || hot === "scale", cyan));
    const turning = lit?.kind === "frame-rotate" || hot === "rotation";
    g.fillStyle = turning ? "#fff" : cyan;
    if (turning) {
      g.shadowColor = cyan;
      g.shadowBlur = 8;
    }
    g.beginPath();
    g.arc(frame.rotate.x, frame.rotate.y, turning ? 7.5 : 5.5, 0, Math.PI * 2);
    g.fill();
    g.shadowBlur = 0;
    const moving = lit?.kind === "frame-move" || hot === "x" || hot === "y";
    g.fillStyle = moving ? "#fff" : cyan;
    const arm = moving ? 9 : 6;
    g.fillRect(frame.centre.x - arm, frame.centre.y - 0.75, arm * 2, 1.5);
    g.fillRect(frame.centre.x - 0.75, frame.centre.y - arm, 1.5, arm * 2);
    g.fillStyle = cyan;
    g.font = "700 10.5px Segoe UI, system-ui, sans-serif";
    g.fillText("OUTPUT", frame.quad[0]!.x + 6, frame.quad[0]!.y + 14);
  } else {
    for (const mask of clip.masks ?? []) {
      const on = mask.id === ce.mask;
      const warm = hot === `mask:${mask.id}` || (lit?.kind === "mask-pick" && lit.id === mask.id) || (on && lit?.kind === "mask-move");
      g.save();
      g.setTransform(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
      traceMask(g, mask.shape, maskPointsAt(mask, t), sw, sh, origin.x, origin.y);
      g.strokeStyle = warm ? "#fff" : on ? cyan : "rgb(226 232 240 / 0.45)";
      g.lineWidth = warm ? 2.5 : on ? 1.5 : 1;
      g.setLineDash(mask.enabled ? [] : [4, 3]);
      g.stroke();
      g.restore();
      if (!on) continue;
      maskHandlePoints(mask, t).forEach((point, index) => {
        const at = fracToCanvas(clip, point);
        square(at.x, at.y, 8, lit?.kind === "mask-point" && lit.index === index, cyan);
      });
    }
    if (ce.placing) {
      g.strokeStyle = token("--amber");
      g.fillStyle = token("--amber");
      g.lineWidth = 1.5;
      g.beginPath();
      ce.placing.forEach((point, index) => {
        const at = fracToCanvas(clip, point);
        if (index) g.lineTo(at.x, at.y);
        else g.moveTo(at.x, at.y);
      });
      g.stroke();
      ce.placing.forEach((point, index) => {
        const at = fracToCanvas(clip, point);
        g.beginPath();
        g.arc(at.x, at.y, index === 0 ? 6 : 4, 0, Math.PI * 2);
        g.fill();
      });
    }
  }
}

function paintPreview(): void {
  const now = found();
  if (!now || !preview) return;
  const { clip } = now;
  const [g, width, height] = fit(preview);
  const { project } = ed;
  const k = Math.min(width / project.width, height / project.height);
  const box = { x: (width - project.width * k) / 2, y: (height - project.height * k) / 2, k };
  g.fillStyle = "#000";
  g.fillRect(box.x, box.y, project.width * k, project.height * k);
  const picture = sourcePicture(clip, 640);
  g.save();
  g.beginPath();
  g.rect(box.x, box.y, project.width * k, project.height * k);
  g.clip();
  drawClipPicture(g, picture ?? null, picture?.width ?? 0, picture?.height ?? 0, clip, ed.media.get(clip.source), project, box, timeIn(clip), { alpha: 1 });
  g.restore();
}

// ---- The keyframe strip. ----

const GUTTER = 128;
const RULER = 18;
const THUMBS = 36;
const ROW = 16;

interface KeyRow {
  id: string;
  label: string;
  times: number[];
  eases: Ease[];
  /** The values of a property's keys; a mask's keys have shapes, not values. */
  values: number[] | null;
}

function keyRows(clip: TimelineClip): KeyRow[] {
  if (ce.tab === "mask") return (clip.masks ?? []).map((mask) => ({ id: `mask:${mask.id}`, label: mask.name, times: (mask.keys ?? []).map((key) => key.t), eases: (mask.keys ?? []).map((key) => key.ease ?? "linear"), values: null }));
  const properties: KeyedProperty[] = ["x", "y", "scale", "rotation", "rotateX", "rotateY", "perspective", "cropLeft", "cropRight", "cropTop", "cropBottom"];
  return properties.map((property) => {
    const keys = clip.keys?.[property] ?? [];
    return { id: property, label: channelNames[property], times: keys.map((key) => key[0]), eases: keys.map(easeOf), values: keys.map((key) => key[1]) };
  });
}

/** A key of the strip as a target of the key menu. */
function targetOf(rowId: string, index: number): KeyTarget {
  return rowId.startsWith("mask:") ? { clipId: ce.id, mask: rowId.slice(5), index } : { clipId: ce.id, channel: rowId as KeyedProperty, index };
}

/** Lights a property row in the panel, in the strip and on the canvas. */
function setHotRow(row: string | null): void {
  if (ce.hotRow === row) return;
  ce.hotRow = row;
  for (const one of side?.querySelectorAll<HTMLElement>("[data-row]") ?? []) one.classList.toggle("hot", one.dataset.row === row);
  tilt?.classList.toggle("hot", row === "rotateX" || row === "rotateY" || row === "perspective");
  dirty("clip");
}

function stripScale(clip: TimelineClip): number {
  const room = Math.max(40, keysCanvas.clientWidth - GUTTER - 12);
  if (!ce.strip.scale) ce.strip.scale = room / Math.max(0.1, lengthOf(clip));
  return ce.strip.scale;
}

const xAt = (clip: TimelineClip, seconds: number) => GUTTER + (seconds - ce.strip.first) * stripScale(clip);
const secondsAt = (clip: TimelineClip, x: number) => ce.strip.first + (x - GUTTER) / stripScale(clip);

function paintKeys(): void {
  const now = found();
  if (!now) return;
  const { clip } = now;
  const [g, width, height] = fit(keysCanvas);
  const length = lengthOf(clip);
  // The strip's own background is CSS, so it can brighten under the pointer.
  const right = width;
  // The pictures of the clip along its length.
  g.save();
  g.beginPath();
  g.rect(GUTTER, 0, right - GUTTER, height);
  g.clip();
  const item = ed.media.get(clip.source);
  const aspect = item?.width && item.height ? item.width / item.height : 16 / 9;
  const tile = THUMBS * aspect;
  for (let x = xAt(clip, 0); x < Math.min(right, xAt(clip, length)); x += tile) {
    if (x + tile < GUTTER) continue;
    const t = secondsAt(clip, x);
    const seconds = quantize(sourceAt(clip, clip.start + t * fps(), fps()), 0.25);
    const picture = frameAt(clip.source, seconds, 160);
    if (picture) g.drawImage(picture, x, RULER, tile, THUMBS);
    else {
      want(clip.source, seconds, 160, 2);
      g.fillStyle = "#151a22";
      g.fillRect(x, RULER, tile - 1, THUMBS);
    }
  }
  // The ruler.
  g.fillStyle = "#11151c";
  g.fillRect(GUTTER, 0, right - GUTTER, RULER);
  const pixels = stripScale(clip);
  const steps = [1 / fps(), 0.1, 0.25, 0.5, 1, 2, 5, 10, 30, 60];
  const tick = steps.find((one) => one * pixels >= 70) ?? 60;
  g.fillStyle = token("--muted");
  g.font = `10px ${token("--mono")}`;
  g.textBaseline = "middle";
  for (let t = Math.ceil(ce.strip.first / tick) * tick; xAt(clip, t) < right; t += tick) {
    const x = Math.round(xAt(clip, t)) + 0.5;
    g.fillRect(x, RULER - 6, 1, 6);
    g.fillText(tc(t * fps()), x + 3, 8);
  }
  // Past the clip's end.
  g.fillStyle = "rgb(0 0 0 / 0.55)";
  g.fillRect(xAt(clip, length), 0, right, height);
  g.restore();
  // The rows of keyframes.
  const rows = keyRows(clip);
  const top = RULER + THUMBS + 4;
  g.save();
  g.beginPath();
  g.rect(0, top, width, height - top);
  g.clip();
  rows.forEach((row, index) => {
    const y = top + index * ROW - ce.strip.scrollY;
    if (y + ROW < top || y > height) return;
    // A hot row (here or in the panel) lifts a step, and its label turns to full text colour.
    const isHot = ce.hotRow === row.id;
    g.fillStyle = isHot ? "rgb(255 255 255 / 0.09)" : index % 2 ? "rgb(255 255 255 / 0.02)" : "rgb(255 255 255 / 0.04)";
    g.fillRect(0, y, width, ROW - 1);
    const keyedRow = ce.tab === "mask" ? row.times.length > 0 : animated(clip, row.id as KeyedProperty);
    g.fillStyle = keyedRow || isHot ? token("--text") : token("--muted");
    g.font = "11px Segoe UI, system-ui, sans-serif";
    g.fillText(row.label, 10, y + ROW / 2);
    g.save();
    g.beginPath();
    g.rect(GUTTER, y, right - GUTTER, ROW);
    g.clip();
    const tone = ce.tab === "mask" ? token("--purple") : token("--cyan");
    // The curve between the keys, eased as it plays, scaled to the row.
    if (row.values && row.times.length > 1) {
      const keys = row.times.map((t, at): import("./types").Key => [t, row.values![at]!, row.eases[at]!]);
      const low = Math.min(...row.values);
      const high = Math.max(...row.values);
      const yOf = (value: number) => (high > low ? y + ROW - 3 - ((value - low) / (high - low)) * (ROW - 6) : y + ROW / 2);
      g.strokeStyle = "rgb(65 214 224 / 0.45)";
      g.lineWidth = 1;
      g.beginPath();
      const from = Math.max(GUTTER, xAt(clip, row.times[0]!));
      const to = Math.min(right, xAt(clip, row.times[row.times.length - 1]!));
      for (let px = from; px <= to; px += 2) {
        const value = evaluate(keys, secondsAt(clip, px), keys[0]![1]);
        if (px === from) g.moveTo(px, yOf(value));
        else g.lineTo(px, yOf(value));
      }
      g.stroke();
    } else if (row.times.length > 1) {
      // A mask's shape: a line between its keys, dashed where it holds.
      for (let at = 0; at < row.times.length - 1; at++) {
        g.strokeStyle = "rgb(172 122 255 / 0.5)";
        g.setLineDash(row.eases[at] === "hold" ? [3, 3] : []);
        g.beginPath();
        g.moveTo(xAt(clip, row.times[at]!), y + ROW / 2);
        g.lineTo(xAt(clip, row.times[at + 1]!), y + ROW / 2);
        g.stroke();
      }
      g.setLineDash([]);
    }
    row.times.forEach((t, keyIndex) => {
      const x = xAt(clip, t);
      const picked = ce.picked.has(`${row.id}|${keyIndex}`);
      const hovered = ce.stripHover?.row === row.id && ce.stripHover.index === keyIndex;
      g.fillStyle = picked || hovered ? "#fff" : tone;
      if (hovered) {
        g.shadowColor = tone;
        g.shadowBlur = 8;
      }
      drawKeyShape(g, x, y + ROW / 2, hovered ? 7 : 5.5, row.eases[keyIndex] ?? "linear");
      g.shadowBlur = 0;
    });
    g.restore();
  });
  g.restore();
  // The playhead.
  const x = Math.round(xAt(clip, timeIn(clip))) + 0.5;
  if (x >= GUTTER) {
    g.fillStyle = token("--red");
    g.fillRect(x - 0.5, 0, 1.5, height);
  }
  g.fillStyle = token("--red");
  g.font = `700 11px ${token("--mono")}`;
  g.fillText(tc(timeIn(clip) * fps()), 10, RULER / 2 + 1);
}

/** Which key or row is at a point of the strip. */
function stripHit(clip: TimelineClip, p: Point): { zone: "time" } | { zone: "row"; row: KeyRow; key: number } | null {
  if (p.x < GUTTER) return null;
  if (p.y < RULER + THUMBS + 4) return { zone: "time" };
  const rows = keyRows(clip);
  const index = Math.floor((p.y - RULER - THUMBS - 4 + ce.strip.scrollY) / ROW);
  const row = rows[index];
  if (!row) return null;
  const key = row.times.findIndex((t) => Math.abs(xAt(clip, t) - p.x) <= 6);
  return { zone: "row", row, key };
}

let stripHeld: null | { kind: "time" } | { kind: "key"; row: string; index: number; base: import("./types").VideoProject; x: number; moved: boolean } = null;

function keysPoint(event: { clientX: number; clientY: number }): Point {
  const box = keysCanvas.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}

function seekIn(clip: TimelineClip, seconds: number): void {
  const t = Math.min(lengthOf(clip) - 1 / fps(), Math.max(0, seconds));
  seek(clip.start + Math.round(t * fps()), false);
}

/** Moves one keyframe to a time, between its neighbours. */
function moveKey(clip: TimelineClip, rowId: string, index: number, seconds: number): void {
  const step = 1 / fps();
  const snapT = Math.round(seconds / step) * step;
  if (rowId.startsWith("mask:")) {
    const mask = clip.masks?.find((one) => `mask:${one.id}` === rowId);
    const keys = mask?.keys;
    if (!keys?.[index]) return;
    const low = index > 0 ? keys[index - 1]!.t + step : 0;
    const high = index < keys.length - 1 ? keys[index + 1]!.t - step : lengthOf(clip);
    keys[index] = { ...keys[index]!, t: Math.min(high, Math.max(low, snapT)) };
    return;
  }
  const keys = clip.keys?.[rowId as KeyedProperty];
  if (!keys?.[index]) return;
  const low = index > 0 ? keys[index - 1]![0] + step : 0;
  const high = index < keys.length - 1 ? keys[index + 1]![0] - step : lengthOf(clip);
  keys[index] = [Math.min(high, Math.max(low, snapT)), keys[index]![1]];
}

function deleteKey(rowId: string, index: number): void {
  edit("Delete keyframe", (clip) => {
    if (rowId.startsWith("mask:")) {
      const mask = clip.masks?.find((one) => `mask:${one.id}` === rowId);
      if (!mask?.keys?.[index]) return;
      const removed = mask.keys.splice(index, 1)[0]!;
      if (!mask.keys.length) {
        mask.points = removed.points;
        delete mask.keys;
      }
      return;
    }
    const property = rowId as KeyedProperty;
    const keys = clip.keys?.[property];
    if (!keys?.[index]) return;
    const removed = keys.splice(index, 1)[0]!;
    if (!keys.length) {
      setPlain(clip, property, removed[1]);
      delete clip.keys![property];
      if (!Object.keys(clip.keys!).length) delete clip.keys;
    }
  });
  ce.key = null;
}

function addKeyAt(rowId: string, seconds: number): void {
  const now = found();
  if (!now) return;
  seekIn(now.clip, seconds);
  edit("Keyframe", (clip) => {
    const t = timeIn(clip);
    if (rowId.startsWith("mask:")) {
      const mask = clip.masks?.find((one) => `mask:${one.id}` === rowId);
      if (!mask) return;
      const keys = [...(mask.keys ?? [])];
      if (keys.some((key) => Math.abs(key.t - t) < 0.5 / fps())) return;
      keys.push({ t, points: maskPointsAt(mask, t) });
      mask.keys = keys.sort((a, b) => a.t - b.t);
      return;
    }
    const property = rowId as KeyedProperty;
    if (!keyHere(clip, property)) toggleKeyAt(clip, property);
  });
}

function setupStrip(): void {
  keysCanvas.addEventListener("pointerdown", (event) => {
    const now = found();
    if (!now || event.button !== 0) return;
    const p = keysPoint(event);
    const hit = stripHit(now.clip, p);
    if (!hit) return;
    keysCanvas.setPointerCapture(event.pointerId);
    if (hit.zone === "time") {
      stripHeld = { kind: "time" };
      seekIn(now.clip, secondsAt(now.clip, p.x));
      return;
    }
    if (hit.key >= 0) {
      // Shift or Ctrl adds a key to the picked ones; a plain press picks it alone.
      const id = `${hit.row.id}|${hit.key}`;
      if (event.shiftKey || event.ctrlKey) {
        if (ce.picked.has(id)) ce.picked.delete(id);
        else ce.picked.add(id);
      } else if (!ce.picked.has(id)) ce.picked = new Set([id]);
      ce.key = { row: hit.row.id, index: hit.key };
      stripHeld = { kind: "key", row: hit.row.id, index: hit.key, base: ed.history.current(), x: p.x, moved: false };
      seekIn(now.clip, hit.row.times[hit.key]!);
    } else {
      ce.key = null;
      ce.picked.clear();
      seekIn(now.clip, secondsAt(now.clip, p.x));
    }
    dirty("clip");
  });
  keysCanvas.addEventListener("pointermove", (event) => {
    const now = found();
    if (!now) return;
    const p = keysPoint(event);
    if (!stripHeld) {
      // The row and the key under the pointer light up, here and in the panel.
      const hit = stripHit(now.clip, p);
      const hover = hit?.zone === "row" && hit.key >= 0 ? { row: hit.row.id, index: hit.key } : null;
      if (JSON.stringify(hover) !== JSON.stringify(ce.stripHover)) {
        ce.stripHover = hover;
        dirty("clip");
      }
      const rowAt = p.y >= RULER + THUMBS + 4 ? keyRows(now.clip)[Math.floor((p.y - RULER - THUMBS - 4 + ce.strip.scrollY) / ROW)] : undefined;
      setHotRow(rowAt?.id ?? null);
      keysCanvas.style.cursor = hover ? "ew-resize" : p.x >= GUTTER && p.y < RULER + THUMBS + 4 ? "pointer" : rowAt && p.x >= GUTTER ? "copy" : "";
      return;
    }
    if (stripHeld.kind === "time") {
      seekIn(now.clip, secondsAt(now.clip, p.x));
      return;
    }
    const keyHeld = stripHeld;
    if (!keyHeld.moved && Math.abs(p.x - keyHeld.x) < 3) return;
    keyHeld.moved = true;
    ed.project = structuredClone(keyHeld.base);
    const clip = found()?.clip;
    if (!clip) return;
    moveKey(clip, keyHeld.row, keyHeld.index, secondsAt(clip, p.x));
    const times = keyRows(clip).find((row) => row.id === keyHeld.row)?.times ?? [];
    seekIn(clip, times[keyHeld.index] ?? 0);
    dirty("clip", "viewer", "timeline", "inspector");
  });
  const end = () => {
    const done = stripHeld;
    stripHeld = null;
    if (done?.kind === "key" && done.moved) commit("Move keyframe", () => undefined);
  };
  keysCanvas.addEventListener("pointerup", end);
  keysCanvas.addEventListener("pointercancel", () => {
    if (stripHeld?.kind === "key" && stripHeld.moved) restore();
    stripHeld = null;
  });
  keysCanvas.addEventListener("dblclick", (event) => {
    const now = found();
    if (!now) return;
    const p = keysPoint(event);
    const hit = stripHit(now.clip, p);
    if (hit?.zone !== "row") return;
    if (hit.key >= 0) deleteKey(hit.row.id, hit.key);
    else addKeyAt(hit.row.id, secondsAt(now.clip, p.x));
  });
  keysCanvas.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    const now = found();
    if (!now) return;
    const hit = stripHit(now.clip, keysPoint(event));
    if (hit?.zone !== "row" || hit.key < 0) return;
    // The menu acts on the picked keys when the clicked one is among them.
    const id = `${hit.row.id}|${hit.key}`;
    if (!ce.picked.has(id)) ce.picked = new Set([id]);
    const targets = [...ce.picked].map((one) => {
      const cut = one.lastIndexOf("|");
      return targetOf(one.slice(0, cut), Number(one.slice(cut + 1)));
    });
    dirty("clip");
    openKeyMenu(event.clientX, event.clientY, targets, () => {
      ce.picked.clear();
      dirty("clip");
    });
  });
  keysCanvas.addEventListener("pointerleave", () => {
    ce.stripHover = null;
    if (!stripHeld) setHotRow(null);
    dirty("clip");
  });
  keysCanvas.addEventListener("wheel", (event) => {
    const now = found();
    if (!now) return;
    event.preventDefault();
    const p = keysPoint(event);
    if (event.ctrlKey || event.altKey) {
      const at = secondsAt(now.clip, p.x);
      ce.strip.scale = Math.min(4000, Math.max(4, stripScale(now.clip) * (event.deltaY > 0 ? 0.8 : 1.25)));
      ce.strip.first = Math.max(0, at - (p.x - GUTTER) / ce.strip.scale);
    } else if (p.y > RULER + THUMBS && !event.shiftKey) {
      const rows = keyRows(now.clip).length;
      ce.strip.scrollY = Math.max(0, Math.min(Math.max(0, rows * ROW - (keysCanvas.clientHeight - RULER - THUMBS - 4)), ce.strip.scrollY + event.deltaY));
    } else ce.strip.first = Math.max(0, ce.strip.first + (event.deltaY || event.deltaX) / stripScale(now.clip));
    dirty("clip");
  }, { passive: false });
}

function stripFit(): void {
  ce.strip = { ...ce.strip, first: 0, scale: 0 };
  dirty("clip");
}

// ---- The panel of numbers. ----

let fields: { input: HTMLInputElement; get: () => number; digits: number; diamond: HTMLElement | null; property: KeyedProperty | null }[] = [];

function numberRow(label: string, unit: string, get: () => number, set: (value: number) => void, options: { step: number; digits: number; drag: number; property?: KeyedProperty; row?: string }): HTMLElement {
  const { h } = ed.host;
  const input = h("input", { type: "text", className: "vce-input", spellcheck: false });
  input.inputMode = "decimal";
  input.setAttribute("aria-label", label);
  const name = h("span", { className: "vce-label", textContent: label, title: `${label} · drag to change, Shift for fine steps` });
  input.addEventListener("change", () => {
    const value = Number(input.value);
    if (Number.isFinite(value)) set(value);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    set(get() + (event.key === "ArrowUp" ? 1 : -1) * options.step * (event.shiftKey ? 10 : 1));
  });
  name.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const from = get();
    const origin = event.clientX;
    name.setPointerCapture(event.pointerId);
    name.classList.add("held");
    const move = (moved: PointerEvent) => set(from + (moved.clientX - origin) * options.drag * (moved.shiftKey ? 0.1 : 1));
    const up = () => {
      name.classList.remove("held");
      name.removeEventListener("pointermove", move);
      name.removeEventListener("pointerup", up);
      name.removeEventListener("pointercancel", up);
    };
    name.addEventListener("pointermove", move);
    name.addEventListener("pointerup", up);
    name.addEventListener("pointercancel", up);
  });
  let diamond: HTMLButtonElement | null = null;
  if (options.property) {
    const property = options.property;
    diamond = h("button", { type: "button", className: "vce-kf", title: `Add or remove a ${channelNames[property].toLowerCase()} keyframe at the playhead` });
    diamond.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2L12.8 8 8 12.8 3.2 8z"/></svg>';
    diamond.addEventListener("click", () => edit("Keyframe", (clip) => void toggleKeyAt(clip, property)));
  }
  fields.push({ input, get, digits: options.digits, diamond, property: options.property ?? null });
  const row = h("div", { className: "vce-row" }, name, h("span", { className: "vce-num" }, input, h("span", { className: "vce-unit", textContent: unit })), diamond ?? h("span"));
  const linked = options.property ?? options.row;
  if (linked) {
    // The row lights its keyframe row in the strip and its handle on the canvas.
    row.dataset.row = linked;
    row.addEventListener("pointerenter", () => setHotRow(linked));
    row.addEventListener("pointerleave", () => setHotRow(null));
  }
  if (diamond && options.property) {
    const property = options.property;
    // A right-click on the diamond opens the menu of the key at the playhead.
    diamond.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const clip = found()?.clip;
      if (!clip) return;
      const t = timeIn(clip);
      const index = (clip.keys?.[property] ?? []).findIndex((key) => Math.abs(key[0] - t) < 0.5 / fps());
      if (index < 0) {
        ed.host.say("No keyframe at the playhead · the diamond adds one");
        return;
      }
      openKeyMenu(event.clientX, event.clientY, [{ clipId: ce.id, channel: property, index }]);
    });
  }
  return row;
}

function propertyRow(property: KeyedProperty, label: string, unit: string, factor: number, step: number, digits: number, drag: number): HTMLElement {
  return numberRow(
    label,
    unit,
    () => {
      const clip = found()?.clip;
      return clip ? valueAt(clip, property, timeIn(clip)) * factor : 0;
    },
    (value) => edit(channelNames[property], (clip) => setValue(clip, property, value / factor), `${ce.id}:${property}`),
    { step, digits, drag, property },
  );
}

function group(title: string, ...rows: Node[]): HTMLElement {
  const { h } = ed.host;
  return h("section", { className: "vce-group" }, h("h3", { textContent: title }), ...rows);
}

function buildSide(): void {
  if (!root) return;
  const { h } = ed.host;
  fields = [];
  const clip = found()?.clip;
  if (!clip) return;
  const parts: Node[] = [];
  if (ce.tab === "transform") {
    parts.push(
      group("Position", propertyRow("x", "X", "%", 100, 0.1, 1, 0.2), propertyRow("y", "Y", "%", 100, 0.1, 1, 0.2)),
      group("Size and turn", propertyRow("scale", "Zoom", "%", 100, 1, 0, 0.5), propertyRow("rotation", "Rotate", "°", 1, 0.5, 1, 0.5)),
      group("3D", propertyRow("rotateX", "Tilt", "°", 1, 0.5, 1, 0.5), propertyRow("rotateY", "Turn", "°", 1, 0.5, 1, 0.5), propertyRow("perspective", "Depth", "×", 1, 0.1, 2, 0.02)),
      group("Crop", propertyRow("cropLeft", "Left", "px", 1, 2, 0, 2), propertyRow("cropRight", "Right", "px", 1, 2, 0, 2), propertyRow("cropTop", "Top", "px", 1, 2, 0, 2), propertyRow("cropBottom", "Bottom", "px", 1, 2, 0, 2)),
    );
    const reset = h("button", { type: "button", className: "lbutton", textContent: "Reset all", title: "Clear the transform, the 3D turns and the crop, with their keyframes" });
    reset.addEventListener("click", () =>
      edit("Reset Pan/Crop", (one) => {
        one.transform = { x: 0, y: 0, scale: 1, rotation: 0 };
        Object.assign(one, { cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 });
        delete one.keys;
      }),
    );
    parts.push(h("div", { className: "vce-actions" }, reset), h("p", { className: "vce-note", textContent: "Keyframes are linear for now; eased keys are planned." }));
  } else {
    const add = (shape: ClipMask["shape"], label: string) => {
      const button = h("button", { type: "button", className: "lbutton", textContent: label, title: shape === "path" ? "Click points on the picture; click the first to close" : `Add a ${label.toLowerCase()} mask` });
      button.addEventListener("click", () => addMask(shape));
      return button;
    };
    parts.push(h("div", { className: "vce-actions" }, add("rectangle", "Rectangle"), add("ellipse", "Ellipse"), add("path", "Path")));
    const list = h("div", { className: "vce-masks", role: "listbox" });
    for (const mask of clip.masks ?? []) {
      const on = mask.id === ce.mask;
      const enable = h("input", { type: "checkbox", checked: mask.enabled, title: mask.enabled ? "Turn the mask off" : "Turn the mask on" });
      enable.addEventListener("change", () => {
        ce.mask = mask.id;
        changeMask(enable.checked ? "Enable mask" : "Disable mask", (one) => (one.enabled = enable.checked));
      });
      const name = h("input", { type: "text", className: "vce-name", value: mask.name, spellcheck: false });
      name.setAttribute("aria-label", "Mask name");
      name.addEventListener("change", () => {
        ce.mask = mask.id;
        const text = name.value.trim();
        if (text) changeMask("Rename mask", (one) => (one.name = text));
      });
      const remove = h("button", { type: "button", className: "vce-x", title: `Delete ${mask.name}` });
      remove.innerHTML = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2L2 8"/></svg>';
      remove.addEventListener("click", () => deleteMask(mask.id));
      const row = h("div", { className: `vce-mask${on ? " on" : ""}`, role: "option" }, enable, h("span", { className: "vce-shape", textContent: mask.shape === "rectangle" ? "▭" : mask.shape === "ellipse" ? "◯" : "⬠" }), name, remove);
      row.setAttribute("aria-selected", String(on));
      row.dataset.row = `mask:${mask.id}`;
      row.addEventListener("pointerenter", () => setHotRow(`mask:${mask.id}`));
      row.addEventListener("pointerleave", () => setHotRow(null));
      row.addEventListener("pointerdown", (event) => {
        if (event.target instanceof HTMLInputElement || event.target instanceof HTMLButtonElement) return;
        ce.mask = mask.id;
        buildSide();
        dirty("clip");
      });
      list.append(row);
    }
    parts.push(list);
    const mask = clip.masks?.find((one) => one.id === ce.mask);
    if (mask) {
      const mode = h("select", { className: "vce-select" });
      mode.setAttribute("aria-label", "Mode");
      for (const [value, label] of [["add", "Add"], ["subtract", "Subtract"], ["intersect", "Intersect"]] as const) mode.append(h("option", { value, textContent: label, selected: mask.mode === value }));
      mode.addEventListener("change", () => changeMask("Mask mode", (one) => (one.mode = mode.value as ClipMask["mode"])));
      const invert = h("input", { type: "checkbox", checked: mask.invert });
      invert.addEventListener("change", () => changeMask(invert.checked ? "Invert mask" : "Uninvert mask", (one) => (one.invert = invert.checked)));
      const current = () => found()?.clip.masks?.find((one) => one.id === ce.mask);
      parts.push(
        group(
          mask.name,
          h("label", { className: "vce-row" }, h("span", { className: "vce-label", textContent: "Mode" }), mode, h("span")),
          h("label", { className: "vce-row" }, h("span", { className: "vce-label", textContent: "Invert" }), invert, h("span")),
          numberRow("Feather", "px", () => current()?.feather ?? 0, (value) => changeMask("Mask feather", (one) => (one.feather = Math.max(0, Math.min(400, value))), `${ce.mask}:feather`), { step: 1, digits: 0, drag: 0.5, row: `mask:${mask.id}` }),
          numberRow("Opacity", "%", () => (current()?.opacity ?? 1) * 100, (value) => changeMask("Mask opacity", (one) => (one.opacity = Math.max(0, Math.min(100, value)) / 100), `${ce.mask}:opacity`), { step: 1, digits: 0, drag: 0.5, row: `mask:${mask.id}` }),
        ),
        h("p", { className: "vce-note", textContent: mask.shape === "path" ? "Drag a point to move it; drag inside to move the mask." : "Drag a corner to size it; drag inside to move it." }),
      );
    } else if (!(clip.masks ?? []).length) parts.push(h("p", { className: "vce-note", textContent: "Masks keep part of the picture. The first adds; later ones add, subtract or intersect." }));
  }
  side.replaceChildren(h("div", { className: "vce-preview-wrap" }, preview, h("span", { textContent: "Result" })), ...parts);
  syncSide();
}

function syncSide(): void {
  const clip = found()?.clip;
  if (!clip) return;
  for (const field of fields) {
    const text = String(Number(field.get().toFixed(field.digits)));
    if (document.activeElement !== field.input && field.input.value !== text) field.input.value = text;
    if (field.diamond && field.property) {
      field.diamond.classList.toggle("on", keyHere(clip, field.property));
      field.diamond.classList.toggle("some", animated(clip, field.property));
    }
  }
  root?.querySelector<HTMLButtonElement>('[data-vce="undo"]')?.toggleAttribute("disabled", !ed.history.undoName());
  root?.querySelector<HTMLButtonElement>('[data-vce="redo"]')?.toggleAttribute("disabled", !ed.history.redoName());
  const tiltDot = tilt?.querySelector<HTMLElement>("i");
  if (tiltDot) {
    const state = clipStateAt(clip, timeIn(clip));
    tiltDot.style.transform = `translate(${(Math.max(-60, Math.min(60, state.rotateY)) / 60) * 26}px, ${(Math.max(-60, Math.min(60, -state.rotateX)) / 60) * 26}px)`;
  }
}

// ---- Building and opening. ----

function paintAll(): void {
  if (!ce.open || !root) return;
  const now = found();
  if (!now) {
    closeClipEditor();
    return;
  }
  // Playback stays inside the clip.
  const end = clipEnd(now.clip, fps());
  if (ed.shuttle !== 0 && (ed.playhead >= end || ed.playhead < now.clip.start)) {
    setShuttle(0);
    seek(Math.min(end - 1, Math.max(now.clip.start, ed.playhead)), false);
  }
  paintStage();
  paintPreview();
  paintKeys();
  syncSide();
  const head = root.querySelector(".vce-time");
  if (head) head.textContent = `${tc(timeIn(now.clip) * fps())} / ${tc(clipFrames(now.clip, fps()))}`;
}

function iconButton(label: string, svg: string, action: () => void, extra = ""): HTMLButtonElement {
  const button = ed.host.h("button", { type: "button", className: `vce-ic ${extra}`, title: label });
  button.setAttribute("aria-label", label.split(" · ")[0]!);
  button.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${svg}</svg>`;
  button.addEventListener("click", action);
  return button;
}

function setTab(tab: Tab): void {
  ce.tab = tab;
  ce.placing = null;
  ce.key = null;
  ce.strip.scrollY = 0;
  for (const button of root?.querySelectorAll<HTMLElement>(".vce-tab") ?? []) button.setAttribute("aria-selected", String(button.dataset.tab === tab));
  tilt.hidden = tab !== "transform";
  buildSide();
  dirty("clip");
}

function build(): void {
  const { h } = ed.host;
  const tabs = (["transform", "mask"] as const).map((tab) => {
    const button = h("button", { type: "button", className: "vce-tab", role: "tab", textContent: tab === "transform" ? "Crop & Transform" : "Mask", dataset: { tab } });
    button.addEventListener("click", () => setTab(tab));
    return button;
  });
  const auto = h("button", { type: "button", className: "vce-auto", title: "Auto key: a change at the playhead writes a keyframe for each property it changes", textContent: "Auto key" });
  auto.setAttribute("aria-pressed", String(ce.autoKey));
  auto.addEventListener("click", () => {
    ce.autoKey = !ce.autoKey;
    auto.setAttribute("aria-pressed", String(ce.autoKey));
  });
  const undoButton = iconButton("Undo · Ctrl+Z", '<path d="M3 8a5 5 0 1 0 1.5-3.5M3 2.5v3h3"/>', undo);
  undoButton.dataset.vce = "undo";
  const redoButton = iconButton("Redo · Ctrl+Y", '<path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3"/>', redo);
  redoButton.dataset.vce = "redo";
  const done = h("button", { type: "button", className: "button save vce-done", textContent: "Done", title: "Close the editor · Esc" });
  done.addEventListener("click", closeClipEditor);
  const name = h("b", { className: "vce-name-head" });
  const head = h("header", { className: "vce-head" }, name, h("div", { className: "vce-tabs", role: "tablist" }, ...tabs), h("span", { className: "vce-time" }), h("span", { className: "vce-gap" }), auto, undoButton, redoButton, done);
  stage = h("canvas", { className: "vce-canvas" });
  stage.setAttribute("aria-label", "The clip's picture");
  const showSeg = h("div", { className: "seg vce-show" });
  for (const [value, label] of [["source", "Source"], ["result", "Result"]] as const) {
    const button = h("button", { type: "button", textContent: label, title: value === "source" ? "The source picture with the output frame, the crop and the masks" : "The clip in the program frame" });
    button.setAttribute("aria-pressed", String(ce.show === value));
    button.addEventListener("click", () => {
      ce.show = value;
      for (const one of showSeg.children) one.setAttribute("aria-pressed", String(one === button));
      dirty("clip");
    });
    showSeg.append(button);
  }
  const viewBar = h(
    "div",
    { className: "vce-viewbar" },
    showSeg,
    iconButton("Fit", '<path d="M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5"/>', fitView),
    iconButton("100%", '<path d="M4 5l2-1.5V12M9 4.5h3v3.5H9zM9 12h3V8"/>', actualSize),
    iconButton("Zoom out", '<path d="M3 8h10"/>', () => zoomAt(0.8, { x: stage.clientWidth / 2, y: stage.clientHeight / 2 })),
    iconButton("Zoom in", '<path d="M3 8h10M8 3v10"/>', () => zoomAt(1.25, { x: stage.clientWidth / 2, y: stage.clientHeight / 2 })),
  );
  tilt = h("div", { className: "vce-tilt", title: "3D: drag sideways to turn, up and down to tilt · double-click resets" }, h("i"), h("span", { textContent: "3D" }));
  setupTilt();
  const stageWrap = h("div", { className: "vce-stage" }, stage, viewBar, tilt);
  side = h("aside", { className: "vce-side" });
  preview = h("canvas", { className: "vce-preview" });
  keysCanvas = h("canvas", { className: "vce-keys" });
  keysCanvas.setAttribute("aria-label", "Keyframes of the clip");
  const play = iconButton("Play · Space", '<path d="M4 3v10l9-5z" fill="currentColor" stroke="none"/>', togglePlay);
  const foot = h(
    "div",
    { className: "vce-footbar" },
    iconButton("Play reverse · J", '<path d="M12 3v10L3 8z" fill="currentColor" stroke="none"/>', playReverse),
    iconButton("Stop · K", '<path d="M4 4h8v8H4z" fill="currentColor" stroke="none"/>', () => setShuttle(0)),
    play,
    iconButton("Play forward faster · L", '<path d="M3 3v10l5-5zM8 3v10l5-5z" fill="currentColor" stroke="none"/>', playForward),
    h("span", { className: "vce-hint", textContent: "Double-click a row to add a keyframe, a diamond to delete it · drag diamonds to move them · Ctrl+wheel zooms" }),
    iconButton("Zoom out the keyframes", '<path d="M3 8h10"/>', () => {
      const clip = found()?.clip;
      if (clip) ce.strip.scale = Math.max(4, stripScale(clip) * 0.7);
      dirty("clip");
    }),
    iconButton("Zoom in the keyframes", '<path d="M3 8h10M8 3v10"/>', () => {
      const clip = found()?.clip;
      if (clip) ce.strip.scale = Math.min(4000, stripScale(clip) * 1.4);
      dirty("clip");
    }),
    iconButton("Fit the keyframes", '<path d="M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5"/>', stripFit),
  );
  root = h("div", { className: "vce", role: "dialog" }, head, h("div", { className: "vce-main" }, stageWrap, side), h("div", { className: "vce-foot" }, foot, keysCanvas));
  root.setAttribute("aria-label", "Pan/Crop editor");
  document.body.append(root);
  stage.addEventListener("pointerdown", onDown);
  stage.addEventListener("pointermove", onMove);
  stage.addEventListener("pointerup", onUp);
  stage.addEventListener("pointercancel", () => {
    if (held && held.handle.kind !== "view") restore();
    held = null;
  });
  stage.addEventListener("dblclick", () => {
    if (ce.placing && ce.placing.length >= 3) finishPath();
  });
  stage.addEventListener("wheel", (event) => {
    event.preventDefault();
    zoomAt(event.deltaY > 0 ? 0.85 : 1.18, canvasPoint(event));
  }, { passive: false });
  stage.addEventListener("auxclick", (event) => event.preventDefault());
  setupStrip();
  if ("ResizeObserver" in window) new ResizeObserver(() => dirty("clip")).observe(root);
}

function setupTilt(): void {
  let from: { x: number; y: number; rx: number; ry: number; base: import("./types").VideoProject; state: ClipState } | null = null;
  tilt.addEventListener("pointerdown", (event) => {
    const clip = found()?.clip;
    if (!clip || event.button !== 0) return;
    tilt.setPointerCapture(event.pointerId);
    const state = clipStateAt(clip, timeIn(clip));
    from = { x: event.clientX, y: event.clientY, rx: state.rotateX, ry: state.rotateY, base: ed.history.current(), state };
  });
  tilt.addEventListener("pointermove", (event) => {
    if (!from) return;
    const base = from;
    ed.project = structuredClone(base.base);
    const clip = found()?.clip;
    if (!clip) return;
    const fine = event.shiftKey ? 0.2 : 1;
    const ry = Math.max(-85, Math.min(85, base.ry + (event.clientX - base.x) * 0.6 * fine));
    const rx = Math.max(-85, Math.min(85, base.rx - (event.clientY - base.y) * 0.6 * fine));
    withAuto(() => writeProps(clip, { rotateX: Math.round(rx * 10) / 10, rotateY: Math.round(ry * 10) / 10 }, base.state));
    dirty("clip", "viewer", "inspector", "timeline");
  });
  tilt.addEventListener("pointerup", () => {
    if (!from) return;
    from = null;
    commit("Tilt", () => undefined);
  });
  tilt.addEventListener("dblclick", () => edit("Reset 3D", (clip) => writeProps(clip, { rotateX: 0, rotateY: 0 }, clipStateAt(clip, timeIn(clip)))));
}

function onKey(event: KeyboardEvent): void {
  if (!ce.open) return;
  const target = event.target as HTMLElement | null;
  if (document.querySelector("dialog[open]")) return;
  const typing = target instanceof HTMLInputElement && target.type !== "checkbox";
  if (typing || target instanceof HTMLSelectElement) {
    if (event.key === "Escape") target.blur();
    return;
  }
  const handled = () => {
    event.preventDefault();
    event.stopPropagation();
  };
  const key = event.key;
  const ctrl = event.ctrlKey || event.metaKey;
  if (key === "Escape") {
    handled();
    if (ce.placing) {
      ce.placing = null;
      dirty("clip");
    } else closeClipEditor();
  } else if (key === "Enter" && ce.placing) {
    handled();
    finishPath();
  } else if (ctrl && key.toLowerCase() === "z") {
    handled();
    if (event.shiftKey) redo();
    else undo();
  } else if (ctrl && key.toLowerCase() === "y") {
    handled();
    redo();
  } else if (key === " ") {
    handled();
    togglePlay();
  } else if (!ctrl && key.toLowerCase() === "j") {
    handled();
    playReverse();
  } else if (!ctrl && key.toLowerCase() === "k") {
    handled();
    setShuttle(0);
  } else if (!ctrl && key.toLowerCase() === "l") {
    handled();
    playForward();
  } else if (key === "ArrowLeft" || key === "ArrowRight") {
    handled();
    step((key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? Math.round(fps()) : 1));
  } else if ((key === "Delete" || key === "Backspace") && ce.key) {
    handled();
    deleteKey(ce.key.row, ce.key.index);
  } else if ((key === "Delete" || key === "Backspace") && ce.tab === "mask" && ce.mask) {
    handled();
    deleteMask(ce.mask);
  } else if (!ctrl && (key === "[" || key === "]")) {
    handled();
    const clip = found()?.clip;
    if (!clip) return;
    const times = [...new Set(keyRows(clip).flatMap((row) => row.times))].sort((a, b) => a - b);
    const now = timeIn(clip);
    const target = key === "]" ? times.find((t) => t > now + 1e-6) : [...times].reverse().find((t) => t < now - 1e-6);
    if (target !== undefined) seekIn(clip, target);
  } else if (!ctrl && key === "F") {
    handled();
    fitView();
  }
}

/** Opens the editor for one video clip, on a tab. */
export function openClipEditor(id: string, tab: Tab = "transform"): void {
  const now = findClip(ed.project, id);
  if (!now || now.track.kind !== "video") return;
  if (!root) build();
  ce.open = true;
  ce.id = id;
  ce.placing = null;
  ce.key = null;
  ce.strip = { first: 0, scale: 0, scrollY: 0 };
  if (!now.clip.masks?.some((mask) => mask.id === ce.mask)) ce.mask = now.clip.masks?.[0]?.id ?? null;
  if (ed.viewer !== "timeline") ed.viewer = "timeline";
  // The playhead goes onto the clip.
  if (ed.playhead < now.clip.start || ed.playhead >= clipEnd(now.clip, fps())) seek(now.clip.start, false);
  const titlebar = document.querySelector(".titlebar")?.getBoundingClientRect();
  root!.style.top = `${Math.round(titlebar?.bottom ?? 0)}px`;
  root!.hidden = false;
  root!.querySelector(".vce-name-head")!.textContent = `${ed.media.get(now.clip.source)?.name ?? now.clip.source.split(/[\\/]/).pop()} · ${now.track.name}`;
  ce.fitted = true;
  setTab(tab);
  ed.host.render();
  requestAnimationFrame(() => fitView());
}

export function closeClipEditor(): void {
  if (!ce.open) return;
  ce.open = false;
  ce.placing = null;
  setShuttle(0);
  if (root) root.hidden = true;
  dirty("timeline", "viewer", "inspector");
}

export const clipEditorOpen = () => ce.open;

export function setupClipEditor(): void {
  onPaint("clip", paintAll);
  document.addEventListener("keydown", onKey, true);
}

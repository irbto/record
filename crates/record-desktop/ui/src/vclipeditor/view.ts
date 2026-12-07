// The state of the Pan/Crop editor, its elements, and the geometry of the
// source view: the output frame on the source, canvas to source pixels, the
// fit and the zoom.

import type { TimelineClip } from "../types";
import { clipEnd, clipFrames, findClip } from "../vmodel";
import { clipStateAt, geometryOf, type ClipState } from "../vrender";
import { commit, dirty, ed } from "../vstate";

export type Tab = "transform" | "crop" | "mask";
export type Point = { x: number; y: number };

export const ce = {
  open: false,
  id: "",
  tab: "transform" as Tab,
  /** The canvas view of the source: canvas pixels per source pixel, and where the source's top left sits. */
  zoom: 1,
  panX: 0,
  panY: 0,
  fitted: true,
  /** What the canvas shows: the source (crop and masks work there) or the result (Transform works there, as the program shows it). */
  show: "result" as "source" | "result",
  /** The view each mode opens with; a pick of Source or Result is kept per mode. */
  showBy: { transform: "result", crop: "source", mask: "source" } as Record<Tab, "source" | "result">,
  /** The result view: canvas pixels per frame pixel, and where the frame's top left sits. */
  rk: 1,
  rx: 0,
  ry: 0,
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
  /** The side panel: the numbers, or the History of this clip. */
  sideTab: "props" as "props" | "history",
};

export let root: HTMLElement | null = null;
export let stage: HTMLCanvasElement;
export let keysCanvas: HTMLCanvasElement;
export let side: HTMLElement;
export let preview: HTMLCanvasElement;
export let tilt: HTMLElement;

export function setRoot(element: HTMLElement): void {
  root = element;
}

export function setStage(element: HTMLCanvasElement): void {
  stage = element;
}

export function setKeysCanvas(element: HTMLCanvasElement): void {
  keysCanvas = element;
}

export function setSide(element: HTMLElement): void {
  side = element;
}

export function setPreview(element: HTMLCanvasElement): void {
  preview = element;
}

export function setTilt(element: HTMLElement): void {
  tilt = element;
}

export function found(): { clip: TimelineClip; track: import("../types").TimelineTrack } | null {
  return ce.id ? findClip(ed.project, ce.id) : null;
}

export const fps = () => ed.project.fps;
/** Seconds from the clip start to the playhead, held inside the clip. */
export function timeIn(clip: TimelineClip): number {
  const frame = Math.min(clipEnd(clip, fps()) - 1, Math.max(clip.start, ed.playhead));
  return (frame - clip.start) / fps();
}
export const lengthOf = (clip: TimelineClip) => clipFrames(clip, fps()) / fps();

/** Runs a change with this editor's Auto key. */
export function withAuto(change: () => void): void {
  const before = ed.autoKey;
  ed.autoKey = ce.autoKey;
  try {
    change();
  } finally {
    ed.autoKey = before;
  }
}

/** One change of the clip, one step of the history; changes of a drag of the same name merge. */
export function edit(name: string, change: (clip: TimelineClip) => void, merge = ""): void {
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

export function fit(canvas: HTMLCanvasElement): [CanvasRenderingContext2D, number, number] {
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

export function geometry(clip: TimelineClip) {
  return geometryOf(ed.media.get(clip.source), ed.project);
}

/** A point of the program frame (frame pixels) in source pixels, through the 2D transform. */
export function frameToSource(clip: TimelineClip, state: ClipState, p: Point): Point {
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
export function frameQuad(clip: TimelineClip, state: ClipState): Point[] {
  const { width, height } = ed.project;
  return [
    { x: 0, y: 0 },
    { x: width, y: 0 },
    { x: width, y: height },
    { x: 0, y: height },
  ].map((corner) => frameToSource(clip, state, corner));
}

export const toCanvas = (p: Point): Point => ({ x: ce.panX + p.x * ce.zoom, y: ce.panY + p.y * ce.zoom });
export const toSource = (p: Point): Point => ({ x: (p.x - ce.panX) / ce.zoom, y: (p.y - ce.panY) / ce.zoom });

/** Where the program frame sits on the canvas in the result view. */
export const resultBox = () => ({ x: ce.rx, y: ce.ry, k: ce.rk });

/** The zoom of the view shown, as canvas pixels per pixel. */
export const viewZoom = () => (ce.show === "result" ? ce.rk : ce.zoom);

/** Fits the source and the output frame into the canvas, and draws again. */
export function fitView(): void {
  computeFit();
  dirty("clip");
}

export function computeFit(): void {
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
  ce.zoom = Math.max(1e-6, Math.min((width - 60) / Math.max(1, maxX - minX), (height - 60) / Math.max(1, maxY - minY)));
  ce.panX = (width - (maxX - minX) * ce.zoom) / 2 - minX * ce.zoom;
  ce.panY = (height - (maxY - minY) * ce.zoom) / 2 - minY * ce.zoom;
  const { project } = ed;
  ce.rk = Math.max(1e-6, Math.min((width - 40) / project.width, (height - 40) / project.height));
  ce.rx = (width - project.width * ce.rk) / 2;
  ce.ry = (height - project.height * ce.rk) / 2;
  ce.fitted = true;
}

export function zoomAt(factor: number, around: Point): void {
  if (ce.show === "result") {
    const fx = (around.x - ce.rx) / ce.rk;
    const fy = (around.y - ce.ry) / ce.rk;
    ce.rk = Math.min(1e6, Math.max(1e-6, ce.rk * factor));
    ce.rx = around.x - fx * ce.rk;
    ce.ry = around.y - fy * ce.rk;
    ce.fitted = false;
    dirty("clip");
    return;
  }
  const before = toSource(around);
  ce.zoom = Math.min(1e6, Math.max(1e-6, ce.zoom * factor));
  ce.panX = around.x - before.x * ce.zoom;
  ce.panY = around.y - before.y * ce.zoom;
  ce.fitted = false;
  dirty("clip");
}

export function actualSize(): void {
  const centre = { x: stage.clientWidth / 2, y: stage.clientHeight / 2 };
  zoomAt(1 / viewZoom(), centre);
}

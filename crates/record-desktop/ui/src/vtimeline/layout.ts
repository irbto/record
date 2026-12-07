// The layout of the timeline lane and what the pointer is over: the rows of
// the tracks, frames to pixels, the parts of a clip, the keyframes it shows,
// the hit test, snapping, and the state of the drag that runs.

import type { MediaItem, TimelineClip, TimelineTrack, VideoProject, Ease } from "../types";
import { audioTracks, clipBefore, clipEnd, clipFrames, easeOf, editPoints, videoTracks } from "../vmodel";
import type { Channel } from "../vkeys";
import { ed } from "../vstate";

export const RULER = 26;
const VIDEO_H = 58;
const AUDIO_H = 44;
const SPLIT = 8;
/** The lane has no scroll bar of its own: the overview strip under it pans and zooms. */
export const BAR = 0;
const EDGE = 7;

export interface Row {
  track: TimelineTrack;
  y: number;
  h: number;
}

export let lane: HTMLElement;
export let main: HTMLCanvasElement;
export let over: HTMLCanvasElement;
export let heads: HTMLElement;
export let bar: HTMLElement;

export function setElements(parts: { lane: HTMLElement; main: HTMLCanvasElement; over: HTMLCanvasElement; heads: HTMLElement; bar: HTMLElement }): void {
  ({ lane, main, over, heads, bar } = parts);
}

/** Sizes a canvas to its box at the pixel ratio of the screen and clears it. */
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

export const xOf = (frame: number) => (frame - ed.view.first) * ed.view.scale;
export const frameOf = (x: number) => ed.view.first + x / ed.view.scale;
export const fpsNow = () => ed.project.fps;

/** The rows of the tracks, top to bottom: the last video track first, then the audio tracks. */
export function rows(): Row[] {
  const out: Row[] = [];
  let y = RULER + 4 - ed.view.scrollY;
  for (const track of videoTracks(ed.project).reverse()) {
    out.push({ track, y, h: VIDEO_H });
    y += VIDEO_H + 2;
  }
  y += SPLIT;
  for (const track of audioTracks(ed.project)) {
    out.push({ track, y, h: AUDIO_H });
    y += AUDIO_H + 2;
  }
  return out;
}

function contentHeight(): number {
  const v = videoTracks(ed.project).length;
  const a = audioTracks(ed.project).length;
  return RULER + 4 + v * (VIDEO_H + 2) + SPLIT + a * (AUDIO_H + 2) + 8;
}

export function clampScroll(): void {
  const room = Math.max(0, contentHeight() - (lane.clientHeight - BAR));
  ed.view.scrollY = Math.min(room, Math.max(0, ed.view.scrollY));
  ed.view.first = Math.max(0, ed.view.first);
}

// ---- Drags. ----

export type Drag =
  | { kind: "scrub" }
  | { kind: "scroll"; grab: number }
  | { kind: "move"; base: VideoProject; ids: Set<string>; primary: string; x: number; y: number; moved: boolean; delta: number; shift: number; free?: boolean }
  | { kind: "trim"; base: VideoProject; id: string; side: "left" | "right"; ripple: boolean; x: number; delta: number; free?: boolean }
  | { kind: "slip"; base: VideoProject; id: string; x: number; delta: number; free?: boolean }
  | { kind: "roll"; base: VideoProject; left: string; right: string; x: number; delta: number; free?: boolean }
  | { kind: "xfade"; base: VideoProject; id: string; x: number }
  | { kind: "fade"; base: VideoProject; id: string; side: "in" | "out" }
  | { kind: "media"; item: MediaItem; row: Row | null; frame: number; insert: boolean };

export let drag: Drag | null = null;
/** What the pointer is over while no button is down. */
export let hover: { x: number; y: number; hit: Hit | null } | null = null;
/** A frame a drag snapped to, for its guide. */
export let snapLine: number | null = null;
/** The keyframe under the pointer, drawn larger and brighter. */
export let hoverKey: { x: number; y: number; ease: Ease } | null = null;

export function setDrag(next: Drag | null): void {
  drag = next;
}

export function setHover(next: typeof hover): void {
  hover = next;
}

export function setSnapLine(next: number | null): void {
  snapLine = next;
}

export function setHoverKey(next: typeof hoverKey): void {
  hoverKey = next;
}

export type Hit =
  | { zone: "ruler" }
  | { zone: "scroll" }
  | { zone: "empty"; row: Row | null }
  | { zone: "clip"; row: Row; clip: TimelineClip; part: "body" | "left" | "right" }
  | { zone: "cut"; row: Row; left: TimelineClip; right: TimelineClip }
  | { zone: "xfade"; row: Row; clip: TimelineClip }
  | { zone: "fade"; row: Row; clip: TimelineClip; side: "in" | "out" }
  | { zone: "open"; row: Row; clip: TimelineClip; tab: "transform" | "mask" }
  | { zone: "keys"; row: Row; clip: TimelineClip; t: number | null; count: number };

/**
 * The parts of a clip that take the pointer, as they are drawn: the top band
 * (a quarter of the clip's height) holds a fade handle at each end and, on a
 * video clip, the icons of the Pan/Crop editor; under it the ends trim.
 */
export function clipParts(row: Row, clip: TimelineClip) {
  const fps = fpsNow();
  const left = xOf(clip.start);
  const right = xOf(clipEnd(clip, fps));
  const top = row.y + 1;
  const band = Math.max(12, Math.round((row.h - 2) * 0.25));
  const length = clipFrames(clip, fps);
  const clampX = (x: number) => Math.min(right - 5, Math.max(left + 5, x));
  const fadeIn = { x: clampX(left + Math.min(length, clip.fadeIn * fps) * ed.view.scale), y: top + 5 };
  const fadeOut = { x: clampX(right - Math.min(length, clip.fadeOut * fps) * ed.view.scale), y: top + 5 };
  const icons: { tab: "transform" | "mask"; x: number; y: number; size: number }[] = [];
  if (row.track.kind === "video" && right - left >= 96) {
    icons.push({ tab: "transform", x: right - 46, y: top + 1, size: 14 }, { tab: "mask", x: right - 30, y: top + 1, size: 14 });
  }
  return { left, right, top, band, fadeIn, fadeOut, icons };
}

export function hitAt(x: number, y: number): Hit | null {
  const height = lane.clientHeight;
  if (y >= height - BAR) return { zone: "scroll" };
  if (y < RULER) return { zone: "ruler" };
  const row = rows().find((one) => y >= one.y && y < one.y + one.h);
  if (!row) return { zone: "empty", row: null };
  const fps = fpsNow();
  const clips = row.track.clips;
  // A transition handle sits at the foot of a cut, at the end of its transition.
  for (const clip of clips) {
    if (!clipBefore(row.track, clip, fps)) continue;
    const length = clip.transitionIn ? clip.transitionIn.seconds * fps : 0;
    const hx = xOf(clip.start + length);
    if (y >= row.y + row.h - 12 && Math.abs(x - hx) <= 6) return { zone: "xfade", row, clip };
  }
  const frame = frameOf(x);
  for (const clip of clips) {
    const left = xOf(clip.start);
    const right = xOf(clipEnd(clip, fps));
    if (x < left - EDGE || x > right + EDGE) continue;
    // The top band: the fade handles, the icons, and else the body.
    const parts = clipParts(row, clip);
    if (y < parts.top + parts.band && x >= left && x <= right) {
      if (ed.tool === "blade") return { zone: "clip", row, clip, part: "body" };
      const nearIn = Math.abs(x - parts.fadeIn.x) <= 6 || (clip.fadeIn === 0 && x - left <= 10);
      const nearOut = Math.abs(x - parts.fadeOut.x) <= 6 || (clip.fadeOut === 0 && right - x <= 10);
      if (nearIn && nearOut) return { zone: "fade", row, clip, side: x - left < right - x ? "in" : "out" };
      if (nearIn) return { zone: "fade", row, clip, side: "in" };
      if (nearOut) return { zone: "fade", row, clip, side: "out" };
      const icon = parts.icons.find((one) => x >= one.x && x < one.x + one.size && y >= one.y && y < one.y + one.size);
      if (icon) return { zone: "open", row, clip, tab: icon.tab };
      return { zone: "clip", row, clip, part: "body" };
    }
    const reach = Math.min(EDGE, (right - left) / 3);
    const before = clipBefore(row.track, clip, fps);
    if (Math.abs(x - left) <= reach) {
      if (before && ed.tool === "trim") return { zone: "cut", row, left: before, right: clip };
      if (x >= left - 1 || !before) return { zone: "clip", row, clip, part: "left" };
    }
    if (Math.abs(x - right) <= reach) {
      const after = clips.find((one) => Math.abs(one.start - clipEnd(clip, fps)) < 1e-6);
      if (after && ed.tool === "trim") return { zone: "cut", row, left: clip, right: after };
      if (x <= right + 1 || !after) return { zone: "clip", row, clip, part: "right" };
    }
    if (frame >= clip.start && frame < clipEnd(clip, fps)) {
      // The keyframe badge and dots at the foot, inside the trim edges.
      if (ed.tool !== "blade") {
        const key = keyDotAt(row, clip, x, y);
        if (key) return { zone: "keys", row, clip, ...key };
      }
      return { zone: "clip", row, clip, part: "body" };
    }
  }
  return { zone: "empty", row };
}

/** Pulls a frame to an edit point within a few pixels, while snapping is on. */
export function snap(frame: number, skip: Set<string>, extra: number[] = []): number {
  snapLine = null;
  if (!ed.snapping) return frame;
  const points = editPoints(ed.project, skip, [ed.playhead, ...extra, ...(ed.marks.in !== null ? [ed.marks.in] : []), ...(ed.marks.out !== null ? [ed.marks.out] : [])]);
  const reach = 8 / ed.view.scale;
  let best = frame;
  let distance = reach;
  for (const point of points) {
    if (Math.abs(point - frame) <= distance) {
      best = point;
      distance = Math.abs(point - frame);
    }
  }
  if (best !== frame) snapLine = best;
  return best;
}

/**
 * The keyframes a clip shows on the timeline, where they are drawn: the
 * opacity or volume keys on the level line, and the keys of the property the
 * inspector works on along the foot of a selected video clip.
 */
export function keyMarks(row: Row, clip: TimelineClip): { x: number; y: number; channel: Channel; index: number; ease: Ease }[] {
  const fps = fpsNow();
  const left = xOf(clip.start);
  const y = row.y + 1;
  const h = row.h - 2;
  const band = 15;
  const video = row.track.kind === "video";
  const out: { x: number; y: number; channel: Channel; index: number; ease: Ease }[] = [];
  const level = video ? "opacity" : "volume";
  const keys = clip[level];
  // One key is a constant level; keyframes start at two.
  if (keys.length > 1) keys.forEach((key, index) => out.push({ x: left + key[0] * fps * ed.view.scale, y: y + band + 2 + (1 - Math.min(1, key[1])) * (h - band - 4), channel: level, index, ease: easeOf(key) }));
  const property = ed.keyed;
  if (video && ed.selection.has(clip.id) && property !== "opacity" && property !== "volume") {
    (clip.keys?.[property] ?? []).forEach((key, index) => out.push({ x: left + key[0] * fps * ed.view.scale, y: y + h - 7, channel: property, index, ease: easeOf(key) }));
  }
  return out;
}

/** The keyframe under a point of the lane, if one is. */
export function keyAt(x: number, y: number): { row: Row; clip: TimelineClip; mark: ReturnType<typeof keyMarks>[number] } | null {
  for (const row of rows()) {
    if (y < row.y || y >= row.y + row.h) continue;
    for (const clip of row.track.clips) {
      const mark = keyMarks(row, clip).find((one) => Math.abs(one.x - x) <= 6 && Math.abs(one.y - y) <= 6);
      if (mark) return { row, clip, mark };
    }
  }
  return null;
}

/** A merged keyframe dot along the foot of a clip: its x, its time from the clip start, and whether it holds level keys. */
export interface KeyDot { x: number; t: number; level: boolean; picture: boolean }

/**
 * Every keyframe of a clip as dots along its foot (keys within 4 px merge),
 * and the diamond badge at its foot-left that opens the keyframe editor.
 * The dots are left out when the clip is too narrow or they crowd.
 */
export function keyDots(row: Row, clip: TimelineClip): { count: number; dots: KeyDot[]; badge: { x: number; y: number; size: number } | null } {
  const fps = fpsNow();
  const times: [number, boolean][] = [];
  for (const list of Object.values(clip.keys ?? {})) for (const key of (list ?? []) as [number, number][]) times.push([key[0], false]);
  for (const mask of clip.masks ?? []) for (const key of mask.keys ?? []) times.push([key.t, false]);
  for (const level of [clip.opacity, clip.volume]) if (level && level.length > 1) for (const key of level) times.push([key[0], true]);
  if (!times.length) return { count: 0, dots: [], badge: null };
  const left = xOf(clip.start);
  const right = xOf(clipEnd(clip, fps));
  const width = right - left;
  const top = row.y + 1;
  const h = row.h - 2;
  const size = 9;
  // The badge clears the trim edge and the transition tab at the cut.
  const inset = EDGE + 2 + (clipBefore(row.track, clip, fps) ? 6 : 0);
  const badge = width >= inset + size + 6 && h >= 26 ? { x: left + inset, y: top + h - size - 3, size } : null;
  const dots: KeyDot[] = [];
  if (width >= 40) {
    times.sort((a, b) => a[0] - b[0]);
    for (const [t, level] of times) {
      const x = left + t * fps * ed.view.scale;
      if (x < left + 2 || x > right - 2) continue;
      const last = dots[dots.length - 1];
      if (last && x - last.x <= 4) {
        if (level) last.level = true;
        else last.picture = true;
        continue;
      }
      dots.push({ x, t, level, picture: !level });
    }
    // Too crowded to read: only the badge.
    if (dots.length > width / 5) dots.length = 0;
  }
  return { count: times.length, dots, badge };
}

/** The keyframe badge or dot of a clip under a point, if one is. */
export function keyDotAt(row: Row, clip: TimelineClip, x: number, y: number): { t: number | null; count: number } | null {
  const footY = row.y + row.h - 1;
  if (y < footY - 14) return null;
  const found = keyDots(row, clip);
  if (!found.count) return null;
  const b = found.badge;
  if (b && x >= b.x - 2 && x <= b.x + b.size + 2 && y >= b.y - 2) return { t: null, count: found.count };
  if (y < footY - 8) return null;
  const dot = found.dots.find((one) => Math.abs(one.x - x) <= 4);
  return dot ? { t: dot.t, count: found.count } : null;
}

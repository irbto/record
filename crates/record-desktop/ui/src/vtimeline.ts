// The timeline of the video editor, as the edit page of a finishing suite
// has it: a ruler with timecode and markers, video tracks over audio tracks
// with their headers, clips with picture strips and sound shapes, and a
// playhead. Two canvases share the lane: the tracks, drawn when something
// changes, and over them the playhead, the guides and the drag shapes,
// drawn as often as they move. Every hit test uses the same layout as the
// drawing.

import { token } from "./draw";
import { keysOf } from "./keys";
import type { MenuEntry } from "./menu";
import type { MediaItem, TimelineClip, TimelineTrack, VideoProject } from "./types";
import { quantize, frameAt, waveOf, want } from "./vframes";
import {
  audioTracks,
  clearSpan,
  clipBefore,
  clipEnd,
  clipFrames,
  easeOf,
  editPoints,
  fadeAt,
  valueAt,
  findClip,
  levelAt,
  mapKeys,
  shiftKeys,
  shiftMaskKeys,
  sourceAt,
  sourceLength,
  timelineEnd,
  trimStartTo,
  videoTracks,
  withPartners,
} from "./vmodel";
import {
  addMarker,
  addTrack,
  addTransition,
  bladeAt,
  clipName,
  copySelection,
  cutSelection,
  deleteSelection,
  deselect,
  dropTracks,
  followTakeEnd,
  pasteAtPlayhead,
  placeMedia,
  removeTrack,
  seek,
  select,
  selectionLinked,
  setTrackFlag,
  splitAtPlayhead,
  tc,
  toggleEnabled,
  toggleLink,
  zoomBy,
} from "./vops";
import type { Ease } from "./types";
import { channelNames, drawKeyShape, type Channel } from "./vkeys";
import { openKeyMenu } from "./vkeymenu";
import { closePop, popMenu } from "./vpop";
import { canEdit, commit, dirty, ed, onPaint, restore, type Tool } from "./vstate";

export const RULER = 26;
const VIDEO_H = 58;
const AUDIO_H = 44;
const SPLIT = 8;
/** The lane has no scroll bar of its own: the overview strip under it pans and zooms. */
const BAR = 0;
const EDGE = 7;

interface Row {
  track: TimelineTrack;
  y: number;
  h: number;
}

let lane: HTMLElement;
let main: HTMLCanvasElement;
let over: HTMLCanvasElement;
let heads: HTMLElement;
let bar: HTMLElement;

/** Sizes a canvas to its box at the pixel ratio of the screen and clears it. */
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

const xOf = (frame: number) => (frame - ed.view.first) * ed.view.scale;
const frameOf = (x: number) => ed.view.first + x / ed.view.scale;
const fpsNow = () => ed.project.fps;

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

function clampScroll(): void {
  const room = Math.max(0, contentHeight() - (lane.clientHeight - BAR));
  ed.view.scrollY = Math.min(room, Math.max(0, ed.view.scrollY));
  ed.view.first = Math.max(0, ed.view.first);
}

// ---- Drags. ----

type Drag =
  | { kind: "scrub" }
  | { kind: "scroll"; grab: number }
  | { kind: "move"; base: VideoProject; ids: Set<string>; primary: string; x: number; y: number; moved: boolean; delta: number; shift: number }
  | { kind: "trim"; base: VideoProject; id: string; side: "left" | "right"; ripple: boolean; x: number; delta: number }
  | { kind: "slip"; base: VideoProject; id: string; x: number; delta: number }
  | { kind: "roll"; base: VideoProject; left: string; right: string; x: number; delta: number }
  | { kind: "xfade"; base: VideoProject; id: string; x: number }
  | { kind: "fade"; base: VideoProject; id: string; side: "in" | "out" }
  | { kind: "media"; item: MediaItem; row: Row | null; frame: number; insert: boolean };

let drag: Drag | null = null;
/** What the pointer is over while no button is down. */
let hover: { x: number; y: number; hit: Hit | null } | null = null;
/** A frame a drag snapped to, for its guide. */
let snapLine: number | null = null;
/** The keyframe under the pointer, drawn larger and brighter. */
let hoverKey: { x: number; y: number; ease: Ease } | null = null;

type Hit =
  | { zone: "ruler" }
  | { zone: "scroll" }
  | { zone: "empty"; row: Row | null }
  | { zone: "clip"; row: Row; clip: TimelineClip; part: "body" | "left" | "right" }
  | { zone: "cut"; row: Row; left: TimelineClip; right: TimelineClip }
  | { zone: "xfade"; row: Row; clip: TimelineClip }
  | { zone: "fade"; row: Row; clip: TimelineClip; side: "in" | "out" }
  | { zone: "open"; row: Row; clip: TimelineClip; tab: "transform" | "mask" };

/**
 * The parts of a clip that take the pointer, as they are drawn: the top band
 * (a quarter of the clip's height) holds a fade handle at each end and, on a
 * video clip, the icons of the Pan/Crop editor; under it the ends trim.
 */
function clipParts(row: Row, clip: TimelineClip) {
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

function hitAt(x: number, y: number): Hit | null {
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
      const after = clips.find((one) => one.start === clipEnd(clip, fps));
      if (after && ed.tool === "trim") return { zone: "cut", row, left: clip, right: after };
      if (x <= right + 1 || !after) return { zone: "clip", row, clip, part: "right" };
    }
    if (frame >= clip.start && frame < clipEnd(clip, fps)) return { zone: "clip", row, clip, part: "body" };
  }
  return { zone: "empty", row };
}

/** Pulls a frame to an edit point within a few pixels, while snapping is on. */
function snap(frame: number, skip: Set<string>, extra: number[] = []): number {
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

function fromBase(base: VideoProject): VideoProject {
  ed.project = structuredClone(base);
  return ed.project;
}

/** Moves clips by frames and video or audio tracks; what they land on is overwritten. */
function applyMove(state: Extract<Drag, { kind: "move" }>): void {
  const project = fromBase(state.base);
  const fps = project.fps;
  const primary = findClip(project, state.primary);
  if (!primary) return;
  const kind = primary.track.kind;
  const lists = { video: videoTracks(project), audio: audioTracks(project) };
  const moving: { clip: TimelineClip; target: TimelineTrack }[] = [];
  for (const id of state.ids) {
    const found = findClip(project, id);
    if (!found) continue;
    let target = found.track;
    if (found.track.kind === kind && state.shift) {
      const list = lists[kind];
      const at = Math.min(list.length - 1, Math.max(0, list.indexOf(found.track) + state.shift));
      if (!list[at]!.locked) target = list[at]!;
    }
    found.track.clips = found.track.clips.filter((one) => one !== found.clip);
    moving.push({ clip: found.clip, target });
  }
  const earliest = Math.min(...moving.map((one) => one.clip.start));
  const delta = Math.max(-earliest, state.delta);
  for (const one of moving) one.clip.start += delta;
  for (const one of moving) {
    clearSpan(one.target, one.clip.start, clipEnd(one.clip, fps), fps, state.ids);
    one.target.clips.push(one.clip);
  }
  for (const track of project.tracks) track.clips.sort((first, second) => first.start - second.start);
}

/** The frames an edge may move: the limits of every clip that moves with it. */
function applyTrim(state: Extract<Drag, { kind: "trim" }>): void {
  const project = fromBase(state.base);
  const fps = project.fps;
  const ids = ed.linked ? withPartners(project, [state.id]) : new Set([state.id]);
  const found = [...ids].map((id) => findClip(project, id)).filter((one): one is NonNullable<typeof one> => one !== null && !one.track.locked);
  let low = -Infinity;
  let high = Infinity;
  for (const { track, clip } of found) {
    const length = clipFrames(clip, fps);
    const longest = sourceLength(ed.media.get(clip.source));
    const end = clip.start + length;
    if (state.side === "right") {
      low = Math.max(low, 1 - length);
      if (Number.isFinite(longest)) high = Math.min(high, Math.floor(((longest - clip.inSeconds) / clip.speed) * fps) - length);
      if (!state.ripple) {
        const next = track.clips.filter((one) => one.start >= end && one !== clip).reduce((least, one) => Math.min(least, one.start), Infinity);
        high = Math.min(high, next - end);
      }
    } else {
      high = Math.min(high, length - 1);
      low = Math.max(low, -Math.floor((clip.inSeconds / clip.speed) * fps));
      if (!state.ripple) {
        const before = track.clips.filter((one) => one !== clip && clipEnd(one, fps) <= clip.start).reduce((most, one) => Math.max(most, clipEnd(one, fps)), 0);
        low = Math.max(low, before - clip.start);
      }
    }
  }
  const delta = Math.round(Math.min(high, Math.max(low, state.delta)));
  for (const { track, clip } of found) {
    const length = clipFrames(clip, fps);
    const end = clip.start + length;
    const later = track.clips.filter((one) => one !== clip && one.start >= end);
    if (state.side === "right") {
      clip.outSeconds = clip.inSeconds + ((length + delta) / fps) * clip.speed;
      if (state.ripple) for (const one of later) one.start += delta;
    } else if (state.ripple) {
      // A ripple of the head keeps the start and pulls what follows.
      clip.inSeconds += (delta / fps) * clip.speed;
      mapKeys(clip, (keys) => shiftKeys(keys, -delta / fps));
      shiftMaskKeys(clip, -delta / fps);
      for (const one of later) one.start -= delta;
    } else trimStartTo(clip, clip.start + delta, fps);
  }
}

function applySlip(state: Extract<Drag, { kind: "slip" }>): void {
  const project = fromBase(state.base);
  const fps = project.fps;
  const ids = ed.linked ? withPartners(project, [state.id]) : new Set([state.id]);
  const found = [...ids].map((id) => findClip(project, id)).filter((one): one is NonNullable<typeof one> => one !== null && !one.track.locked);
  // Dragging right shows earlier source, as a slip does.
  let seconds = -state.delta / fps;
  for (const { clip } of found) {
    const longest = sourceLength(ed.media.get(clip.source));
    const span = clip.outSeconds - clip.inSeconds;
    const shift = seconds * clip.speed;
    const lowest = -clip.inSeconds;
    const highest = Number.isFinite(longest) ? longest - span - clip.inSeconds : Infinity;
    const allowed = Math.min(highest, Math.max(lowest, shift));
    seconds = allowed / clip.speed;
  }
  for (const { clip } of found) {
    clip.inSeconds += seconds * clip.speed;
    clip.outSeconds += seconds * clip.speed;
  }
}

function applyRoll(state: Extract<Drag, { kind: "roll" }>): void {
  const project = fromBase(state.base);
  const fps = project.fps;
  const pairs: [TimelineClip, TimelineClip][] = [];
  const left = findClip(project, state.left);
  const right = findClip(project, state.right);
  if (!left || !right || left.track.locked) return;
  pairs.push([left.clip, right.clip]);
  // Linked sound that is cut at the same place rolls along.
  if (ed.linked && left.clip.link && right.clip.link) {
    for (const track of project.tracks) {
      if (track === left.track || track.locked) continue;
      const a = track.clips.find((one) => one.link === left.clip.link);
      const b = track.clips.find((one) => one.link === right.clip.link);
      if (a && b && clipEnd(a, fps) === b.start) pairs.push([a, b]);
    }
  }
  let low = -Infinity;
  let high = Infinity;
  for (const [a, b] of pairs) {
    const longest = sourceLength(ed.media.get(a.source));
    low = Math.max(low, 1 - clipFrames(a, fps), -Math.floor((b.inSeconds / b.speed) * fps));
    high = Math.min(high, clipFrames(b, fps) - 1);
    if (Number.isFinite(longest)) high = Math.min(high, Math.floor(((longest - a.outSeconds) / a.speed) * fps));
  }
  const delta = Math.round(Math.min(high, Math.max(low, state.delta)));
  for (const [a, b] of pairs) {
    a.outSeconds += (delta / fps) * a.speed;
    trimStartTo(b, b.start + delta, fps);
  }
}

function applyXfade(state: Extract<Drag, { kind: "xfade" }>, x: number): void {
  const project = fromBase(state.base);
  const fps = project.fps;
  const ids = ed.linked ? withPartners(project, [state.id]) : new Set([state.id]);
  const clip = findClip(project, state.id)?.clip;
  if (!clip) return;
  const frames = Math.round(Math.max(0, Math.min(clipFrames(clip, fps), frameOf(x) - clip.start)));
  for (const id of ids) {
    const found = findClip(project, id);
    if (!found || found.track.locked || !clipBefore(found.track, found.clip, fps)) continue;
    if (frames < 2) delete found.clip.transitionIn;
    else found.clip.transitionIn = { kind: found.clip.transitionIn?.kind ?? "crossfade", seconds: frames / fps };
  }
}

// ---- Pointer. ----

function point(event: { clientX: number; clientY: number }): { x: number; y: number } {
  const box = over.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}

const cursors: Record<string, string> = { ruler: "pointer", scroll: "grab", left: "ew-resize", right: "ew-resize", cut: "col-resize", xfade: "ew-resize", open: "pointer" };

function cursorFor(hit: Hit | null): string {
  if (!hit) return "default";
  // A fade handle: the cursor leans the way the ramp does.
  if (hit.zone === "fade") return hit.side === "in" ? "nesw-resize" : "nwse-resize";
  if (hit.zone === "clip") {
    if (ed.tool === "blade") return "crosshair";
    if (hit.part !== "body") return cursors[hit.part]!;
    return ed.tool === "trim" ? "ew-resize" : "default";
  }
  return cursors[hit.zone] ?? "default";
}

function scrubTo(x: number): void {
  seek(Math.max(0, Math.round(ed.snapping ? snap(frameOf(x), new Set()) : frameOf(x))), false);
  if (ed.viewer === "source") ed.viewer = "timeline";
}

function onDown(event: PointerEvent): void {
  closePop();
  if (event.button === 2) return;
  if (event.button !== 0) return;
  const { x, y } = point(event);
  const hit = hitAt(x, y);
  if (!hit) return;
  over.setPointerCapture(event.pointerId);
  const base = ed.history.current();
  if (hit.zone === "ruler") {
    drag = { kind: "scrub" };
    scrubTo(x);
  } else if (hit.zone === "scroll") {
    const end = Math.max(timelineEnd(ed.project), frameOf(lane.clientWidth));
    const thumbX = (ed.view.first / end) * lane.clientWidth;
    const thumbW = Math.max(24, (lane.clientWidth / ed.view.scale / end) * lane.clientWidth);
    drag = { kind: "scroll", grab: x >= thumbX && x <= thumbX + thumbW ? x - thumbX : thumbW / 2 };
    onMove(event);
  } else if (hit.zone === "empty") {
    deselect();
  } else if (hit.zone === "xfade") {
    if (hit.row.track.locked) return;
    drag = { kind: "xfade", base, id: hit.clip.id, x };
  } else if (hit.zone === "cut") {
    if (hit.row.track.locked) return;
    drag = { kind: "roll", base, left: hit.left.id, right: hit.right.id, x, delta: 0 };
  } else if (hit.zone === "fade") {
    if (!ed.selection.has(hit.clip.id)) select([hit.clip.id]);
    if (hit.row.track.locked) return;
    drag = { kind: "fade", base, id: hit.clip.id, side: hit.side };
  } else if (hit.zone === "open") {
    if (!ed.selection.has(hit.clip.id)) select([hit.clip.id]);
    barActions.openClipEditor(hit.clip.id, hit.tab);
    return;
  } else if (hit.zone === "clip") {
    const { clip, row } = hit;
    if (ed.tool === "blade") {
      bladeAt(row.track, Math.round(snap(frameOf(x), new Set())));
      snapLine = null;
      return;
    }
    if (!ed.selection.has(clip.id) || event.shiftKey || event.ctrlKey) {
      if ((event.shiftKey || event.ctrlKey) && ed.selection.has(clip.id)) {
        for (const id of ed.linked ? withPartners(ed.project, [clip.id]) : [clip.id]) ed.selection.delete(id);
        dirty("timeline", "inspector", "viewer");
        return;
      }
      select([clip.id], event.shiftKey || event.ctrlKey);
    } else {
      ed.focus = clip.id;
      dirty("inspector", "viewer");
    }
    if (row.track.locked) return;
    if (hit.part !== "body") drag = { kind: "trim", base, id: clip.id, side: hit.part, ripple: ed.tool === "trim" || event.ctrlKey, x, delta: 0 };
    else if (ed.tool === "trim") drag = { kind: "slip", base, id: clip.id, x, delta: 0 };
    else drag = { kind: "move", base, ids: new Set([...ed.selection].filter((id) => !findClip(ed.project, id)?.track.locked)), primary: clip.id, x, y, moved: false, delta: 0, shift: 0 };
  }
  dirty("timeline", "over");
}

function onMove(event: PointerEvent): void {
  const { x, y } = point(event);
  if (!drag) {
    const hit = hitAt(x, y);
    // A keyframe under the pointer lights up; its menu is a right-click away.
    const key = keyAt(x, y);
    hoverKey = key ? { x: key.mark.x, y: key.mark.y, ease: key.mark.ease } : null;
    over.style.cursor = key ? "context-menu" : cursorFor(hit);
    hover = { x, y, hit };
    dirty("over");
    return;
  }
  const fps = fpsNow();
  switch (drag.kind) {
    case "scrub":
      scrubTo(x);
      break;
    case "scroll": {
      const end = Math.max(timelineEnd(ed.project), frameOf(lane.clientWidth));
      ed.view.first = Math.max(0, ((x - drag.grab) / Math.max(1, lane.clientWidth)) * end);
      dirty("timeline", "over");
      break;
    }
    case "move": {
      if (!drag.moved && Math.abs(x - drag.x) < 3 && Math.abs(y - drag.y) < 4) return;
      drag.moved = true;
      const primary = findClip(drag.base, drag.primary);
      if (!primary) return;
      const raw = (x - drag.x) / ed.view.scale;
      const start = primary.clip.start + raw;
      const length = clipFrames(primary.clip, fps);
      const head = snap(start, drag.ids);
      const headLine = snapLine;
      const tail = snap(start + length, drag.ids);
      const tailLine = snapLine;
      // The edge nearer its snap point wins.
      let delta = raw;
      snapLine = null;
      if (headLine !== null && (tailLine === null || Math.abs(head - start) <= Math.abs(tail - start - length))) {
        delta = head - primary.clip.start;
        snapLine = headLine;
      } else if (tailLine !== null) {
        delta = tail - length - primary.clip.start;
        snapLine = tailLine;
      }
      drag.delta = Math.round(delta);
      // Up and down move between tracks of the clip's kind; video lists run upwards.
      const rowsNow = rows();
      const row = rowsNow.find((one) => y >= one.y && y < one.y + one.h);
      const list = primary.track.kind === "video" ? videoTracks(drag.base) : audioTracks(drag.base);
      const from = list.findIndex((one) => one.id === primary.track.id);
      if (row && row.track.kind === primary.track.kind) {
        const to = (primary.track.kind === "video" ? videoTracks(ed.project) : audioTracks(ed.project)).findIndex((one) => one.id === row.track.id);
        drag.shift = to - from;
      }
      applyMove(drag);
      break;
    }
    case "trim": {
      const found = findClip(drag.base, drag.id);
      if (!found) return;
      const edge = drag.side === "left" ? found.clip.start : clipEnd(found.clip, fps);
      const target = snap(edge + (x - drag.x) / ed.view.scale, withPartners(drag.base, [drag.id]));
      drag.delta = Math.round(target - edge);
      applyTrim(drag);
      seek(drag.side === "left" ? edge + (drag.ripple ? 0 : drag.delta) : edge + drag.delta - 1, false);
      break;
    }
    case "slip":
      drag.delta = Math.round((x - drag.x) / ed.view.scale);
      applySlip(drag);
      break;
    case "roll": {
      const left = findClip(drag.base, drag.left);
      if (!left) return;
      const cut = clipEnd(left.clip, fps);
      drag.delta = Math.round(snap(cut + (x - drag.x) / ed.view.scale, new Set([drag.left, drag.right])) - cut);
      applyRoll(drag);
      seek(cut + drag.delta, false);
      break;
    }
    case "xfade":
      applyXfade(drag, x);
      break;
    case "fade":
      applyFade(drag, x);
      break;
    case "media":
      break;
  }
  dirty("timeline", "over", "viewer", "inspector");
}

/** Sets a fade from where the handle is: whole frames, and never past the other fade. */
function applyFade(state: Extract<Drag, { kind: "fade" }>, x: number): void {
  const project = fromBase(state.base);
  const fps = project.fps;
  const clip = findClip(project, state.id)?.clip;
  if (!clip) return;
  const length = clipFrames(clip, fps);
  const frames = Math.round(state.side === "in" ? frameOf(x) - clip.start : clip.start + length - frameOf(x));
  const room = length - Math.round((state.side === "in" ? clip.fadeOut : clip.fadeIn) * fps);
  const seconds = Math.max(0, Math.min(room, frames)) / fps;
  if (state.side === "in") clip.fadeIn = seconds;
  else clip.fadeOut = seconds;
}

const dragNames: Record<string, string> = { move: "Move", trim: "Trim", slip: "Slip", roll: "Roll", xfade: "Transition" };

function onUp(): void {
  const done = drag;
  drag = null;
  snapLine = null;
  if (!done) return;
  if (done.kind === "move" && !done.moved) {
    restore();
    return;
  }
  if (done.kind === "fade") commit(done.side === "in" ? "Fade in" : "Fade out", () => undefined);
  else if (done.kind === "trim" && done.ripple) commit("Ripple trim", () => undefined);
  else if (dragNames[done.kind]) commit(dragNames[done.kind]!, () => undefined);
  dirty("timeline", "over");
}

function cancelDrag(): boolean {
  if (!drag) return false;
  const kind = drag.kind;
  drag = null;
  snapLine = null;
  if (kind !== "scrub" && kind !== "scroll" && kind !== "media") restore();
  dirty("timeline", "over");
  return true;
}

function onWheel(event: WheelEvent): void {
  event.preventDefault();
  const { x } = point(event);
  if (event.ctrlKey || event.altKey) {
    zoomBy(event.deltaY > 0 ? 1.25 : 0.8, frameOf(x));
    return;
  }
  if (event.shiftKey) {
    ed.view.scrollY += event.deltaY || event.deltaX;
  } else {
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    ed.view.first = Math.max(0, ed.view.first + delta / ed.view.scale);
  }
  clampScroll();
  dirty("timeline", "over");
}

function clipMenu(clip: TimelineClip, track: TimelineTrack): MenuEntry[] {
  const linked = selectionLinked();
  return [
    { label: "Cut", key: keysOf("cut"), run: cutSelection },
    { label: "Copy", key: keysOf("copy"), run: () => void copySelection() },
    { label: "Paste", key: keysOf("paste"), enabled: ed.clipboard.length > 0, run: pasteAtPlayhead },
    "separator",
    { label: "Delete", key: keysOf("deleteClip"), enabled: !track.locked, run: () => deleteSelection(false) },
    { label: "Ripple delete", key: keysOf("rippleDelete"), enabled: !track.locked, run: () => deleteSelection(true) },
    { label: "Split at playhead", key: keysOf("split"), run: splitAtPlayhead },
    "separator",
    { label: clip.enabled ? "Disable clip" : "Enable clip", key: "D", run: toggleEnabled },
    { label: linked ? "Unlink" : "Link", run: toggleLink },
    { label: "Cross dissolve from the clip before", enabled: Boolean(clipBefore(track, clip, fpsNow())), run: () => addTransition("crossfade") },
    { label: "Dip to black", run: () => addTransition("dipToBlack") },
    "separator",
    { label: "Open in source viewer", run: () => matchFrame(clip) },
  ];
}

/** Shows the file of a clip in the source viewer, with its in and out marked. */
export function matchFrame(clip: TimelineClip): void {
  const at = Math.min(clipEnd(clip, fpsNow()) - 1, Math.max(clip.start, ed.playhead));
  ed.source = { path: clip.source, seconds: sourceAt(clip, at, fpsNow()), in: clip.inSeconds, out: clip.outSeconds };
  ed.viewer = "source";
  ed.host.render();
}

/**
 * The keyframes a clip shows on the timeline, where they are drawn: the
 * opacity or volume keys on the level line, and the keys of the property the
 * inspector works on along the foot of a selected video clip.
 */
function keyMarks(row: Row, clip: TimelineClip): { x: number; y: number; channel: Channel; index: number; ease: Ease }[] {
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
function keyAt(x: number, y: number): { row: Row; clip: TimelineClip; mark: ReturnType<typeof keyMarks>[number] } | null {
  for (const row of rows()) {
    if (y < row.y || y >= row.y + row.h) continue;
    for (const clip of row.track.clips) {
      const mark = keyMarks(row, clip).find((one) => Math.abs(one.x - x) <= 6 && Math.abs(one.y - y) <= 6);
      if (mark) return { row, clip, mark };
    }
  }
  return null;
}

function onContext(event: MouseEvent): void {
  event.preventDefault();
  const { x, y } = point(event);
  // A keyframe: its ease, a hold, its value, delete.
  const key = keyAt(x, y);
  if (key) {
    if (!ed.selection.has(key.clip.id)) select([key.clip.id]);
    openKeyMenu(event.clientX, event.clientY, [{ clipId: key.clip.id, channel: key.mark.channel, index: key.mark.index }]);
    return;
  }
  const hit = hitAt(x, y);
  if (hit?.zone === "clip") {
    if (!ed.selection.has(hit.clip.id)) select([hit.clip.id]);
    popMenu(event.clientX, event.clientY, clipMenu(hit.clip, hit.row.track));
  } else if (hit?.zone === "empty" || hit?.zone === "ruler") {
    popMenu(event.clientX, event.clientY, [
      { label: "Paste at playhead", key: keysOf("paste"), enabled: ed.clipboard.length > 0, run: pasteAtPlayhead },
      { label: "Add marker", key: keysOf("addMarker"), run: addMarker },
      "separator",
      { label: "Add video track", run: () => addTrack("video") },
      { label: "Add audio track", run: () => addTrack("audio") },
    ]);
  }
}

// ---- A file dragged from the media pool. ----

let ghost: HTMLElement | null = null;

/** Starts dragging a file from the pool once the pointer moved a little. Answers when the drag ends. */
export function dragMedia(item: MediaItem, down: PointerEvent): void {
  const start = { x: down.clientX, y: down.clientY };
  let started = false;
  const move = (event: PointerEvent) => {
    if (!started) {
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) return;
      started = true;
      ghost = ed.host.h("div", { className: "vt-ghost" }, ed.host.h("b", { textContent: item.name }), ed.host.h("span", { textContent: "" }));
      document.body.append(ghost);
      drag = { kind: "media", item, row: null, frame: 0, insert: false };
    }
    if (!ghost || drag?.kind !== "media") return;
    ghost.style.left = `${event.clientX + 12}px`;
    ghost.style.top = `${event.clientY + 10}px`;
    const box = over.getBoundingClientRect();
    const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
    const { x, y } = point(event);
    drag.row = inside ? (rows().find((one) => y >= one.y && y < one.y + one.h) ?? null) : null;
    drag.insert = event.ctrlKey;
    drag.frame = Math.max(0, Math.round(snap(frameOf(x), new Set())));
    ghost.querySelector("span")!.textContent = drag.row ? `${drag.insert ? "Insert" : "Overwrite"} at ${tc(drag.frame)} on ${drag.row.track.name}${drag.insert ? "" : " · Ctrl inserts"}` : "Drop on a track";
    ghost.classList.toggle("ok", Boolean(drag.row));
    dirty("over");
  };
  const up = () => {
    document.removeEventListener("pointermove", move, true);
    document.removeEventListener("pointerup", up, true);
    document.removeEventListener("pointercancel", up, true);
    ghost?.remove();
    ghost = null;
    const done = drag?.kind === "media" ? drag : null;
    drag = null;
    snapLine = null;
    dirty("over");
    if (!done?.row) return;
    const tracks = dropTracks(done.row.track);
    placeMedia(done.item, done.insert ? "insert" : "overwrite", { frame: done.frame, ...pick(tracks) });
    if (ed.viewer !== "live") ed.viewer = "timeline";
    ed.host.render();
  };
  document.addEventListener("pointermove", move, true);
  document.addEventListener("pointerup", up, true);
  document.addEventListener("pointercancel", up, true);
}

const pick = (tracks: { video: TimelineTrack | undefined; audio: TimelineTrack | undefined }) => ({ ...(tracks.video ? { video: tracks.video } : {}), ...(tracks.audio ? { audio: tracks.audio } : {}) });

// ---- Drawing. ----

const colors = () => ({
  video: "#26314a",
  videoHead: "#33416a",
  audio: "#173a33",
  audioHead: "#1f4d43",
  cyan: token("--cyan"),
  green: token("--green"),
  amber: token("--amber"),
  red: token("--red"),
  purple: token("--purple"),
  muted: token("--muted"),
  text: token("--text"),
  dim: token("--dim"),
});

/** A step of the ruler, in frames, with at least `pixels` between labels. */
function rulerStep(pixels: number): number {
  const fps = fpsNow();
  const steps = [1, 2, 5, 10, Math.round(fps / 2), fps, fps * 2, fps * 5, fps * 10, fps * 15, fps * 30, fps * 60, fps * 120, fps * 300, fps * 600, fps * 1800, fps * 3600];
  return steps.find((step) => step * ed.view.scale >= pixels) ?? steps[steps.length - 1]!;
}

function paintMain(): void {
  const [g, width, height] = fit(main);
  ed.view.width = width;
  clampScroll();
  const c = colors();
  g.fillStyle = "#0b0e13";
  g.fillRect(0, 0, width, height);
  const list = rows();
  // The tracks.
  g.save();
  g.beginPath();
  g.rect(0, RULER, width, height - RULER - BAR);
  g.clip();
  for (const row of list) {
    g.fillStyle = row.track.kind === "video" ? "rgb(255 255 255 / 0.025)" : "rgb(255 255 255 / 0.018)";
    g.fillRect(0, row.y, width, row.h);
    if (row.track.locked) {
      g.fillStyle = "rgb(255 255 255 / 0.03)";
      for (let x = -row.h; x < width; x += 10) {
        g.beginPath();
        g.moveTo(x, row.y + row.h);
        g.lineTo(x + row.h, row.y);
        g.lineTo(x + row.h + 4, row.y);
        g.lineTo(x + 4, row.y + row.h);
        g.fill();
      }
    }
  }
  // The marked span over the tracks.
  if (ed.marks.in !== null || ed.marks.out !== null) {
    const from = xOf(ed.marks.in ?? 0);
    const to = ed.marks.out !== null ? xOf(ed.marks.out) : width;
    g.fillStyle = "rgb(65 214 224 / 0.05)";
    g.fillRect(from, RULER, to - from, height);
  }
  for (const row of list) for (const clip of row.track.clips) paintClip(g, row, clip, c, width);
  g.restore();

  // The ruler.
  // The ruler is a raised band; no line sets it apart.
  g.fillStyle = "#141922";
  g.fillRect(0, 0, width, RULER);
  const step = rulerStep(86);
  const minor = Math.max(1, rulerStep(12));
  const first = Math.floor(ed.view.first / minor) * minor;
  g.font = `10.5px ${token("--mono")}`;
  g.textBaseline = "middle";
  for (let frame = first; xOf(frame) < width; frame += minor) {
    const x = Math.round(xOf(frame)) + 0.5;
    const major = frame % step === 0;
    g.fillStyle = major ? c.muted : "#3a4456";
    g.fillRect(x, major ? RULER - 12 : RULER - 5, 1, major ? 11 : 4);
    if (major) {
      g.fillStyle = c.muted;
      g.fillText(tc(frame), x + 4, 9);
    }
  }
  // The marked span: the ruler tinted between in and out, with a small flag at each mark.
  if (ed.marks.in !== null || ed.marks.out !== null) {
    g.fillStyle = "rgb(65 214 224 / 0.14)";
    const from = xOf(ed.marks.in ?? 0);
    const to = ed.marks.out !== null ? xOf(ed.marks.out) : width;
    g.fillRect(from, 0, to - from, RULER);
  }
  for (const [frame, side] of [[ed.marks.in, 1], [ed.marks.out, -1]] as const) {
    if (frame === null) continue;
    const x = xOf(frame);
    g.fillStyle = c.cyan;
    g.beginPath();
    g.moveTo(x, RULER - 13);
    g.lineTo(x + 7 * side, RULER - 13);
    g.lineTo(x, RULER - 4);
    g.closePath();
    g.fill();
  }
  // The markers.
  for (const marker of ed.project.markers) {
    const x = xOf(marker.frame);
    if (x < -8 || x > width + 8) continue;
    g.fillStyle = token(`--${marker.color}`) || c.cyan;
    g.beginPath();
    g.moveTo(x - 5, 13);
    g.lineTo(x + 5, 13);
    g.lineTo(x + 5, 19);
    g.lineTo(x, 24);
    g.lineTo(x - 5, 19);
    g.closePath();
    g.fill();
  }
  renderHeads(list);
  dirty("overview");
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  g.beginPath();
  g.roundRect(x, y, Math.max(0, w), Math.max(0, h), Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
}

/** The step of the times of the strip pictures, so near zooms share pictures. */
function niceStep(seconds: number): number {
  for (const step of [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]) if (step >= seconds) return step;
  return 600;
}

function paintClip(g: CanvasRenderingContext2D, row: Row, clip: TimelineClip, c: ReturnType<typeof colors>, width: number): void {
  const fps = fpsNow();
  const left = xOf(clip.start);
  const right = xOf(clipEnd(clip, fps));
  if (right < -2 || left > width + 2) return;
  const x = Math.max(-4, left);
  const w = Math.min(width + 4, right) - x;
  const y = row.y + 1;
  const h = row.h - 2;
  const video = row.track.kind === "video";
  const selected = ed.selection.has(clip.id);
  const off = !clip.enabled || (video ? row.track.hidden : row.track.muted);
  const item = ed.media.get(clip.source);
  g.save();
  g.globalAlpha = off ? 0.45 : 1;
  roundRect(g, left + 0.5, y, right - left - 1, h, 4);
  g.fillStyle = video ? c.video : c.audio;
  g.fill();
  g.save();
  g.clip();
  const band = 15;
  // The picture strip.
  if (video && w > 6) {
    const aspect = item && item.width && item.height ? item.width / item.height : 16 / 9;
    const tile = Math.max(24, (h - band) * aspect);
    const frames = tile / ed.view.scale;
    const step = niceStep((frames / fps) * clip.speed);
    const firstTile = Math.max(0, Math.floor((x - left) / tile));
    for (let k = firstTile; left + k * tile < Math.min(width, right); k++) {
      const tx = left + k * tile;
      const seconds = quantize(sourceAt(clip, clip.start + k * frames, fps), step);
      const picture = frameAt(clip.source, seconds, 160);
      if (picture) g.drawImage(picture, tx, y + band, tile, h - band);
      else want(clip.source, seconds, 160, 2);
    }
    g.fillStyle = "rgb(0 0 0 / 0.18)";
    g.fillRect(x, y + band, w, h - band);
  }
  // The sound shape.
  if (!video && w > 2) {
    const bins = waveOf(clip.source);
    const length = item?.seconds ?? 0;
    if (bins && length > 0) {
      const middle = y + band + (h - band) / 2;
      const reach = (h - band) / 2 - 2;
      g.fillStyle = off ? c.muted : c.green;
      g.globalAlpha = (off ? 0.45 : 1) * 0.85;
      const from = Math.max(0, Math.floor(x));
      const to = Math.min(width, Math.ceil(x + w));
      for (let px = from; px < to; px++) {
        const s0 = sourceAt(clip, frameOf(px), fps);
        const s1 = sourceAt(clip, frameOf(px + 1), fps);
        const i0 = Math.max(0, Math.floor((s0 / length) * bins.length));
        const i1 = Math.min(bins.length, Math.max(i0 + 1, Math.ceil((s1 / length) * bins.length)));
        let low = 0;
        let high = 0;
        for (let i = i0; i < i1; i++) {
          const bin = bins[i];
          if (!bin) continue;
          if (bin[0] < low) low = bin[0];
          if (bin[1] > high) high = bin[1];
        }
        // The shape follows the volume and the fades, as it will sound.
        const t = (frameOf(px) - clip.start) / fps;
        const level = levelAt(clip.volume, t) * fadeAt(clip, t, clipFrames(clip, fps) / fps);
        const top = middle - high * reach * level;
        g.fillRect(px, top, 1, Math.max(1, (high - low) * reach * level));
      }
      g.globalAlpha = off ? 0.45 : 1;
    }
  }
  // The fades: the part above each ramp is shaded, the ramp drawn over it.
  const length = clipFrames(clip, fps);
  for (const [seconds, at] of [[clip.fadeIn, 0], [clip.fadeOut, 1]] as const) {
    if (seconds <= 0) continue;
    const span = Math.min(length, seconds * fps) * ed.view.scale;
    const edge = at === 0 ? left : right;
    const end = at === 0 ? edge + span : edge - span;
    g.fillStyle = "rgb(0 0 0 / 0.42)";
    g.beginPath();
    g.moveTo(edge, y + band);
    g.lineTo(end, y + band);
    g.lineTo(edge, y + h);
    g.closePath();
    g.fill();
    g.strokeStyle = "rgb(255 255 255 / 0.85)";
    g.lineWidth = 1.25;
    g.beginPath();
    g.moveTo(edge, y + h);
    g.lineTo(end, y + band);
    g.stroke();
  }
  // The level line, eased as it will play, with its keyframes.
  const keys = video ? clip.opacity : clip.volume;
  if (keys.length) {
    const lineY = (value: number) => y + band + 2 + (1 - Math.min(1, value)) * (h - band - 4);
    g.strokeStyle = video ? c.text : c.amber;
    g.lineWidth = 1.2;
    g.beginPath();
    const from = Math.max(left, -2);
    const to = Math.min(right, width + 2);
    for (let px = from; px <= to; px += 2) {
      const value = levelAt(keys, (px - left) / ed.view.scale / fps);
      if (px === from) g.moveTo(px, lineY(value));
      else g.lineTo(px, lineY(value));
    }
    g.stroke();
  }
  // The keys of the level, and of the property the inspector works on along the foot of the selected clip.
  const property = ed.keyed;
  if (video && selected && property !== "opacity" && property !== "volume" && (clip.keys?.[property] ?? []).length) {
    const footY = y + h - 7;
    g.fillStyle = "rgb(0 0 0 / 0.45)";
    g.fillRect(left, footY - 7, right - left, 14);
    // The eased curve of the property across the foot, scaled to its keys' range.
    const list = clip.keys![property]!;
    const low = Math.min(...list.map((key) => key[1]));
    const high = Math.max(...list.map((key) => key[1]));
    if (high > low) {
      g.strokeStyle = "rgb(65 214 224 / 0.55)";
      g.lineWidth = 1;
      g.beginPath();
      for (let px = Math.max(left, -2); px <= Math.min(right, width + 2); px += 2) {
        const value = valueAt(list, (px - left) / ed.view.scale / fps, list[0]![1]);
        const py = footY + 5 - ((value - low) / (high - low)) * 10;
        if (px === Math.max(left, -2)) g.moveTo(px, py);
        else g.lineTo(px, py);
      }
      g.stroke();
    }
    g.fillStyle = c.text;
    g.font = "600 9.5px Segoe UI, system-ui, sans-serif";
    g.fillText(channelNames[property], Math.max(left, 0) + 8, footY - 0.5);
  }
  for (const mark of keyMarks(row, clip)) {
    g.fillStyle = mark.channel === "opacity" ? c.text : mark.channel === "volume" ? c.amber : c.cyan;
    drawKeyShape(g, mark.x, mark.y, 4.5, mark.ease);
  }
  // The transition from the clip before.
  if (clip.transitionIn && clip.transitionIn.seconds > 0) {
    const span = Math.min(length, clip.transitionIn.seconds * fps) * ed.view.scale;
    g.fillStyle = "rgb(172 122 255 / 0.32)";
    g.fillRect(left, y, span, h);
    g.strokeStyle = c.purple;
    g.lineWidth = 1;
    g.beginPath();
    if (clip.transitionIn.kind === "crossfade") {
      g.moveTo(left, y + band);
      g.lineTo(left + span, y + h);
      g.moveTo(left, y + h);
      g.lineTo(left + span, y + band);
    } else {
      g.moveTo(left, y + band);
      g.lineTo(left + span / 2, y + h);
      g.lineTo(left + span, y + band);
    }
    g.stroke();
  }
  // A selected clip is tinted all over, and its head takes the colour of its kind.
  if (selected) {
    g.fillStyle = video ? "rgb(65 214 224 / 0.16)" : "rgb(72 214 147 / 0.16)";
    g.fillRect(left, y, right - left, h);
  }
  // The head with the name.
  g.fillStyle = selected ? (video ? "#2b6f86" : "#2a7a5c") : video ? c.videoHead : c.audioHead;
  g.fillRect(left, y, right - left, band);
  g.fillStyle = off ? c.muted : c.text;
  g.font = "600 10.5px Segoe UI, system-ui, sans-serif";
  g.textBaseline = "middle";
  const label = `${clip.link ? "⛓ " : ""}${clipName(clip)}${clip.speed !== 1 ? ` · ${Math.round(clip.speed * 100)}%` : ""}${clip.enabled ? "" : " · off"}`;
  g.fillText(label, Math.max(left, 0) + 6, y + band / 2 + 0.5, Math.max(0, right - Math.max(left, 0) - 10));
  g.restore();
  g.restore();
  // The handle of a cut: a small tab at the foot where a transition can be pulled.
  const before = clipBefore(row.track, clip, fps);
  if (before && !row.track.locked) {
    const hx = xOf(clip.start + (clip.transitionIn ? clip.transitionIn.seconds * fps : 0));
    g.fillStyle = clip.transitionIn ? c.purple : "rgb(255 255 255 / 0.4)";
    g.beginPath();
    g.moveTo(hx - 5, y + h);
    g.lineTo(hx + 5, y + h);
    g.lineTo(hx, y + h - 6);
    g.closePath();
    g.fill();
  }
}

/** The fade handles and the editor icons of a clip under the pointer or selected, on the overlay. */
function paintClipControls(g: CanvasRenderingContext2D, row: Row, clip: TimelineClip, lit: Hit | null): void {
  if (row.track.locked || ed.tool === "blade") return;
  const parts = clipParts(row, clip);
  if (parts.right - parts.left < 22) return;
  const c = colors();
  const on = (zone: string, side?: string) => lit && lit.zone === zone && "clip" in lit && lit.clip.id === clip.id && (side === undefined || ("side" in lit ? lit.side === side : "tab" in lit && lit.tab === side));
  for (const side of ["in", "out"] as const) {
    const handle = side === "in" ? parts.fadeIn : parts.fadeOut;
    const active = (side === "in" ? clip.fadeIn : clip.fadeOut) > 0;
    g.fillStyle = on("fade", side) ? "#fff" : active ? c.cyan : "rgb(226 232 240 / 0.8)";
    g.shadowColor = "rgb(0 0 0 / 0.6)";
    g.shadowBlur = 3;
    g.fillRect(handle.x - 4, handle.y - 4, 8, 8);
    g.shadowBlur = 0;
  }
  for (const icon of parts.icons) {
    const hot = on("open", icon.tab);
    g.fillStyle = hot ? "rgb(65 214 224 / 0.95)" : "rgb(12 15 20 / 0.82)";
    roundRect(g, icon.x, icon.y, icon.size, icon.size, 3);
    g.fill();
    g.strokeStyle = hot ? "#0c0c0c" : c.text;
    g.lineWidth = 1.2;
    g.beginPath();
    const [x, y, s] = [icon.x, icon.y, icon.size];
    if (icon.tab === "transform") {
      // Crop corners.
      g.moveTo(x + 4, y + 2.5);
      g.lineTo(x + 4, y + s - 4);
      g.lineTo(x + s - 2.5, y + s - 4);
      g.moveTo(x + 2.5, y + 4);
      g.lineTo(x + s - 4, y + 4);
      g.lineTo(x + s - 4, y + s - 2.5);
    } else {
      // A mask: a ring.
      g.ellipse(x + s / 2, y + s / 2, s / 2 - 3, s / 2 - 4, 0, 0, Math.PI * 2);
    }
    g.stroke();
  }
}

/** The playhead, the guides, the drop and the take that records. */
function paintOver(): void {
  const [g, width, height] = fit(over);
  const c = colors();
  const fps = fpsNow();
  // The take of a recording that runs: where it will land.
  const take = ed.take;
  const rec = ed.host.recording();
  if (take && rec.phase !== "idle") {
    const frames = Math.max(1, rec.seconds * fps);
    const list = rows();
    const v = take.newTrack ? list.find((one) => one.track.kind === "video") : list.find((one) => one.track.kind === "video" && one.track === videoTracks(ed.project).find((track) => !track.locked));
    const a = take.newTrack ? [...list].reverse().find((one) => one.track.kind === "audio") : list.find((one) => one.track.kind === "audio" && one.track === audioTracks(ed.project).find((track) => !track.locked));
    const x0 = xOf(take.frame);
    const x1 = xOf(take.frame + frames);
    const tape = ed.host.tape();
    for (const row of [v, a]) {
      if (!row) continue;
      const y = row.y + 1;
      const h = row.h - 2;
      g.save();
      roundRect(g, x0, y, Math.max(3, x1 - x0), h, 4);
      g.fillStyle = "rgb(247 75 103 / 0.26)";
      g.fill();
      g.clip();
      if (row.track.kind === "video") {
        for (const thumb of tape.thumbs) {
          const tx = xOf(take.frame + thumb.t * fps);
          const tw = (h - 15) * (16 / 9);
          if (tx + tw < 0 || tx > width) continue;
          g.globalAlpha = 0.75;
          g.drawImage(thumb.image, tx, y + 15, tw, h - 15);
        }
        g.globalAlpha = 1;
      } else if (tape.audio.t.length) {
        g.fillStyle = c.red;
        const middle = y + 15 + (h - 15) / 2;
        const reach = (h - 15) / 2 - 2;
        for (let i = 0; i < tape.audio.t.length; i += Math.max(1, Math.floor(tape.audio.t.length / Math.max(1, x1 - x0)))) {
          const px = xOf(take.frame + tape.audio.t[i]! * fps);
          g.fillRect(px, middle - tape.audio.high[i]! * reach, 1, Math.max(1, (tape.audio.high[i]! - tape.audio.low[i]!) * reach));
        }
      }
      g.fillStyle = c.red;
      g.fillRect(x0, y, Math.max(3, x1 - x0), 15);
      g.fillStyle = "#fff";
      g.font = "700 10.5px Segoe UI, system-ui, sans-serif";
      g.textBaseline = "middle";
      g.fillText(`● ${rec.phase === "paused" ? "PAUSED" : "REC"} ${tc(frames)}${take.newTrack ? " · new track" : " · insert"}`, Math.max(0, x0) + 6, y + 8, Math.max(0, x1 - Math.max(0, x0) - 8));
      g.restore();
    }
  }
  // A file dragged from the pool.
  if (drag?.kind === "media" && drag.row) {
    const tracks = dropTracks(drag.row.track);
    const length = Math.round(Math.max(1 / fps, (Number.isFinite(sourceLength(drag.item)) ? drag.item.seconds : 5)) * fps);
    for (const row of rows()) {
      const used = (row.track === tracks.video && drag.item.kind !== "audio") || (row.track === tracks.audio && drag.item.kind !== "image" && drag.item.hasAudio);
      if (!used) continue;
      roundRect(g, xOf(drag.frame), row.y + 1, length * ed.view.scale, row.h - 2, 4);
      // The drop as a tinted block: no outline.
      g.fillStyle = drag.insert ? "rgb(244 183 73 / 0.34)" : "rgb(65 214 224 / 0.32)";
      g.fill();
    }
    if (drag.insert) {
      g.fillStyle = c.amber;
      g.fillRect(xOf(drag.frame) - 1, RULER, 2, height - RULER - BAR);
    }
  }
  // The handles of the clip under the pointer, and of the selected clips.
  if (!drag || drag.kind === "fade") {
    const lit = drag?.kind === "fade" ? null : (hover?.hit ?? null);
    const hoverId = lit && "clip" in lit ? lit.clip.id : drag?.kind === "fade" ? drag.id : null;
    g.save();
    g.beginPath();
    g.rect(0, RULER, width, height - RULER - BAR);
    g.clip();
    for (const row of rows()) {
      for (const clip of row.track.clips) {
        if (clip.id === hoverId || ed.selection.has(clip.id)) paintClipControls(g, row, clip, lit);
      }
    }
    g.restore();
  }
  if (hoverKey && !drag) {
    g.fillStyle = "rgb(255 255 255 / 0.18)";
    g.beginPath();
    g.arc(hoverKey.x, hoverKey.y, 9, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = "#fff";
    drawKeyShape(g, hoverKey.x, hoverKey.y, 6, hoverKey.ease);
  }
  // The guide of a snap.
  if (snapLine !== null) {
    g.fillStyle = c.amber;
    g.fillRect(Math.round(xOf(snapLine)), RULER, 1, height - RULER - BAR);
  }
  // The blade follows the pointer.
  if (!drag && ed.tool === "blade" && hover?.hit?.zone === "clip") {
    const frame = Math.round(frameOf(hover.x));
    const row = hover.hit.row;
    g.fillStyle = c.red;
    g.fillRect(Math.round(xOf(frame)), row.y, 1, row.h);
  }
  // The playhead.
  const x = Math.round(xOf(ed.playhead)) + 0.5;
  if (x >= -6 && x <= width + 6) {
    g.fillStyle = c.red;
    g.fillRect(x - 0.5, RULER - 2, 1.5, height - RULER - BAR + 2);
    g.beginPath();
    g.moveTo(x - 6, 0);
    g.lineTo(x + 6, 0);
    g.lineTo(x + 6, 8);
    g.lineTo(x, 14);
    g.lineTo(x - 6, 8);
    g.closePath();
    g.fill();
  }
  const readout = document.getElementById("vt-tc");
  if (readout) {
    const text = tc(ed.playhead);
    if (readout.textContent !== text) readout.textContent = text;
  }
}

// ---- Track headers. ----

const headIcons = {
  lock: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 7.5h7v6h-7zM6 7.5V5a2 2 0 0 1 4 0v2.5"/></svg>',
  unlock: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 7.5h7v6h-7zM6 7.5V5a2 2 0 0 1 3.9-.6"/></svg>',
  eye: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>',
  hidden: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2l12 12M6.3 4A6.4 6.4 0 0 1 8 3.5c4.1 0 6.5 4.5 6.5 4.5a11 11 0 0 1-1.9 2.4M4 5.3C2.4 6.5 1.5 8 1.5 8S3.9 12.5 8 12.5a6 6 0 0 0 2.3-.5"/></svg>',
};

let headKey = "";

function renderHeads(list: Row[]): void {
  const key = JSON.stringify([list.map((row) => [row.track.id, row.track.name, row.track.locked, row.track.hidden, row.track.muted, row.track.solo, Math.round(row.y)]), lane.clientHeight]);
  if (key === headKey) return;
  headKey = key;
  const { h } = ed.host;
  const top = h("div", { className: "vt-corner" }, h("span", { className: "vt-tc", id: "vt-tc", textContent: tc(ed.playhead) }));
  const holder = h("div", { className: "vt-heads-rows" });
  holder.style.height = `${Math.max(0, lane.clientHeight - RULER - BAR)}px`;
  for (const row of list) {
    const { track } = row;
    const toggle = (flag: "locked" | "hidden" | "muted" | "solo", label: string, on: boolean, content: string, tone: string) => {
      const button = h("button", { type: "button", className: `vt-hb ${tone}`, title: label });
      button.setAttribute("aria-pressed", String(on));
      button.setAttribute("aria-label", label);
      button.innerHTML = content;
      button.addEventListener("click", () => setTrackFlag(track.id, flag));
      return button;
    };
    const buttons =
      track.kind === "video"
        ? [toggle("hidden", track.hidden ? `Show ${track.name}` : `Hide ${track.name}`, track.hidden, track.hidden ? headIcons.hidden : headIcons.eye, "eye")]
        : [toggle("muted", track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`, track.muted, "M", "mute"), toggle("solo", track.solo ? `Unsolo ${track.name}` : `Solo ${track.name}`, track.solo, "S", "solo")];
    const head = h(
      "div",
      { className: `vt-head ${track.kind}${track.locked ? " locked" : ""}${(track.kind === "video" ? track.hidden : track.muted) ? " off" : ""}` },
      h("span", { className: "vt-name", textContent: track.name }),
      h("span", { className: "vt-count", textContent: track.clips.length ? String(track.clips.length) : "" }),
      ...buttons,
      toggle("locked", track.locked ? `Unlock ${track.name}` : `Lock ${track.name}`, track.locked, track.locked ? headIcons.lock : headIcons.unlock, "lock"),
    );
    head.style.top = `${row.y - RULER}px`;
    head.style.height = `${row.h}px`;
    head.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      popMenu(event.clientX, event.clientY, [
        { label: "Add video track", run: () => addTrack("video") },
        { label: "Add audio track", run: () => addTrack("audio") },
        "separator",
        { label: track.locked ? "Unlock track" : "Lock track", run: () => setTrackFlag(track.id, "locked") },
        { label: `Delete ${track.name}`, run: () => removeTrack(track.id) },
      ]);
    });
    holder.append(head);
  }
  heads.replaceChildren(top, holder);
}

// ---- The bar over the timeline. ----

const lineIcon = (path: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
export const toolIcons: Record<Tool, string> = {
  select: lineIcon("M4 2.5l8 5.5-3.6.7 2.2 4.3-1.6.8-2.2-4.3L4 12z"),
  trim: lineIcon("M6 3v10M10 3v10M2.5 8H6M10 8h3.5M4 6L2.5 8 4 10M12 6l1.5 2-1.5 2"),
  blade: lineIcon("M3 13L11 2.5l2 1.5-7 9.5zM9.5 6.5l2 1.5"),
};
const toolInfo: { tool: Tool; label: string; command: "toolSelect" | "toolTrim" | "toolBlade"; hint: string }[] = [
  { tool: "select", label: "Selection", command: "toolSelect", hint: "Drag clips to move · drag an edge to trim · Ctrl+drag an edge ripples" },
  { tool: "trim", label: "Trim", command: "toolTrim", hint: "Edge: ripple · cut: roll · middle: slip" },
  { tool: "blade", label: "Blade", command: "toolBlade", hint: "Click a clip to cut it" },
];

const barIcons = {
  snap: lineIcon("M3.5 2v6a4.5 4.5 0 0 0 9 0V2M3.5 5h3M9.5 5h3M6.5 2v6a1.5 1.5 0 0 0 3 0V2"),
  link: lineIcon("M6.5 9.5l3-3M7.5 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M8.5 11.5l-1 1A2.5 2.5 0 0 1 4 9l1-1"),
  marker: lineIcon("M4 2.5h8v6.5L8 13.5 4 9z"),
  split: lineIcon("M8 1.5v13M3 4.5h3.5v7H3M13 4.5H9.5v7H13"),
  addVideo: lineIcon("M2 4h9v8H2zM11 7l3-2v6l-3-2M13.5 1.5v3M12 3h3"),
  addAudio: lineIcon("M3 10V6M6 12V4M9 10V6M12.5 1.5v3M11 3h3"),
};

function iconButton(label: string, keys: string, icon: string, action: () => void, className = "ic"): HTMLButtonElement {
  const button = ed.host.h("button", { type: "button", className, title: keys ? `${label} · ${keys}` : label });
  button.setAttribute("aria-label", label);
  button.innerHTML = icon;
  button.addEventListener("click", action);
  return button;
}

export function setTool(tool: Tool): void {
  ed.tool = tool;
  dirty("chrome", "over");
  buildBar();
}


let barKey = "";

/** What the bar asks of the editor: an edit from the source, and where takes go. Set by video-editor.ts. */
export const barActions = {
  edit: (_mode: "insert" | "overwrite" | "append") => undefined as void,
  recordTo: (_where: "playhead" | "newTrack") => undefined as void,
  openClipEditor: (_id: string, _tab: "transform" | "mask") => undefined as void,
  editClipAudio: (_id: string) => undefined as void,
};

const editIcons = {
  insert: lineIcon("M2 4h4v8H2zM10 4h4v8h-4M8 2v12M6.5 6L8 8l1.5-2"),
  overwrite: lineIcon("M2 4h12v8H2zM6 4v8M10 4v8M6.5 1.5L8 3.5l1.5-2"),
  append: lineIcon("M2 4h7v8H2zM11 8h3.5M13 6.5L14.5 8 13 9.5"),
  playhead: lineIcon("M8 5v9M5 2h6L8 5zM2 9.5h3.5M10.5 9.5H14"),
  newTrack: lineIcon("M2 3.5h12M2 7.5h7M2 11.5h7M12.5 8.5v5M10 11h5"),
};

export function buildBar(): void {
  const key = [ed.tool, ed.snapping, ed.linked, ed.marks.in, ed.marks.out, ed.project.fps, ed.recordTo, canEdit()].join("|");
  if (key === barKey && bar.childElementCount) return;
  barKey = key;
  const { h } = ed.host;
  const tools = h("div", { className: "group tools", role: "toolbar" });
  tools.setAttribute("aria-label", "Tools");
  for (const one of toolInfo) {
    const button = iconButton(`${one.label} tool: ${one.hint}`, keysOf(one.command), toolIcons[one.tool], () => setTool(one.tool), `ic tool ${one.tool === "blade" ? "red" : one.tool === "trim" ? "amber" : "cyan"}`);
    button.setAttribute("aria-pressed", String(ed.tool === one.tool));
    tools.append(button);
  }
  const snapButton = iconButton("Snapping", keysOf("snapping"), barIcons.snap, () => {
    ed.snapping = !ed.snapping;
    buildBar();
  }, "ic snap");
  snapButton.setAttribute("aria-pressed", String(ed.snapping));
  const linkButton = iconButton("Linked selection", "", barIcons.link, () => {
    ed.linked = !ed.linked;
    ed.host.say(ed.linked ? "Linked selection on: a clip and its sound move together" : "Linked selection off");
    buildBar();
  }, "ic linkbtn");
  linkButton.setAttribute("aria-pressed", String(ed.linked));
  const edits = h(
    "div",
    { className: "group" },
    iconButton("Split at playhead", keysOf("split"), barIcons.split, splitAtPlayhead),
    iconButton("Add marker", keysOf("addMarker"), barIcons.marker, addMarker),
    iconButton("Add video track", "", barIcons.addVideo, () => addTrack("video")),
    iconButton("Add audio track", "", barIcons.addAudio, () => addTrack("audio")),
  );
  const mark = (label: string, value: string, go: (() => void) | null) => {
    const parts = [h("span", { className: "tag", textContent: label }), h("span", { textContent: value })];
    if (!go) return h("span", { className: "mark" }, ...parts);
    const button = h("button", { type: "button", className: "mark", title: `Go to ${label.toLowerCase()}` }, ...parts);
    button.addEventListener("click", go);
    return button;
  };
  const { in: markIn, out: markOut } = ed.marks;
  const marks = h(
    "div",
    { className: "group marks-read" },
    mark("IN", markIn === null ? "--:--:--:--" : tc(markIn), markIn === null ? null : () => seek(markIn)),
    mark("OUT", markOut === null ? "--:--:--:--" : tc(markOut), markOut === null ? null : () => seek(markOut - 1)),
    mark("DUR", markIn !== null || markOut !== null ? tc((markOut ?? timelineEnd(ed.project)) - (markIn ?? 0)) : tc(timelineEnd(ed.project)), null),
  );
  // Edits from the source viewer, or from the file picked in the media pool.
  const placing = h(
    "div",
    { className: "group tl-edits", role: "group" },
    iconButton("Insert at the playhead: the source viewer's marked part, or the picked file; later clips move along", keysOf("insertEdit"), editIcons.insert, () => barActions.edit("insert"), "ic amber"),
    iconButton("Overwrite at the playhead: replaces what lies under it", keysOf("overwriteEdit"), editIcons.overwrite, () => barActions.edit("overwrite"), "ic red"),
    iconButton("Append after the last clip of V1", keysOf("appendEdit"), editIcons.append, () => barActions.edit("append"), "ic"),
  );
  placing.setAttribute("aria-label", "Edit from the source");
  // Where the next recording lands.
  const target = h("div", { className: "group tl-target", role: "group" }, h("span", { className: "tl-label", textContent: "Record to" }));
  target.setAttribute("aria-label", "Record to");
  for (const [where, label] of [
    ["playhead", "Record to the playhead: the next take is inserted on V1 and A1 at the playhead, and later clips move along"],
    ["newTrack", "Record to a new track: the next take goes on a new video track (and sound track) at the playhead"],
  ] as const) {
    const button = iconButton(label, "", editIcons[where], () => barActions.recordTo(where), "ic take");
    button.setAttribute("aria-pressed", String(ed.recordTo === where));
    target.append(button);
  }
  // A window that does not own the video screen shows the project read-only, with the way to the one that does.
  const readOnly = canEdit()
    ? ""
    : (() => {
        const note = h("button", { type: "button", className: "vt-readonly dither", title: "Edits are made in the window that shows the video screen; this one follows its saves" }, h("b", { textContent: "Read only" }), h("span", { textContent: "Open in the video window" }));
        note.addEventListener("click", () => ed.host.openVideoWindow?.());
        return note;
      })();
  bar.replaceChildren(
    readOnly,
    tools,
    h("div", { className: "group" }, snapButton, linkButton),
    placing,
    edits,
    target,
    marks,
  );
}

// ---- Setup. ----

export function setupTimeline(): void {
  const { h } = ed.host;
  lane = document.getElementById("vt-lane")!;
  main = document.getElementById("editor-timeline") as HTMLCanvasElement;
  heads = document.getElementById("vt-heads")!;
  bar = document.getElementById("editor-bar")!;
  over = h("canvas", { id: "vt-over" });
  over.setAttribute("aria-label", "Timeline");
  lane.append(over);
  over.addEventListener("pointerdown", onDown);
  over.addEventListener("pointermove", onMove);
  over.addEventListener("pointerup", onUp);
  over.addEventListener("pointercancel", onUp);
  over.addEventListener("pointerleave", () => {
    if (drag) return;
    hover = null;
    hoverKey = null;
    dirty("over");
  });
  over.addEventListener("dblclick", (event) => {
    const { x, y } = point(event);
    const hit = hitAt(x, y);
    if (hit?.zone !== "clip" || ed.tool !== "select") return;
    // A sound clip opens in the audio workspace; a picture in the source viewer.
    if (hit.row.track.kind === "audio") barActions.editClipAudio(hit.clip.id);
    else matchFrame(hit.clip);
  });
  over.addEventListener("contextmenu", onContext);
  over.addEventListener("wheel", onWheel, { passive: false });
  heads.addEventListener("wheel", (event) => {
    event.preventDefault();
    ed.view.scrollY += event.deltaY;
    clampScroll();
    dirty("timeline", "over");
  }, { passive: false });
  onPaint("timeline", () => {
    paintMain();
    dirty("over");
  });
  onPaint("over", paintOver);
  if ("ResizeObserver" in window) new ResizeObserver(() => dirty("timeline", "over")).observe(lane);
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && cancelDrag()) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
}

/** Keeps the take in view while it records. */
export function followTake(): void {
  if (!ed.take) return;
  const end = ed.take.frame + ed.host.recording().seconds * fpsNow();
  followTakeEnd(ed.take.frame, end);
  dirty("over");
}

/** True while a drag runs: the keys wait. */
export const dragging = () => drag !== null;

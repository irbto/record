// The viewer of the video editor. In Timeline it shows the program: every
// visible clip under the playhead, bottom track first, with its crop, its
// place in the frame (both may follow keyframes), its opacity, its fades and
// its transition. In Source it shows one file of the media pool, to mark the
// part that an insert takes. Playback runs on the clock of the window and
// draws whatever pictures have come; the frames ahead are asked for before
// they are needed, and the program plays the sound of the timeline.
//
// Over the program, the selected clip has an on-screen control as in a
// finishing suite: Transform (move, size, turn) or Crop (the edges). A drag
// keys the playhead where the property has keyframes, or with Auto key on.

import { token } from "./draw";
import { keysOf } from "./keys";
import type { KeyedProperty, MediaItem, TimelineClip } from "./types";
import { clipStateAt, drawClipPicture } from "./vrender";
import { optionsButton } from "./vsourceopts";
import { audioControls, capturePick, noteMedia, paintPicked, pickerButton, pickName, recordKey, setupSources, sources } from "./vsource";
import { bucket, dropWaiting, frameAt, nearestFrame, quantize, waveOf, want } from "./vframes";
import { animated, setValue } from "./vkeys";
import { clipAt, clipBefore, clipEnd, clipFrames, fadeAt, findClip, levelAt, sourceAt, sourceLength, stillSeconds, timelineEnd, videoTracks } from "./vmodel";
import { clearMarks, focused, markIn, markOut, placeMedia, seek, tc } from "./vops";
import { baseName, commit, dirty, ed, onPaint, probe, restore, type ViewerMode } from "./vstate";

let canvas: HTMLCanvasElement;

function fit(target: HTMLCanvasElement): [CanvasRenderingContext2D, number, number] {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, target.clientWidth);
  const height = Math.max(1, target.clientHeight);
  const [w, h] = [Math.round(width * ratio), Math.round(height * ratio)];
  if (target.width !== w || target.height !== h) {
    target.width = w;
    target.height = h;
  }
  const g = target.getContext("2d")!;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  return [g, width, height];
}

type Rect = { x: number; y: number; w: number; h: number; k: number };

/** Where the frame of the project sits on the canvas. */
function frameRect(width: number, height: number): Rect {
  const { project } = ed;
  const k = Math.min(width / project.width, height / project.height);
  const w = project.width * k;
  const h = project.height * k;
  return { x: (width - w) / 2, y: (height - h) / 2, w, h, k };
}

/** The transform and the crop of a clip at a frame, keyframes applied. */
function stateAt(clip: TimelineClip, frame: number) {
  return clipStateAt(clip, (frame - clip.start) / ed.project.fps);
}

/** How one clip sits in the frame at a frame: its centre, canvas pixels per source pixel, its turn and crop. */
function placement(clip: TimelineClip, rect: Rect, frame = ed.playhead) {
  const { project } = ed;
  const item = ed.media.get(clip.source);
  const srcW = item?.width || project.width;
  const srcH = item?.height || project.height;
  const fitScale = Math.min(project.width / srcW, project.height / srcH);
  const state = stateAt(clip, frame);
  return {
    cx: rect.x + (project.width / 2 + state.x * project.width) * rect.k,
    cy: rect.y + (project.height / 2 + state.y * project.height) * rect.k,
    unit: fitScale * Math.max(0.001, state.scale) * rect.k,
    srcW,
    srcH,
    turn: (state.rotation * Math.PI) / 180,
    state,
  };
}

const playing = () => ed.shuttle !== 0;
const pictureWidth = (pixels: number) => bucket(Math.min(playing() ? 640 : 1280, pixels * (window.devicePixelRatio || 1)));

/** The source time of a clip at a frame, held inside the file. */
function sourceTime(clip: TimelineClip, frame: number): number {
  const fps = ed.project.fps;
  const item = ed.media.get(clip.source);
  if (item?.kind === "image") return 0;
  const longest = sourceLength(item);
  const seconds = sourceAt(clip, frame, fps);
  const step = 1 / Math.min(playing() ? 30 : 240, item?.fps || fps);
  return quantize(Math.min(Number.isFinite(longest) ? Math.max(0, longest - 1 / fps) : seconds, seconds), step);
}

/** Draws one clip of the program at a frame, with its level times `mix`. */
function drawClip(g: CanvasRenderingContext2D, rect: Rect, clip: TimelineClip, frame: number, mix: number): void {
  const fps = ed.project.fps;
  const length = clipFrames(clip, fps) / fps;
  const t = (frame - clip.start) / fps;
  const level = levelAt(clip.opacity, Math.min(length, t)) * (t < length ? fadeAt(clip, t, length) : 1) * mix;
  if (level <= 0.002) return;
  const held = Math.min(frame, clipEnd(clip, fps) - 1);
  const place = placement(clip, rect, held);
  const width = pictureWidth(place.srcW * place.unit);
  const seconds = sourceTime(clip, frame);
  let picture = frameAt(clip.source, seconds, width);
  if (!picture) {
    want(clip.source, seconds, width, 0);
    picture = nearestFrame(clip.source, seconds, width);
  }
  drawClipPicture(g, picture ?? null, picture?.width ?? 0, picture?.height ?? 0, clip, ed.media.get(clip.source), ed.project, rect, (held - clip.start) / fps, { alpha: level });
}

/** The clips of the program at a frame, bottom track first, with the transitions. */
function composeProgram(g: CanvasRenderingContext2D, rect: Rect, frame: number): void {
  const fps = ed.project.fps;
  g.fillStyle = "#000";
  g.fillRect(rect.x, rect.y, rect.w, rect.h);
  g.save();
  g.beginPath();
  g.rect(rect.x, rect.y, rect.w, rect.h);
  g.clip();
  for (const track of videoTracks(ed.project)) {
    if (track.hidden) continue;
    const clip = clipAt(track, frame, fps);
    if (!clip || !clip.enabled) continue;
    const transition = clip.transitionIn;
    const span = transition ? transition.seconds * fps : 0;
    if (transition && frame - clip.start < span) {
      const mix = (frame - clip.start + 1) / (span + 1);
      if (transition.kind === "crossfade") {
        // The clip before runs on past its out point under the new one.
        const before = clipBefore(track, clip, fps);
        if (before?.enabled) drawClip(g, rect, before, frame, 1);
      }
      drawClip(g, rect, clip, frame, mix);
    } else drawClip(g, rect, clip, frame, 1);
  }
  g.restore();
}

/** Asks for the frames ahead of the playhead before they are needed. */
function prefetch(direction: number): void {
  const fps = ed.project.fps;
  const step = Math.max(1, Math.round(fps / 30));
  const lead = Math.round(fps * 0.8);
  const rect = frameRect(canvas.clientWidth, canvas.clientHeight);
  for (let ahead = step; ahead <= lead; ahead += step) {
    const frame = ed.playhead + ahead * Math.sign(direction || 1);
    for (const track of videoTracks(ed.project)) {
      if (track.hidden) continue;
      const clip = clipAt(track, frame, fps);
      if (!clip?.enabled) continue;
      const place = placement(clip, rect, frame);
      want(clip.source, sourceTime(clip, frame), pictureWidth(place.srcW * place.unit), 1);
    }
  }
}

// ---- The source viewer. ----

function sourceItem(): MediaItem | undefined {
  return ed.source.path ? ed.media.get(ed.source.path) : undefined;
}

const sourceSeconds = (item: MediaItem | undefined) => (item ? (Number.isFinite(sourceLength(item)) ? item.seconds : stillSeconds) : 0);
const JOG = 22;

function paintSource(g: CanvasRenderingContext2D, width: number, height: number): void {
  const item = sourceItem();
  const path = ed.source.path;
  const room = height - JOG;
  if (!path) {
    g.fillStyle = token("--muted");
    g.font = "12px Segoe UI, system-ui, sans-serif";
    g.textAlign = "center";
    g.fillText("Double-click a file in the media pool to look at it here", width / 2, room / 2);
    g.textAlign = "start";
    return;
  }
  if (item?.kind === "audio") {
    const bins = waveOf(path);
    g.fillStyle = "#07090c";
    g.fillRect(0, 0, width, room);
    if (bins) {
      g.fillStyle = token("--green");
      const middle = room / 2;
      for (let x = 0; x < width; x++) {
        const bin = bins[Math.floor((x / width) * bins.length)];
        if (!bin) continue;
        g.fillRect(x, middle - bin[1] * middle * 0.9, 1, Math.max(1, (bin[1] - bin[0]) * middle * 0.9));
      }
    }
  } else {
    const w = item?.width || ed.project.width;
    const h = item?.height || ed.project.height;
    const k = Math.min(width / w, room / h);
    const seconds = item?.kind === "image" ? 0 : quantize(ed.source.seconds, 1 / Math.min(playing() ? 30 : 240, item?.fps || 30));
    const size = pictureWidth(w * k);
    let picture = frameAt(path, seconds, size);
    if (!picture) {
      want(path, seconds, size, 0);
      picture = nearestFrame(path, seconds, size);
    }
    if (picture) g.drawImage(picture, (width - w * k) / 2, (room - h * k) / 2, w * k, h * k);
  }
  // The jog bar: the whole file, the marked part and the position.
  const total = Math.max(0.001, sourceSeconds(item));
  const y = height - JOG + 6;
  g.fillStyle = "#151a22";
  g.fillRect(8, y, width - 16, 10);
  const xs = (seconds: number) => 8 + (Math.min(total, Math.max(0, seconds)) / total) * (width - 16);
  if (ed.source.in !== null || ed.source.out !== null) {
    g.fillStyle = "rgb(65 214 224 / 0.35)";
    g.fillRect(xs(ed.source.in ?? 0), y, xs(ed.source.out ?? total) - xs(ed.source.in ?? 0), 10);
  }
  g.fillStyle = token("--red");
  g.fillRect(Math.round(xs(ed.source.seconds)) - 1, y - 3, 2, 16);
}

// ---- Painting. ----

function paintViewer(): void {
  if (ed.viewer === "live") return;
  const [g, width, height] = fit(canvas);
  // A capture or audio source draws itself; a file of the media pool draws here.
  if (ed.viewer === "source") {
    if (!paintPicked(g, width, height)) paintSource(g, width, height);
  }
  else {
    const rect = frameRect(width, height);
    composeProgram(g, rect, ed.playhead);
    paintControl(g, rect);
  }
  paintHead();
  syncTools();
}

function setText(id: string, text: string): void {
  const element = document.getElementById(id);
  if (element && element.textContent !== text) element.textContent = text;
}

function paintHead(): void {
  const { project } = ed;
  if (ed.viewer === "source" && capturePick()) {
    setText("viewer-name", pickName());
    setText("viewer-tc", sources.pick.kind === "audio" ? "AUDIO" : "LIVE");
    setText("viewer-frame", "");
  } else if (ed.viewer === "source") {
    const item = sourceItem();
    setText("viewer-name", item ? `${item.name} · ${item.kind === "audio" ? "sound" : `${item.width} × ${item.height}`}${item.kind === "video" ? ` · ${Number(item.fps.toFixed(2))} fps` : ""}` : "Source");
    setText("viewer-tc", tc(ed.source.seconds * project.fps));
    const span = item ? Math.max(0, (ed.source.out ?? sourceSeconds(item)) - (ed.source.in ?? 0)) : 0;
    setText("viewer-frame", item ? `${ed.source.in !== null || ed.source.out !== null ? "Marked" : "Length"} ${tc(span * project.fps)}` : "");
  } else {
    setText("viewer-name", `${project.name} · ${project.width} × ${project.height} · ${Number(project.fps.toFixed(2))} fps`);
    setText("viewer-tc", tc(ed.playhead));
    setText("viewer-frame", `${tc(ed.playhead)} / ${tc(timelineEnd(project))}`);
  }
  document.getElementById("viewer-tc")?.classList.remove("rec");
}

// ---- The on-screen controls of the selected clip. ----

function controlTarget(): TimelineClip | null {
  if (ed.viewer !== "timeline" || ed.overlay === "off" || playing()) return null;
  const found = focused();
  if (!found || found.track.kind !== "video" || found.track.locked) return null;
  const { clip } = found;
  if (ed.playhead < clip.start || ed.playhead >= clipEnd(clip, ed.project.fps)) return null;
  return clip;
}

type Place = ReturnType<typeof placement>;

/** A point of the source, in source pixels from its centre, on the canvas. */
function toCanvas(place: Place, lx: number, ly: number): { x: number; y: number } {
  const cos = Math.cos(place.turn);
  const sin = Math.sin(place.turn);
  return { x: place.cx + (lx * cos - ly * sin) * place.unit, y: place.cy + (lx * sin + ly * cos) * place.unit };
}

/** A point of the canvas in source pixels from the centre of the source. */
function toLocal(place: Place, x: number, y: number): { x: number; y: number } {
  const dx = (x - place.cx) / place.unit;
  const dy = (y - place.cy) / place.unit;
  const cos = Math.cos(-place.turn);
  const sin = Math.sin(-place.turn);
  return { x: dx * cos - dy * sin, y: dx * sin + dy * cos };
}

/** The edges of the kept picture, in source pixels from its centre. */
function cropBox(place: Place) {
  const { cropLeft, cropRight, cropTop, cropBottom } = place.state;
  return { left: -place.srcW / 2 + cropLeft, top: -place.srcH / 2 + cropTop, right: place.srcW / 2 - cropRight, bottom: place.srcH / 2 - cropBottom };
}

const ROTATE_REACH = 26;
type Handle = "move" | "nw" | "ne" | "se" | "sw" | "rotate" | "n" | "e" | "s" | "w";

/** The handles of the control, on the canvas. */
function handles(clip: TimelineClip, rect: Rect): { handle: Handle; x: number; y: number }[] {
  const place = placement(clip, rect);
  const box = cropBox(place);
  const out: { handle: Handle; x: number; y: number }[] = [];
  const corner = (handle: Handle, lx: number, ly: number) => out.push({ handle, ...toCanvas(place, lx, ly) });
  corner("nw", box.left, box.top);
  corner("ne", box.right, box.top);
  corner("se", box.right, box.bottom);
  corner("sw", box.left, box.bottom);
  const midX = (box.left + box.right) / 2;
  const midY = (box.top + box.bottom) / 2;
  if (ed.overlay === "transform") {
    // The turning handle sits over the top edge, or under it when that would leave the viewer.
    const above = toCanvas(place, midX, box.top - ROTATE_REACH / place.unit);
    const fits = above.x >= 6 && above.y >= 6 && above.x <= canvas.clientWidth - 6 && above.y <= canvas.clientHeight - 6;
    corner("rotate", midX, fits ? box.top - ROTATE_REACH / place.unit : box.top + ROTATE_REACH / place.unit);
  } else {
    corner("n", midX, box.top);
    corner("e", box.right, midY);
    corner("s", midX, box.bottom);
    corner("w", box.left, midY);
  }
  return out;
}

function polygon(g: CanvasRenderingContext2D, points: { x: number; y: number }[]): void {
  g.beginPath();
  points.forEach((one, index) => (index ? g.lineTo(one.x, one.y) : g.moveTo(one.x, one.y)));
  g.closePath();
}

function paintControl(g: CanvasRenderingContext2D, rect: Rect): void {
  const clip = controlTarget();
  if (!clip) return;
  const place = placement(clip, rect);
  const box = cropBox(place);
  const kept = [toCanvas(place, box.left, box.top), toCanvas(place, box.right, box.top), toCanvas(place, box.right, box.bottom), toCanvas(place, box.left, box.bottom)];
  const crop = ed.overlay === "crop";
  const tone = crop ? token("--purple") : token("--cyan");
  if (crop) {
    // The whole source, with the part the crop takes away shaded.
    const whole = [toCanvas(place, -place.srcW / 2, -place.srcH / 2), toCanvas(place, place.srcW / 2, -place.srcH / 2), toCanvas(place, place.srcW / 2, place.srcH / 2), toCanvas(place, -place.srcW / 2, place.srcH / 2)];
    const item = ed.media.get(clip.source);
    const seconds = sourceTime(clip, ed.playhead);
    const width = pictureWidth(place.srcW * place.unit);
    const picture = frameAt(clip.source, seconds, width) ?? nearestFrame(clip.source, seconds, width);
    if (picture && item) {
      g.save();
      g.translate(place.cx, place.cy);
      g.rotate(place.turn);
      g.scale(place.unit, place.unit);
      g.globalAlpha = 0.35;
      g.drawImage(picture, -place.srcW / 2, -place.srcH / 2, place.srcW, place.srcH);
      g.restore();
    }
    g.save();
    polygon(g, whole);
    polygon(g, [...kept].reverse());
    g.fillStyle = "rgb(0 0 0 / 0.55)";
    g.fill("nonzero");
    g.restore();
    g.strokeStyle = "rgb(255 255 255 / 0.25)";
    g.lineWidth = 1;
    polygon(g, whole);
    g.stroke();
  }
  g.strokeStyle = tone;
  g.lineWidth = crop ? 1.5 : 1;
  g.setLineDash(crop ? [] : [4, 3]);
  polygon(g, kept);
  g.stroke();
  g.setLineDash([]);
  const all = handles(clip, rect);
  if (!crop) {
    // The handle that turns the clip, joined to its top edge.
    const rotate = all.find((one) => one.handle === "rotate")!;
    const top = toCanvas(place, (box.left + box.right) / 2, box.top);
    g.beginPath();
    g.moveTo(top.x, top.y);
    g.lineTo(rotate.x, rotate.y);
    g.stroke();
  }
  for (const one of all) {
    g.fillStyle = one === hoverHandle ? "#fff" : tone;
    if (one.handle === "rotate") {
      g.beginPath();
      g.arc(one.x, one.y, 5, 0, Math.PI * 2);
      g.fill();
    } else g.fillRect(one.x - 4, one.y - 4, 8, 8);
  }
  if (!crop) {
    g.fillStyle = tone;
    g.fillRect(place.cx - 5, place.cy - 0.5, 10, 1);
    g.fillRect(place.cx - 0.5, place.cy - 5, 1, 10);
  }
  // Keyed properties show a small mark in the corner.
  const keyed = (crop ? (["cropLeft", "cropRight", "cropTop", "cropBottom"] as const) : (["x", "y", "scale", "rotation"] as const)).some((one) => animated(clip, one));
  if (keyed || ed.autoKey) {
    const at = kept[0]!;
    g.fillStyle = ed.autoKey ? token("--red") : tone;
    g.beginPath();
    g.moveTo(at.x + 10, at.y - 12);
    g.lineTo(at.x + 15, at.y - 7);
    g.lineTo(at.x + 10, at.y - 2);
    g.lineTo(at.x + 5, at.y - 7);
    g.fill();
  }
}

let hoverHandle: { handle: Handle; x: number; y: number } | null = null;

interface Held {
  handle: Handle;
  id: string;
  x: number;
  y: number;
  base: import("./types").VideoProject;
  /** The values at the playhead when the drag began. */
  from: ReturnType<typeof stateAt>;
  place: Place;
  /** The corner that stays while a corner sizes the clip. */
  anchor: { x: number; y: number };
  angle: number;
}

let held: Held | null = null;

function canvasPoint(event: PointerEvent): { x: number; y: number } {
  const box = canvas.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}

function hitControl(x: number, y: number): { handle: Handle; x: number; y: number } | null {
  const clip = controlTarget();
  if (!clip) return null;
  const rect = frameRect(canvas.clientWidth, canvas.clientHeight);
  const near = handles(clip, rect).find((one) => Math.abs(one.x - x) <= 7 && Math.abs(one.y - y) <= 7);
  if (near) return near;
  const place = placement(clip, rect);
  const box = cropBox(place);
  const local = toLocal(place, x, y);
  if (ed.overlay === "crop") {
    // The edges of the crop take a press within a few pixels of them.
    const reach = 6 / place.unit;
    const insideY = local.y >= box.top - reach && local.y <= box.bottom + reach;
    const insideX = local.x >= box.left - reach && local.x <= box.right + reach;
    if (insideY && Math.abs(local.x - box.left) <= reach) return { handle: "w", x, y };
    if (insideY && Math.abs(local.x - box.right) <= reach) return { handle: "e", x, y };
    if (insideX && Math.abs(local.y - box.top) <= reach) return { handle: "n", x, y };
    if (insideX && Math.abs(local.y - box.bottom) <= reach) return { handle: "s", x, y };
  }
  if (local.x >= box.left && local.x <= box.right && local.y >= box.top && local.y <= box.bottom) return { handle: "move", x, y };
  return null;
}

const cursorOf: Record<Handle, string> = { move: "move", nw: "nwse-resize", se: "nwse-resize", ne: "nesw-resize", sw: "nesw-resize", n: "ns-resize", s: "ns-resize", e: "ew-resize", w: "ew-resize", rotate: "grab" };

/** Writes a property of the held clip: a keyframe where it has keys or with auto key, else the plain value. */
function write(clip: TimelineClip, values: Partial<Record<KeyedProperty, number>>): void {
  for (const [property, value] of Object.entries(values) as [KeyedProperty, number][]) setValue(clip, property, value);
}

function drag(event: PointerEvent, now: Held): void {
  const { x, y } = canvasPoint(event);
  const rect = frameRect(canvas.clientWidth, canvas.clientHeight);
  ed.project = structuredClone(now.base);
  const clip = findClip(ed.project, now.id)?.clip;
  if (!clip) return;
  const { project } = ed;
  const from = now.from;
  const place = now.place;
  if (ed.overlay === "crop") {
    // Moves in source pixels along the turned axes of the clip.
    const a = toLocal(place, now.x, now.y);
    const b = toLocal(place, x, y);
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const even = (value: number) => Math.round(value / 2) * 2;
    const fit = (value: number, most: number) => even(Math.min(Math.max(0, most), Math.max(0, value)));
    const next = { cropLeft: from.cropLeft, cropRight: from.cropRight, cropTop: from.cropTop, cropBottom: from.cropBottom };
    const handle = now.handle;
    if (handle === "move") {
      const sx = Math.min(from.cropRight, Math.max(-from.cropLeft, dx));
      const sy = Math.min(from.cropBottom, Math.max(-from.cropTop, dy));
      Object.assign(next, { cropLeft: even(from.cropLeft + sx), cropRight: even(from.cropRight - sx), cropTop: even(from.cropTop + sy), cropBottom: even(from.cropBottom - sy) });
    } else {
      if (handle.includes("w")) next.cropLeft = fit(from.cropLeft + dx, place.srcW - from.cropRight - 16);
      if (handle.includes("e")) next.cropRight = fit(from.cropRight - dx, place.srcW - from.cropLeft - 16);
      if (handle.includes("n")) next.cropTop = fit(from.cropTop + dy, place.srcH - from.cropBottom - 16);
      if (handle.includes("s")) next.cropBottom = fit(from.cropBottom - dy, place.srcH - from.cropTop - 16);
    }
    const changed = (Object.keys(next) as (keyof typeof next)[]).filter((one) => next[one] !== from[one]);
    write(clip, Object.fromEntries(changed.map((one) => [one, next[one]])));
  } else if (now.handle === "move") {
    let nx = from.x + (x - now.x) / rect.w;
    let ny = from.y + (y - now.y) / rect.h;
    // Snaps to the centre of the frame while snapping is on; Shift moves freely.
    if (ed.snapping && !event.shiftKey) {
      if (Math.abs(nx) * rect.w < 6) nx = 0;
      if (Math.abs(ny) * rect.h < 6) ny = 0;
    }
    write(clip, { x: Math.round(nx * 10000) / 10000, y: Math.round(ny * 10000) / 10000 });
  } else if (now.handle === "rotate") {
    const angle = (Math.atan2(y - place.cy, x - place.cx) * 180) / Math.PI;
    let turn = from.rotation + (angle - now.angle);
    turn = ((((turn + 180) % 360) + 360) % 360) - 180;
    // Shift turns in steps of 15 degrees.
    if (event.shiftKey) turn = Math.round(turn / 15) * 15;
    write(clip, { rotation: Math.round(turn * 10) / 10 });
  } else {
    // A corner sizes the clip about the opposite corner; Alt sizes it about its centre.
    const centre = { x: place.cx, y: place.cy };
    const pivot = event.altKey ? centre : now.anchor;
    const reach = Math.max(4, Math.hypot(now.x - pivot.x, now.y - pivot.y));
    let ratio = Math.hypot(x - pivot.x, y - pivot.y) / reach;
    let scale = Math.min(8, Math.max(0.02, from.scale * ratio));
    // Without Shift the size catches at 100%.
    if (!event.shiftKey && Math.abs(scale - 1) < 0.03) scale = 1;
    ratio = scale / from.scale;
    const cx = pivot.x + (centre.x - pivot.x) * ratio;
    const cy = pivot.y + (centre.y - pivot.y) * ratio;
    write(clip, {
      scale: Math.round(scale * 1000) / 1000,
      x: Math.round(((cx - rect.x) / rect.k / project.width - 0.5) * 10000) / 10000,
      y: Math.round(((cy - rect.y) / rect.k / project.height - 0.5) * 10000) / 10000,
    });
  }
  dirty("viewer", "inspector", "timeline");
}

const holdNames: Record<string, string> = { move: "Move picture", rotate: "Rotate", crop: "Crop" };

function setupPointer(): void {
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || ed.viewer === "live") return;
    const { x, y } = canvasPoint(event);
    if (ed.viewer === "source") {
      if (!capturePick() && y >= canvas.clientHeight - JOG) {
        canvas.setPointerCapture(event.pointerId);
        jogTo(x);
        canvas.dataset.jog = "1";
      }
      return;
    }
    const hit = hitControl(x, y);
    const clip = controlTarget();
    if (!hit || !clip) return;
    event.preventDefault();
    canvas.setPointerCapture(event.pointerId);
    const rect = frameRect(canvas.clientWidth, canvas.clientHeight);
    const place = placement(clip, rect);
    const box = cropBox(place);
    const opposite: Record<string, [number, number]> = { nw: [box.right, box.bottom], ne: [box.left, box.bottom], se: [box.left, box.top], sw: [box.right, box.top] };
    const [ax, ay] = opposite[hit.handle] ?? [0, 0];
    held = {
      handle: hit.handle,
      id: clip.id,
      x,
      y,
      base: ed.history.current(),
      from: place.state,
      place,
      anchor: toCanvas(place, ax, ay),
      angle: (Math.atan2(y - place.cy, x - place.cx) * 180) / Math.PI,
    };
  });
  canvas.addEventListener("pointermove", (event) => {
    const { x, y } = canvasPoint(event);
    if (canvas.dataset.jog) {
      jogTo(x);
      return;
    }
    if (held) {
      drag(event, held);
      return;
    }
    const hit = ed.viewer === "timeline" ? hitControl(x, y) : null;
    canvas.style.cursor = hit ? cursorOf[hit.handle] : ed.viewer === "source" && y >= canvas.clientHeight - JOG ? "pointer" : "";
    const lit = hit && hit.handle !== "move" ? hit : null;
    if (lit?.handle !== hoverHandle?.handle) {
      hoverHandle = lit ? (handles(controlTarget()!, frameRect(canvas.clientWidth, canvas.clientHeight)).find((one) => one.handle === lit.handle) ?? null) : null;
      dirty("viewer");
    }
  });
  const end = () => {
    if (canvas.dataset.jog) {
      delete canvas.dataset.jog;
      return;
    }
    if (!held) return;
    const handle = held.handle;
    held = null;
    commit(ed.overlay === "crop" ? "Crop" : (holdNames[handle] ?? "Size picture"), () => undefined);
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", () => {
    if (held) {
      held = null;
      restore();
    }
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && held) {
      event.preventDefault();
      event.stopPropagation();
      held = null;
      restore();
    }
  }, true);
}

function jogTo(x: number): void {
  const total = sourceSeconds(sourceItem());
  ed.source.seconds = Math.min(total, Math.max(0, ((x - 8) / Math.max(1, canvas.clientWidth - 16)) * total));
  dirty("viewer");
}

// ---- The sound of the timeline. ----

/** The timeline seconds up to which the program plays sound now; null when it plays none. */
let soundUntil: number | null = null;
let soundAsking = false;

function stopSound(): void {
  if (soundUntil === null && !soundAsking) return;
  soundUntil = null;
  void ed.host.bridge.stopTimelineAudio().catch(() => undefined);
}

/** Plays the sound of the timeline from the playhead, for as long as the program mixes ahead. */
async function startSound(): Promise<void> {
  if (soundAsking) return;
  soundAsking = true;
  const from = ed.playhead / ed.project.fps;
  try {
    const seconds = await ed.host.bridge.playTimelineAudio(ed.project, from);
    // Silence there: ask again a little later in the playback.
    soundUntil = ed.shuttle === 1 && ed.viewer === "timeline" ? from + (seconds > 0 ? seconds : 2) : null;
    if (soundUntil === null) void ed.host.bridge.stopTimelineAudio().catch(() => undefined);
  } catch {
    soundUntil = null;
  }
  soundAsking = false;
}

/** Keeps the sound with the picture: asked again before it runs out, and after a jump. */
function keepSound(jumped: boolean): void {
  if (ed.shuttle !== 1 || ed.viewer !== "timeline") {
    stopSound();
    return;
  }
  const now = ed.playhead / ed.project.fps;
  if (jumped || soundUntil === null || now > soundUntil - 1.5) {
    if (!soundAsking) void startSound();
  }
}

// ---- Playback. ----

let clockAt = 0;
let position = 0;
let ticking = 0;
/** The playhead the last tick left, to notice a jump made by hand. */
let lastFrame = 0;

export function setShuttle(speed: number): void {
  if (ed.viewer === "live") return;
  const end = ed.viewer === "source" ? sourceSeconds(sourceItem()) : timelineEnd(ed.project);
  const now = ed.viewer === "source" ? ed.source.seconds : ed.playhead;
  // A play from the very end starts again from the beginning.
  if (speed > 0 && now >= end - (ed.viewer === "source" ? 0.05 : 1)) {
    if (ed.viewer === "source") ed.source.seconds = ed.source.in ?? 0;
    else seek(ed.marks.in ?? 0);
  }
  ed.shuttle = speed;
  dropWaiting(1);
  // Sound plays at normal speed forwards only.
  if (speed === 1 && ed.viewer === "timeline") {
    stopSound();
    void startSound();
  } else stopSound();
  if (speed !== 0 && !ticking) {
    position = ed.viewer === "source" ? ed.source.seconds : ed.playhead;
    lastFrame = ed.playhead;
    clockAt = performance.now();
    ticking = requestAnimationFrame(tick);
  }
  dirty("viewer", "chrome");
  showShuttle();
}

function tick(now: number): void {
  ticking = 0;
  if (ed.shuttle === 0 || ed.viewer === "live" || !ed.host.shown()) {
    ed.shuttle = 0;
    stopSound();
    showShuttle();
    dirty("viewer");
    return;
  }
  const seconds = (now - clockAt) / 1000;
  clockAt = now;
  if (ed.viewer === "source") {
    const end = sourceSeconds(sourceItem());
    position += seconds * ed.shuttle;
    ed.source.seconds = Math.min(end, Math.max(0, position));
    if (position >= end || position <= 0) ed.shuttle = 0;
    dirty("viewer");
  } else {
    // A click on the ruler during playback moves the playback there.
    const jumped = ed.playhead !== lastFrame;
    if (jumped) position = ed.playhead;
    const end = ed.marks.out ?? timelineEnd(ed.project);
    position += seconds * ed.project.fps * ed.shuttle;
    if (position >= end || position <= 0) {
      seek(Math.min(end, Math.max(0, position)));
      ed.shuttle = 0;
    } else {
      seek(position);
      prefetch(ed.shuttle);
    }
    lastFrame = ed.playhead;
    keepSound(jumped);
  }
  if (ed.shuttle !== 0) ticking = requestAnimationFrame(tick);
  else {
    stopSound();
    showShuttle();
    dirty("viewer");
  }
}

export const stopShuttle = () => ed.shuttle !== 0 && setShuttle(0);
export const playForward = () => setShuttle(ed.shuttle > 0 ? Math.min(8, ed.shuttle * 2) : 1);
export const playReverse = () => setShuttle(ed.shuttle < 0 ? Math.max(-8, ed.shuttle * 2) : -1);
export const togglePlay = () => setShuttle(ed.shuttle === 0 ? 1 : 0);

/** Steps the viewer that shows by frames. */
export function step(frames: number): void {
  stopShuttle();
  if (ed.viewer === "source") {
    ed.source.seconds = Math.min(sourceSeconds(sourceItem()), Math.max(0, ed.source.seconds + frames / ed.project.fps));
    dirty("viewer");
  } else seek(ed.playhead + frames);
}

export function goToStart(): void {
  stopShuttle();
  if (ed.viewer === "source") {
    ed.source.seconds = 0;
    dirty("viewer");
  } else seek(0);
}

export function goToEnd(): void {
  stopShuttle();
  if (ed.viewer === "source") {
    ed.source.seconds = sourceSeconds(sourceItem());
    dirty("viewer");
  } else seek(Math.max(0, timelineEnd(ed.project) - 1));
}

/** Marks in or out on the viewer that shows: the file in Source, the timeline otherwise. */
export function mark(which: "in" | "out"): void {
  if (ed.viewer === "source") {
    if (which === "in") ed.source.in = ed.source.seconds;
    else ed.source.out = ed.source.seconds;
    if (ed.source.in !== null && ed.source.out !== null && ed.source.out <= ed.source.in) {
      if (which === "in") ed.source.out = null;
      else ed.source.in = null;
    }
    dirty("viewer");
    return;
  }
  if (which === "in") markIn();
  else markOut();
}

export function clearViewerMarks(): void {
  if (ed.viewer === "source") {
    ed.source.in = null;
    ed.source.out = null;
    dirty("viewer");
  } else clearMarks();
}

function showShuttle(): void {
  const speed = document.getElementById("tr-speed");
  if (speed) {
    speed.textContent = ed.shuttle === 0 ? "" : `${ed.shuttle < 0 ? "◀" : "▶"} ${Math.abs(ed.shuttle)}x`;
    speed.classList.toggle("back", ed.shuttle < 0);
  }
  document.querySelector('#editor-transport [data-act="play"]')?.setAttribute("aria-pressed", String(ed.shuttle > 0));
  document.querySelector('#editor-transport [data-act="reverse"]')?.setAttribute("aria-pressed", String(ed.shuttle < 0));
}

/** Loads a file into the source viewer. */
export function openSource(path: string): void {
  if (ed.source.path !== path) ed.source = { path, seconds: 0, in: null, out: null };
  noteMedia(path);
  void probe(path);
  setViewer("source");
}

export function setViewer(mode: ViewerMode): void {
  if (ed.viewer === mode) return;
  stopShuttle();
  ed.viewer = mode;
  ed.host.render();
  dirty("viewer", "chrome");
}

// ---- The transport under the viewer. ----

const solid = (path: string) => `<svg class="solid" viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
const line = (path: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
const icons = {
  toStart: solid("M2 3h2v10H2zM14 3v10L5 8z"),
  frameBack: solid("M10 3v10L3 8zM11 3h2v10h-2z"),
  reverse: solid("M12 3v10L3 8z"),
  stop: solid("M4 4h8v8H4z"),
  play: solid("M4 3v10l9-5z"),
  frameForward: solid("M6 3v10l7-5zM3 3h2v10H3z"),
  toEnd: solid("M12 3h2v10h-2zM2 3v10l9-5z"),
  markIn: line("M9 2.5H5v11h4M12 8H8"),
  markOut: line("M7 2.5h4v11H7M4 8h4"),
  clear: line("M4 4l8 8M12 4l-8 8"),
  insert: line("M2 4h4v8H2zM10 4h4v8h-4M8 2v12M6.5 6L8 8l1.5-2"),
  overwrite: line("M2 4h12v8H2zM6 4v8M10 4v8M7 1.5h2"),
  append: line("M2 4h7v8H2zM11 8h3.5M13 6.5L14.5 8 13 9.5"),
  autoKey: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2L12.8 8 8 12.8 3.2 8z"/><circle cx="13" cy="3" r="2" class="dot"/></svg>`,
};

let footKey = "";

function iconButton(label: string, keys: string, icon: string, action: () => void, extra: { className?: string; act?: string; disabled?: boolean } = {}): HTMLButtonElement {
  const button = ed.host.h("button", { type: "button", className: extra.className ?? "ic", title: keys ? `${label} · ${keys}` : label, disabled: Boolean(extra.disabled) });
  if (extra.act) button.dataset.act = extra.act;
  button.setAttribute("aria-label", label);
  button.innerHTML = icon;
  button.addEventListener("click", action);
  return button;
}

/** The choice of the on-screen control and Auto key, at the bottom left of the viewer. */
function controlTools(): HTMLElement {
  const { h } = ed.host;
  const select = h("select", { className: "vtool-select", id: "viewer-control", title: "The control on the viewer for the selected clip" });
  select.setAttribute("aria-label", "On-screen control");
  for (const [value, label] of [["transform", "Transform"], ["crop", "Crop"], ["off", "Off"]] as const) select.append(h("option", { value, textContent: label, selected: ed.overlay === value }));
  select.addEventListener("change", () => {
    ed.overlay = select.value as typeof ed.overlay;
    try {
      localStorage.setItem("record.video.overlay", ed.overlay);
    } catch {
      // The choice lasts for this run.
    }
    hoverHandle = null;
    dirty("viewer");
  });
  const auto = iconButton("Auto key: a change on the viewer or in the inspector keys the playhead, even where the property has no keyframes", "", icons.autoKey, () => {
    ed.autoKey = !ed.autoKey;
    ed.host.say(ed.autoKey ? "Auto key on: changes write keyframes at the playhead" : "Auto key off");
    syncTools();
    dirty("viewer");
  }, { className: "ic vtool-auto" });
  auto.id = "viewer-autokey";
  return h("div", { className: "group vtools" }, select, auto);
}

function syncTools(): void {
  const select = document.getElementById("viewer-control") as HTMLSelectElement | null;
  if (select && select.value !== ed.overlay) select.value = ed.overlay;
  document.getElementById("viewer-autokey")?.setAttribute("aria-pressed", String(ed.autoKey));
}

/** The transport, the marks and in Source the three edits. Rebuilt when the mode changes. */
export function buildTransport(): void {
  const item = sourceItem();
  const key = `${ed.viewer}|${ed.source.path}|${Boolean(item)}|${JSON.stringify(sources.pick)}|${pickName()}|${sources.filters}|${recordKey()}`;
  if (key === footKey) return;
  footKey = key;
  const { h } = ed.host;
  const source = ed.viewer === "source";
  const usable = !source || Boolean(item);
  const parts: HTMLElement[] = [];
  parts.push(source ? h("div", { className: "group vtools" }, pickerButton(), optionsButton() ?? "") : controlTools());
  // A capture or audio source has nothing to play or insert: its own controls only.
  if (source && capturePick()) {
    const pick = sources.pick;
    if (pick.kind === "display" && ed.host.useAsLiveSource) {
      const use = h("button", { type: "button", className: "lbutton", textContent: "Use as live source", title: "Record this display" });
      use.addEventListener("click", () => {
        ed.host.useAsLiveSource?.(pick.index);
        ed.host.say(`Recording ${pickName()}`, "good");
      });
      parts.push(h("div", { className: "group" }, use));
    } else if (pick.kind === "layer") {
      const toggle = h("button", { type: "button", className: "lbutton", textContent: sources.filters ? "With filters" : "Without filters", title: "Show the source with or without its filters" });
      toggle.setAttribute("aria-pressed", String(sources.filters));
      toggle.addEventListener("click", () => {
        sources.filters = !sources.filters;
        buildTransport();
        dirty("viewer");
      });
      parts.push(h("div", { className: "group" }, toggle));
    } else if (pick.kind === "audio") {
      const controls = audioControls();
      if (controls) parts.push(controls);
    }
    parts.push(h("span", { className: "frame", id: "viewer-frame" }));
    document.getElementById("editor-transport")!.replaceChildren(...parts);
    return;
  }
  parts.push(
    h(
      "div",
      { className: "group" },
      iconButton("Go to start", keysOf("goToStart"), icons.toStart, goToStart, { act: "start" }),
      iconButton("Frame back", keysOf("frameBack"), icons.frameBack, () => step(-1), { act: "back" }),
      iconButton("Play reverse", keysOf("playReverse"), icons.reverse, playReverse, { act: "reverse" }),
      iconButton("Stop", keysOf("playStop"), icons.stop, () => setShuttle(0), { act: "stop" }),
      iconButton("Play", "Space", icons.play, () => (ed.shuttle > 0 ? setShuttle(0) : setShuttle(1)), { className: "ic play", act: "play" }),
      iconButton("Frame forward", keysOf("frameForward"), icons.frameForward, () => step(1), { act: "forward" }),
      iconButton("Go to end", keysOf("goToEnd"), icons.toEnd, goToEnd, { act: "end" }),
    ),
    h("span", { className: "speed", id: "tr-speed" }),
    h(
      "div",
      { className: "group marks" },
      iconButton("Mark in", keysOf("markIn"), icons.markIn, () => mark("in"), { disabled: !usable }),
      iconButton("Mark out", keysOf("markOut"), icons.markOut, () => mark("out"), { disabled: !usable }),
      iconButton("Clear in and out", keysOf("clearMarks"), icons.clear, clearViewerMarks, { disabled: !usable }),
    ),
  );
  if (source) {
    const run = (mode: "insert" | "overwrite" | "append") => () => {
      const now = sourceItem();
      if (!now) return;
      placeMedia(now, mode);
      setViewer("timeline");
    };
    parts.push(
      h(
        "div",
        { className: "group edits" },
        iconButton("Insert at the playhead", keysOf("insertEdit"), icons.insert, run("insert"), { className: "ic amber", disabled: !item }),
        iconButton("Overwrite at the playhead", keysOf("overwriteEdit"), icons.overwrite, run("overwrite"), { className: "ic red", disabled: !item }),
        iconButton("Append to the end", keysOf("appendEdit"), icons.append, run("append"), { className: "ic", disabled: !item }),
      ),
    );
  }
  parts.push(h("span", { className: "frame", id: "viewer-frame" }));
  document.getElementById("editor-transport")!.replaceChildren(...parts);
  showShuttle();
  syncTools();
}

/** The switch of the viewer: Live, Source, Timeline. */
export function buildModeSwitch(recording: boolean): void {
  const holder = document.getElementById("viewer-mode");
  if (!holder) return;
  const key = `${ed.viewer}|${recording}|${ed.source.path ? baseName(ed.source.path) : ""}`;
  if (holder.dataset.key === key) return;
  holder.dataset.key = key;
  const { h } = ed.host;
  const modes: { mode: ViewerMode; label: string; title: string }[] = [
    { mode: "live", label: "Live", title: "The screen as it records: source, layers and output" },
    { mode: "source", label: "Source", title: `A file of the media pool, to mark the part to insert · ${keysOf("viewerToggle")}` },
    { mode: "timeline", label: "Timeline", title: `The edit as it plays · ${keysOf("viewerToggle")}` },
  ];
  holder.replaceChildren(
    ...modes.map((one) => {
      const button = h("button", { type: "button", textContent: one.label, title: one.title, disabled: recording && one.mode !== "live" });
      button.dataset.id = `viewer-${one.mode}`;
      button.setAttribute("aria-pressed", String(ed.viewer === one.mode));
      if (one.mode === "live" && recording) button.classList.add("rec");
      button.addEventListener("click", () => setViewer(one.mode));
      return button;
    }),
  );
}

export function setupViewer(): void {
  canvas = document.getElementById("editor-picture") as HTMLCanvasElement;
  try {
    const saved = localStorage.getItem("record.video.overlay");
    if (saved === "transform" || saved === "crop" || saved === "off") ed.overlay = saved;
  } catch {
    // Transform is the default control.
  }
  setupPointer();
  setupSources();
  // The dropdown asks for a file of the media pool.
  document.addEventListener("record:openSource", (event) => openSource(String((event as CustomEvent).detail)));
  onPaint("viewer", paintViewer);
  if ("ResizeObserver" in window) new ResizeObserver(() => dirty("viewer")).observe(canvas);
  // The program's sound ended: ask for more while playback runs on.
  ed.host.bridge.on("timelinePlayed", () => {
    if (ed.shuttle === 1 && ed.viewer === "timeline" && soundUntil !== null && ed.playhead / ed.project.fps >= soundUntil - 0.25) {
      soundUntil = null;
      void startSound();
    }
  });
}

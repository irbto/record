// The on-screen control of the selected clip over the program: Transform
// (move, size, turn), 3D transform (the orbit gizmo, in three.ts) or Crop
// (the edges), its handles, and the pointer on the viewer, which also jogs
// the source.

import { token } from "../draw";
import type { KeyedProperty, TimelineClip } from "../types";
import { capturePick } from "../vsource";
import { frameAt, nearestFrame } from "../vframes";
import { animated, setValue } from "../vkeys";
import { clipEnd, findClip } from "../vmodel";
import { focused } from "../vops";
import { commit, dirty, ed, restore } from "../vstate";
import { canvas, type Rect, frameRect, stateAt, placement, playing, pictureWidth, sourceTime, JOG, jogTo } from "./program";
import { cursorThree, dragThree, hitGizmo, hoverThree, paintThree, pressThree, releaseThree, resetThree, threeHeld } from "./three";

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

export function paintControl(g: CanvasRenderingContext2D, rect: Rect): void {
  const clip = controlTarget();
  if (ed.overlay === "3d" || !clip) {
    paintThree(g, ed.overlay === "3d" ? clip : null);
    return;
  }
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

export function setHoverHandle(next: typeof hoverHandle): void {
  hoverHandle = next;
}

interface Held {
  handle: Handle;
  id: string;
  x: number;
  y: number;
  base: import("../types").VideoProject;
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
  if (!clip || ed.overlay === "3d") return null;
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

export function setupPointer(): void {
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
    const clip = controlTarget();
    if (clip && ed.overlay === "3d") {
      const part = hitGizmo(x, y);
      if (!part) return;
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      pressThree(clip, part, x, y, { x: event.clientX, y: event.clientY });
      canvas.style.cursor = cursorThree(part);
      return;
    }
    const hit = hitControl(x, y);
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
    if (threeHeld()) {
      dragThree(event, x, y);
      return;
    }
    if (ed.viewer === "timeline" && ed.overlay === "3d") {
      const part = controlTarget() ? hitGizmo(x, y) : null;
      canvas.style.cursor = cursorThree(part);
      hoverThree(part);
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
    if (threeHeld()) {
      releaseThree(true);
      return;
    }
    if (!held) return;
    const handle = held.handle;
    held = null;
    commit(ed.overlay === "crop" ? "Crop" : (holdNames[handle] ?? "Size picture"), () => undefined);
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointerleave", () => hoverThree(null));
  canvas.addEventListener("dblclick", (event) => {
    if (ed.viewer !== "timeline" || ed.overlay !== "3d") return;
    const box = canvas.getBoundingClientRect();
    const clip = controlTarget();
    if (clip && hitGizmo(event.clientX - box.left, event.clientY - box.top)) resetThree(clip);
  });
  canvas.addEventListener("pointercancel", () => {
    releaseThree(false);
    if (held) {
      held = null;
      restore();
    }
  });
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && threeHeld()) {
      event.preventDefault();
      event.stopPropagation();
      releaseThree(false);
      return;
    }
    if (event.key === "Escape" && held) {
      event.preventDefault();
      event.stopPropagation();
      held = null;
      restore();
    }
  }, true);
}

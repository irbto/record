// The keyframe strip of the Pan/Crop editor: the clip's pictures, a playhead,
// and a row of diamonds for every property, with the pointer that seeks,
// picks, moves, adds and deletes keys.

import { token } from "../draw";
import type { Ease, KeyedProperty, TimelineClip } from "../types";
import { frameAt, quantize, want } from "../vframes";
import { animated, channelNames, drawKeyShape, evaluate, keyHere, toggleKeyAt } from "../vkeys";
import { openKeyMenu, type KeyTarget } from "../vkeymenu";
import { easeOf, maskPointsAt, setPlain, sourceAt } from "../vmodel";
import { seek, tc } from "../vops";
import { commit, dirty, ed, restore } from "../vstate";
import { type Point, ce, keysCanvas, side, tilt, found, fps, timeIn, lengthOf, edit, fit } from "./view";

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

export function keyRows(clip: TimelineClip): KeyRow[] {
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
export function setHotRow(row: string | null): void {
  if (ce.hotRow === row) return;
  ce.hotRow = row;
  for (const one of side?.querySelectorAll<HTMLElement>("[data-row]") ?? []) one.classList.toggle("hot", one.dataset.row === row);
  tilt?.classList.toggle("hot", row === "rotateX" || row === "rotateY" || row === "perspective");
  dirty("clip");
}

export function stripScale(clip: TimelineClip): number {
  const room = Math.max(40, keysCanvas.clientWidth - GUTTER - 12);
  if (!ce.strip.scale) ce.strip.scale = room / Math.max(0.1, lengthOf(clip));
  return ce.strip.scale;
}

const xAt = (clip: TimelineClip, seconds: number) => GUTTER + (seconds - ce.strip.first) * stripScale(clip);
const secondsAt = (clip: TimelineClip, x: number) => ce.strip.first + (x - GUTTER) / stripScale(clip);

export function paintKeys(): void {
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
      const keys = row.times.map((t, at): import("../types").Key => [t, row.values![at]!, row.eases[at]!]);
      const low = Math.min(...row.values);
      const high = Math.max(...row.values);
      const yOf = (value: number) => (high > low ? y + ROW - 3 - ((value - low) / (high - low)) * (ROW - 6) : y + ROW / 2);
      g.strokeStyle = "rgb(65 214 224 / 0.45)";
      g.lineWidth = 1;
      g.beginPath();
      const from = Math.max(GUTTER, xAt(clip, row.times[0]!));
      const to = Math.min(right, xAt(clip, row.times[row.times.length - 1]!));
      const points: number[] = [];
      for (let px = from; px <= to; px += 2) points.push(yOf(evaluate(keys, secondsAt(clip, px), keys[0]![1])) - y);
      const eased = easeCurve(`${clip.id}:${row.id}`, points);
      eased.forEach((py, at) => (at ? g.lineTo(from + at * 2, y + py) : g.moveTo(from, y + py)));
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

let stripHeld: null | { kind: "time" } | { kind: "key"; row: string; index: number; base: import("../types").VideoProject; x: number; moved: boolean } = null;

function keysPoint(event: { clientX: number; clientY: number }): Point {
  const box = keysCanvas.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}

export function seekIn(clip: TimelineClip, seconds: number): void {
  const t = Math.min(lengthOf(clip) - 1 / fps(), Math.max(0, seconds));
  seek(clip.start + Math.round(t * fps()), false);
}

/** Moves one keyframe to a time, between its neighbours. */
function moveKey(clip: TimelineClip, rowId: string, index: number, seconds: number, free = false): void {
  const step = 1 / fps();
  // Keys land on timeline frames, even in a clip that starts between them; Alt places them freely.
  const snapT = free ? seconds : (Math.round(clip.start + seconds * fps()) - clip.start) * step;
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

export function deleteKey(rowId: string, index: number): void {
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

export function setupStrip(): void {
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
    moveKey(clip, keyHeld.row, keyHeld.index, secondsAt(clip, p.x), event.altKey);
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

export function stripFit(): void {
  ce.strip = { ...ce.strip, first: 0, scale: 0 };
  dirty("clip");
}

// ---- The resting hint: shown only when the pointer rests on the strip a while. ----

const REST_MS = 10_000;

/** Fades a quiet hint in below the last row after the pointer rests on the strip; any activity hides it. */
export function setupStripHint(hint: HTMLElement): void {
  let timer = 0;
  let inside = false;
  const hide = () => {
    hint.classList.remove("on");
    window.clearTimeout(timer);
    if (inside) timer = window.setTimeout(show, REST_MS);
  };
  const show = () => {
    const now = found();
    if (!now || !inside) return;
    // Below the last row, only when there is room for it.
    const below = RULER + THUMBS + keyRows(now.clip).length * ROW - ce.strip.scrollY + 8;
    const room = keysCanvas.clientHeight - below;
    if (room < 18) return;
    hint.style.top = `${keysCanvas.offsetTop + below + Math.min(12, room - 18)}px`;
    hint.style.left = `${keysCanvas.offsetLeft + GUTTER}px`;
    hint.classList.add("on");
  };
  keysCanvas.addEventListener("pointerenter", () => {
    inside = true;
    hide();
  });
  keysCanvas.addEventListener("pointerleave", () => {
    inside = false;
    hide();
  });
  for (const name of ["pointermove", "pointerdown", "wheel"] as const) keysCanvas.addEventListener(name, hide, { passive: true });
  window.addEventListener("keydown", hide, true);
}

// ---- The curves between keys ease into a new shape when a key changes, so the
// line from keyframe to keyframe flows instead of jumping. ----

const curves = new Map<string, { ys: number[]; at: number }>();
let curveFrame = 0;
const calm = window.matchMedia?.("(prefers-reduced-motion: reduce)");

function easeCurve(id: string, target: number[]): number[] {
  const now = performance.now();
  const kept = curves.get(id);
  if (!kept || kept.ys.length !== target.length || calm?.matches) {
    curves.set(id, { ys: target.slice(), at: now });
    return target;
  }
  // About 220 ms to cover two thirds of the way.
  const k = 1 - Math.exp(-Math.min(100, now - kept.at) / 220);
  kept.at = now;
  let moving = false;
  for (let i = 0; i < target.length; i++) {
    const gap = target[i]! - kept.ys[i]!;
    if (Math.abs(gap) < 0.2) kept.ys[i] = target[i]!;
    else {
      kept.ys[i]! += gap * k;
      moving = true;
    }
  }
  if (moving && !curveFrame) {
    curveFrame = requestAnimationFrame(() => {
      curveFrame = 0;
      paintKeys();
    });
  }
  return kept.ys;
}

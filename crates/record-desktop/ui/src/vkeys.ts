// Keyframes of a clip, for every property that takes them: the opacity and
// the volume (levels from 0 to 1, where one key is a constant), and the
// transform and the crop (`TimelineClip.keys`, where any key animates). The
// inspector, the viewer's controls and the timeline share these rules.

import type { Ease, Key, KeyedProperty, TimelineClip } from "./types";
import { clipEnd, clipFrames, keyWith, levelAt, plainOf, propAt, setPlain } from "./vmodel";
import { ed } from "./vstate";

export type Channel = "opacity" | "volume" | KeyedProperty;

export const channelNames: Record<Channel, string> = {
  opacity: "Opacity",
  volume: "Volume",
  x: "Position X",
  y: "Position Y",
  scale: "Zoom",
  rotation: "Rotation",
  rotateX: "Tilt",
  rotateY: "Turn",
  perspective: "Depth",
  cropLeft: "Crop left",
  cropRight: "Crop right",
  cropTop: "Crop top",
  cropBottom: "Crop bottom",
};

const isLevel = (channel: Channel): channel is "opacity" | "volume" => channel === "opacity" || channel === "volume";

export function keysOf(clip: TimelineClip, channel: Channel): Key[] {
  return isLevel(channel) ? clip[channel] : (clip.keys?.[channel] ?? []);
}

function setKeys(clip: TimelineClip, channel: Channel, keys: Key[]): void {
  if (isLevel(channel)) {
    clip[channel] = keys;
    return;
  }
  clip.keys ??= {};
  if (keys.length) clip.keys[channel] = keys;
  else delete clip.keys[channel];
  if (!Object.keys(clip.keys).length) delete clip.keys;
}

/** True when the property follows keyframes. One level key is a constant; any other key animates. */
export function animated(clip: TimelineClip, channel: Channel): boolean {
  const keys = keysOf(clip, channel);
  return isLevel(channel) ? keys.length > 1 : keys.length > 0;
}

/** Seconds from the clip start to the playhead, on a frame. */
export const keyTime = (clip: TimelineClip) => Math.round(ed.playhead - clip.start) / ed.project.fps;
export const inside = (clip: TimelineClip) => ed.playhead >= clip.start && ed.playhead < clipEnd(clip, ed.project.fps);
const near = (a: number, b: number) => Math.abs(a - b) < 0.5 / ed.project.fps;

export function valueAt(clip: TimelineClip, channel: Channel, seconds = Math.max(0, keyTime(clip))): number {
  return isLevel(channel) ? levelAt(clip[channel], seconds) : propAt(clip, channel, seconds);
}

/** True when a keyframe sits at the playhead. */
export function keyHere(clip: TimelineClip, channel: Channel): boolean {
  if (!animated(clip, channel) || !inside(clip)) return false;
  const t = keyTime(clip);
  return keysOf(clip, channel).some((key) => near(key[0], t));
}

/** Writes a key at a time; a key already there keeps its ease. */
function writeKey(keys: Key[], t: number, value: number): Key[] {
  const out = keys.map((key) => keyWith(key, key[0]));
  const at = out.findIndex((key) => near(key[0], t));
  if (at >= 0) out[at] = keyWith(out[at]!, out[at]![0], value);
  else out.push(newKey(t, value));
  return out.sort((first, second) => first[0] - second[0]);
}

/**
 * Sets a property at the playhead. Where it follows keyframes, or with
 * auto key on, this writes a keyframe at the playhead; else it sets the
 * plain value for the whole clip.
 */
export function setValue(clip: TimelineClip, channel: Channel, value: number): void {
  const t = keyTime(clip);
  const keyed = animated(clip, channel);
  if ((keyed || ed.autoKey) && inside(clip)) {
    if (keyed) setKeys(clip, channel, writeKey(keysOf(clip, channel), t, value));
    else if (isLevel(channel)) {
      // The first key of a level keeps the level it had at the start.
      const before = levelAt(clip[channel], 0);
      const length = clipFrames(clip, ed.project.fps) / ed.project.fps;
      setKeys(clip, channel, near(t, 0) ? [[0, value], [length, before]] : [[0, before], [t, value]]);
    } else setKeys(clip, channel, [[t, value]]);
    return;
  }
  if (keyed) return;
  if (isLevel(channel)) clip[channel] = value >= 0.999 ? [] : [[0, value]];
  else setPlain(clip, channel, value);
}

/** Adds a keyframe at the playhead, or removes the one there. Answers true when one was added. */
export function toggleKeyAt(clip: TimelineClip, channel: Channel): boolean {
  const t = keyTime(clip);
  const value = valueAt(clip, channel, t);
  const keys = keysOf(clip, channel);
  if (!animated(clip, channel)) {
    if (isLevel(channel)) {
      const length = clipFrames(clip, ed.project.fps) / ed.project.fps;
      setKeys(clip, channel, near(t, 0) ? [[0, value], [length, value]] : [[0, value], [t, value]]);
    } else setKeys(clip, channel, [[t, value]]);
    return true;
  }
  const at = keys.findIndex((key) => near(key[0], t));
  if (at < 0) {
    setKeys(clip, channel, writeKey(keys, t, value));
    return true;
  }
  const rest = keys.filter((_, index) => index !== at);
  if (isLevel(channel)) {
    if (rest.length === 1) setKeys(clip, channel, rest[0]![1] >= 0.999 ? [] : [[0, rest[0]![1]]]);
    else setKeys(clip, channel, rest);
  } else {
    // The last key leaves its value as the plain one.
    if (!rest.length) setPlain(clip, channel, keys[at]![1]);
    setKeys(clip, channel, rest);
  }
  return false;
}

/** The frames of the keyframes of a property on the timeline. */
export function keyFrames(clip: TimelineClip, channel: Channel): number[] {
  if (!animated(clip, channel)) return [];
  return keysOf(clip, channel).map((key) => clip.start + Math.round(key[0] * ed.project.fps)).sort((a, b) => a - b);
}

export function clearKeys(clip: TimelineClip, channel: Channel): void {
  if (!isLevel(channel) && animated(clip, channel)) setPlain(clip, channel, valueAt(clip, channel));
  setKeys(clip, channel, []);
}

export { plainOf };

// ---- Eases. The evaluator lives in vmodel.ts beside the rest of the clip math; every part uses it from here. ----

export { eased, easeOf, keyWith, valueAt as evaluate } from "./vmodel";

export const easeNames: Record<Ease, string> = { linear: "Linear", easeIn: "Ease in", easeOut: "Ease out", easeInOut: "Ease in-out", hold: "Hold" };

const easeKey = "record.video.ease";
/** The ease that new keyframes take: the one picked last. */
export let defaultEase: Ease = (() => {
  try {
    const saved = localStorage.getItem(easeKey) as Ease | null;
    return saved && saved in easeNames ? saved : "linear";
  } catch {
    return "linear";
  }
})();

export function rememberEase(ease: Ease): void {
  defaultEase = ease;
  try {
    localStorage.setItem(easeKey, ease);
  } catch {
    // Remembered for this run.
  }
}

/** A new key with the default ease. */
export function newKey(t: number, value: number): Key {
  return defaultEase === "linear" ? [t, value] : [t, value, defaultEase];
}

/** Sets the ease of keys of a property by their index. */
export function setEase(clip: TimelineClip, channel: Channel, indices: number[], ease: Ease): void {
  const keys = keysOf(clip, channel).map((key, index): Key => (indices.includes(index) ? (ease === "linear" ? [key[0], key[1]] : [key[0], key[1], ease]) : key));
  setKeys(clip, channel, keys);
}

/** Sets the value of keys of a property by their index. */
export function setKeyValue(clip: TimelineClip, channel: Channel, indices: number[], value: number): void {
  setKeys(clip, channel, keysOf(clip, channel).map((key, index) => (indices.includes(index) ? keyWith(key, key[0], value) : key)));
}

/**
 * Holds a key until a time before the next one: the key holds, and a new key
 * at that time with the same value carries the old ease on to the next key.
 * Answers false when there is no next key.
 */
export function holdUntil(clip: TimelineClip, channel: Channel, index: number, seconds: number): boolean {
  const keys = keysOf(clip, channel);
  const key = keys[index];
  const next = keys[index + 1];
  if (!key || !next) return false;
  const step = 1 / ed.project.fps;
  // The playhead when it lies between the two; else the middle.
  const at = seconds > key[0] + step / 2 && seconds < next[0] - step / 2 ? Math.round(seconds / step) * step : Math.round((key[0] + next[0]) / 2 / step) * step;
  if (at <= key[0] || at >= next[0]) return false;
  const carried = keyWith(key, at, key[1]);
  const out = keys.map((one, at2): Key => (at2 === index ? [one[0], one[1], "hold"] : one));
  out.splice(index + 1, 0, carried);
  setKeys(clip, channel, out);
  return true;
}

/** Removes keys of a property by their index, with the same rules as the diamond. */
export function deleteKeys(clip: TimelineClip, channel: Channel, indices: number[]): void {
  const keys = keysOf(clip, channel);
  const rest = keys.filter((_, index) => !indices.includes(index));
  if (isLevel(channel)) {
    if (rest.length === 1) setKeys(clip, channel, rest[0]![1] >= 0.999 ? [] : [[0, rest[0]![1]]]);
    else setKeys(clip, channel, rest);
    return;
  }
  if (!rest.length && keys.length) setPlain(clip, channel, keys[indices[0] ?? 0]?.[1] ?? plainOf(clip, channel));
  setKeys(clip, channel, rest);
}

/**
 * Draws a keyframe by its ease, as editors do: a diamond for linear, a
 * rounded square for the eases (rounded on the eased side), a square for hold.
 */
export function drawKeyShape(g: CanvasRenderingContext2D, x: number, y: number, r: number, ease: Ease): void {
  g.beginPath();
  if (ease === "hold") g.rect(x - r * 0.8, y - r * 0.8, r * 1.6, r * 1.6);
  else if (ease === "linear") {
    g.moveTo(x, y - r);
    g.lineTo(x + r, y);
    g.lineTo(x, y + r);
    g.lineTo(x - r, y);
    g.closePath();
  } else {
    const s = r * 0.85;
    const round = r * 0.75;
    // Ease in rounds the leading side, ease out the trailing side, in-out both.
    const left = ease === "easeOut" ? 1 : round;
    const right = ease === "easeIn" ? 1 : round;
    g.roundRect(x - s, y - s, s * 2, s * 2, [left, right, right, left]);
  }
  g.fill();
}

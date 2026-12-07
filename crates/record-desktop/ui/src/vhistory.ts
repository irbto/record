// The History of the video editor, drawn: every step with a small picture of
// what it did. A framing step (zoom, crop, position, rotation, 3D) shows the
// clip's source with the frame before (ghosted) and after (solid) drawn on it,
// so the crop or zoom reads as nested in the video. A timeline step (move,
// trim, split, add, delete) shows the tracks it touched, the clips before as
// outlines and after as solid spans. A line under the name says what went
// from what to what. A small ruler at the top marks where on the timeline
// each step was taken; hovering a step lights its mark and back. A click goes
// to that step and puts the playhead where it acted.
//
// Rows are virtual (only the visible ones exist) and every step's facts and
// picture are cached by its JSON, so hundreds of steps stay quick.

import type { KeyedProperty, TimelineClip, TimelineTrack, VideoProject } from "./types";
import { keysOf } from "./keys";
import { clock, diffClip, type Change } from "./vclipeditor/history";
import { frameAt, nearestFrame, quantize, want } from "./vframes";
import { clipEnd, keyedProperties, propAt, sourceAt, timelineEnd } from "./vmodel";
import { seek } from "./vops";
import { geometryOf } from "./vrender";
import { ed, jumpHistory, redo, undo } from "./vstate";

const ROW = 48;
const THUMB_W = 68;
const THUMB_H = 38;

interface Span {
  id: string;
  start: number;
  end: number;
}
interface Lane {
  name: string;
  kind: "video" | "audio";
  was: Span[];
  now: Span[];
  changed: Set<string>;
}
interface FrameInfo {
  path: string;
  was: TimelineClip;
  now: TimelineClip;
  /** Seconds from the clip's start where the change acted. */
  t: number;
  project: VideoProject;
}
interface Info {
  json: string;
  kind: "frame" | "strip" | "plain";
  /** The timeline frame the step acted at, if one. */
  frame: number | null;
  what: string;
  from?: string;
  to?: string;
  where?: string;
  more: number;
  framing?: FrameInfo;
  strip?: { from: number; to: number; lanes: Lane[] };
}

// ---- The facts of a step, cached by its JSON. ----

const parsed = new Map<string, VideoProject>();
function parse(json: string): VideoProject {
  let project = parsed.get(json);
  if (!project) {
    project = JSON.parse(json) as VideoProject;
    if (parsed.size > 24) parsed.delete(parsed.keys().next().value!);
    parsed.set(json, project);
  }
  return project;
}

const infos = new Map<number, Info>();
const nameOf = (path: string) => path.split(/[\\/]/).pop() ?? path;
const secs = (frames: number, fps: number) => `${(frames / fps).toFixed(2)}s`;

function clipsOf(project: VideoProject): Map<string, { clip: TimelineClip; track: TimelineTrack }> {
  const out = new Map<string, { clip: TimelineClip; track: TimelineTrack }>();
  for (const track of project.tracks) for (const clip of track.clips) out.set(clip.id, { clip, track });
  return out;
}

/** The time (seconds from the clip's start) of the first keyframe that changed, or -1. */
function keyTime(was: TimelineClip, now: TimelineClip): number {
  const times: number[] = [];
  for (const property of keyedProperties as KeyedProperty[]) {
    const a = was.keys?.[property] ?? [];
    const b = now.keys?.[property] ?? [];
    for (const key of b) if (!a.some((one) => Math.abs(one[0] - key[0]) < 1e-4 && one[1] === key[1] && one[2] === key[2])) times.push(key[0]);
    for (const key of a) if (!b.some((one) => Math.abs(one[0] - key[0]) < 1e-4)) times.push(key[0]);
  }
  return times.length ? Math.min(...times) : -1;
}

const framingProps = new Set(["Position X", "Position Y", "Zoom", "Rotation", "Tilt", "Turn", "Perspective", "Crop left", "Crop right", "Crop top", "Crop bottom"]);

function infoOf(index: number): Info {
  const steps = ed.history.steps;
  const step = steps[index]!;
  const cached = infos.get(index);
  if (cached && cached.json === step.json) return cached;
  const info = compute(index);
  infos.set(index, info);
  return info;
}

function compute(index: number): Info {
  const steps = ed.history.steps;
  const json = steps[index]!.json;
  const base: Info = { json, kind: "plain", frame: null, what: steps[index]!.name, more: 0 };
  if (index === 0) return { ...base, what: "Opened" };
  const before = parse(steps[index - 1]!.json);
  const after = parse(json);
  const fps = after.fps;
  const was = clipsOf(before);
  const now = clipsOf(after);
  const changed: string[] = [];
  for (const [id, one] of now) {
    const old = was.get(id);
    if (!old || old.track.id !== one.track.id || JSON.stringify(old.clip) !== JSON.stringify(one.clip)) changed.push(id);
  }
  for (const id of was.keys()) if (!now.has(id)) changed.push(id);

  if (!changed.length) {
    // Markers or track settings.
    if (before.markers.length !== after.markers.length || JSON.stringify(before.markers) !== JSON.stringify(after.markers)) {
      const added = after.markers.find((m) => !before.markers.some((o) => o.frame === m.frame));
      const removed = before.markers.find((m) => !after.markers.some((o) => o.frame === m.frame));
      const marker = added ?? removed ?? after.markers[0];
      return { ...base, what: added ? "Marker added" : removed ? "Marker removed" : "Marker edited", where: marker ? `at ${clock(marker.frame / fps)}` : undefined, frame: marker?.frame ?? null };
    }
    const track = after.tracks.find((one) => {
      const old = before.tracks.find((o) => o.id === one.id);
      return !old || JSON.stringify({ ...old, clips: 0 }) !== JSON.stringify({ ...one, clips: 0 });
    });
    if (track) {
      const old = before.tracks.find((o) => o.id === track.id);
      if (!old) return { ...base, what: "Track added", to: track.name };
      const flags = (["muted", "locked", "hidden", "solo"] as const).filter((flag) => old[flag] !== track[flag]);
      if (flags.length) return { ...base, what: track.name, from: flags.map((f) => (old[f] ? f : `not ${f}`)).join(", "), to: flags.map((f) => (track[f] ? f : `not ${f}`)).join(", ") };
      return { ...base, what: `${track.name} edited` };
    }
    if (after.tracks.length < before.tracks.length) return { ...base, what: "Track removed" };
    if (before.width !== after.width || before.height !== after.height) return { ...base, what: "Frame size", from: `${before.width}×${before.height}`, to: `${after.width}×${after.height}` };
    if (before.fps !== after.fps) return { ...base, what: "Frame rate", from: `${before.fps}`, to: `${after.fps}` };
    return base;
  }

  // Did any span move? Then it is a timeline step.
  const spanMoved = changed.some((id) => {
    const a = was.get(id);
    const b = now.get(id);
    return !a || !b || a.track.id !== b.track.id || a.clip.start !== b.clip.start || clipEnd(a.clip, fps) !== clipEnd(b.clip, fps) || Math.abs(a.clip.inSeconds - b.clip.inSeconds) > 1e-6;
  });

  if (!spanMoved) {
    // Properties of clips that stayed in place: the video one names it.
    const ids = changed.map((id) => now.get(id)!);
    const main = ids.find((one) => one.track.kind === "video") ?? ids[0]!;
    const a = was.get(main.clip.id)!.clip;
    const b = main.clip;
    const changes: Change[] = diffClip(a, b);
    const t = keyTime(a, b);
    const at = t >= 0 ? t : Math.max(0, Math.min((ed.playhead - b.start) / fps, (clipEnd(b, fps) - b.start - 1) / fps));
    const frame = b.start + Math.round(Math.max(0, t) * fps);
    const first = changes[0];
    const framing = main.track.kind === "video" && changes.some((one) => framingProps.has(one.what) || /keyframe/i.test(one.what) || /Keyframe/.test(one.where ?? ""));
    if (first) {
      return {
        ...base,
        kind: framing ? "frame" : "plain",
        frame,
        what: first.what,
        from: first.from,
        to: first.to,
        where: first.where,
        more: changes.length - 1,
        ...(framing ? { framing: { path: b.source, was: a, now: b, t: at, project: after } } : {}),
      };
    }
    // Something else of the clip: fades, opacity, volume, speed...
    const keys = Object.keys(b).filter((key) => JSON.stringify((a as unknown as Record<string, unknown>)[key]) !== JSON.stringify((b as unknown as Record<string, unknown>)[key]));
    const nice = (key: string) => ({ fadeIn: "Fade in", fadeOut: "Fade out", opacity: "Opacity", volume: "Volume", enabled: "Enabled", speed: "Speed", masks: "Masks", transitionIn: "Transition" })[key] ?? key;
    const one = keys[0];
    const value = (clip: TimelineClip, key: string): string | undefined => {
      const v = (clip as unknown as Record<string, unknown>)[key];
      if (typeof v === "number") return key.startsWith("fade") ? `${v.toFixed(2)}s` : String(Number(v.toFixed(2)));
      if (typeof v === "boolean") return v ? "on" : "off";
      if (Array.isArray(v)) return `${v.length} key${v.length === 1 ? "" : "s"}`;
      return undefined;
    };
    return { ...base, frame: b.start, what: one ? nice(one) : base.what, from: one ? value(a, one) : undefined, to: one ? value(b, one) : undefined, where: `${main.track.name} · ${nameOf(b.source)}`, more: Math.max(0, keys.length - 1) };
  }

  // A timeline step: the lanes it touched, before and after.
  const touchedTracks = new Set<string>();
  for (const id of changed) {
    const a = was.get(id);
    const b = now.get(id);
    if (a) touchedTracks.add(a.track.id);
    if (b) touchedTracks.add(b.track.id);
  }
  let from = Infinity;
  let to = -Infinity;
  for (const id of changed) {
    for (const one of [was.get(id), now.get(id)]) {
      if (!one) continue;
      from = Math.min(from, one.clip.start);
      to = Math.max(to, clipEnd(one.clip, fps));
    }
  }
  const pad = Math.max(fps / 2, (to - from) * 0.25);
  const lo = Math.max(0, from - pad);
  const hi = to + pad;
  const spans = (track: TimelineTrack | undefined): Span[] => (track?.clips ?? []).map((clip) => ({ id: clip.id, start: clip.start, end: clipEnd(clip, fps) })).filter((one) => one.end > lo && one.start < hi);
  const changedSet = new Set(changed);
  const lanes: Lane[] = [];
  for (const id of [...after.tracks.map((one) => one.id), ...before.tracks.map((one) => one.id)]) {
    if (!touchedTracks.has(id) || lanes.some((lane) => (lane as Lane & { id?: string }).id === id)) continue;
    const a = before.tracks.find((one) => one.id === id);
    const b = after.tracks.find((one) => one.id === id);
    const track = (b ?? a)!;
    lanes.push(Object.assign({ name: track.name, kind: track.kind, was: spans(a), now: spans(b), changed: changedSet }, { id }));
  }
  lanes.splice(4);

  // The words: what happened to the clips, linked pairs as one.
  const groups = new Map<string, string[]>();
  for (const id of changed) {
    const one = now.get(id) ?? was.get(id)!;
    const key = one.clip.link ?? one.clip.id;
    groups.set(key, [...(groups.get(key) ?? []), id]);
  }
  const lead = (ids: string[]) => ids.find((id) => (now.get(id) ?? was.get(id))!.track.kind === "video") ?? ids[0]!;
  const describe = (id: string): Pick<Info, "what" | "from" | "to" | "where"> & { frame: number } => {
    const a = was.get(id);
    const b = now.get(id);
    if (!a && b) return { what: "Added", to: nameOf(b.clip.source), where: `${b.track.name} at ${clock(b.clip.start / fps)}`, frame: b.clip.start };
    if (a && !b) return { what: "Deleted", from: nameOf(a.clip.source), where: `${a.track.name} at ${clock(a.clip.start / fps)}`, frame: a.clip.start };
    const ca = a!.clip;
    const cb = b!.clip;
    const la = clipEnd(ca, fps) - ca.start;
    const lb = clipEnd(cb, fps) - cb.start;
    if (a!.track.id !== b!.track.id) return { what: "Moved", from: `${a!.track.name} ${clock(ca.start / fps)}`, to: `${b!.track.name} ${clock(cb.start / fps)}`, where: nameOf(cb.source), frame: cb.start };
    if (la === lb && ca.start !== cb.start && Math.abs(ca.inSeconds - cb.inSeconds) < 1e-6) return { what: "Moved", from: clock(ca.start / fps), to: clock(cb.start / fps), where: `${b!.track.name} · ${nameOf(cb.source)}`, frame: cb.start };
    if (la !== lb) {
      const head = cb.start !== ca.start;
      return { what: head ? "Trimmed start" : "Trimmed end", from: secs(la, fps), to: secs(lb, fps), where: `${b!.track.name} · ${nameOf(cb.source)}`, frame: head ? cb.start : clipEnd(cb, fps) };
    }
    return { what: "Slipped", from: clock(ca.inSeconds), to: clock(cb.inSeconds), where: nameOf(cb.source), frame: cb.start };
  };
  const leads = [...groups.values()].map(lead);
  const added = leads.filter((id) => !was.has(id));
  const kept = leads.filter((id) => was.has(id) && now.has(id));
  // A split: a kept clip got shorter and a new one starts where it now ends.
  if (added.length && kept.length && added.length === kept.length && added.every((id) => kept.some((k) => clipEnd(now.get(k)!.clip, fps) === now.get(id)!.clip.start))) {
    const at = now.get(added[0]!)!.clip.start;
    return { ...base, kind: "strip", frame: at, what: "Split", where: `${kept.length > 1 ? `${kept.length} clips` : nameOf(now.get(kept[0]!)!.clip.source)} at ${clock(at / fps)}`, strip: { from: lo, to: hi, lanes } };
  }
  const first = describe(leads[0]!);
  if (leads.length === 1) return { ...base, kind: "strip", ...first, strip: { from: lo, to: hi, lanes } };
  const counts = new Map<string, number>();
  for (const id of leads) {
    const what = describe(id).what.toLowerCase().replace("trimmed start", "trimmed").replace("trimmed end", "trimmed");
    counts.set(what, (counts.get(what) ?? 0) + 1);
  }
  return {
    ...base,
    kind: "strip",
    frame: first.frame,
    what: `${leads.length} clips`,
    to: [...counts].map(([what, n]) => `${n} ${what}`).join(" · "),
    strip: { from: lo, to: hi, lanes },
  };
}

// ---- Pictures. ----

interface Palette {
  cyan: string;
  amber: string;
  purple: string;
  green: string;
  muted: string;
  text: string;
  line: string;
  sunk: string;
  surface: string;
  red: string;
  disabled: string;
}
let palette: Palette | null = null;
function colors(): Palette {
  if (palette) return palette;
  const style = getComputedStyle(document.documentElement);
  const get = (name: string) => style.getPropertyValue(name).trim() || "gray";
  palette = { cyan: get("--cyan"), amber: get("--amber"), purple: get("--purple"), green: get("--green"), muted: get("--muted"), text: get("--text"), line: get("--line"), sunk: get("--sunk-2"), surface: get("--surface-9"), red: get("--red"), disabled: get("--disabled") };
  return palette;
}

const thumbs = new Map<string, HTMLCanvasElement>();
let waiting = false;

function canvasOf(width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement("canvas");
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const g = canvas.getContext("2d")!;
  g.scale(dpr, dpr);
  return [canvas, g];
}

/** The corners of the output frame, in source pixels, for a clip at `t`. */
function frameInSource(clip: TimelineClip, t: number, project: VideoProject, srcW: number, srcH: number, fit: number): [number, number][] {
  const x = propAt(clip, "x", t);
  const y = propAt(clip, "y", t);
  const scale = Math.max(1e-3, propAt(clip, "scale", t));
  const turn = (-propAt(clip, "rotation", t) * Math.PI) / 180;
  const cx = project.width / 2 + x * project.width;
  const cy = project.height / 2 + y * project.height;
  const unit = fit * scale;
  return ([[0, 0], [project.width, 0], [project.width, project.height], [0, project.height]] as [number, number][]).map(([fx, fy]) => {
    const dx = fx - cx;
    const dy = fy - cy;
    const rx = dx * Math.cos(turn) - dy * Math.sin(turn);
    const ry = dx * Math.sin(turn) + dy * Math.cos(turn);
    return [srcW / 2 + rx / unit, srcH / 2 + ry / unit];
  });
}

function cropOf(clip: TimelineClip, t: number, srcW: number, srcH: number): [number, number, number, number] {
  const l = propAt(clip, "cropLeft", t);
  const r = propAt(clip, "cropRight", t);
  const top = propAt(clip, "cropTop", t);
  const b = propAt(clip, "cropBottom", t);
  return [l, top, Math.max(0, srcW - l - r), Math.max(0, srcH - top - b)];
}

/** Draws the source with the framing before (ghosted) and after (solid). Answers false while the picture is on its way. */
function drawFraming(g: CanvasRenderingContext2D, info: FrameInfo, w: number, h: number): boolean {
  const c = colors();
  const project = info.project;
  const item = ed.media.get(info.path);
  const geo = geometryOf(item, project);
  const { srcW, srcH, fit } = geo;
  const before = frameInSource(info.was, info.t, project, srcW, srcH, fit);
  const after = frameInSource(info.now, info.t, project, srcW, srcH, fit);
  // The view: the source and both frames, but never more than twice the source.
  let x0 = 0;
  let y0 = 0;
  let x1 = srcW;
  let y1 = srcH;
  for (const [px, py] of [...before, ...after]) {
    x0 = Math.min(x0, Math.max(-srcW / 2, px));
    y0 = Math.min(y0, Math.max(-srcH / 2, py));
    x1 = Math.max(x1, Math.min(srcW * 1.5, px));
    y1 = Math.max(y1, Math.min(srcH * 1.5, py));
  }
  const k = Math.min((w - 6) / (x1 - x0), (h - 6) / (y1 - y0));
  const ox = (w - (x1 - x0) * k) / 2 - x0 * k;
  const oy = (h - (y1 - y0) * k) / 2 - y0 * k;
  const at = (px: number, py: number): [number, number] => [ox + px * k, oy + py * k];
  g.fillStyle = c.sunk;
  g.fillRect(0, 0, w, h);
  // The source picture, or a tint while it comes.
  const seconds = quantize(sourceAt(info.now, info.now.start + Math.round(info.t * project.fps), project.fps));
  const picture = frameAt(info.path, seconds, 160) ?? nearestFrame(info.path, seconds, 160);
  let ready = true;
  const [sx, sy] = at(0, 0);
  if (picture) g.drawImage(picture, sx, sy, srcW * k, srcH * k);
  else {
    if (item?.kind !== "audio") {
      want(info.path, seconds, 160, 2);
      ready = !item || item.kind === "image" ? true : false;
    }
    g.fillStyle = c.surface;
    g.fillRect(sx, sy, srcW * k, srcH * k);
  }
  // What the crop takes away, shaded.
  const [cl, ct, cw, ch] = cropOf(info.now, info.t, srcW, srcH);
  g.save();
  g.beginPath();
  g.rect(sx, sy, srcW * k, srcH * k);
  const [qx, qy] = at(cl, ct);
  g.rect(qx, qy, cw * k, ch * k);
  g.fillStyle = "rgba(0,0,0,0.55)";
  g.fill("evenodd");
  g.restore();
  const outline = (corners: [number, number][], color: string, ghost: boolean) => {
    g.beginPath();
    corners.forEach(([px, py], i) => {
      const [qx2, qy2] = at(px, py);
      if (i) g.lineTo(qx2, qy2);
      else g.moveTo(qx2, qy2);
    });
    g.closePath();
    g.setLineDash(ghost ? [2, 2] : []);
    g.lineWidth = ghost ? 1 : 1.5;
    g.strokeStyle = color;
    g.globalAlpha = ghost ? 0.75 : 1;
    g.stroke();
    g.globalAlpha = 1;
    g.setLineDash([]);
  };
  // The crop before, if it changed.
  const [bl, bt, bw, bh] = cropOf(info.was, info.t, srcW, srcH);
  if (bl !== cl || bt !== ct || bw !== cw || bh !== ch) {
    const [px, py] = at(bl, bt);
    g.setLineDash([2, 2]);
    g.strokeStyle = c.muted;
    g.lineWidth = 1;
    g.strokeRect(px, py, bw * k, bh * k);
    g.setLineDash([]);
    g.strokeStyle = c.amber;
    g.strokeRect(qx, qy, cw * k, ch * k);
  }
  outline(before, c.text, true);
  outline(after, c.cyan, false);
  return ready;
}

function drawStrip(g: CanvasRenderingContext2D, strip: NonNullable<Info["strip"]>, w: number, h: number): void {
  const c = colors();
  g.fillStyle = c.sunk;
  g.fillRect(0, 0, w, h);
  const lanes = strip.lanes;
  const gap = 2;
  const laneH = Math.max(5, (h - 4 - gap * (lanes.length - 1)) / Math.max(1, lanes.length));
  const xOf = (frame: number) => 2 + ((frame - strip.from) / Math.max(1, strip.to - strip.from)) * (w - 4);
  lanes.forEach((lane, i) => {
    const y = 2 + i * (laneH + gap);
    const tone = lane.kind === "video" ? c.purple : c.green;
    g.fillStyle = c.surface;
    g.fillRect(2, y, w - 4, laneH);
    // Clips that stayed: quiet.
    for (const one of lane.now) {
      if (lane.changed.has(one.id)) continue;
      g.globalAlpha = 0.35;
      g.fillStyle = tone;
      g.fillRect(xOf(one.start), y + 1, Math.max(1, xOf(one.end) - xOf(one.start) - 1), laneH - 2);
      g.globalAlpha = 1;
    }
    // Before: ghosted outlines.
    for (const one of lane.was) {
      if (!lane.changed.has(one.id)) continue;
      g.setLineDash([2, 2]);
      g.strokeStyle = c.text;
      g.globalAlpha = 0.7;
      g.lineWidth = 1;
      g.strokeRect(xOf(one.start) + 0.5, y + 0.5, Math.max(1, xOf(one.end) - xOf(one.start) - 1), laneH - 1);
      g.globalAlpha = 1;
      g.setLineDash([]);
    }
    // After: solid.
    for (const one of lane.now) {
      if (!lane.changed.has(one.id)) continue;
      g.fillStyle = tone;
      g.globalAlpha = 0.85;
      g.fillRect(xOf(one.start), y + 1.5, Math.max(1.5, xOf(one.end) - xOf(one.start) - 1), laneH - 3);
      g.globalAlpha = 1;
    }
  });
}

function drawPlain(g: CanvasRenderingContext2D, info: Info, w: number, h: number): void {
  const c = colors();
  g.fillStyle = c.sunk;
  g.fillRect(0, 0, w, h);
  g.strokeStyle = c.disabled;
  g.lineWidth = 1.2;
  g.lineCap = "round";
  // A small glyph: a sheet with lines, or a flag for a marker.
  if (/marker/i.test(info.what)) {
    g.beginPath();
    g.moveTo(w / 2 - 4, h / 2 + 8);
    g.lineTo(w / 2 - 4, h / 2 - 8);
    g.lineTo(w / 2 + 6, h / 2 - 4);
    g.lineTo(w / 2 - 4, h / 2);
    g.strokeStyle = c.amber;
    g.stroke();
    return;
  }
  for (let i = -1; i <= 1; i++) {
    g.beginPath();
    g.moveTo(w / 2 - 10, h / 2 + i * 6);
    g.lineTo(w / 2 + 10 - (i === 1 ? 6 : 0), h / 2 + i * 6);
    g.stroke();
  }
}

/** The picture of a step: cached once complete. */
function thumbOf(index: number, info: Info): HTMLCanvasElement {
  const key = `${index}|${info.json.length}|${info.json.slice(-48)}`;
  const found = thumbs.get(key);
  if (found) return copy(found);
  const [canvas, g] = canvasOf(THUMB_W, THUMB_H);
  let ready = true;
  if (info.kind === "frame" && info.framing) ready = drawFraming(g, info.framing, THUMB_W, THUMB_H);
  else if (info.kind === "strip" && info.strip) drawStrip(g, info.strip, THUMB_W, THUMB_H);
  else drawPlain(g, info, THUMB_W, THUMB_H);
  if (ready) {
    if (thumbs.size > 400) thumbs.delete(thumbs.keys().next().value!);
    thumbs.set(key, canvas);
    return copy(canvas);
  }
  waiting = true;
  return canvas;
}

/** A canvas can sit in one place only: rows get a copy of the cached one. */
function copy(source: HTMLCanvasElement): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  canvas.width = source.width;
  canvas.height = source.height;
  canvas.style.width = source.style.width;
  canvas.style.height = source.style.height;
  canvas.getContext("2d")!.drawImage(source, 0, 0);
  return canvas;
}

// ---- The panel. ----

const panel = {
  holder: null as HTMLElement | null,
  list: null as HTMLElement | null,
  sizer: null as HTMLElement | null,
  ruler: null as HTMLCanvasElement | null,
  hot: -1,
  lastAt: -2,
  lastLength: -1,
  retry: 0,
  frame: 0,
};

function go(index: number): void {
  const info = infoOf(index);
  jumpHistory(index);
  if (info.frame !== null) seek(info.frame);
}

function setHot(index: number): void {
  if (panel.hot === index) return;
  panel.hot = index;
  panel.list?.querySelectorAll(".vh-row.hot").forEach((row) => row.classList.remove("hot"));
  if (index >= 0) panel.list?.querySelector(`.vh-row[data-index="${index}"]`)?.classList.add("hot");
  drawRuler();
}

function rowOf(index: number): HTMLElement {
  const { h } = ed.host;
  const at = ed.history.at;
  const info = infoOf(index);
  const state = index === at ? " on" : index > at ? " future" : "";
  const row = h("div", { className: `vh-row ${info.kind}${state}${index === panel.hot ? " hot" : ""}`, role: "listitem", tabIndex: 0, title: index === at ? "The project is here" : index > at ? "Redo to this step" : "Go back to this step", dataset: { index: String(index) } });
  row.style.top = `${index * ROW}px`;
  if (index === at) row.setAttribute("aria-current", "step");
  const thumb = h("span", { className: "vh-thumb" }, thumbOf(index, info));
  const mark = h("span", { className: "vh-n" });
  if (index === at) mark.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>';
  else mark.textContent = String(index);
  const diff = h("span", { className: "vh-diff" });
  diff.append(h("span", { className: "vh-what", textContent: info.what }));
  if (info.from !== undefined || info.to !== undefined) {
    diff.append(h("span", { className: "vh-dot", textContent: "·" }));
    if (info.from !== undefined) diff.append(h("span", { className: "vh-from", textContent: info.from }), h("span", { className: "vh-arrow", textContent: "→" }));
    if (info.to !== undefined) diff.append(h("span", { className: "vh-to", textContent: info.to }));
  }
  if (info.where) diff.append(h("span", { className: "vh-dot", textContent: "·" }), h("span", { className: "vh-where", textContent: info.where }));
  if (info.more > 0) diff.append(h("span", { className: "vh-more", textContent: `+${info.more}` }));
  const text = h("span", { className: "vh-text" }, h("span", { className: "vh-name", textContent: ed.history.steps[index]!.name }), diff);
  const time = h("span", { className: "vh-time", textContent: info.frame !== null ? clock(info.frame / ed.project.fps) : "" });
  row.append(thumb, mark, text, time);
  row.addEventListener("click", () => go(index));
  row.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      go(index);
    }
  });
  row.addEventListener("pointerenter", () => setHot(index));
  row.addEventListener("pointerleave", () => setHot(-1));
  return row;
}

/** Puts in the rows that can be seen, and takes out the rest. */
function fillRows(): void {
  const list = panel.list;
  const sizer = panel.sizer;
  if (!list || !sizer) return;
  const count = ed.history.steps.length;
  sizer.style.height = `${count * ROW}px`;
  const first = Math.max(0, Math.floor(list.scrollTop / ROW) - 2);
  const last = Math.min(count - 1, Math.ceil((list.scrollTop + list.clientHeight) / ROW) + 2);
  const have = new Map<number, HTMLElement>();
  for (const row of [...sizer.children] as HTMLElement[]) {
    const index = Number(row.dataset.index);
    if (index < first || index > last || row.classList.contains("stale")) row.remove();
    else have.set(index, row);
  }
  waiting = false;
  for (let index = first; index <= last; index++) if (!have.has(index)) sizer.append(rowOf(index));
  // Pictures still on their way: look again shortly.
  if (waiting && panel.retry < 40) {
    panel.retry++;
    window.setTimeout(() => {
      for (const row of [...(panel.sizer?.children ?? [])] as HTMLElement[]) {
        const canvas = row.querySelector(".vh-thumb canvas");
        const index = Number(row.dataset.index);
        const key = `${index}|${infoOf(index).json.length}|${infoOf(index).json.slice(-48)}`;
        if (canvas && !thumbs.has(key)) row.classList.add("stale");
      }
      fillRows();
    }, 300);
  }
}

function drawRuler(): void {
  const canvas = panel.ruler;
  if (!canvas) return;
  const c = colors();
  const width = canvas.clientWidth || 200;
  const height = 30;
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  if (canvas.width !== Math.round(width * dpr)) canvas.width = Math.round(width * dpr);
  canvas.height = Math.round(height * dpr);
  const g = canvas.getContext("2d")!;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, width, height);
  const steps = ed.history.steps;
  const at = ed.history.at;
  const fps = ed.project.fps;
  let end = Math.max(fps, timelineEnd(ed.project), ed.playhead);
  for (let i = 1; i < steps.length; i++) {
    const frame = infoOf(i).frame;
    if (frame !== null) end = Math.max(end, frame);
  }
  end *= 1.04;
  const xOf = (frame: number) => 6 + (frame / end) * (width - 12);
  // The track of the timeline, and seconds.
  g.fillStyle = c.surface;
  g.fillRect(6, height - 9, width - 12, 3);
  g.fillStyle = c.disabled;
  const every = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600].find((s) => (s * fps * (width - 12)) / end >= 34) ?? 600;
  for (let s = 0; s * fps <= end; s += every) g.fillRect(Math.round(xOf(s * fps)), height - 11, 1, 7);
  // The playhead.
  g.fillStyle = c.red;
  g.fillRect(Math.round(xOf(ed.playhead)) - 0.5, 2, 1, height - 4);
  // The steps: stacked where they meet.
  const placed: { x: number; i: number; y: number }[] = [];
  const lanes = new Map<number, number>();
  for (let i = 1; i < steps.length; i++) {
    const frame = infoOf(i).frame;
    if (frame === null) continue;
    const x = xOf(frame);
    const bin = Math.round(x / 5);
    const level = lanes.get(bin) ?? 0;
    lanes.set(bin, level + 1);
    placed.push({ x, i, y: height - 13 - (level % 4) * 4 });
  }
  markers = placed;
  const diamond = (x: number, y: number, r: number) => {
    g.beginPath();
    g.moveTo(x, y - r);
    g.lineTo(x + r, y);
    g.lineTo(x, y + r);
    g.lineTo(x - r, y);
    g.closePath();
  };
  for (const one of placed) {
    if (one.i === at || one.i === panel.hot) continue;
    diamond(one.x, one.y, 2.5);
    g.fillStyle = one.i > at ? c.disabled : c.cyan;
    g.globalAlpha = one.i > at ? 0.6 : 0.8;
    g.fill();
    g.globalAlpha = 1;
  }
  for (const one of placed) {
    if (one.i !== at && one.i !== panel.hot) continue;
    const hot = one.i === panel.hot;
    if (hot) {
      g.fillStyle = c.text;
      g.globalAlpha = 0.5;
      g.fillRect(Math.round(one.x) - 0.5, 0, 1, height);
      g.globalAlpha = 1;
    }
    diamond(one.x, one.y, hot ? 4.5 : 3.5);
    g.fillStyle = one.i === at ? c.amber : c.text;
    g.fill();
  }
}
let markers: { x: number; i: number; y: number }[] = [];

function markerNear(event: PointerEvent): number {
  const rect = panel.ruler!.getBoundingClientRect();
  const x = event.clientX - rect.left;
  const y = event.clientY - rect.top;
  let best = -1;
  let distance = 7;
  for (const one of markers) {
    const away = Math.hypot(one.x - x, (one.y - y) * 0.5);
    if (away < distance) {
      distance = away;
      best = one.i;
    }
  }
  return best;
}

function build(holder: HTMLElement): void {
  const { h } = ed.host;
  const ruler = h("canvas", { className: "vh-ruler" });
  ruler.setAttribute("aria-label", "Where each step acted on the timeline");
  ruler.addEventListener("pointermove", (event) => {
    const index = markerNear(event);
    ruler.style.cursor = index >= 0 ? "pointer" : "default";
    setHot(index);
    if (index >= 0) {
      const row = panel.list?.querySelector(`.vh-row[data-index="${index}"]`);
      if (!row && panel.list) panel.list.scrollTop = index * ROW - panel.list.clientHeight / 2;
    }
  });
  ruler.addEventListener("pointerleave", () => setHot(-1));
  ruler.addEventListener("click", (event) => {
    const index = markerNear(event);
    if (index >= 0) go(index);
  });
  const sizer = h("div", { className: "vh-sizer" });
  const list = h("div", { className: "vh-list scroll", role: "list" }, sizer);
  list.setAttribute("aria-label", "History");
  list.addEventListener("scroll", () => {
    if (panel.frame) return;
    panel.frame = requestAnimationFrame(() => {
      panel.frame = 0;
      fillRows();
    });
  });
  const undoButton = Object.assign(h("button", { type: "button", className: "lbutton vh-undo", textContent: "Undo" }), { onclick: undo });
  const redoButton = Object.assign(h("button", { type: "button", className: "lbutton vh-redo", textContent: "Redo" }), { onclick: redo });
  const bar = h("div", { className: "dock-bar vh-bar" }, h("span", { className: "dock-head vh-title" }), undoButton, redoButton);
  const top = h("div", { className: "vh-top" }, ruler);
  holder.replaceChildren(bar, top, list);
  new ResizeObserver(() => {
    drawRuler();
    fillRows();
  }).observe(list);
  Object.assign(panel, { holder, list, sizer, ruler });
}

/** Draws the History. */
export function paintHistory(): void {
  const holder = document.getElementById("v-history");
  if (!holder) return;
  if (panel.holder !== holder || !holder.contains(panel.list)) build(holder);
  const steps = ed.history.steps;
  const at = ed.history.at;
  // Forget facts of steps past the end (a new edit cut them off).
  for (const index of infos.keys()) if (index >= steps.length) infos.delete(index);
  const title = holder.querySelector(".vh-title");
  if (title) title.textContent = `History · ${steps.length}`;
  const undoButton = holder.querySelector<HTMLButtonElement>(".vh-undo");
  const redoButton = holder.querySelector<HTMLButtonElement>(".vh-redo");
  if (undoButton) {
    undoButton.disabled = !ed.history.undoName();
    undoButton.title = `Undo · ${keysOf("undo")}`;
  }
  if (redoButton) {
    redoButton.disabled = !ed.history.redoName();
    redoButton.title = `Redo · ${keysOf("redo")}`;
  }
  // Every row may have changed state: build the visible ones again.
  for (const row of [...(panel.sizer?.children ?? [])]) row.remove();
  panel.retry = 0;
  const moved = panel.lastAt !== at || panel.lastLength !== steps.length;
  panel.lastAt = at;
  panel.lastLength = steps.length;
  const list = panel.list!;
  if (moved) {
    const top = at * ROW;
    if (top < list.scrollTop || top + ROW > list.scrollTop + list.clientHeight) list.scrollTop = Math.max(0, top - list.clientHeight / 2 + ROW / 2);
  }
  fillRows();
  drawRuler();
  const count = document.getElementById("v-history-count");
  if (count) count.textContent = String(Math.max(0, at));
}

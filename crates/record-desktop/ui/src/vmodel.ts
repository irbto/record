// The video project as data: tracks of clips from many files, and the edits
// a timeline editor makes on them. Nothing here draws or asks the program;
// every function works on a `VideoProject` and its frames.
//
// Frames count at the project rate. A clip's length on the timeline is its
// source span divided by its speed. A video clip and its sound share a
// `link`; an edit that cuts one cuts the other at the same frame, and the two
// new halves get the same derived link, so they stay pairs.

import type { ClipMask, ClipTransform, Ease, Key, KeyedProperty, MediaItem, TimelineClip, TimelineTrack, VideoProject } from "./types";

export const uid = (): string => Math.random().toString(36).slice(2, 10);

/** A still has no length of its own: it takes this many seconds when placed. */
export const stillSeconds = 5;

export const plainTransform = (): ClipTransform => ({ x: 0, y: 0, scale: 1, rotation: 0 });

export function newTrack(kind: "video" | "audio", name: string): TimelineTrack {
  return { id: uid(), kind, name, muted: false, locked: false, hidden: false, solo: false, clips: [] };
}

export function newProject(name: string, fps: number, width = 1920, height = 1080): VideoProject {
  return { version: 1, name, folders: [], width, height, fps, tracks: [newTrack("video", "V1"), newTrack("audio", "A1")], markers: [] };
}

/** Fills what an older or a foreign file left out, and puts the tracks in order. */
export function normalize(raw: VideoProject): VideoProject {
  const number = (value: unknown, fallback: number) => (typeof value === "number" && Number.isFinite(value) ? value : fallback);
  const project: VideoProject = {
    version: 1,
    name: typeof raw.name === "string" && raw.name ? raw.name : "Untitled",
    folders: Array.isArray(raw.folders) ? raw.folders.filter((one) => typeof one === "string") : [],
    width: Math.max(16, Math.round(number(raw.width, 1920))),
    height: Math.max(16, Math.round(number(raw.height, 1080))),
    fps: Math.max(1, number(raw.fps, 60)),
    tracks: [],
    markers: Array.isArray(raw.markers) ? raw.markers.filter((one) => one && typeof one.frame === "number").map((one) => ({ frame: one.frame, name: String(one.name ?? ""), color: String(one.color ?? "cyan") })) : [],
  };
  for (const track of Array.isArray(raw.tracks) ? raw.tracks : []) {
    if (track.kind !== "video" && track.kind !== "audio") continue;
    project.tracks.push({
      id: track.id || uid(),
      kind: track.kind,
      name: track.name || "",
      muted: Boolean(track.muted),
      locked: Boolean(track.locked),
      hidden: Boolean(track.hidden),
      solo: Boolean(track.solo),
      clips: (track.clips ?? []).map((clip) => ({
        id: clip.id || uid(),
        source: clip.source,
        start: Math.max(0, number(clip.start, 0)),
        inSeconds: Math.max(0, number(clip.inSeconds, 0)),
        outSeconds: Math.max(number(clip.inSeconds, 0) + 0.001, number(clip.outSeconds, 1)),
        ...(clip.link ? { link: clip.link } : {}),
        enabled: clip.enabled !== false,
        speed: Math.min(16, Math.max(0.05, number(clip.speed, 1))),
        cropLeft: number(clip.cropLeft, 0),
        cropRight: number(clip.cropRight, 0),
        cropTop: number(clip.cropTop, 0),
        cropBottom: number(clip.cropBottom, 0),
        fadeIn: Math.max(0, number(clip.fadeIn, 0)),
        fadeOut: Math.max(0, number(clip.fadeOut, 0)),
        opacity: Array.isArray(clip.opacity) ? clip.opacity : [],
        volume: Array.isArray(clip.volume) ? clip.volume : [],
        transform: { ...plainTransform(), ...(clip.transform ?? {}) },
        ...(Array.isArray(clip.masks) && clip.masks.length
          ? {
              masks: clip.masks.map((mask) => ({
                id: mask.id || uid(),
                name: String(mask.name ?? "Mask"),
                shape: mask.shape === "ellipse" || mask.shape === "path" ? mask.shape : "rectangle",
                points: Array.isArray(mask.points) ? mask.points : [],
                ...(Array.isArray(mask.keys) && mask.keys.length ? { keys: mask.keys } : {}),
                feather: Math.max(0, number(mask.feather, 0)),
                invert: Boolean(mask.invert),
                opacity: Math.min(1, Math.max(0, number(mask.opacity, 1))),
                mode: mask.mode === "subtract" || mask.mode === "intersect" ? mask.mode : "add",
                enabled: mask.enabled !== false,
              })),
            }
          : {}),
        ...(clip.keys && typeof clip.keys === "object" ? { keys: Object.fromEntries(Object.entries(clip.keys).filter(([name, keys]) => keyedProperties.includes(name as KeyedProperty) && Array.isArray(keys) && keys.length)) } : {}),
        ...(clip.transitionIn ? { transitionIn: { kind: clip.transitionIn.kind === "dipToBlack" ? "dipToBlack" : "crossfade", seconds: Math.max(0, number(clip.transitionIn.seconds, 0.5)) } as const } : {}),
      })),
    });
  }
  if (!project.tracks.some((track) => track.kind === "video")) project.tracks.unshift(newTrack("video", "V1"));
  if (!project.tracks.some((track) => track.kind === "audio")) project.tracks.push(newTrack("audio", "A1"));
  tidy(project);
  return project;
}

/** Video tracks first (V1 at the bottom of the picture), then audio; names follow the order; clips sorted. */
export function tidy(project: VideoProject): void {
  project.tracks = [...videoTracks(project), ...audioTracks(project)];
  let v = 0;
  let a = 0;
  for (const track of project.tracks) {
    track.name = track.kind === "video" ? `V${++v}` : `A${++a}`;
    track.clips.sort((first, second) => first.start - second.start);
  }
  project.markers.sort((first, second) => first.frame - second.frame);
}

export const videoTracks = (project: VideoProject) => project.tracks.filter((track) => track.kind === "video");
export const audioTracks = (project: VideoProject) => project.tracks.filter((track) => track.kind === "audio");

/** A count of frames, whole when it lies within a millionth of a whole one (as the engine counts). */
export function snapFrame(frames: number): number {
  const whole = Math.round(frames);
  return Math.abs(frames - whole) < 1e-6 ? whole : frames;
}

/** The length of a clip on the timeline, in frames: it may hold a part of a frame. Never zero. */
export function clipFrames(clip: TimelineClip, fps: number): number {
  return Math.max(1e-3, snapFrame(((clip.outSeconds - clip.inSeconds) / Math.max(0.01, clip.speed)) * fps));
}
export const clipEnd = (clip: TimelineClip, fps: number) => clip.start + clipFrames(clip, fps);

/** The source time shown at one frame of the timeline. */
export function sourceAt(clip: TimelineClip, frame: number, fps: number): number {
  return clip.inSeconds + ((frame - clip.start) / fps) * clip.speed;
}

export function timelineEnd(project: VideoProject): number {
  let end = 0;
  for (const track of project.tracks) for (const clip of track.clips) end = Math.max(end, clipEnd(clip, project.fps));
  return end;
}

export function trackEnd(track: TimelineTrack, fps: number): number {
  return track.clips.reduce((end, clip) => Math.max(end, clipEnd(clip, fps)), 0);
}

export function findClip(project: VideoProject, id: string): { track: TimelineTrack; clip: TimelineClip } | null {
  for (const track of project.tracks) {
    const clip = track.clips.find((one) => one.id === id);
    if (clip) return { track, clip };
  }
  return null;
}

export function trackOf(project: VideoProject, id: string): TimelineTrack | undefined {
  return project.tracks.find((track) => track.id === id);
}

/** The clips that share a link with these, the clips themselves included. */
export function withPartners(project: VideoProject, ids: Iterable<string>): Set<string> {
  const out = new Set(ids);
  const links = new Set<string>();
  for (const id of out) {
    const link = findClip(project, id)?.clip.link;
    if (link) links.add(link);
  }
  if (!links.size) return out;
  for (const track of project.tracks) for (const clip of track.clips) if (clip.link && links.has(clip.link)) out.add(clip.id);
  return out;
}

/** The clip of a track under one frame. */
export function clipAt(track: TimelineTrack, frame: number, fps: number): TimelineClip | undefined {
  return track.clips.find((clip) => clip.start <= frame && frame < clipEnd(clip, fps));
}

/** The clip just before one on its track, when the two touch. */
export function clipBefore(track: TimelineTrack, clip: TimelineClip, fps: number): TimelineClip | undefined {
  return track.clips.find((one) => one !== clip && Math.abs(clipEnd(one, fps) - clip.start) < 1e-6);
}

// ---- Keyframes and their eases: the one evaluator every part uses. ----

/** The ease of a key: how it travels to the next one. */
export const easeOf = (key: Key | undefined): Ease => key?.[2] ?? "linear";

/** The share of the way from one key to the next at u (0 to 1), as `types.ts` defines each ease. */
export function eased(ease: Ease, u: number): number {
  const at = Math.min(1, Math.max(0, u));
  switch (ease) {
    case "easeIn":
      return at * at;
    case "easeOut":
      return 1 - (1 - at) * (1 - at);
    case "easeInOut":
      return at * at * (3 - 2 * at);
    case "hold":
      return 0;
    default:
      return at;
  }
}

/** A key with a new time and value; its ease stays. */
export const keyWith = (key: Key, t: number, value = key[1]): Key => (key[2] && key[2] !== "linear" ? [t, value, key[2]] : [t, value]);

/**
 * The value of keys at a time: eased between keys by the first key of each
 * pair, held before the first key and after the last. A hold keeps its own
 * value and takes the next one when it arrives.
 */
export function valueAt(keys: Key[], seconds: number, fallback: number): number {
  if (!keys.length) return fallback;
  const after = keys.findIndex((key) => key[0] > seconds);
  if (after < 0) return keys[keys.length - 1]![1];
  if (after === 0) return keys[0]![1];
  const [before, next] = [keys[after - 1]!, keys[after]!];
  const u = (seconds - before[0]) / Math.max(1e-6, next[0] - before[0]);
  return before[1] + (next[1] - before[1]) * eased(easeOf(before), u);
}

/** A level that follows keyframes: seconds from the clip start and a value. Empty is 1. */
export function levelAt(keys: Key[], seconds: number): number {
  return valueAt(keys, seconds, 1);
}

/** The properties of the picture that take keyframes, besides the opacity. */
export const keyedProperties: KeyedProperty[] = ["x", "y", "scale", "rotation", "rotateX", "rotateY", "perspective", "cropLeft", "cropRight", "cropTop", "cropBottom"];

/** The camera distance of the 3D turns when a clip sets none, in frame widths. */
export const defaultPerspective = 2;

/** The plain value of a property: the transform or the crop. */
export function plainOf(clip: TimelineClip, property: KeyedProperty): number {
  switch (property) {
    case "x":
    case "y":
    case "scale":
    case "rotation":
      return clip.transform[property];
    case "rotateX":
    case "rotateY":
      return clip.transform[property] ?? 0;
    case "perspective":
      return clip.transform.perspective ?? defaultPerspective;
    default:
      return clip[property];
  }
}

export function setPlain(clip: TimelineClip, property: KeyedProperty, value: number): void {
  switch (property) {
    case "x":
    case "y":
    case "scale":
    case "rotation":
    case "rotateX":
    case "rotateY":
    case "perspective":
      clip.transform[property] = value;
      break;
    default:
      clip[property] = value;
  }
}

// ---- Masks. ----

/** The points of a mask at seconds from the clip start: its keys, or its points. */
export function maskPointsAt(mask: ClipMask, seconds: number): [number, number][] {
  const keys = mask.keys ?? [];
  if (!keys.length) return mask.points;
  const after = keys.findIndex((key) => key.t > seconds);
  if (after < 0) return keys[keys.length - 1]!.points;
  if (after === 0) return keys[0]!.points;
  const [before, next] = [keys[after - 1]!, keys[after]!];
  const mix = eased(before.ease ?? "linear", (seconds - before.t) / Math.max(1e-6, next.t - before.t));
  return before.points.map(([x, y], index): [number, number] => {
    const other = next.points[index] ?? [x, y];
    return [x + (other[0] - x) * mix, y + (other[1] - y) * mix];
  });
}

/** The keys of a mask for the part of the clip from `from` to `to` seconds, moved to start at 0. */
function maskKeysFrom(mask: ClipMask, from: number, to: number): ClipMask["keys"] {
  const keys = mask.keys ?? [];
  if (!keys.length) return undefined;
  const inside = keys.filter((key) => key.t > from && key.t < to).map((key) => ({ ...key, t: key.t - from }));
  // The new first key takes the ease of the stretch it starts in.
  const containing = [...keys].reverse().find((key) => key.t <= from);
  return [{ t: 0, points: maskPointsAt(mask, from), ...(containing?.ease ? { ease: containing.ease } : {}) }, ...inside, { t: to - from, points: maskPointsAt(mask, to) }];
}

/** Moves the mask keys of a clip by seconds, as a trim of its head does. */
export function shiftMaskKeys(clip: TimelineClip, by: number): void {
  for (const mask of clip.masks ?? []) {
    if (!mask.keys?.length || !by) continue;
    const moved = mask.keys.map((key) => ({ ...key, t: key.t + by }));
    const kept = moved.filter((key) => key.t >= 0);
    mask.keys = kept.length === moved.length ? moved : [{ t: 0, points: maskPointsAt({ ...mask, keys: moved }, 0) }, ...kept.filter((key) => key.t > 0)];
  }
}

/** A property of a clip at seconds from its start: its keys, or its plain value. */
export function propAt(clip: TimelineClip, property: KeyedProperty, seconds: number): number {
  const keys = clip.keys?.[property] ?? [];
  // Scale travels geometrically between keys, as the export does: an even zoom from a pixel to the frame.
  if (property === "scale" && keys.length > 1 && keys.every((key) => key[1] > 0 && Number.isFinite(key[1]))) {
    const logs = keys.map((key): Key => (key.length === 3 ? [key[0], Math.log(key[1]), key[2]] : [key[0], Math.log(key[1])]));
    return Math.exp(valueAt(logs, seconds, Math.log(Math.max(1e-12, plainOf(clip, property)))));
  }
  return valueAt(keys, seconds, plainOf(clip, property));
}

/** Runs a change over every list of keyframes of a clip. Mask keys move with `shiftMaskKeys`. */
export function mapKeys(clip: TimelineClip, change: (keys: Key[]) => Key[]): void {
  clip.opacity = change(clip.opacity);
  clip.volume = change(clip.volume);
  if (!clip.keys) return;
  for (const property of keyedProperties) {
    const keys = clip.keys[property];
    if (!keys?.length) continue;
    const next = change(keys);
    if (next.length) clip.keys[property] = next;
    else delete clip.keys[property];
  }
}

/** The fade of a clip at seconds from its start: 0 to 1. */
export function fadeAt(clip: TimelineClip, seconds: number, length: number): number {
  let level = 1;
  if (clip.fadeIn > 0) level = Math.min(level, seconds / clip.fadeIn);
  if (clip.fadeOut > 0) level = Math.min(level, (length - seconds) / clip.fadeOut);
  return Math.max(0, Math.min(1, level));
}

/** The longest a clip may run: the source length, or no end for a still. */
export function sourceLength(item: MediaItem | undefined): number {
  if (!item) return Infinity;
  if (item.kind === "image") return Infinity;
  return item.seconds > 0 ? item.seconds : Infinity;
}

/** A new clip of a file, its in and out in source seconds, at a frame. */
export function clipOf(path: string, inSeconds: number, outSeconds: number, start: number, link?: string): TimelineClip {
  return {
    id: uid(),
    source: path,
    start: Math.max(0, start),
    inSeconds,
    outSeconds: Math.max(inSeconds + 0.001, outSeconds),
    ...(link ? { link } : {}),
    enabled: true,
    speed: 1,
    cropLeft: 0,
    cropRight: 0,
    cropTop: 0,
    cropBottom: 0,
    fadeIn: 0,
    fadeOut: 0,
    opacity: [],
    volume: [],
    transform: plainTransform(),
  };
}

/** Keyframes of the part of a clip from `from` seconds, moved to start at 0, with the level at the cut kept. */
function keysFrom(keys: Key[], from: number, to: number): Key[] {
  if (!keys.length) return [];
  const inside = keys.filter((key) => key[0] > from && key[0] < to).map((key) => keyWith(key, key[0] - from));
  // The key at the cut takes the ease of the stretch it starts in; the last key keeps the end's ease.
  const containing = [...keys].reverse().find((key) => key[0] <= from);
  const last = [...keys].reverse().find((key) => key[0] <= to);
  const head: Key = [0, levelAt(keys, from)];
  const tail: Key = [to - from, levelAt(keys, to)];
  return [containing ? keyWith(containing, 0, head[1]) : head, ...inside, last ? keyWith(last, tail[0], tail[1]) : tail];
}

/**
 * Cuts a clip at a frame inside it. The clip keeps the left part and the
 * answer is the right part, with a new id and a link derived from the cut.
 */
export function splitClip(clip: TimelineClip, frame: number, fps: number): TimelineClip | null {
  const end = clipEnd(clip, fps);
  if (frame <= clip.start || frame >= end) return null;
  const cutSource = sourceAt(clip, frame, fps);
  const cutSeconds = (frame - clip.start) / fps;
  const length = (end - clip.start) / fps;
  const right: TimelineClip = {
    ...structuredClone(clip),
    id: uid(),
    start: frame,
    inSeconds: cutSource,
    fadeIn: 0,
    opacity: keysFrom(clip.opacity, cutSeconds, length),
    volume: keysFrom(clip.volume, cutSeconds, length),
  };
  delete right.transitionIn;
  if (clip.link) right.link = `${clip.link}.${frame}`;
  if (clip.keys) {
    for (const property of keyedProperties) {
      const keys = clip.keys[property];
      if (!keys?.length) continue;
      right.keys![property] = keysFrom(keys, cutSeconds, length);
      clip.keys[property] = keysFrom(keys, 0, cutSeconds);
    }
  }
  if (clip.masks?.length) {
    right.masks = clip.masks.map((mask) => ({ ...structuredClone(mask), id: uid(), keys: maskKeysFrom(mask, cutSeconds, length) }));
    clip.masks = clip.masks.map((mask) => ({ ...mask, keys: maskKeysFrom(mask, 0, cutSeconds) }));
  }
  clip.outSeconds = cutSource;
  clip.fadeOut = 0;
  clip.opacity = clip.opacity.length ? keysFrom(clip.opacity, 0, cutSeconds) : [];
  clip.volume = clip.volume.length ? keysFrom(clip.volume, 0, cutSeconds) : [];
  return right;
}

/** Moves the start of a clip to a frame inside it, keeping its end. */
export function trimStartTo(clip: TimelineClip, frame: number, fps: number): void {
  const moved = (frame - clip.start) / fps;
  clip.inSeconds += moved * clip.speed;
  clip.start = frame;
  mapKeys(clip, (keys) => shiftKeys(keys, -moved));
  shiftMaskKeys(clip, -moved);
}

/** Moves the end of a clip to a frame inside it. */
export function trimEndTo(clip: TimelineClip, frame: number, fps: number): void {
  clip.outSeconds = sourceAt(clip, frame, fps);
}

export function shiftKeys(keys: Key[], by: number): Key[] {
  if (!keys.length || !by) return keys;
  const moved = keys.map((key) => keyWith(key, key[0] + by));
  const inside = moved.filter((key) => key[0] >= 0);
  if (inside.length === moved.length) return moved;
  const containing = [...moved].reverse().find((key) => key[0] <= 0);
  const head: Key = [0, levelAt(moved, 0)];
  return [containing ? keyWith(containing, 0, head[1]) : head, ...inside.filter((key) => key[0] > 0)];
}

/**
 * Clears a span of a track for an overwrite: clips inside go, clips across
 * an edge are trimmed, and a clip over the whole span is cut in two.
 */
export function clearSpan(track: TimelineTrack, from: number, to: number, fps: number, keep: Set<string> = new Set()): void {
  const out: TimelineClip[] = [];
  for (const clip of track.clips) {
    const end = clipEnd(clip, fps);
    if (keep.has(clip.id) || end <= from || clip.start >= to) {
      out.push(clip);
      continue;
    }
    if (clip.start >= from && end <= to) continue;
    if (clip.start < from && end > to) {
      const right = splitClip(clip, to, fps);
      trimEndTo(clip, from, fps);
      out.push(clip);
      if (right) out.push(right);
      continue;
    }
    if (clip.start < from) trimEndTo(clip, from, fps);
    else trimStartTo(clip, to, fps);
    out.push(clip);
  }
  track.clips = out.sort((first, second) => first.start - second.start);
}

/** Opens a gap: clips across the frame are cut, and everything from it moves later. Locked tracks stay. */
export function openGap(project: VideoProject, frame: number, length: number): void {
  for (const track of project.tracks) {
    if (track.locked) continue;
    const across = track.clips.find((clip) => clip.start < frame && clipEnd(clip, project.fps) > frame);
    if (across) {
      const right = splitClip(across, frame, project.fps);
      if (right) track.clips.push(right);
    }
    for (const clip of track.clips) if (clip.start >= frame) clip.start += length;
  }
}

/** Splits every clip under a frame: those listed, or every clip of an unlocked track. Answers the count. */
export function splitAt(project: VideoProject, frame: number, only: Set<string> | null): number {
  let count = 0;
  for (const track of project.tracks) {
    if (track.locked) continue;
    for (const clip of [...track.clips]) {
      if (only && !only.has(clip.id)) continue;
      const right = splitClip(clip, frame, project.fps);
      if (right) {
        track.clips.push(right);
        count++;
      }
    }
  }
  return count;
}

/** Removes clips. With ripple, later clips of the same track move up into the gap. */
export function removeClips(project: VideoProject, ids: Set<string>, ripple: boolean): number {
  let count = 0;
  for (const track of project.tracks) {
    if (track.locked) continue;
    const gone = track.clips.filter((clip) => ids.has(clip.id));
    if (!gone.length) continue;
    count += gone.length;
    track.clips = track.clips.filter((clip) => !ids.has(clip.id));
    if (!ripple) continue;
    // From the latest gap backwards, so each shift counts once.
    for (const clip of gone.sort((first, second) => second.start - first.start)) {
      const length = clipFrames(clip, project.fps);
      for (const other of track.clips) if (other.start >= clip.start) other.start = Math.max(0, other.start - length);
    }
  }
  return count;
}

/** Places clips on tracks: an overwrite clears their spans; an insert opens a gap first. */
export function place(project: VideoProject, placed: { track: TimelineTrack; clip: TimelineClip }[], mode: "insert" | "overwrite"): void {
  if (!placed.length) return;
  const from = Math.min(...placed.map((one) => one.clip.start));
  const to = Math.max(...placed.map((one) => clipEnd(one.clip, project.fps)));
  if (mode === "insert") openGap(project, from, to - from);
  for (const { track, clip } of placed) {
    clearSpan(track, clip.start, clipEnd(clip, project.fps), project.fps);
    track.clips.push(clip);
    track.clips.sort((first, second) => first.start - second.start);
  }
}

/**
 * The clips that one file makes: a video clip, its sound linked to it, or
 * one of the two. `in` and `out` are source seconds.
 */
export function clipsOfMedia(
  item: MediaItem,
  start: number,
  inSeconds: number,
  outSeconds: number,
  video: TimelineTrack | undefined,
  audio: TimelineTrack | undefined,
): { track: TimelineTrack; clip: TimelineClip }[] {
  const link = uid();
  const wantsVideo = item.kind !== "audio" && video;
  const wantsAudio = item.kind !== "image" && item.hasAudio && audio;
  const both = Boolean(wantsVideo && wantsAudio);
  const out: { track: TimelineTrack; clip: TimelineClip }[] = [];
  if (wantsVideo) out.push({ track: wantsVideo, clip: clipOf(item.path, inSeconds, outSeconds, start, both ? link : undefined) });
  if (wantsAudio) out.push({ track: wantsAudio, clip: clipOf(item.path, inSeconds, outSeconds, start, both ? link : undefined) });
  return out;
}

/** Every frame a cut or a drag can stop at: clip ends, the markers, and extra points. */
export function editPoints(project: VideoProject, skip: Set<string> = new Set(), extra: number[] = []): number[] {
  const points = new Set<number>([0, ...extra]);
  for (const track of project.tracks) {
    for (const clip of track.clips) {
      if (skip.has(clip.id)) continue;
      points.add(clip.start);
      points.add(clipEnd(clip, project.fps));
    }
  }
  for (const marker of project.markers) points.add(marker.frame);
  return [...points].sort((first, second) => first - second);
}

/** A copy of the project cut to a span of frames, starting at 0: for an export of the marked part. */
export function cutToSpan(source: VideoProject, from: number, to: number): VideoProject {
  const project = structuredClone(source);
  for (const track of project.tracks) {
    clearSpan(track, Number.MIN_SAFE_INTEGER, from, project.fps);
    clearSpan(track, to, Number.MAX_SAFE_INTEGER, project.fps);
    for (const clip of track.clips) clip.start -= from;
  }
  project.markers = project.markers.filter((one) => one.frame >= from && one.frame < to).map((one) => ({ ...one, frame: one.frame - from }));
  return project;
}

// ---- History: the project after each edit, as JSON. ----

/** What one step of the history changed: one clip, one track, or (none) several or the project. */
export interface StepScope {
  kind: "clip" | "track";
  id: string;
  /** The name of the clip or the track when the step was taken: for a folder of something since deleted. */
  label: string;
}

/**
 * Finds what an edit changed, from the project before and after it. A clip
 * and its linked partner count as one clip (the video one). A step that
 * changes only one track's own settings, or adds or removes one track,
 * belongs to that track. Anything else belongs to the project.
 */
export function scopeOf(before: VideoProject, after: VideoProject): StepScope | undefined {
  const clips = (project: VideoProject) => {
    const out = new Map<string, { clip: TimelineClip; track: TimelineTrack; json: string }>();
    for (const track of project.tracks) for (const clip of track.clips) out.set(clip.id, { clip, track, json: JSON.stringify({ ...clip, track: track.id }) });
    return out;
  };
  const was = clips(before);
  const now = clips(after);
  const changed = new Set<string>();
  for (const [id, one] of now) if (was.get(id)?.json !== one.json) changed.add(id);
  for (const id of was.keys()) if (!now.has(id)) changed.add(id);
  const label = (entry: { clip: TimelineClip; track: TimelineTrack }) => `${entry.track.name} · ${entry.clip.source.split(/[\\/]/).pop() ?? entry.clip.source}`;
  if (changed.size) {
    if (before.name !== after.name || before.width !== after.width || before.height !== after.height || before.fps !== after.fps) return undefined;
    const entries = [...changed].map((id) => now.get(id) ?? was.get(id)!);
    // Linked partners changed together are one clip: its picture names the folder.
    const links = new Set(entries.map((one) => one.clip.link ?? one.clip.id));
    if (links.size !== 1) return undefined;
    const main = entries.find((one) => one.track.kind === "video") ?? entries[0]!;
    // A split makes a new clip from an old one: that is still the old clip's step.
    const kept = entries.find((one) => was.has(one.clip.id) && now.has(one.clip.id)) ?? main;
    return { kind: "clip", id: kept.clip.id, label: label(kept) };
  }
  // No clip changed: one track's own settings, or one track added or removed.
  const tracks = (project: VideoProject) => new Map(project.tracks.map((track) => [track.id, JSON.stringify({ ...track, clips: undefined })]));
  const tracksWas = tracks(before);
  const tracksNow = tracks(after);
  const touched = new Set<string>();
  for (const [id, json] of tracksNow) if (tracksWas.get(id) !== json) touched.add(id);
  for (const id of tracksWas.keys()) if (!tracksNow.has(id)) touched.add(id);
  if (touched.size !== 1) return undefined;
  const id = [...touched][0]!;
  const track = after.tracks.find((one) => one.id === id) ?? before.tracks.find((one) => one.id === id)!;
  // Adding a track renames none of the others, so its own name is its label.
  return { kind: "track", id, label: track.name };
}

export class History {
  steps: { name: string; json: string; scope?: StepScope }[] = [];
  at = -1;

  reset(name: string, project: VideoProject): void {
    this.steps = [{ name, json: JSON.stringify(project) }];
    this.at = 0;
    this.merge = { key: "", at: 0 };
  }

  private merge = { key: "", at: 0 };

  /**
   * Keeps the state after an edit. Answers false when nothing changed. Edits
   * with the same `merge` key in a short time, as a slider drag makes, are
   * one step.
   */
  push(name: string, project: VideoProject, merge = "", scope?: StepScope): boolean {
    const json = JSON.stringify(project);
    if (this.steps[this.at]?.json === json) return false;
    const now = performance.now();
    if (merge && this.merge.key === merge && now - this.merge.at < 1500 && this.at === this.steps.length - 1 && this.at > 0) {
      this.steps[this.at] = { name, json, ...(scope ? { scope } : {}) };
      this.merge.at = now;
      return true;
    }
    this.merge = { key: merge, at: now };
    this.steps = this.steps.slice(0, this.at + 1);
    this.steps.push({ name, json, ...(scope ? { scope } : {}) });
    if (this.steps.length > 200) this.steps.splice(1, this.steps.length - 200);
    this.at = this.steps.length - 1;
    return true;
  }

  current(): VideoProject {
    return JSON.parse(this.steps[this.at]!.json) as VideoProject;
  }

  undoName(): string | null {
    return this.at > 0 ? this.steps[this.at]!.name : null;
  }

  redoName(): string | null {
    return this.at < this.steps.length - 1 ? this.steps[this.at + 1]!.name : null;
  }

  go(index: number): VideoProject | null {
    if (index < 0 || index >= this.steps.length || index === this.at) return null;
    this.at = index;
    return this.current();
  }
}

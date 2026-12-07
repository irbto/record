// The edits of the video editor as commands: what the menus, the keys, the
// timeline, the media pool and the viewer all run. Each one is one step of
// the history.

import type { MediaItem, TimelineClip, TimelineTrack } from "./types";
import {
  audioTracks,
  clipBefore,
  clipEnd,
  clipFrames,
  clipsOfMedia,
  editPoints,
  findClip,
  newTrack,
  place,
  removeClips,
  sourceLength,
  splitAt,
  stillSeconds,
  timelineEnd,
  trackEnd,
  uid,
  videoTracks,
  withPartners,
} from "./vmodel";
import { baseName, commit, dirty, ed } from "./vstate";
import { addSplitTracks } from "./vsplit";
import { timecode } from "./vdraw";

export const tc = (frame: number) => timecode(frame, ed.project.fps);

/** A timecode with the part of a frame past it, for places between frames: "00:00:01:12 +0.37f". */
export function tcFine(frame: number): string {
  const whole = Math.floor(frame + 1e-6);
  const part = frame - whole;
  return part > 0.005 ? `${tc(whole)} +${part.toFixed(2)}f` : tc(Math.round(frame));
}

/** The widest zoom: pixels a frame spans. Far enough in that one frame is wider than the lane. */
export const MAX_SCALE = 4000;

// ---- The playhead and the view. ----

/** Moves the playhead. The view turns a page when the playhead leaves it. */
export function seek(frame: number, follow = true): void {
  const next = Math.max(0, Math.round(frame));
  if (next === ed.playhead) return;
  ed.playhead = next;
  if (follow) keepInView(next);
  dirty("over", "viewer", "inspector", "chrome", "clip");
}

export function keepInView(frame: number): void {
  const { view } = ed;
  const span = view.width / view.scale;
  if (frame >= view.first && frame <= view.first + span * 0.98) return;
  view.first = Math.max(0, frame - span * 0.1);
  dirty("timeline", "over");
}

/** The smallest scale: the whole timeline and a little more in the width. */
export function fitScale(): number {
  const frames = Math.max(timelineEnd(ed.project) * 1.04, ed.project.fps * 10);
  return Math.max(0.002, ed.view.width / frames);
}

/**
 * The view for a take that records from `from`: wide enough that its
 * pictures can be seen piling up. The whole project if it is short, at
 * least two and a half minutes, with the take and room ahead in view.
 */
export function zoomForTake(from: number): void {
  const { view } = ed;
  const fps = ed.project.fps;
  const end = Math.max(timelineEnd(ed.project), from);
  const span = Math.max(150 * fps, Math.min(end + 60 * fps, 600 * fps));
  view.scale = Math.max(0.002, view.width / span);
  view.first = end + 60 * fps <= span ? 0 : Math.max(0, from - span * 0.1);
  dirty("timeline", "over", "chrome", "overview");
}

/**
 * Keeps the end of a recording take in view without chasing it: near the
 * right edge the view widens to twice the span (up to twenty minutes),
 * then turns a page. It moves seldom, never each frame.
 */
export function followTakeEnd(from: number, end: number): void {
  const { view } = ed;
  const span = view.width / view.scale;
  if (end <= view.first + span * 0.92 && end >= view.first) return;
  const fps = ed.project.fps;
  if (span * 2 <= 1200 * fps && end >= view.first) {
    view.scale = view.width / (span * 2);
    if (from < view.first) view.first = Math.max(0, from - span * 0.1);
  } else view.first = Math.max(0, end - (view.width / view.scale) * 0.3);
  dirty("timeline", "over", "chrome", "overview");
}

export function zoomBy(factor: number, around = ed.playhead): void {
  const { view } = ed;
  const before = view.scale;
  view.scale = Math.min(MAX_SCALE, Math.max(fitScale() * 0.5, before / factor));
  view.first = Math.max(0, around - (around - view.first) * (before / view.scale));
  dirty("timeline", "over", "chrome", "overview");
}

export function zoomFit(): void {
  ed.view.scale = fitScale();
  ed.view.first = 0;
  dirty("timeline", "over", "chrome", "overview");
}

/** Fits the selected clips, with a little room each side. Answers false without a selection. */
export function zoomSelection(): boolean {
  let from = Infinity;
  let to = -Infinity;
  for (const id of ed.selection) {
    const found = findClip(ed.project, id);
    if (!found) continue;
    from = Math.min(from, found.clip.start);
    to = Math.max(to, clipEnd(found.clip, ed.project.fps));
  }
  if (!Number.isFinite(from)) {
    ed.host.say("Select a clip to fit it");
    return false;
  }
  const span = Math.max(ed.project.fps / 2, to - from);
  ed.view.scale = Math.min(MAX_SCALE, Math.max(fitScale() * 0.5, ed.view.width / (span * 1.1)));
  ed.view.first = Math.max(0, from - span * 0.05);
  dirty("timeline", "over", "chrome", "overview");
  return true;
}

let zoomedBefore: { first: number; scale: number } | null = null;

/** Switches between the whole project and the view before it: one key to look out and come back. */
export function zoomToggle(): void {
  const fitted = Math.abs(ed.view.scale - fitScale()) / fitScale() < 0.02 && ed.view.first < 1;
  if (fitted && zoomedBefore) {
    ed.view.first = zoomedBefore.first;
    ed.view.scale = zoomedBefore.scale;
    zoomedBefore = null;
    dirty("timeline", "over", "chrome", "overview");
    return;
  }
  zoomedBefore = { first: ed.view.first, scale: ed.view.scale };
  zoomFit();
}

// ---- Selection. ----

export function select(ids: Iterable<string>, add = false): void {
  if (!add) ed.selection.clear();
  const list = [...ids];
  for (const id of ed.linked ? withPartners(ed.project, list) : list) ed.selection.add(id);
  ed.focus = list[list.length - 1] ?? ed.focus;
  dirty("timeline", "inspector", "viewer", "chrome");
}

export function deselect(): void {
  if (!ed.selection.size) return;
  ed.selection.clear();
  ed.focus = null;
  dirty("timeline", "inspector", "viewer", "chrome");
}

export function selectAll(): void {
  select(ed.project.tracks.filter((track) => !track.locked).flatMap((track) => track.clips.map((clip) => clip.id)));
}

/** The selected clips that can change: not on a locked track. */
export function editable(): Set<string> {
  const out = new Set<string>();
  for (const track of ed.project.tracks) {
    if (track.locked) continue;
    for (const clip of track.clips) if (ed.selection.has(clip.id)) out.add(clip.id);
  }
  return out;
}

/** The clip the inspector shows. */
export function focused(): { track: TimelineTrack; clip: TimelineClip } | null {
  const id = ed.focus && ed.selection.has(ed.focus) ? ed.focus : [...ed.selection][0];
  return id ? findClip(ed.project, id) : null;
}

/** The linked partner of a clip on a track of the other kind. */
export function partner(clip: TimelineClip, kind: "video" | "audio"): { track: TimelineTrack; clip: TimelineClip } | null {
  if (!clip.link) return null;
  for (const track of ed.project.tracks) {
    if (track.kind !== kind) continue;
    const found = track.clips.find((one) => one !== clip && one.link === clip.link);
    if (found) return { track, clip: found };
  }
  return null;
}

// ---- Placing media. ----

/** The tracks an edit from the pool or the source viewer goes to: the lowest unlocked ones. */
export function targetTracks(): { video: TimelineTrack | undefined; audio: TimelineTrack | undefined } {
  return {
    video: videoTracks(ed.project).find((track) => !track.locked),
    audio: audioTracks(ed.project).find((track) => !track.locked),
  };
}

/** The part of a file an edit takes: the marks of the source viewer when it shows that file. */
export function spanOf(item: MediaItem): [number, number] {
  const length = sourceLength(item);
  const whole = Number.isFinite(length) ? length : stillSeconds;
  if (ed.source.path === item.path) {
    const from = Math.max(0, ed.source.in ?? 0);
    const to = Math.min(whole, ed.source.out ?? whole);
    if (to - from > 1 / ed.project.fps) return [from, to];
  }
  return [0, whole];
}

export type PlaceMode = "insert" | "overwrite" | "append";

/** Puts a file on the timeline: at the playhead, at a frame, or after the last clip. */
export function placeMedia(item: MediaItem, mode: PlaceMode, options: { frame?: number; video?: TimelineTrack; audio?: TimelineTrack; name?: string } = {}): string[] {
  const targets = targetTracks();
  const video = options.video ?? targets.video;
  const audio = options.audio ?? targets.audio;
  const [from, to] = spanOf(item);
  const fps = ed.project.fps;
  let frame = options.frame ?? ed.playhead;
  if (mode === "append") frame = Math.max(video ? trackEnd(video, fps) : 0, audio ? trackEnd(audio, fps) : 0);
  const made = clipsOfMedia(item, Math.max(0, frame), from, to, item.kind === "audio" ? undefined : video, audio);
  if (!made.length) {
    ed.host.say(video || audio ? `${item.name} has nothing for these tracks` : "Every track is locked", "bad");
    return [];
  }
  const name = options.name ?? `${mode === "insert" ? "Insert" : mode === "overwrite" ? "Overwrite" : "Append"} ${item.name}`;
  commit(name, (project) => place(project, made, mode === "insert" ? "insert" : "overwrite"));
  const ids = made.map((one) => one.clip.id);
  ed.selection = new Set(ids);
  ed.focus = ids[0] ?? null;
  ed.playhead = clipEnd(made[0]!.clip, fps);
  keepInView(ed.playhead);
  dirty("timeline", "over", "viewer", "inspector", "chrome");
  if (item.split) void addSplitTracks(item, made);
  return ids;
}

/** The tracks a drop on one track goes to: that track, and the track of the other kind with the same number. */
export function dropTracks(track: TimelineTrack): { video: TimelineTrack | undefined; audio: TimelineTrack | undefined } {
  const videos = videoTracks(ed.project);
  const audios = audioTracks(ed.project);
  const number = (track.kind === "video" ? videos : audios).indexOf(track);
  const other = (list: TimelineTrack[]) => {
    const same = list[number];
    return same && !same.locked ? same : list.find((one) => !one.locked);
  };
  return track.kind === "video" ? { video: track.locked ? undefined : track, audio: other(audios) } : { video: other(videos), audio: track.locked ? undefined : track };
}

// ---- Cuts and deletes. ----

export function splitAtPlayhead(): void {
  const selected = editable();
  const frame = ed.playhead;
  // With a selection under the playhead only those clips are cut; else every clip there.
  const under = [...selected].filter((id) => {
    const found = findClip(ed.project, id);
    return found && found.clip.start < frame && clipEnd(found.clip, ed.project.fps) > frame;
  });
  const only = under.length ? withPartners(ed.project, under) : null;
  let count = 0;
  commit("Split", (project) => {
    count = splitAt(project, frame, only);
    return count > 0;
  });
  if (!count) ed.host.say("No clip under the playhead");
}

/** Cuts the clips under a frame on one track (and their linked partners): the blade. */
export function bladeAt(track: TimelineTrack, frame: number): void {
  if (track.locked) return;
  const clip = track.clips.find((one) => one.start < frame && clipEnd(one, ed.project.fps) > frame);
  if (!clip) return;
  const ids = ed.linked ? withPartners(ed.project, [clip.id]) : new Set([clip.id]);
  commit("Blade", (project) => splitAt(project, frame, ids) > 0);
}

export function deleteSelection(ripple: boolean): void {
  const ids = editable();
  if (!ids.size) return;
  let count = 0;
  commit(ripple ? "Ripple delete" : "Delete", (project) => {
    count = removeClips(project, ids, ripple);
    return count > 0;
  });
  for (const id of ids) ed.selection.delete(id);
  ed.focus = null;
  dirty("inspector");
}

export function copySelection(): number {
  const ids = [...ed.selection];
  if (!ids.length) return 0;
  const found = ids.map((id) => findClip(ed.project, id)).filter((one): one is NonNullable<typeof one> => one !== null);
  const first = Math.min(...found.map((one) => one.clip.start));
  ed.clipboard = found.map(({ track, clip }) => {
    const list = track.kind === "video" ? videoTracks(ed.project) : audioTracks(ed.project);
    return { kind: track.kind, track: list.indexOf(track), clip: { ...structuredClone(clip), start: clip.start - first } };
  });
  return found.length;
}

export function cutSelection(): void {
  if (copySelection()) deleteSelection(false);
}

export function pasteAtPlayhead(): void {
  if (!ed.clipboard.length) return;
  const at = ed.playhead;
  const links = new Map<string, string>();
  const ids: string[] = [];
  commit("Paste", (project) => {
    const placed: { track: TimelineTrack; clip: TimelineClip }[] = [];
    for (const one of ed.clipboard) {
      const list = one.kind === "video" ? videoTracks(project) : audioTracks(project);
      while (list.length <= one.track) {
        const track = newTrack(one.kind, "");
        project.tracks.push(track);
        list.push(track);
      }
      const track = list[one.track]!;
      if (track.locked) continue;
      const clip = { ...structuredClone(one.clip), id: uid(), start: one.clip.start + at };
      if (clip.link) {
        if (!links.has(clip.link)) links.set(clip.link, uid());
        clip.link = links.get(clip.link)!;
      }
      ids.push(clip.id);
      placed.push({ track, clip });
    }
    place(project, placed, "overwrite");
    return placed.length > 0;
  });
  ed.selection = new Set(ids);
  dirty("timeline", "inspector");
}

// ---- Clip settings. ----

export function toggleEnabled(): void {
  const ids = editable();
  if (!ids.size) return;
  const on = [...ids].some((id) => findClip(ed.project, id)?.clip.enabled === false);
  commit(on ? "Enable clip" : "Disable clip", (project) => {
    for (const id of ids) {
      const found = findClip(project, id);
      if (found) found.clip.enabled = on;
    }
  });
}

/** True when the selection holds linked clips. */
export function selectionLinked(): boolean {
  return [...ed.selection].some((id) => Boolean(findClip(ed.project, id)?.clip.link));
}

export function toggleLink(): void {
  const ids = editable();
  if (!ids.size) return;
  if (selectionLinked()) {
    commit("Unlink", (project) => {
      for (const id of withPartners(project, ids)) {
        const found = findClip(project, id);
        if (found) delete found.clip.link;
      }
    });
    return;
  }
  // Links one video clip and one sound clip of the selection.
  const found = [...ids].map((id) => findClip(ed.project, id)).filter((one): one is NonNullable<typeof one> => one !== null);
  const video = found.find((one) => one.track.kind === "video");
  const audio = found.find((one) => one.track.kind === "audio");
  if (!video || !audio) {
    ed.host.say("Select a video clip and a sound clip to link", "bad");
    return;
  }
  const link = uid();
  commit("Link", (project) => {
    for (const id of [video.clip.id, audio.clip.id]) {
      const one = findClip(project, id);
      if (one) one.clip.link = link;
    }
  });
}

/** Sets the speed of clips and their linked partners; the clip keeps its in point and its length changes. */
export function setSpeed(ids: Set<string>, speed: number): void {
  const value = Math.min(16, Math.max(0.05, speed));
  commit(`Speed ${Math.round(value * 100)}%`, (project) => {
    for (const id of withPartners(project, ids)) {
      const found = findClip(project, id);
      if (!found || found.track.locked) continue;
      const { clip, track } = found;
      clip.speed = value;
      // A longer clip takes the room of what follows on its track.
      const end = clipEnd(clip, project.fps);
      const next = track.clips.filter((one) => one !== clip && one.start >= clip.start && one.start < end);
      for (const one of next) {
        const length = clipFrames(one, project.fps);
        if (one.start + length <= end) track.clips = track.clips.filter((other) => other !== one);
        else {
          const moved = (end - one.start) / project.fps;
          one.inSeconds += moved * one.speed;
          one.start = end;
        }
      }
    }
  });
}

/** The clip after the cut nearest the playhead on any video track. */
function cutNearPlayhead(): string | null {
  let best: { id: string; away: number } | null = null;
  for (const track of ed.project.tracks) {
    if (track.locked) continue;
    for (const clip of track.clips) {
      if (!clipBefore(track, clip, ed.project.fps)) continue;
      const away = Math.abs(clip.start - ed.playhead);
      if (!best || away < best.away) best = { id: clip.id, away };
    }
  }
  return best?.id ?? null;
}

/** Adds a transition to the selected clips (or the cut nearest the playhead): it runs from the clip before. */
export function addTransition(kind: "crossfade" | "dipToBlack", seconds = 0.5): void {
  let ids = [...editable()];
  if (!ids.length) {
    const near = cutNearPlayhead();
    if (near) ids = [near];
  }
  if (!ids.length) {
    ed.host.say("Select a clip that follows another, or put the playhead near a cut", "bad");
    return;
  }
  commit(kind === "crossfade" ? "Cross dissolve" : "Dip to black", (project) => {
    let changed = false;
    for (const id of ids) {
      const found = findClip(project, id);
      if (!found) continue;
      const length = clipFrames(found.clip, project.fps) / project.fps;
      found.clip.transitionIn = { kind, seconds: Math.min(seconds, length) };
      changed = true;
    }
    return changed;
  });
}

// ---- Tracks. ----

export function addTrack(kind: "video" | "audio"): void {
  commit(kind === "video" ? "Add video track" : "Add audio track", (project) => {
    project.tracks.push(newTrack(kind, ""));
  });
}

export function removeTrack(id: string): void {
  const track = ed.project.tracks.find((one) => one.id === id);
  if (!track) return;
  const same = ed.project.tracks.filter((one) => one.kind === track.kind);
  if (same.length < 2) {
    ed.host.say(`The project keeps one ${track.kind} track`, "bad");
    return;
  }
  commit(`Delete ${track.name}`, (project) => {
    project.tracks = project.tracks.filter((one) => one.id !== id);
  });
}

export function setTrackFlag(id: string, flag: "locked" | "hidden" | "muted" | "solo"): void {
  const track = ed.project.tracks.find((one) => one.id === id);
  if (!track) return;
  const words: Record<typeof flag, [string, string]> = { locked: ["Lock", "Unlock"], hidden: ["Hide", "Show"], muted: ["Mute", "Unmute"], solo: ["Solo", "Unsolo"] };
  commit(`${words[flag][track[flag] ? 1 : 0]} ${track.name}`, (project) => {
    const one = project.tracks.find((each) => each.id === id);
    if (one) one[flag] = !one[flag];
  });
}

// ---- Markers and marks. ----

const markerColors = ["cyan", "green", "amber", "purple", "red"];

export function addMarker(): void {
  const frame = ed.playhead;
  if (ed.project.markers.some((one) => one.frame === frame)) {
    commit("Delete marker", (project) => {
      project.markers = project.markers.filter((one) => one.frame !== frame);
    });
    return;
  }
  commit("Add marker", (project) => {
    project.markers.push({ frame, name: `Marker ${project.markers.length + 1}`, color: markerColors[project.markers.length % markerColors.length]! });
  });
}

export function clearMarkers(): void {
  commit("Clear markers", (project) => {
    if (!project.markers.length) return false;
    project.markers = [];
  });
}

export function markIn(): void {
  ed.marks.in = ed.playhead;
  if (ed.marks.out !== null && ed.marks.out <= ed.marks.in) ed.marks.out = null;
  dirty("timeline", "chrome");
}

export function markOut(): void {
  ed.marks.out = ed.playhead + 1;
  if (ed.marks.in !== null && ed.marks.in >= ed.marks.out) ed.marks.in = null;
  dirty("timeline", "chrome");
}

export function clearMarks(): void {
  ed.marks = { in: null, out: null };
  dirty("timeline", "chrome");
}

/** Moves the playhead to the next or previous cut, marker or end. */
export function jumpEdit(direction: 1 | -1): void {
  const points = editPoints(ed.project, new Set(), [timelineEnd(ed.project)]);
  const target = direction === 1 ? points.find((one) => one > ed.playhead) : [...points].reverse().find((one) => one < ed.playhead);
  if (target !== undefined) seek(target);
}

export function jumpMarker(direction: 1 | -1): void {
  const frames = ed.project.markers.map((one) => one.frame);
  const target = direction === 1 ? frames.find((one) => one > ed.playhead) : [...frames].reverse().find((one) => one < ed.playhead);
  if (target !== undefined) seek(target);
}

/** The name of a clip for the interface. */
export const clipName = (clip: TimelineClip) => ed.media.get(clip.source)?.name ?? baseName(clip.source);

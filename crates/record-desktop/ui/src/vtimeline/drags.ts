// What a drag does to the project: move, trim, slip, roll, a transition, a
// fade, each applied to the project as it was when the drag began; and a file
// dragged from the media pool onto a track.

import type { MediaItem, TimelineClip, TimelineTrack, VideoProject } from "../types";
import { audioTracks, clearSpan, clipBefore, clipEnd, clipFrames, findClip, mapKeys, shiftKeys, shiftMaskKeys, sourceLength, trimStartTo, videoTracks, withPartners } from "../vmodel";
import { dropTracks, placeMedia, tc } from "../vops";
import { dirty, ed } from "../vstate";
import { over, frameOf, rows, type Drag, drag, setDrag, setSnapLine, snap } from "./layout";
import { point } from "./pointer";

function fromBase(base: VideoProject): VideoProject {
  ed.project = structuredClone(base);
  return ed.project;
}

/** Moves clips by frames and video or audio tracks; what they land on is overwritten. */
export function applyMove(state: Extract<Drag, { kind: "move" }>): void {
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
export function applyTrim(state: Extract<Drag, { kind: "trim" }>): void {
  const project = fromBase(state.base);
  const fps = project.fps;
  const whole = state.free ? (frames: number) => frames : Math.floor;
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
      if (Number.isFinite(longest)) high = Math.min(high, whole(((longest - clip.inSeconds) / clip.speed) * fps) - length);
      if (!state.ripple) {
        const next = track.clips.filter((one) => one.start >= end && one !== clip).reduce((least, one) => Math.min(least, one.start), Infinity);
        high = Math.min(high, next - end);
      }
    } else {
      high = Math.min(high, length - 1);
      low = Math.max(low, -whole((clip.inSeconds / clip.speed) * fps));
      if (!state.ripple) {
        const before = track.clips.filter((one) => one !== clip && clipEnd(one, fps) <= clip.start).reduce((most, one) => Math.max(most, clipEnd(one, fps)), 0);
        low = Math.max(low, before - clip.start);
      }
    }
  }
  // The pointer gave whole frames, or a part of one with Alt: only the limits clamp it.
  const delta = Math.min(high, Math.max(low, state.delta));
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

export function applySlip(state: Extract<Drag, { kind: "slip" }>): void {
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

export function applyRoll(state: Extract<Drag, { kind: "roll" }>): void {
  const project = fromBase(state.base);
  const fps = project.fps;
  const pairs: [TimelineClip, TimelineClip][] = [];
  const left = findClip(project, state.left);
  const right = findClip(project, state.right);
  if (!left || !right || left.track.locked) return;
  pairs.push([left.clip, right.clip]);
  const whole = state.free ? (frames: number) => frames : Math.floor;
  // Linked sound that is cut at the same place rolls along.
  if (ed.linked && left.clip.link && right.clip.link) {
    for (const track of project.tracks) {
      if (track === left.track || track.locked) continue;
      const a = track.clips.find((one) => one.link === left.clip.link);
      const b = track.clips.find((one) => one.link === right.clip.link);
      if (a && b && Math.abs(clipEnd(a, fps) - b.start) < 1e-6) pairs.push([a, b]);
    }
  }
  let low = -Infinity;
  let high = Infinity;
  for (const [a, b] of pairs) {
    const longest = sourceLength(ed.media.get(a.source));
    low = Math.max(low, 1 - clipFrames(a, fps), -whole((b.inSeconds / b.speed) * fps));
    high = Math.min(high, clipFrames(b, fps) - 1);
    if (Number.isFinite(longest)) high = Math.min(high, whole(((longest - a.outSeconds) / a.speed) * fps));
  }
  const delta = Math.min(high, Math.max(low, state.delta));
  for (const [a, b] of pairs) {
    a.outSeconds += (delta / fps) * a.speed;
    trimStartTo(b, b.start + delta, fps);
  }
}

export function applyXfade(state: Extract<Drag, { kind: "xfade" }>, x: number): void {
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

/** Sets a fade from where the handle is: whole frames, and never past the other fade. */
export function applyFade(state: Extract<Drag, { kind: "fade" }>, x: number): void {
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
      setDrag({ kind: "media", item, row: null, frame: 0, insert: false });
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
    setDrag(null);
    setSnapLine(null);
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

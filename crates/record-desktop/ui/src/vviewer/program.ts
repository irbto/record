// The picture of the viewer: where the frame and each clip sit on the canvas,
// the program composed from the clips under the playhead, the source viewer
// with its jog bar, and the painting of both with the readouts over them.

import { token } from "../draw";
import type { MediaItem, TimelineClip } from "../types";
import { clipStateAt, drawClipPicture } from "../vrender";
import { capturePick, paintPicked, pickName, sources } from "../vsource";
import { bucket, frameAt, nearestFrame, quantize, waveOf, want } from "../vframes";
import { clipAt, clipBefore, clipEnd, clipFrames, fadeAt, levelAt, sourceAt, sourceLength, stillSeconds, timelineEnd, videoTracks } from "../vmodel";
import { tc } from "../vops";
import { dirty, ed } from "../vstate";
import { paintControl } from "./control";
import { paintThree } from "./three";
import { syncTools } from "./transport";

export let canvas: HTMLCanvasElement;

export function setCanvas(element: HTMLCanvasElement): void {
  canvas = element;
}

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

export type Rect = { x: number; y: number; w: number; h: number; k: number };

/** Where the frame of the project sits on the canvas. */
export function frameRect(width: number, height: number): Rect {
  const { project } = ed;
  const k = Math.min(width / project.width, height / project.height);
  const w = project.width * k;
  const h = project.height * k;
  return { x: (width - w) / 2, y: (height - h) / 2, w, h, k };
}

/** The transform and the crop of a clip at a frame, keyframes applied. */
export function stateAt(clip: TimelineClip, frame: number) {
  return clipStateAt(clip, (frame - clip.start) / ed.project.fps);
}

/** How one clip sits in the frame at a frame: its centre, canvas pixels per source pixel, its turn and crop. */
export function placement(clip: TimelineClip, rect: Rect, frame = ed.playhead) {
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

export const playing = () => ed.shuttle !== 0;
export const pictureWidth = (pixels: number) => bucket(Math.min(playing() ? 640 : 1280, pixels * (window.devicePixelRatio || 1)));

/** The source time of a clip at a frame, held inside the file. */
export function sourceTime(clip: TimelineClip, frame: number): number {
  const fps = ed.project.fps;
  const item = ed.media.get(clip.source);
  if (item?.kind === "image") return 0;
  const longest = sourceLength(item);
  const seconds = sourceAt(clip, frame, fps);
  const step = 1 / Math.min(playing() ? 60 : 240, item?.fps || fps);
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
export function prefetch(direction: number): void {
  const fps = ed.project.fps;
  const step = Math.max(1, Math.round(fps / 60));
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

export function sourceItem(): MediaItem | undefined {
  return ed.source.path ? ed.media.get(ed.source.path) : undefined;
}

export const sourceSeconds = (item: MediaItem | undefined) => (item ? (Number.isFinite(sourceLength(item)) ? item.seconds : stillSeconds) : 0);
export const JOG = 22;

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
    const seconds = item?.kind === "image" ? 0 : quantize(ed.source.seconds, 1 / Math.min(playing() ? 60 : 240, item?.fps || 30));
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

export function jogTo(x: number): void {
  const total = sourceSeconds(sourceItem());
  ed.source.seconds = Math.min(total, Math.max(0, ((x - 8) / Math.max(1, canvas.clientWidth - 16)) * total));
  dirty("viewer");
}

// ---- Painting. ----

export function paintViewer(): void {
  if (ed.viewer === "live") return;
  const [g, width, height] = fit(canvas);
  // A capture or audio source draws itself; a file of the media pool draws here.
  if (ed.viewer === "source") {
    if (!paintPicked(g, width, height)) paintSource(g, width, height);
    paintThree(g, null);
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

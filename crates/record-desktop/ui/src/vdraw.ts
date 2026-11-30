// Drawing of the screen capture screen: the timeline of the video editor,
// the frame with handles that the crop and the live region share, and the
// hit tests of both. Each hit test uses the same layout as its drawing, in
// CSS pixels of the canvas box, so a handle takes the press where it shows.

import { token } from "./draw";

/** Sizes a canvas to its box at the pixel ratio of the screen and clears it. */
function fit(canvas: HTMLCanvasElement): [CanvasRenderingContext2D, number, number] {
  const ratio = window.devicePixelRatio || 1;
  const box = canvas.getBoundingClientRect();
  const width = Math.max(1, Math.round(box.width * ratio));
  const height = Math.max(1, Math.round(box.height * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const g = canvas.getContext("2d")!;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, box.width, box.height);
  return [g, box.width, box.height];
}

/** The context of a canvas that `fit` sized, in CSS pixels. */
function context(canvas: HTMLCanvasElement): CanvasRenderingContext2D {
  const g = canvas.getContext("2d")!;
  const ratio = canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  return g;
}

const two = (value: number) => String(value).padStart(2, "0");

/** Formats a frame as hours, minutes, seconds, and frames. */
export function timecode(frame: number, fps: number): string {
  const rate = Math.max(1, Math.round(fps));
  const whole = Math.max(0, Math.round(frame));
  const seconds = Math.floor(whole / rate);
  return `${two(Math.floor(seconds / 3600))}:${two(Math.floor(seconds / 60) % 60)}:${two(seconds % 60)}:${two(whole % rate)}`;
}

/** Where the pointer is on a canvas, in CSS pixels of its box. */
export function pointerAt(canvas: HTMLCanvasElement, event: { clientX: number; clientY: number }): { x: number; y: number } {
  const box = canvas.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}

// ---- Timeline. ----

export type TimelineHandle = "in" | "out" | "videoIn" | "videoOut" | "audioIn" | "audioOut";
export type TimelineZone = TimelineHandle | "key" | "ruler" | "video" | "audio" | "scroll";

/** The keyframed levels: opacity on the video track, volume on the audio track. */
export type KeyLane = "opacity" | "volume";
/** One keyframe: its level and its place in that level's list. */
export interface KeyRef {
  lane: KeyLane;
  index: number;
}

export interface TimelineModel {
  name: string;
  frames: number;
  fps: number;
  /** The first frame in view; it may lie between two frames. */
  first: number;
  /** How many frames the view shows. */
  count: number;
  start: number;
  end: number;
  playhead: number;
  /** The four fades, in frames. */
  fades: { videoIn: number; videoOut: number; audioIn: number; audioOut: number };
  bins: readonly (readonly [number, number])[];
  /** Small pictures at even steps over the whole clip. */
  thumbs: readonly (CanvasImageSource | null)[];
  thumbAspect: number;
  /** Keyframes: frame and level from 0 to 1. */
  opacity: readonly (readonly [number, number])[];
  volume: readonly (readonly [number, number])[];
  /** The handles that the tool moves. */
  handles: readonly TimelineHandle[];
  /** The level that the inspector edits: its diamonds are drawn in full, the other's dimmer. */
  keyLane: KeyLane;
  keyHover: KeyRef | null;
  keyHeld: KeyRef | null;
  hover: TimelineZone | null;
  held: TimelineZone | null;
  /** The frame under the pointer. */
  pointer: number | null;
  /** The frame that a drag snapped to. */
  snap: number | null;
}

export interface Track {
  top: number;
  height: number;
}

export interface TimelineLayout {
  left: number;
  right: number;
  ruler: number;
  video: Track;
  audio: Track;
  scroll: Track;
}

/** Fade handles are tabs of this size at the top of their track. */
const tab = { width: 10, height: 14 };
/** In and out take a press this far from their line. */
const markReach = 6;

export function timelineLayout(width: number, height: number): TimelineLayout {
  const ruler = 24;
  const scroll = 8;
  const top = ruler + 5;
  const bottom = height - scroll - 5;
  const room = Math.max(24, bottom - top - 4);
  const video = Math.round(room * 0.56);
  return {
    left: 50,
    right: Math.max(51, width - 8),
    ruler,
    video: { top, height: video },
    audio: { top: top + video + 4, height: room - video },
    scroll: { top: height - scroll, height: scroll },
  };
}

type View = { first: number; count: number };

export function frameX(layout: TimelineLayout, view: View, frame: number): number {
  return layout.left + ((frame - view.first) / Math.max(1e-6, view.count)) * (layout.right - layout.left);
}

export function xFrame(layout: TimelineLayout, view: View, x: number): number {
  return view.first + ((x - layout.left) / Math.max(1, layout.right - layout.left)) * view.count;
}

/** The frame of each fade handle and the track it sits on. */
function fadeHandles(model: TimelineModel): { id: TimelineHandle; frame: number; track: "video" | "audio" }[] {
  const { start, end, fades } = model;
  return [
    { id: "videoIn", frame: start + fades.videoIn, track: "video" },
    { id: "videoOut", frame: end - fades.videoOut, track: "video" },
    { id: "audioIn", frame: start + fades.audioIn, track: "audio" },
    { id: "audioOut", frame: end - fades.audioOut, track: "audio" },
  ];
}

/** A keyframe diamond reaches this far from its centre, in the sum of both directions. */
const diamond = 5;
const diamondReach = diamond + 2;

/** The height of a level on its track, and the level of a height. */
export function levelY(track: Track, level: number): number {
  return track.top + 4 + (1 - level) * (track.height - 8);
}
export function yLevel(track: Track, y: number): number {
  return 1 - (y - track.top - 4) / Math.max(1, track.height - 8);
}

/** The keyframe diamond under one point, nearest first; the edited level wins a tie. */
export function keyHit(layout: TimelineLayout, model: TimelineModel, x: number, y: number): KeyRef | null {
  if (x < layout.left - diamondReach || x > layout.right + diamondReach) return null;
  let best: KeyRef | null = null;
  let distance = Infinity;
  const lanes: KeyLane[] = model.keyLane === "opacity" ? ["opacity", "volume"] : ["volume", "opacity"];
  for (const lane of lanes) {
    const track = lane === "opacity" ? layout.video : layout.audio;
    model[lane].forEach(([frame, level], index) => {
      const away = Math.abs(x - frameX(layout, model, frame)) + Math.abs(y - levelY(track, level));
      if (away <= diamondReach && away < distance) {
        best = { lane, index };
        distance = away;
      }
    });
  }
  return best;
}

/** What lies under one point of the timeline canvas. */
export function timelineHit(canvas: HTMLCanvasElement, model: TimelineModel, x: number, y: number): TimelineZone | null {
  const box = canvas.getBoundingClientRect();
  const layout = timelineLayout(box.width, box.height);
  if (y >= layout.scroll.top - 2) return x >= layout.left - 2 ? "scroll" : null;
  if (x < layout.left - 4) return null;
  // A diamond is small and drawn over the handles, so it takes the press first.
  if (keyHit(layout, model, x, y)) return "key";
  const tracksTop = layout.video.top;
  const tracksBottom = layout.audio.top + layout.audio.height;
  let best: TimelineHandle | null = null;
  let distance = Infinity;
  for (const id of model.handles) {
    let at: number;
    let hit: boolean;
    if (id === "in" || id === "out") {
      at = frameX(layout, model, id === "in" ? model.start : model.end);
      hit = Math.abs(x - at) <= markReach && y >= tracksTop - 4 && y <= tracksBottom + 2;
    } else {
      const handle = fadeHandles(model).find((one) => one.id === id)!;
      const track = layout[handle.track];
      at = frameX(layout, model, handle.frame);
      hit = Math.abs(x - at) <= tab.width / 2 + 3 && y >= track.top - 3 && y <= track.top + tab.height + 3;
    }
    // The nearest handle wins, so two close handles both stay reachable.
    if (hit && Math.abs(x - at) < distance) {
      best = id;
      distance = Math.abs(x - at);
    }
  }
  if (best) return best;
  if (y < layout.ruler) return "ruler";
  return y >= layout.audio.top - 2 ? "audio" : "video";
}

/** Frame steps for the ruler: frames, then seconds, then minutes. */
function rulerSteps(fps: number): number[] {
  const rate = Math.max(1, Math.round(fps));
  const steps = [1, 2, 5, 10, ...[0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 1800, 3600].map((seconds) => Math.round(seconds * rate))];
  return [...new Set(steps)].sort((first, second) => first - second);
}

function roundRect(g: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, radius: number): void {
  g.beginPath();
  g.roundRect(x, y, Math.max(0, width), Math.max(0, height), radius);
}

/** Draws the timeline: the ruler, the video track with pictures, the audio track, and the marks. */
export function timeline(canvas: HTMLCanvasElement, model: TimelineModel): void {
  const [g, width, height] = fit(canvas);
  const layout = timelineLayout(width, height);
  const { left, right, ruler, video, audio, scroll } = layout;
  const x = (frame: number) => frameX(layout, model, frame);
  const text = token("--text");
  const muted = token("--muted");
  const line = token("--line");
  const red = token("--red");
  const cyan = token("--cyan");
  const green = token("--green");
  const amber = token("--amber");
  const mono = token("--mono");
  const tracksTop = video.top;
  const tracksBottom = audio.top + audio.height;
  const frames = Math.max(1, model.frames);
  const clipLeft = Math.max(left, x(0));
  const clipRight = Math.min(right, x(frames));

  // The ruler, with the kept range as a band along its foot.
  g.fillStyle = "#10141b";
  g.fillRect(left, 0, right - left, ruler);
  g.fillStyle = line;
  g.fillRect(left, ruler - 1, right - left, 1);
  g.save();
  g.beginPath();
  g.rect(left, 0, right - left, height);
  g.clip();
  const inX = x(model.start);
  const outX = x(model.end);
  g.fillStyle = cyan;
  g.globalAlpha = 0.22;
  g.fillRect(inX, ruler - 6, outX - inX, 5);
  g.globalAlpha = 1;
  const perFrame = (right - left) / Math.max(1e-6, model.count);
  const steps = rulerSteps(model.fps);
  const major = steps.find((step) => step * perFrame >= 104) ?? steps[steps.length - 1]!;
  const minor = [...steps].reverse().find((step) => step < major && major % step === 0 && step * perFrame >= 8) ?? major;
  g.font = `10.5px ${mono}`;
  g.textBaseline = "top";
  g.textAlign = "left";
  const from = Math.max(0, Math.floor(model.first / minor) * minor);
  const to = Math.min(frames, model.first + model.count);
  for (let frame = from; frame <= to; frame += minor) {
    const at = Math.round(x(frame)) + 0.5;
    const isMajor = frame % major === 0;
    g.fillStyle = isMajor ? muted : line;
    g.fillRect(at - 0.5, isMajor ? ruler - 11 : ruler - 6, 1, isMajor ? 10 : 5);
    if (isMajor) g.fillText(timecode(frame, model.fps), at + 3, 4);
  }

  // The lanes.
  for (const track of [video, audio]) {
    g.fillStyle = "#11151d";
    g.fillRect(left, track.top, right - left, track.height);
  }

  // The video clip: a film strip of pictures with perforated edges.
  if (clipRight > clipLeft) {
    g.save();
    g.beginPath();
    g.rect(clipLeft, video.top, clipRight - clipLeft, video.height);
    g.clip();
    g.fillStyle = "#18202d";
    g.fillRect(clipLeft, video.top, clipRight - clipLeft, video.height);
    const band = video.height >= 40 ? 5 : 3;
    const pictureTop = video.top + band;
    const pictureHeight = video.height - band * 2;
    const tile = Math.max(18, pictureHeight * (model.thumbAspect || 16 / 9));
    const origin = x(0);
    const count = model.thumbs.length;
    for (let index = Math.max(0, Math.floor((clipLeft - origin) / tile)); origin + index * tile < clipRight; index++) {
      const tileX = origin + index * tile;
      const middle = Math.min(frames - 1, Math.max(0, xFrame(layout, model, tileX + tile / 2)));
      let picture: CanvasImageSource | null = null;
      if (count) {
        // The nearest picture that has arrived.
        const wanted = Math.round((middle / Math.max(1, frames - 1)) * (count - 1));
        for (let reach = 0; reach < count && !picture; reach++) {
          picture = model.thumbs[wanted - reach] ?? model.thumbs[wanted + reach] ?? null;
        }
      }
      if (picture) {
        g.drawImage(picture, tileX, pictureTop, tile, pictureHeight);
      } else {
        g.fillStyle = index % 2 ? "#1c2533" : "#1f293a";
        g.fillRect(tileX, pictureTop, tile, pictureHeight);
      }
      g.fillStyle = "#0b0e14";
      g.fillRect(Math.round(tileX), pictureTop, 1, pictureHeight);
    }
    g.fillStyle = "#0b0e14";
    g.fillRect(clipLeft, video.top, clipRight - clipLeft, band);
    g.fillRect(clipLeft, video.top + video.height - band, clipRight - clipLeft, band);
    g.fillStyle = "#323c4f";
    const hole = band >= 5 ? 2 : 1;
    for (let holeX = origin + 3 + Math.max(0, Math.floor((clipLeft - origin) / 8)) * 8; holeX < clipRight; holeX += 8) {
      g.fillRect(holeX, video.top + (band - hole) / 2, 3, hole);
      g.fillRect(holeX, video.top + video.height - band + (band - hole) / 2, 3, hole);
    }
    // The name of the clip in its corner.
    g.font = `700 10.5px ${mono}`;
    g.textBaseline = "middle";
    const label = model.name;
    const labelWidth = g.measureText(label).width + 10;
    g.fillStyle = "rgb(8 10 14 / 0.78)";
    g.fillRect(clipLeft + 1, pictureTop + 1, labelWidth, 15);
    g.fillStyle = text;
    g.fillText(label, clipLeft + 6, pictureTop + 9);
    g.restore();
    g.strokeStyle = "#4b5b78";
    g.lineWidth = 1;
    g.strokeRect(clipLeft + 0.5, video.top + 0.5, clipRight - clipLeft - 1, video.height - 1);
  }

  // The audio clip: the waveform around its middle line.
  if (clipRight > clipLeft) {
    g.fillStyle = "#0e1b1f";
    g.fillRect(clipLeft, audio.top, clipRight - clipLeft, audio.height);
    const middle = audio.top + audio.height / 2;
    const reach = audio.height / 2 - 3;
    g.fillStyle = cyan;
    g.globalAlpha = 0.3;
    g.fillRect(clipLeft, Math.round(middle), clipRight - clipLeft, 1);
    g.globalAlpha = 0.9;
    const count = model.bins.length;
    if (count) {
      for (let column = clipLeft; column < clipRight; column += 2) {
        const firstBin = Math.floor((Math.max(0, xFrame(layout, model, column)) / frames) * count);
        const lastBin = Math.max(firstBin + 1, Math.floor((Math.max(0, xFrame(layout, model, column + 2)) / frames) * count));
        let low = 0;
        let high = 0;
        for (let index = firstBin; index < lastBin && index < count; index++) {
          low = Math.min(low, model.bins[index]![0]);
          high = Math.max(high, model.bins[index]![1]);
        }
        const top = middle - Math.min(1, high) * reach;
        const bottom = middle - Math.max(-1, low) * reach;
        g.fillRect(column, top, 1.5, Math.max(1, bottom - top));
      }
    }
    g.globalAlpha = 1;
    g.strokeStyle = "#245a63";
    g.strokeRect(clipLeft + 0.5, audio.top + 0.5, clipRight - clipLeft - 1, audio.height - 1);
  }

  // A fade darkens a corner of its track and has a tab at its end.
  for (const handle of fadeHandles(model)) {
    const track = layout[handle.track];
    const tone = handle.track === "video" ? green : amber;
    const rising = handle.id.endsWith("In");
    const edge = x(rising ? model.start : model.end);
    const end = x(handle.frame);
    const length = handle.track === "video" ? (rising ? model.fades.videoIn : model.fades.videoOut) : rising ? model.fades.audioIn : model.fades.audioOut;
    const active = model.handles.includes(handle.id);
    const bottom = track.top + track.height;
    if (length > 0) {
      g.fillStyle = "rgb(0 0 0 / 0.5)";
      g.beginPath();
      g.moveTo(edge, bottom);
      g.lineTo(end, track.top);
      g.lineTo(edge, track.top);
      g.closePath();
      g.fill();
      g.strokeStyle = tone;
      g.globalAlpha = active ? 1 : 0.6;
      g.lineWidth = 1.5;
      g.beginPath();
      g.moveTo(edge, bottom);
      g.lineTo(end, track.top);
      g.stroke();
      g.globalAlpha = 1;
    }
    if (!active) continue;
    const lit = model.hover === handle.id || model.held === handle.id;
    roundRect(g, end - tab.width / 2, track.top, tab.width, tab.height, 2);
    g.fillStyle = lit ? text : tone;
    g.fill();
    g.strokeStyle = "#0c0c0c";
    g.lineWidth = 1;
    g.stroke();
    if (lit) {
      g.strokeStyle = tone;
      g.lineWidth = 2;
      roundRect(g, end - tab.width / 2 - 2, track.top - 2, tab.width + 4, tab.height + 4, 3);
      g.stroke();
    }
  }

  // Outside the range is dark. In and out are brackets.
  g.fillStyle = "rgb(6 8 12 / 0.66)";
  g.fillRect(left, tracksTop, Math.max(0, inX - left), tracksBottom - tracksTop);
  g.fillRect(outX, tracksTop, Math.max(0, right - outX), tracksBottom - tracksTop);
  for (const [id, at, inward] of [["in", inX, 1], ["out", outX, -1]] as const) {
    const active = model.handles.includes(id);
    const lit = model.hover === id || model.held === id;
    g.fillStyle = lit ? cyan : active ? text : muted;
    const thick = lit ? 3 : 2;
    const lineX = Math.round(at) - (inward === 1 ? 0 : thick);
    g.fillRect(lineX, tracksTop - 3, thick, tracksBottom - tracksTop + 5);
    g.fillRect(inward === 1 ? lineX : lineX - 6 + thick, tracksTop - 3, 7, thick + 1);
    g.fillRect(inward === 1 ? lineX : lineX - 6 + thick, tracksBottom + 2 - thick - 1, 7, thick + 1);
    // A flag on the ruler.
    g.beginPath();
    g.moveTo(at, ruler - 1);
    g.lineTo(at, ruler - 10);
    g.lineTo(at + inward * 6, ruler - 10);
    g.closePath();
    g.fill();
  }

  // A keyframed level is a line through diamonds across its track, drawn
  // over the marks so each diamond takes the press where it shows. The
  // level that the inspector edits is drawn in full; a diamond at the
  // playhead is filled white.
  const curve = (lane: KeyLane, track: Track, tone: string) => {
    const points = model[lane];
    if (!points.length) return;
    const edited = model.keyLane === lane;
    const y = (level: number) => levelY(track, level);
    g.globalAlpha = edited ? 1 : 0.45;
    g.strokeStyle = tone;
    g.lineWidth = 1.25;
    g.beginPath();
    g.moveTo(left, y(points[0]![1]));
    for (const [frame, level] of points) g.lineTo(x(frame), y(level));
    g.lineTo(right, y(points[points.length - 1]![1]));
    g.stroke();
    points.forEach(([frame, level], index) => {
      const at = x(frame);
      const lit = (model.keyHover?.lane === lane && model.keyHover.index === index) || (model.keyHeld?.lane === lane && model.keyHeld.index === index);
      const here = Math.round(frame) === Math.round(model.playhead);
      const size = lit ? diamond + 1 : diamond;
      g.beginPath();
      g.moveTo(at, y(level) - size);
      g.lineTo(at + size, y(level));
      g.lineTo(at, y(level) + size);
      g.lineTo(at - size, y(level));
      g.closePath();
      g.fillStyle = here ? text : tone;
      g.fill();
      g.strokeStyle = lit ? text : "#0c0c0c";
      g.lineWidth = lit ? 1.5 : 1;
      g.stroke();
    });
    g.globalAlpha = 1;
  };
  curve("opacity", video, green);
  curve("volume", audio, amber);

  // The frame under the pointer.
  if (model.pointer !== null && model.held === null && (model.hover === "ruler" || model.hover === "video" || model.hover === "audio")) {
    const at = Math.round(x(model.pointer)) + 0.5;
    g.fillStyle = "rgb(255 255 255 / 0.22)";
    g.fillRect(at - 0.5, 0, 1, tracksBottom);
    if (model.hover === "ruler") {
      g.font = `10.5px ${mono}`;
      const label = timecode(model.pointer, model.fps);
      const labelWidth = g.measureText(label).width + 10;
      const labelX = Math.min(right - labelWidth, Math.max(left, at + 6));
      g.fillStyle = "#222b3a";
      g.fillRect(labelX, 2, labelWidth, 15);
      g.fillStyle = text;
      g.textBaseline = "middle";
      g.fillText(label, labelX + 5, 10);
    }
  }

  // A snap shows as a dashed line.
  if (model.snap !== null) {
    const at = Math.round(x(model.snap)) + 0.5;
    g.strokeStyle = amber;
    g.lineWidth = 1;
    g.setLineDash([3, 3]);
    g.beginPath();
    g.moveTo(at, 0);
    g.lineTo(at, tracksBottom);
    g.stroke();
    g.setLineDash([]);
  }

  // The playhead: a head on the ruler and a line over the tracks.
  const playX = Math.round(x(model.playhead)) + 0.5;
  if (playX >= left - 1 && playX <= right + 1) {
    g.fillStyle = red;
    g.fillRect(playX - 0.5, ruler - 4, 1, tracksBottom - ruler + 4);
    g.beginPath();
    g.moveTo(playX - 6, 2);
    g.lineTo(playX + 6, 2);
    g.lineTo(playX + 6, ruler - 10);
    g.lineTo(playX, ruler - 3);
    g.lineTo(playX - 6, ruler - 10);
    g.closePath();
    g.fill();
  }
  g.restore();

  // The track headers.
  g.font = `700 11px ${mono}`;
  g.textBaseline = "middle";
  g.textAlign = "left";
  for (const [name, track, tone] of [["V1", video, cyan], ["A1", audio, cyan]] as const) {
    roundRect(g, 0, track.top, left - 6, track.height, 3);
    g.fillStyle = "#151b26";
    g.fill();
    g.fillStyle = tone;
    g.fillRect(0, track.top, 2, track.height);
    g.fillStyle = text;
    g.fillText(name, 9, track.top + Math.min(track.height / 2, 11));
  }
  g.fillStyle = muted;
  g.font = `10.5px ${mono}`;
  g.fillText(model.fps ? `${Math.round(model.fps)}p` : "", 6, ruler / 2);

  // The scroll bar: the view over the whole clip, with the range and the playhead.
  const span = right - left;
  roundRect(g, left, scroll.top + 1, span, scroll.height - 2, 3);
  g.fillStyle = "#151b26";
  g.fill();
  g.fillStyle = cyan;
  g.globalAlpha = 0.35;
  g.fillRect(left + (model.start / frames) * span, scroll.top + 1, ((model.end - model.start) / frames) * span, scroll.height - 2);
  g.globalAlpha = 1;
  const thumbX = left + (Math.max(0, model.first) / frames) * span;
  const thumbWidth = Math.max(14, (Math.min(model.count, frames) / frames) * span);
  roundRect(g, Math.min(thumbX, right - thumbWidth), scroll.top + 1, thumbWidth, scroll.height - 2, 3);
  g.fillStyle = model.hover === "scroll" || model.held === "scroll" ? muted : line;
  g.globalAlpha = 0.8;
  g.fill();
  g.globalAlpha = 1;
  g.fillStyle = red;
  g.fillRect(left + (model.playhead / frames) * span, scroll.top, 1, scroll.height);
}

// ---- A frame with handles over a picture: the crop and the live region. ----

export type FrameHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "move";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Margins of a frame inside a picture, in picture pixels. */
export interface Margins {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export const handleCursors: Record<FrameHandle, string> = {
  nw: "nwse-resize",
  se: "nwse-resize",
  ne: "nesw-resize",
  sw: "nesw-resize",
  n: "ns-resize",
  s: "ns-resize",
  e: "ew-resize",
  w: "ew-resize",
  move: "move",
};

/** Handles reach this far around their point; edges this far around their line. */
const handleReach = 8;
const edgeReach = 5;

/**
 * Where `contain` drew a picture and where a frame with these margins lies on
 * it, in CSS pixels of the canvas box. `scale` turns picture pixels into those.
 */
export function frameBox(canvas: HTMLCanvasElement, pictureWidth: number, pictureHeight: number, margins: Margins): { picture: Box; box: Box; scale: number } {
  const bounds = canvas.getBoundingClientRect();
  const scale = Math.min(bounds.width / Math.max(1, pictureWidth), bounds.height / Math.max(1, pictureHeight));
  const picture = { x: (bounds.width - pictureWidth * scale) / 2, y: (bounds.height - pictureHeight * scale) / 2, width: pictureWidth * scale, height: pictureHeight * scale };
  const box = {
    x: picture.x + margins.left * scale,
    y: picture.y + margins.top * scale,
    width: Math.max(0, picture.width - (margins.left + margins.right) * scale),
    height: Math.max(0, picture.height - (margins.top + margins.bottom) * scale),
  };
  return { picture, box, scale };
}

/** The eight handles of a frame. */
function handlePoints(box: Box): [FrameHandle, number, number][] {
  const { x, y, width, height } = box;
  return [
    ["nw", x, y],
    ["ne", x + width, y],
    ["se", x + width, y + height],
    ["sw", x, y + height],
    ["n", x + width / 2, y],
    ["e", x + width, y + height / 2],
    ["s", x + width / 2, y + height],
    ["w", x, y + height / 2],
  ];
}

/** The handle of a frame under one point: a corner, an edge, the inside, or nothing. */
export function frameHit(box: Box, x: number, y: number): FrameHandle | null {
  for (const [id, pointX, pointY] of handlePoints(box)) {
    if (Math.abs(x - pointX) <= handleReach && Math.abs(y - pointY) <= handleReach) return id;
  }
  const [left, top, right, bottom] = [box.x, box.y, box.x + box.width, box.y + box.height];
  const across = x >= left && x <= right;
  const along = y >= top && y <= bottom;
  if (along && Math.abs(x - left) <= edgeReach) return "w";
  if (along && Math.abs(x - right) <= edgeReach) return "e";
  if (across && Math.abs(y - top) <= edgeReach) return "n";
  if (across && Math.abs(y - bottom) <= edgeReach) return "s";
  return across && along ? "move" : null;
}

export interface FrameLook {
  /** How dark the outside is, from 0 to 1. */
  shade: number;
  tone: string;
  handles: boolean;
  hover: FrameHandle | null;
  /** Thirds and a centre mark, while the frame moves. */
  guides: boolean;
  /** Text in a tag under the frame. */
  label: string;
  dashed?: boolean;
}

/** Draws a frame with these margins over the picture that `contain` drew. */
export function frameOverlay(canvas: HTMLCanvasElement, pictureWidth: number, pictureHeight: number, margins: Margins, look: FrameLook): void {
  if (!pictureWidth || !pictureHeight) return;
  const g = context(canvas);
  const { picture, box } = frameBox(canvas, pictureWidth, pictureHeight, margins);
  const text = token("--text");
  // The outside: four bands around the frame.
  g.fillStyle = `rgb(6 8 12 / ${look.shade})`;
  g.fillRect(picture.x, picture.y, picture.width, box.y - picture.y);
  g.fillRect(picture.x, box.y + box.height, picture.width, picture.y + picture.height - box.y - box.height);
  g.fillRect(picture.x, box.y, box.x - picture.x, box.height);
  g.fillRect(box.x + box.width, box.y, picture.x + picture.width - box.x - box.width, box.height);
  if (look.guides) {
    g.strokeStyle = "rgb(255 255 255 / 0.38)";
    g.lineWidth = 1;
    g.beginPath();
    for (const part of [1 / 3, 2 / 3]) {
      g.moveTo(Math.round(box.x + box.width * part) + 0.5, box.y);
      g.lineTo(Math.round(box.x + box.width * part) + 0.5, box.y + box.height);
      g.moveTo(box.x, Math.round(box.y + box.height * part) + 0.5);
      g.lineTo(box.x + box.width, Math.round(box.y + box.height * part) + 0.5);
    }
    const [middleX, middleY] = [box.x + box.width / 2, box.y + box.height / 2];
    g.moveTo(middleX - 8, middleY);
    g.lineTo(middleX + 8, middleY);
    g.moveTo(middleX, middleY - 8);
    g.lineTo(middleX, middleY + 8);
    g.stroke();
  }
  const edgeLit = look.hover === "move" || (look.hover !== null && look.hover.length === 1);
  g.strokeStyle = look.tone;
  g.lineWidth = edgeLit ? 2 : 1;
  if (look.dashed) g.setLineDash([5, 4]);
  g.strokeRect(Math.round(box.x) + 0.5, Math.round(box.y) + 0.5, Math.round(box.width) - 1, Math.round(box.height) - 1);
  g.setLineDash([]);
  if (look.handles) {
    // Corners are brackets, edges are bars, both as wide as their reach.
    for (const [id, pointX, pointY] of handlePoints(box)) {
      const lit = look.hover === id;
      g.fillStyle = lit ? text : look.tone;
      if (id.length === 2) {
        const right = id.includes("e") ? -1 : 1;
        const down = id.includes("s") ? -1 : 1;
        const [x, y] = [pointX - right * 2, pointY - down * 2];
        const reach = 13;
        g.fillRect(right === 1 ? x : x - reach + 1, down === 1 ? y : y - 3, reach, 4);
        g.fillRect(right === 1 ? x : x - 3, down === 1 ? y : y - reach + 1, 4, reach);
      } else {
        const level = id === "n" || id === "s";
        g.fillRect(level ? pointX - 8 : pointX - 2, level ? pointY - 2 : pointY - 8, level ? 16 : 4, level ? 4 : 16);
      }
    }
  }
  if (look.label) {
    g.font = `700 11px ${token("--mono")}`;
    g.textBaseline = "middle";
    g.textAlign = "center";
    const width = g.measureText(look.label).width + 14;
    const below = box.y + box.height + 8;
    const y = below + 18 <= picture.y + picture.height ? below : Math.max(box.y + 8, box.y + box.height - 26);
    const x = Math.min(picture.x + picture.width - width / 2 - 2, Math.max(picture.x + width / 2 + 2, box.x + box.width / 2));
    g.beginPath();
    g.roundRect(x - width / 2, y, width, 18, 3);
    g.fillStyle = "rgb(10 12 16 / 0.88)";
    g.fill();
    g.strokeStyle = look.tone;
    g.lineWidth = 1;
    g.stroke();
    g.fillStyle = text;
    g.fillText(look.label, x, y + 9.5);
    g.textAlign = "left";
  }
}

// Drawing layers: text and times, pictures, filters.

import { frameOf, mediaStatus, moves, runsMedia } from "../media";
import { profile } from "./model";
import type { Filter, FilterKind, Layer, LayerKind } from "./model";

// ---- Times of the clock, the timer and the countdown. ----

const two = (value: number) => String(value).padStart(2, "0");
const dayNames = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const monthNames = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** Writes a date by a pattern: YYYY YY MMMM MMM MM M DD D dddd ddd HH H hh h mm ss A; [text] stays as is. */
export function formatDate(date: Date, pattern: string): string {
  const hours = date.getHours();
  const tokens: Record<string, string> = {
    YYYY: String(date.getFullYear()),
    YY: String(date.getFullYear()).slice(-2),
    MMMM: monthNames[date.getMonth()]!,
    MMM: monthNames[date.getMonth()]!.slice(0, 3),
    MM: two(date.getMonth() + 1),
    M: String(date.getMonth() + 1),
    DD: two(date.getDate()),
    D: String(date.getDate()),
    dddd: dayNames[date.getDay()]!,
    ddd: dayNames[date.getDay()]!.slice(0, 3),
    HH: two(hours),
    H: String(hours),
    hh: two(hours % 12 || 12),
    h: String(hours % 12 || 12),
    mm: two(date.getMinutes()),
    ss: two(date.getSeconds()),
    A: hours < 12 ? "AM" : "PM",
  };
  return pattern.replace(/\[([^\]]*)\]|YYYY|YY|MMMM|MMM|MM|M|DD|D|dddd|ddd|HH|H|hh|h|mm|ss|A/g, (match, literal: string | undefined) => literal ?? tokens[match] ?? match);
}

/** Writes a length of time by a pattern: HH H mm m ss s; mm without hours counts all minutes. */
export function formatDuration(seconds: number, pattern: string): string {
  const whole = Math.max(0, Math.floor(seconds));
  const hasHours = /H/.test(pattern);
  const hours = Math.floor(whole / 3600);
  const minutes = hasHours ? Math.floor(whole / 60) % 60 : Math.floor(whole / 60);
  const secs = whole % 60;
  const tokens: Record<string, string> = { HH: two(hours), H: String(hours), mm: two(minutes), m: String(minutes), ss: two(secs), s: String(secs) };
  return pattern.replace(/\[([^\]]*)\]|HH|H|mm|m|ss|s/g, (match, literal: string | undefined) => literal ?? tokens[match] ?? match);
}

/** What the clock outside the program says, for the text sources. */
export interface DrawTime {
  /** Milliseconds since the epoch. */
  wall: number;
  /** Seconds recorded so far. */
  recorded: number;
}

/** The text a text source shows at a time. */
export function textOf(layer: Layer, time: DrawTime): string {
  switch (layer.kind) {
    case "clock":
      return formatDate(new Date(time.wall), layer.format || "HH:mm:ss");
    case "timer":
      return formatDuration(time.recorded, layer.format || "HH:mm:ss");
    case "countdown": {
      const target = layer.target ? new Date(layer.target).getTime() : NaN;
      if (!Number.isFinite(target)) return "--:--";
      const left = Math.ceil((target - time.wall) / 1000);
      return left <= 0 ? (layer.done ?? "") : formatDuration(left, layer.format || "mm:ss");
    }
    default:
      return layer.text ?? "";
  }
}

const isText = (layer: Layer) => layer.kind === "text" || layer.kind === "clock" || layer.kind === "timer" || layer.kind === "countdown";

/** True for a source that changes while a recording runs. */
export function isLive(layer: Layer): boolean {
  return layer.kind === "clock" || layer.kind === "timer" || layer.kind === "countdown" || moves(layer);
}

/** What a live source shows now, as a key that changes when its picture does. */
export function liveKey(layer: Layer, time: DrawTime, now: number): string {
  if (isText(layer)) return textOf(layer, time);
  return frameOf(layer, now)?.key ?? "";
}

// ---- Drawing. ----

export const pictures = new Map<string, HTMLImageElement>();
let onPicture: () => void = () => {};
export function whenPicturesLoad(callback: () => void): void {
  onPicture = callback;
}

/** The picture of an older layer that keeps a data URL. */
export function pictureOf(src: string): HTMLImageElement | null {
  if (!src) return null;
  let image = pictures.get(src);
  if (!image) {
    image = new Image();
    image.onload = () => onPicture();
    image.src = src;
    pictures.set(src, image);
  }
  return image.complete && image.naturalWidth ? image : null;
}

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Where a layer lies inside a box. */
export function placeOf(layer: Layer, box: Rect): Rect {
  return { x: box.x + layer.x * box.width, y: box.y + layer.y * box.height, width: layer.w * box.width, height: layer.h * box.height };
}

/** How a draw goes: where it lands, and the time the text sources show. */
export interface DrawOptions {
  /** Draws a placeholder where a source has nothing to show yet. */
  ghost: boolean;
  time: DrawTime;
  /** `performance.now()` of the draw, for animations. */
  now: number;
}

export const drawNow = (recorded = 0): DrawOptions => ({ ghost: false, time: { wall: Date.now(), recorded }, now: performance.now() });

const fontFace = '"Segoe UI", system-ui, sans-serif';

function rounded(g: CanvasRenderingContext2D, r: Rect, radius: number): void {
  g.beginPath();
  if (radius > 0 && "roundRect" in g) g.roundRect(r.x, r.y, r.width, r.height, Math.min(radius, r.width / 2, r.height / 2));
  else g.rect(r.x, r.y, r.width, r.height);
}

/** The first filter of a kind that is on. */
const active = (layer: Layer, kind: FilterKind) => layer.filters?.find((one) => one.kind === kind && one.on);

/** The picture a source draws from: a media frame, or the data URL of an older picture. */
function sourcePicture(layer: Layer, now: number): { source: CanvasImageSource; width: number; height: number } | null {
  if (runsMedia(layer)) return frameOf(layer, now);
  if (layer.kind === "image" && layer.src) {
    const picture = pictureOf(layer.src);
    return picture ? { source: picture, width: picture.naturalWidth, height: picture.naturalHeight } : null;
  }
  return null;
}

const placeholders: Partial<Record<LayerKind, string>> = { image: "Choose a picture", video: "Choose a video", camera: "Starting the camera…", browser: "Loading the page…" };

/** Draws what a source holds into its place, without the filters that need the finished picture. */
function drawContent(g: CanvasRenderingContext2D, layer: Layer, r: Rect, box: Rect, options: DrawOptions): void {
  const crop = active(layer, "crop");
  const cut = crop ? { l: (crop.left ?? 0) / 100, t: (crop.top ?? 0) / 100, r: (crop.right ?? 0) / 100, b: (crop.bottom ?? 0) / 100 } : null;
  if (layer.kind === "shape") {
    const radius = (layer.radius ?? 0) * box.height;
    if (layer.fill) {
      g.fillStyle = layer.fill;
      rounded(g, r, radius);
      g.fill();
    }
    const width = ((layer.strokeWidth ?? 0) * box.height) / 1080;
    if (layer.stroke && width > 0) {
      g.strokeStyle = layer.stroke;
      g.lineWidth = width;
      rounded(g, { x: r.x + width / 2, y: r.y + width / 2, width: r.width - width, height: r.height - width }, Math.max(0, radius - width / 2));
      g.stroke();
    }
  } else if (layer.kind === "gradient") {
    const stops = [...(layer.stops ?? [])].sort((a, b) => a.at - b.at);
    if (stops.length) {
      let paint: CanvasGradient;
      const [cx, cy] = [r.x + r.width / 2, r.y + r.height / 2];
      if (layer.gradient === "radial") paint = g.createRadialGradient(cx, cy, 0, cx, cy, Math.hypot(r.width, r.height) / 2);
      else {
        // The angle runs as in CSS: 0 points up, 90 to the right.
        const angle = (((layer.angle ?? 180) - 90) * Math.PI) / 180;
        const half = (Math.abs(r.width * Math.cos(angle)) + Math.abs(r.height * Math.sin(angle))) / 2;
        paint = g.createLinearGradient(cx - Math.cos(angle) * half, cy - Math.sin(angle) * half, cx + Math.cos(angle) * half, cy + Math.sin(angle) * half);
      }
      for (const stop of stops) paint.addColorStop(Math.max(0, Math.min(1, stop.at)), stop.color);
      g.fillStyle = paint;
      g.fillRect(r.x, r.y, r.width, r.height);
    }
  } else if (isText(layer)) {
    const size = Math.max(4, (layer.size ?? 0.05) * box.height);
    const pad = size * 0.4;
    if (layer.fill) {
      g.fillStyle = layer.fill;
      rounded(g, r, size * 0.18);
      g.fill();
    }
    g.save();
    g.beginPath();
    g.rect(r.x, r.y, r.width, r.height);
    g.clip();
    g.font = `${layer.bold ? 700 : 400} ${size}px ${fontFace}`;
    // Figures of the same width keep a running time still.
    if (layer.kind !== "text") (g as CanvasRenderingContext2D & { fontVariantNumeric?: string }).fontVariantNumeric = "tabular-nums";
    g.fillStyle = layer.color || "#ffffff";
    g.textBaseline = "middle";
    const align = layer.align ?? "left";
    g.textAlign = align;
    const lines = textOf(layer, options.time).split("\n");
    const lineHeight = size * 1.22;
    const top = r.y + r.height / 2 - ((lines.length - 1) * lineHeight) / 2;
    const x = align === "left" ? r.x + pad : align === "right" ? r.x + r.width - pad : r.x + r.width / 2;
    if (!layer.fill) {
      g.shadowColor = "rgb(0 0 0 / 0.55)";
      g.shadowBlur = size * 0.12;
      g.shadowOffsetY = size * 0.04;
    }
    lines.forEach((line, index) => g.fillText(line, x, top + index * lineHeight));
    g.restore();
  } else {
    const picture = sourcePicture(layer, options.now);
    if (picture) {
      // The crop takes from the source, which then fits the box.
      const [sx, sy] = cut ? [picture.width * cut.l, picture.height * cut.t] : [0, 0];
      const sw = Math.max(1, picture.width * (cut ? 1 - cut.l - cut.r : 1));
      const sh = Math.max(1, picture.height * (cut ? 1 - cut.t - cut.b : 1));
      const fit = layer.fit ?? (layer.kind === "camera" ? "cover" : "contain");
      let [w, h] = [r.width, r.height];
      if (fit !== "stretch") {
        const scale = fit === "cover" ? Math.max(r.width / sw, r.height / sh) : Math.min(r.width / sw, r.height / sh);
        [w, h] = [sw * scale, sh * scale];
      }
      g.save();
      g.beginPath();
      if (layer.kind === "camera" && layer.shape === "circle") g.ellipse(r.x + r.width / 2, r.y + r.height / 2, r.width / 2, r.height / 2, 0, 0, Math.PI * 2);
      else if (layer.kind === "camera" && layer.shape === "rounded") rounded(g, r, Math.min(r.width, r.height) * 0.12);
      else g.rect(r.x, r.y, r.width, r.height);
      g.clip();
      g.imageSmoothingQuality = "high";
      const [dx, dy] = [r.x + (r.width - w) / 2, r.y + (r.height - h) / 2];
      if (layer.kind === "camera" && layer.mirror) {
        g.translate(dx * 2 + w, 0);
        g.scale(-1, 1);
      }
      g.drawImage(picture.source, sx, sy, sw, sh, dx, dy, w, h);
      g.restore();
    } else if (options.ghost && !(layer.kind === "browser" && mediaStatus(layer).state === "preview")) {
      g.save();
      g.globalAlpha = 1;
      g.fillStyle = "rgb(172 122 255 / 0.12)";
      g.fillRect(r.x, r.y, r.width, r.height);
      g.setLineDash([5, 4]);
      g.strokeStyle = "rgb(172 122 255 / 0.8)";
      g.lineWidth = 1;
      g.strokeRect(r.x + 0.5, r.y + 0.5, r.width - 1, r.height - 1);
      g.fillStyle = "rgb(226 232 240 / 0.8)";
      g.font = `12px ${fontFace}`;
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(mediaStatus(layer).state === "error" ? "Not working · see its properties" : (placeholders[layer.kind] ?? ""), r.x + r.width / 2, r.y + r.height / 2, r.width - 8);
      g.restore();
    }
    return;
  }
  // A crop of a drawn source trims its box.
  if (cut) {
    g.clearRect(r.x - 1, r.y - 1, r.width * cut.l + 1, r.height + 2);
    g.clearRect(r.x + r.width * (1 - cut.r), r.y - 1, r.width * cut.r + 1, r.height + 2);
    g.clearRect(r.x - 1, r.y - 1, r.width + 2, r.height * cut.t + 1);
    g.clearRect(r.x - 1, r.y + r.height * (1 - cut.b), r.width + 2, r.height * cut.b + 1);
  }
}

/** Scratch canvases of filtered draws, one per size, so the viewer and the
 * recording, which draw at different sizes, do not resize one canvas back
 * and forth. The few most recent sizes stay. */
const scratch = new Map<string, { canvas: HTMLCanvasElement; g: CanvasRenderingContext2D }>();
function scratchOf(width: number, height: number): { canvas: HTMLCanvasElement; g: CanvasRenderingContext2D } {
  const size = `${width}x${height}`;
  let one = scratch.get(size);
  if (one) {
    scratch.delete(size);
    one.g.setTransform(1, 0, 0, 1, 0, 0);
    one.g.clearRect(0, 0, width, height);
  } else {
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    one = { canvas, g: canvas.getContext("2d", { willReadFrequently: true })! };
    if (scratch.size >= 6) scratch.delete(scratch.keys().next().value!);
  }
  scratch.set(size, one);
  return one;
}

/** Parses #rgb, #rrggbb or #rrggbbaa into 0 to 1 channels. */
function rgbOf(value: string): [number, number, number] {
  const hex = value.replace("#", "");
  const full = hex.length === 3 ? [...hex].map((c) => c + c).join("") : hex.slice(0, 6);
  const number = parseInt(full, 16) || 0;
  return [((number >> 16) & 255) / 255, ((number >> 8) & 255) / 255, (number & 255) / 255];
}

/**
 * Applies the chroma key and the colour correction to RGBA pixels in place.
 * The chroma key follows the one of OBS: the distance of the chroma to the
 * key colour, less the similarity, over the smoothness, gives the alpha.
 */
export function pixelFilters(data: Uint8ClampedArray, chroma: Filter | undefined, color: Filter | undefined): void {
  // Brightness, contrast and gamma in one table; saturation and hue in one matrix.
  let table: Uint8ClampedArray | null = null;
  let matrix: number[] | null = null;
  if (color) {
    const brightness = (color.brightness ?? 0) / 100;
    const contrast = 1 + (color.contrast ?? 0) / 100;
    const gamma = Math.pow(2, -(color.gamma ?? 0) / 50);
    table = new Uint8ClampedArray(256);
    for (let v = 0; v < 256; v++) {
      let c = Math.pow(v / 255, gamma);
      c = (c - 0.5) * contrast + 0.5 + brightness;
      table[v] = Math.round(c * 255);
    }
    const s = 1 + (color.saturation ?? 0) / 100;
    const a = ((color.hue ?? 0) * Math.PI) / 180;
    const [cos, sin] = [Math.cos(a), Math.sin(a)];
    // The hue rotation of CSS filters, then the saturation.
    const hue = [
      0.213 + cos * 0.787 - sin * 0.213, 0.715 - cos * 0.715 - sin * 0.715, 0.072 - cos * 0.072 + sin * 0.928,
      0.213 - cos * 0.213 + sin * 0.143, 0.715 + cos * 0.285 + sin * 0.14, 0.072 - cos * 0.072 - sin * 0.283,
      0.213 - cos * 0.213 - sin * 0.787, 0.715 - cos * 0.715 + sin * 0.715, 0.072 + cos * 0.928 + sin * 0.072,
    ];
    const sat = [0.2126 + 0.7874 * s, 0.7152 - 0.7152 * s, 0.0722 - 0.0722 * s, 0.2126 - 0.2126 * s, 0.7152 + 0.2848 * s, 0.0722 - 0.0722 * s, 0.2126 - 0.2126 * s, 0.7152 - 0.7152 * s, 0.0722 + 0.9278 * s];
    matrix = [0, 0, 0, 0, 0, 0, 0, 0, 0];
    for (let row = 0; row < 3; row++) for (let col = 0; col < 3; col++) for (let k = 0; k < 3; k++) matrix[row * 3 + col]! += sat[row * 3 + k]! * hue[k * 3 + col]!;
    if (s === 1 && a === 0) matrix = null;
  }
  let keyCb = 0;
  let keyCr = 0;
  const similarity = (chroma?.similarity ?? 40) / 100;
  const smoothness = Math.max(0.001, (chroma?.smoothness ?? 8) / 100);
  const spill = Math.max(0.001, (chroma?.spill ?? 10) / 100);
  const reach = Math.max(smoothness, spill);
  if (chroma) {
    const [r, g, b] = rgbOf(chroma.key ?? "#00b140");
    keyCb = -0.1146 * r - 0.3854 * g + 0.5 * b;
    keyCr = 0.5 * r - 0.4542 * g - 0.0458 * b;
  }
  for (let i = 0; i < data.length; i += 4) {
    if (data[i + 3] === 0) continue;
    let r = data[i]!;
    let g = data[i + 1]!;
    let b = data[i + 2]!;
    if (chroma) {
      const cb = (-0.1146 * r - 0.3854 * g + 0.5 * b) / 255;
      const cr = (0.5 * r - 0.4542 * g - 0.0458 * b) / 255;
      const db = cb - keyCb;
      const dr = cr - keyCr;
      const base = Math.sqrt(db * db + dr * dr) - similarity;
      // Far from the key, a pixel stays as it is; most pixels end here.
      if (base < reach) {
        const f = base <= 0 ? 0 : base >= smoothness ? 1 : base / smoothness;
        const s = base <= 0 ? 0 : base >= spill ? 1 : base / spill;
        const spillValue = s * Math.sqrt(s);
        const grey = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        r = grey + (r - grey) * spillValue;
        g = grey + (g - grey) * spillValue;
        b = grey + (b - grey) * spillValue;
        data[i + 3] = data[i + 3]! * f * Math.sqrt(f);
      }
    }
    if (table) {
      r = table[r < 0 ? 0 : r > 255 ? 255 : (r + 0.5) | 0]!;
      g = table[g < 0 ? 0 : g > 255 ? 255 : (g + 0.5) | 0]!;
      b = table[b < 0 ? 0 : b > 255 ? 255 : (b + 0.5) | 0]!;
    }
    if (matrix) {
      const m = matrix;
      // No array per pixel: this loop runs over every pixel of every frame.
      const nr = m[0]! * r + m[1]! * g + m[2]! * b;
      const ng = m[3]! * r + m[4]! * g + m[5]! * b;
      b = m[6]! * r + m[7]! * g + m[8]! * b;
      r = nr;
      g = ng;
    }
    data[i] = r;
    data[i + 1] = g;
    data[i + 2] = b;
  }
}

/** How far a layer's drawing reaches past its box, in pixels of a box `height` high: the drop shadow. */
export function reachOf(layer: Layer, height: number): number {
  const shadow = active(layer, "shadow");
  if (!shadow) return 0;
  const scale = height / 1080;
  return ((shadow.blur ?? 0) * 1.5 + Math.max(Math.abs(shadow.dx ?? 0), Math.abs(shadow.dy ?? 0))) * scale + 2;
}

/** Draws one layer, with its filters, into its place. */
function drawLayer(g: CanvasRenderingContext2D, layer: Layer, box: Rect, options: DrawOptions): void {
  const r = placeOf(layer, box);
  if (r.width < 1 || r.height < 1) return;
  const chroma = active(layer, "chroma");
  const color = active(layer, "color");
  const corners = active(layer, "corners");
  const shadow = active(layer, "shadow");
  const opacity = Math.max(0, Math.min(1, layer.opacity));
  g.save();
  g.globalAlpha = opacity;
  if (!chroma && !color && !corners && !shadow) {
    // The quick path: straight onto the target.
    drawContent(g, layer, r, box, options);
    g.restore();
    return;
  }
  // The source draws into a scratch canvas at the pixel size it lands at,
  // the filters work there, and the result goes onto the target.
  const t = g.getTransform();
  const [sx, sy] = [Math.hypot(t.a, t.b) || 1, Math.hypot(t.c, t.d) || 1];
  const width = Math.max(1, Math.min(4096, Math.ceil(r.width * sx)));
  const height = Math.max(1, Math.min(4096, Math.ceil(r.height * sy)));
  const { canvas, g: b } = scratchOf(width, height);
  b.setTransform(width / r.width, 0, 0, height / r.height, (-r.x * width) / r.width, (-r.y * height) / r.height);
  drawContent(b, layer, r, box, options);
  b.setTransform(1, 0, 0, 1, 0, 0);
  if (chroma || color) {
    const pixels = b.getImageData(0, 0, width, height);
    pixelFilters(pixels.data, chroma, color);
    b.putImageData(pixels, 0, 0);
  }
  if (corners) {
    const radius = (((corners.radius ?? 0) * box.height) / 1080) * sx;
    b.globalCompositeOperation = "destination-in";
    b.fillStyle = "#000";
    rounded(b, { x: 0, y: 0, width, height }, radius);
    b.fill();
    b.globalCompositeOperation = "source-over";
  }
  if (shadow) {
    const scale = (box.height / 1080) * sx;
    g.shadowColor = shadow.color || "#000000a6";
    // The shadow of a canvas ignores its transform, so it scales here.
    g.shadowBlur = (shadow.blur ?? 0) * scale;
    g.shadowOffsetX = (shadow.dx ?? 0) * scale;
    g.shadowOffsetY = (shadow.dy ?? 0) * scale;
  }
  g.imageSmoothingQuality = "high";
  g.drawImage(canvas, r.x, r.y, r.width, r.height);
  g.restore();
}

/** Draws one layer into a box, for the small pictures of the layer list. */
export function drawLayerAt(g: CanvasRenderingContext2D, layer: Layer, box: Rect, options: DrawOptions = drawNow()): void {
  drawLayer(g, layer, box, options);
}

/** Draws the visible layers, back to front, into a box; `only` picks some of them. */
export function drawLayers(g: CanvasRenderingContext2D, box: Rect, options: DrawOptions, only?: (layer: Layer) => boolean): void {
  const list = profile().layers;
  for (let index = list.length - 1; index >= 0; index--) {
    const layer = list[index]!;
    if (layer.visible && (!only || only(layer))) drawLayer(g, layer, box, options);
  }
}

/** The topmost visible layer under a point; locked ones are passed through. */
export function layerAt(box: Rect, x: number, y: number): Layer | null {
  for (const layer of profile().layers) {
    if (!layer.visible || layer.locked) continue;
    const r = placeOf(layer, box);
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return layer;
  }
  return null;
}

/** True when a layer draws something into the recording. */
export function drawsSomething(layer: Layer): boolean {
  if (!layer.visible) return false;
  if (layer.kind === "image") return Boolean(layer.src || layer.media);
  if (layer.kind === "video") return Boolean(layer.media);
  return true;
}

export function hasVisibleLayers(): boolean {
  return profile().layers.some(drawsSomething);
}

// Profiles and scene layers of the screen recorder, as a streaming suite
// keeps them: each profile holds its output settings and a stack of sources
// that the recorder draws over the captured picture. The capture is always
// the bottom layer. Positions and sizes are fractions of the recorded box,
// so a scene fits any display or region.
//
// One draw path serves the viewer, the small pictures of the list, and the
// recording, so a source and its filters look the same in all three.

import { frameOf, mediaStatus, moves, pruneMedia, runsMedia } from "./media";

export type LayerKind = "text" | "image" | "shape" | "gradient" | "camera" | "video" | "browser" | "clock" | "timer" | "countdown";

export type FilterKind = "chroma" | "crop" | "color" | "corners" | "shadow";

/** One filter of a source. Lengths are pixels of a 1080 high recording. */
export interface Filter {
  id: string;
  kind: FilterKind;
  on: boolean;
  // Chroma key: the key colour, and similarity, smoothness and spill in percent.
  key?: string;
  similarity?: number;
  smoothness?: number;
  spill?: number;
  // Crop: each side in percent of the source.
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
  // Colour correction: -100 to 100, the hue in degrees.
  brightness?: number;
  contrast?: number;
  saturation?: number;
  gamma?: number;
  hue?: number;
  // Rounded corners.
  radius?: number;
  // Drop shadow.
  color?: string;
  blur?: number;
  dx?: number;
  dy?: number;
}

export interface GradientStop {
  at: number;
  color: string;
}

export interface Layer {
  id: string;
  kind: LayerKind;
  name: string;
  visible: boolean;
  locked: boolean;
  /** Left, top, width and height as fractions of the recorded box. */
  x: number;
  y: number;
  w: number;
  h: number;
  opacity: number;
  filters?: Filter[];
  // Text, and the clock, timer and countdown.
  text?: string;
  /** Font size as a fraction of the box height. */
  size?: number;
  color?: string;
  bold?: boolean;
  align?: "left" | "center" | "right";
  /** The fill behind a text, or the fill of a shape; empty for none. */
  fill?: string;
  /** How a clock, a timer or a countdown writes its time. */
  format?: string;
  /** The moment a countdown counts to, as local "YYYY-MM-DDTHH:mm". */
  target?: string;
  /** What a countdown shows once it ends. */
  done?: string;
  // Picture and video: `media` is the key of the file in the media store;
  // `src` is the data URL of a picture of an older profile.
  src?: string;
  media?: string;
  mediaName?: string;
  fit?: "contain" | "cover" | "stretch";
  loop?: boolean;
  muted?: boolean;
  // Camera.
  device?: string;
  deviceLabel?: string;
  resolution?: string;
  mirror?: boolean;
  shape?: "rect" | "rounded" | "circle";
  // Web page.
  url?: string;
  pageWidth?: number;
  pageHeight?: number;
  css?: string;
  /** Seconds between reloads; 0 never reloads. */
  refresh?: number;
  /** Hides the page's scroll bars; on unless set to false. */
  hideScrollbars?: boolean;
  // Shape.
  stroke?: string;
  strokeWidth?: number;
  /** Corner radius as a fraction of the box height. */
  radius?: number;
  // Gradient.
  gradient?: "linear" | "radial";
  angle?: number;
  stops?: GradientStop[];
}

export type Quality = "low" | "standard" | "high" | "max";

export interface Profile {
  id: string;
  name: string;
  fps: number;
  quality: Quality;
  layers: Layer[];
}

export const qualities: { id: Quality; label: string; bitrate: number }[] = [
  { id: "low", label: "Low", bitrate: 8_000_000 },
  { id: "standard", label: "Standard", bitrate: 20_000_000 },
  { id: "high", label: "High", bitrate: 40_000_000 },
  { id: "max", label: "Max", bitrate: 80_000_000 },
];

export const bitrateOf = (profile: Profile) => (qualities.find((one) => one.id === profile.quality) ?? qualities[1]!).bitrate;

const key = "record.profiles";
export const id = () => Math.random().toString(36).slice(2, 10);

export const scene = {
  profiles: [] as Profile[],
  current: "",
  /** The layer picked in the list or on the viewer. */
  selected: "",
};

function fresh(name: string): Profile {
  return { id: id(), name, fps: 60, quality: "standard", layers: [] };
}

export function load(): void {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null") as { profiles?: Profile[]; current?: string } | null;
    if (saved?.profiles?.length) {
      scene.profiles = saved.profiles.map((one) => ({ ...fresh(one.name), ...one, layers: Array.isArray(one.layers) ? one.layers : [] }));
      scene.current = saved.current ?? "";
    }
  } catch {
    // A broken store starts over.
  }
  if (!scene.profiles.length) scene.profiles = [fresh("Default")];
  if (!scene.profiles.some((one) => one.id === scene.current)) scene.current = scene.profiles[0]!.id;
  // Files that no layer uses any more leave the media store.
  void pruneMedia(new Set(scene.profiles.flatMap((one) => one.layers.map((layer) => layer.media ?? "").filter(Boolean))));
}

let saveTimer = 0;
/** Keeps the profiles; a burst of changes saves once. */
export function save(): void {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      localStorage.setItem(key, JSON.stringify({ profiles: scene.profiles, current: scene.current }));
    } catch {
      // Too large or blocked: the scene still works for this session.
    }
  }, 250);
}

export function profile(): Profile {
  return scene.profiles.find((one) => one.id === scene.current) ?? scene.profiles[0]!;
}

export function selectedLayer(): Layer | null {
  return profile().layers.find((one) => one.id === scene.selected) ?? null;
}

export function addProfile(copyOf?: Profile): Profile {
  const names = new Set(scene.profiles.map((one) => one.name));
  let name = copyOf ? `${copyOf.name} copy` : "Profile";
  for (let n = 2; names.has(name); n++) name = copyOf ? `${copyOf.name} copy ${n}` : `Profile ${n}`;
  const made: Profile = copyOf ? { ...structuredClone(copyOf), id: id(), name } : fresh(name);
  for (const layer of made.layers) layer.id = id();
  scene.profiles.push(made);
  scene.current = made.id;
  scene.selected = "";
  save();
  return made;
}

export function removeProfile(): void {
  if (scene.profiles.length < 2) return;
  scene.profiles = scene.profiles.filter((one) => one.id !== scene.current);
  scene.current = scene.profiles[0]!.id;
  scene.selected = "";
  save();
}

// ---- Sources. ----

export type PresetGroup = "Capture" | "Media" | "Web" | "Text" | "Graphics";

export interface Preset {
  id: string;
  label: string;
  hint: string;
  group: PresetGroup;
  icon: string;
  make(): Omit<Layer, "id" | "visible" | "locked">;
}

const textLook = { size: 0.055, color: "#ffffff", bold: true, align: "left" as const, fill: "" };

export const presets: Preset[] = [
  { id: "camera", group: "Capture", icon: "camera", label: "Camera", hint: "A webcam", make: () => ({ kind: "camera", name: "Camera", x: 0.72, y: 0.66, w: 0.25, h: 0.3, opacity: 1, device: "", resolution: "720p", mirror: true, shape: "rounded", fit: "cover" }) },
  { id: "image", group: "Media", icon: "image", label: "Image", hint: "PNG, JPEG, SVG", make: () => ({ kind: "image", name: "Image", x: 0.3, y: 0.25, w: 0.4, h: 0.5, opacity: 1, fit: "contain" }) },
  { id: "animation", group: "Media", icon: "gif", label: "Animation", hint: "GIF, APNG, WebP", make: () => ({ kind: "image", name: "Animation", x: 0.35, y: 0.3, w: 0.3, h: 0.4, opacity: 1, fit: "contain" }) },
  { id: "video", group: "Media", icon: "film", label: "Video file", hint: "MP4, WebM", make: () => ({ kind: "video", name: "Video", x: 0.3, y: 0.25, w: 0.4, h: 0.5, opacity: 1, fit: "contain", loop: true, muted: true }) },
  { id: "watermark", group: "Media", icon: "image", label: "Watermark", hint: "A faint logo in a corner", make: () => ({ kind: "image", name: "Watermark", x: 0.84, y: 0.84, w: 0.13, h: 0.12, opacity: 0.6, fit: "contain" }) },
  { id: "browser", group: "Web", icon: "globe", label: "Browser", hint: "A web page", make: () => ({ kind: "browser", name: "Browser", x: 0.55, y: 0.05, w: 0.4, h: 0.4, opacity: 1, url: "https://", pageWidth: 800, pageHeight: 600, css: "", refresh: 0, fit: "contain" }) },
  { id: "text", group: "Text", icon: "text", label: "Text", hint: "A line of text", make: () => ({ kind: "text", name: "Text", x: 0.06, y: 0.06, w: 0.4, h: 0.09, opacity: 1, text: "Your text", ...textLook }) },
  { id: "lower-third", group: "Text", icon: "lower", label: "Lower third", hint: "A name bar", make: () => ({ kind: "text", name: "Lower third", x: 0.04, y: 0.8, w: 0.42, h: 0.1, opacity: 1, text: "Name · Title", ...textLook, size: 0.045, fill: "#0c0c0cd9" }) },
  { id: "clock", group: "Text", icon: "clock", label: "Clock", hint: "Time and date", make: () => ({ kind: "clock", name: "Clock", x: 0.78, y: 0.04, w: 0.18, h: 0.08, opacity: 1, format: "HH:mm:ss", ...textLook, size: 0.045, align: "right" }) },
  { id: "timer", group: "Text", icon: "timer", label: "Recording timer", hint: "Time recorded", make: () => ({ kind: "timer", name: "Timer", x: 0.04, y: 0.04, w: 0.16, h: 0.08, opacity: 1, format: "HH:mm:ss", ...textLook, size: 0.045, fill: "#0c0c0cb3" }) },
  { id: "countdown", group: "Text", icon: "hourglass", label: "Countdown", hint: "Time left to a moment", make: () => ({ kind: "countdown", name: "Countdown", x: 0.35, y: 0.42, w: 0.3, h: 0.14, opacity: 1, format: "mm:ss", target: inMinutes(10), done: "Starting now", ...textLook, size: 0.09, align: "center" }) },
  { id: "shape", group: "Graphics", icon: "shape", label: "Box", hint: "A coloured box", make: () => ({ kind: "shape", name: "Box", x: 0.35, y: 0.35, w: 0.3, h: 0.3, opacity: 0.85, fill: "#41d6e0", stroke: "", strokeWidth: 0, radius: 0.02 }) },
  { id: "fill", group: "Graphics", icon: "fill", label: "Colour fill", hint: "One colour", make: () => ({ kind: "shape", name: "Colour", x: 0, y: 0, w: 1, h: 1, opacity: 0.35, fill: "#101418", stroke: "", strokeWidth: 0, radius: 0 }) },
  { id: "gradient", group: "Graphics", icon: "gradient", label: "Gradient", hint: "Linear or radial", make: () => ({ kind: "gradient", name: "Gradient", x: 0, y: 0.6, w: 1, h: 0.4, opacity: 1, gradient: "linear", angle: 180, stops: [{ at: 0, color: "#00000000" }, { at: 1, color: "#000000cc" }] }) },
  { id: "border", group: "Graphics", icon: "border", label: "Border", hint: "A frame round the picture", make: () => ({ kind: "shape", name: "Border", x: 0, y: 0, w: 1, h: 1, opacity: 1, fill: "", stroke: "#f74b67", strokeWidth: 8, radius: 0 }) },
  { id: "frame", group: "Graphics", icon: "frame", label: "Rounded frame", hint: "A frame with round corners", make: () => ({ kind: "shape", name: "Frame", x: 0.02, y: 0.03, w: 0.96, h: 0.94, opacity: 1, fill: "", stroke: "#ffffff", strokeWidth: 6, radius: 0.04 }) },
];

/** A local moment some minutes from now, as a datetime-local value. */
export function inMinutes(minutes: number): string {
  const at = new Date(Date.now() + minutes * 60_000);
  const two = (value: number) => String(value).padStart(2, "0");
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}T${two(at.getHours())}:${two(at.getMinutes())}`;
}

export function addLayer(preset: Preset): Layer {
  const layer: Layer = { ...preset.make(), id: id(), visible: true, locked: false };
  const names = new Set(profile().layers.map((one) => one.name));
  for (let n = 2; names.has(layer.name); n++) layer.name = `${preset.make().name} ${n}`;
  // The newest layer goes on top.
  profile().layers.unshift(layer);
  scene.selected = layer.id;
  save();
  return layer;
}

export function removeLayer(layerId: string): void {
  const list = profile().layers;
  const at = list.findIndex((one) => one.id === layerId);
  if (at < 0) return;
  list.splice(at, 1);
  scene.selected = list[Math.min(at, list.length - 1)]?.id ?? "";
  save();
}

export function duplicateLayer(layerId: string): void {
  const list = profile().layers;
  const at = list.findIndex((one) => one.id === layerId);
  const layer = list[at];
  if (!layer) return;
  const copy = { ...structuredClone(layer), id: id(), name: `${layer.name} copy`, x: Math.min(1 - layer.w, layer.x + 0.02), y: Math.min(1 - layer.h, layer.y + 0.02) };
  for (const filter of copy.filters ?? []) filter.id = id();
  list.splice(at, 0, copy);
  scene.selected = copy.id;
  save();
}

/** Moves a layer toward the front (-1) or the back (+1) of the stack. */
export function moveLayer(layerId: string, step: number): void {
  const list = profile().layers;
  const at = list.findIndex((one) => one.id === layerId);
  const to = at + step;
  if (at < 0 || to < 0 || to >= list.length) return;
  [list[at], list[to]] = [list[to]!, list[at]!];
  save();
}

/** Moves a layer to sit at `to` in the list, from the front. */
export function placeLayer(layerId: string, to: number): void {
  const list = profile().layers;
  const at = list.findIndex((one) => one.id === layerId);
  if (at < 0) return;
  const [layer] = list.splice(at, 1);
  list.splice(Math.max(0, Math.min(list.length, to > at ? to - 1 : to)), 0, layer!);
  save();
}

// ---- Filters. ----

export const filterKinds: { kind: FilterKind; label: string; hint: string; make(): Omit<Filter, "id" | "kind" | "on"> }[] = [
  { kind: "chroma", label: "Chroma key", hint: "Takes a colour out", make: () => ({ key: "#00b140", similarity: 40, smoothness: 8, spill: 10 }) },
  { kind: "crop", label: "Crop", hint: "Trims each side", make: () => ({ left: 0, top: 0, right: 0, bottom: 0 }) },
  { kind: "color", label: "Colour correction", hint: "Brightness, contrast…", make: () => ({ brightness: 0, contrast: 0, saturation: 0, gamma: 0, hue: 0 }) },
  { kind: "corners", label: "Rounded corners", hint: "Rounds the edges", make: () => ({ radius: 24 }) },
  { kind: "shadow", label: "Drop shadow", hint: "A soft shadow", make: () => ({ color: "#000000a6", blur: 24, dx: 0, dy: 8 }) },
];

export function addFilter(layer: Layer, kind: FilterKind): Filter {
  const made = filterKinds.find((one) => one.kind === kind)!;
  const filter: Filter = { id: id(), kind, on: true, ...made.make() };
  (layer.filters ??= []).push(filter);
  save();
  return filter;
}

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

const pictures = new Map<string, HTMLImageElement>();
let onPicture: () => void = () => {};
export function whenPicturesLoad(callback: () => void): void {
  onPicture = callback;
}

/** The picture of an older layer that keeps a data URL. */
function pictureOf(src: string): HTMLImageElement | null {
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

// ---- The recording. ----

/** One rectangle of live layers, in pixels of the recorded area. */
export interface LiveRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The live layers inside it. */
  layers: Layer[];
}

/** Most live rectangles a recording sends, as the engine takes. */
export const regionLimit = 8;

/**
 * Groups the live layers into rectangles of the recorded area: each layer
 * with its shadow, and rectangles that touch merged, at most `regionLimit`.
 */
export function liveRegions(width: number, height: number): LiveRegion[] {
  const regions: LiveRegion[] = [];
  for (const layer of profile().layers) {
    if (!drawsSomething(layer) || !isLive(layer)) continue;
    const r = placeOf(layer, { x: 0, y: 0, width, height });
    const reach = reachOf(layer, height);
    const x0 = Math.max(0, Math.floor(r.x - reach));
    const y0 = Math.max(0, Math.floor(r.y - reach));
    const x1 = Math.min(width, Math.ceil(r.x + r.width + reach));
    const y1 = Math.min(height, Math.ceil(r.y + r.height + reach));
    if (x1 - x0 < 1 || y1 - y0 < 1) continue;
    regions.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0, layers: [layer] });
  }
  const union = (a: LiveRegion, b: LiveRegion): LiveRegion => {
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y, layers: [...a.layers, ...b.layers] };
  };
  // Only overlapping rectangles must merge: each holds the whole stack within it.
  const touch = (a: LiveRegion, b: LiveRegion) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  // Merge until nothing touches, then the cheapest pairs until few enough.
  for (let merged = true; merged; ) {
    merged = false;
    for (let i = 0; i < regions.length && !merged; i++) {
      for (let j = i + 1; j < regions.length && !merged; j++) {
        if (touch(regions[i]!, regions[j]!)) {
          regions[i] = union(regions[i]!, regions[j]!);
          regions.splice(j, 1);
          merged = true;
        }
      }
    }
    if (!merged && regions.length > regionLimit) {
      let best = [0, 1];
      let cost = Infinity;
      for (let i = 0; i < regions.length; i++) {
        for (let j = i + 1; j < regions.length; j++) {
          const u = union(regions[i]!, regions[j]!);
          const extra = u.width * u.height - regions[i]!.width * regions[i]!.height - regions[j]!.width * regions[j]!.height;
          if (extra < cost) [cost, best] = [extra, [i, j]];
        }
      }
      regions[best[0]!] = union(regions[best[0]!]!, regions[best[1]!]!);
      regions.splice(best[1]!, 1);
      merged = true;
    }
  }
  return regions;
}

/**
 * The still part of the scene at the size of the recording, as a PNG: every
 * layer that does not change, with the live rectangles cut out, since each
 * of those is sent whole, with the still layers in it, while recording.
 * Null when nothing shows.
 */
export async function rasterizeStill(width: number, height: number, regions: LiveRegion[]): Promise<Uint8Array | null> {
  if (width < 2 || height < 2) return null;
  const live = new Set(regions.flatMap((one) => one.layers.map((layer) => layer.id)));
  const still = profile().layers.filter((one) => drawsSomething(one) && !live.has(one.id));
  if (!still.length) return null;
  // Every older picture must be loaded before it is drawn.
  await Promise.all(
    still
      .filter((one) => one.kind === "image" && one.src && !one.media)
      .map((one) => {
        pictureOf(one.src!);
        const image = pictures.get(one.src!)!;
        return image.complete ? Promise.resolve() : new Promise<void>((done) => image.addEventListener("load", () => done(), { once: true }));
      }),
  );
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width);
  canvas.height = Math.round(height);
  const g = canvas.getContext("2d")!;
  drawLayers(g, { x: 0, y: 0, width: canvas.width, height: canvas.height }, drawNow(), (layer) => !live.has(layer.id));
  for (const region of regions) g.clearRect(region.x, region.y, region.width, region.height);
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

/** Reads a picture file into a PNG no larger than 1600 pixels a side. */
export async function readPicture(file: File): Promise<{ blob: Blob; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  if (!blob) throw new Error("The picture could not be encoded");
  return { blob, width: canvas.width, height: canvas.height };
}

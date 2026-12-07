// The catalogue of sources and filters, and the list of layers.

import { id, profile, save, scene } from "./model";
import type { Filter, FilterKind, Layer } from "./model";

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

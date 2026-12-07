// The host of the live screen, and the boxes it records and previews.

import * as vdraw from "../vdraw";
import type { Bridge, Monitor, Region } from "../types";
import { canvasOf, save, screenLayer, screenPlace } from "../scene";
import type { Layer } from "../scene";

export type Child = Node | string | null | false;

/** The source of the next recording. The program keeps it; this changes it in place. */
export interface LiveSource {
  monitor: number;
  fps: number;
  region: Region | null;
  useRegion: boolean;
  picture: ImageBitmap | null;
}

export interface LiveRecording {
  phase: "idle" | "starting" | "countdown" | "rec" | "paused" | "saving";
  seconds: number;
  countdown: number;
  facts: string;
}

export interface LiveHost {
  h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> }, ...children: Child[]): HTMLElementTagNameMap[K];
  bridge: Bridge;
  source: LiveSource;
  monitors(): Monitor[];
  recording(): LiveRecording;
  render(): void;
  /** Opens the region selector of the desktop. */
  pickRegion(): void;
}

export let host: LiveHost;
/** Sets the host, which only this module can assign. */
export function setHost(next: LiveHost): void {
  host = next;
}
/** The program's side of the live screen, for the scene editor. */
export const liveHost = () => host;
export const $ =<T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** The smallest region the recorder takes. */
export const least = 32;

/** What the pointer does on the viewer. */
export const pointer = { hover: null as vdraw.FrameHandle | null, held: false };

export const idle = () => host.recording().phase === "idle";

/** The part of the desktop that the next recording takes. */
export function recordBox(): Region | null {
  const { source } = host;
  if (source.useRegion && source.region) return source.region;
  return host.monitors().find((one) => one.index === source.monitor) ?? null;
}

/** The monitor that holds most of a region. */
export function monitorOf(region: Region): Monitor | null {
  let best: Monitor | null = null;
  let most = 0;
  for (const monitor of host.monitors()) {
    const width = Math.min(region.left + region.width, monitor.left + monitor.width) - Math.max(region.left, monitor.left);
    const height = Math.min(region.top + region.height, monitor.top + monitor.height) - Math.max(region.top, monitor.top);
    const area = Math.max(0, width) * Math.max(0, height);
    if (area > most) [best, most] = [monitor, area];
  }
  return best;
}

/**
 * The part of the desktop that the viewer shows: the chosen monitor, or the
 * monitor around the region, so the region shows in its place.
 */
export function previewBox(): Region | null {
  const { source } = host;
  if (source.useRegion && source.region) return monitorOf(source.region) ?? source.region;
  return host.monitors().find((one) => one.index === source.monitor) ?? null;
}

export const size = (box: { width: number; height: number }) => `${box.width} × ${box.height}`;

// ---- The output canvas. ----

/** What the viewer shows: the output canvas, or the whole display to choose the capture area. */
export const view = { editCapture: false };

/** The display that the next recording takes from: the chosen one, or the one around the region. */
export function displayBox(): Region | null {
  return previewBox();
}

/** Where the screen lands on the canvas, in canvas pixels. */
export function screenOnCanvas(): { x: number; y: number; width: number; height: number } {
  const c = canvasOf();
  const p = screenPlace(recordBox());
  return { x: Math.round(p.x * c.width), y: Math.round(p.y * c.height), width: Math.max(1, Math.round(p.w * c.width)), height: Math.max(1, Math.round(p.h * c.height)) };
}

/** A layer as it lies on the canvas: the screen where it is fitted, the rest as they are. */
export function placed(layer: Layer): Layer {
  return layer.kind === "capture" ? { ...layer, ...screenPlace(recordBox()) } : layer;
}

/** Puts the screen back to fill the canvas, letterboxed. */
export function fitScreen(): void {
  Object.assign(screenLayer(), { auto: true, x: 0, y: 0, w: 1, h: 1 });
  save();
}

/** Fills the whole canvas with the screen, stretched when the shapes differ. */
export function stretchScreen(): void {
  Object.assign(screenLayer(), { auto: false, x: 0, y: 0, w: 1, h: 1 });
  save();
}

// The audio workspace: constants, icons, small helpers and the shapes shared by its modules.

import type { AudioTrackInfo } from "../types";

// ---------------------------------------------------------------- constants

export const HEAD_W = 212;
export const MIN_SPP = 1 / 48;
export const ZOOM_STEP = 1.6;
export const SUB = 4;
export const TICKS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
export const COLLAPSED_H = 44;
export const CLIP = 0.999;

export type Tool = "select" | "envelope" | "draw" | "multi";
export type TrackView = "wave" | "spec" | "multi";

export const svg = (d: string, solid = false) => `<svg class="aw-ic${solid ? " solid" : ""}" viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;
export const ICONS = {
  toStart: svg("M3 3v10h1.6V3zM13.5 3L5.5 8l8 5z", true),
  toEnd: svg("M13 3v10h-1.6V3zM2.5 3l8 5-8 5z", true),
  play: svg("M4 2.5v11l9.5-5.5z", true),
  loop: svg("M3 9.5V7a3 3 0 0 1 3-3h7M11 2l2 2-2 2M13 6.5V9a3 3 0 0 1-3 3H3M5 14l-2-2 2-2"),
  stop: svg("M3.5 3.5h9v9h-9z", true),
  pause: svg("M4 3h3v10H4zM9 3h3v10H9z", true),
  record: '<svg class="aw-ic solid" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5"/></svg>',
  append: '<svg class="aw-ic" viewBox="0 0 16 16" aria-hidden="true"><circle cx="6" cy="8" r="4" fill="currentColor" stroke="none"/><path d="M12.5 5v6M9.5 8h6"/></svg>',
  clip: svg("M4.5 2.5a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM4.5 9.5a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM6.2 5.6L14 12M6.2 10.4L14 4"),
  select: svg("M2 3v10M14 3v10M2 8h12M5 6l-2 2 2 2M11 6l2 2-2 2"),
  envelope: svg("M1.5 12L5 5l4 3 5.5-5M1.5 14.5h13"),
  draw: svg("M10.5 2.5l3 3-8 8H2.5v-3zM9 4l3 3"),
  multi: svg("M2 2l4.5 11 1.5-4.5 4.5-1.5zM10 10l4 4"),
  undo: svg("M5 3.5L2 6.5l3 3M2 6.5h7.5a3.5 3.5 0 0 1 0 7H7"),
  redo: svg("M11 3.5l3 3-3 3M14 6.5H6.5a3.5 3.5 0 0 0 0 7H9"),
  cut: svg("M4.5 10.5a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM11.5 10.5a2 2 0 1 1 0 4 2 2 0 0 1 0-4zM6 11L12 2M10 11L4 2"),
  copy: svg("M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3"),
  paste: svg("M5 3H3v11h10V3h-2M5.5 2h5v2.5h-5zM5.5 8h5M5.5 10.5h5"),
  trim: svg("M2 3v10M14 3v10M5 8h6M5 8l2-2M5 8l2 2M11 8L9 6M11 8l-2 2"),
  silence: svg("M1.5 8h3M11.5 8h3M4.5 8l1-3 1 6 1-3h3"),
  zoomIn: svg("M7 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM10.3 10.3L14 14M5 7h4M7 5v4"),
  zoomOut: svg("M7 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM10.3 10.3L14 14M5 7h4"),
  zoomSel: svg("M2 4v8M14 4v8M5 8h6M5 8l1.5-1.5M5 8l1.5 1.5M11 8L9.5 6.5M11 8l-1.5 1.5"),
  zoomFit: svg("M2 5.5V2.5h3M11 2.5h3v3M14 10.5v3h-3M5 13.5H2v-3M4.5 8h7"),
  zoomToggle: svg("M2.5 6.5h8l-2.5-2.5M13.5 9.5h-8l2.5 2.5"),
  setup: svg("M2 5h3M8 5h6M2 11h7M12 11h2M6.5 3.5v3M10.5 9.5v3"),
  more: svg("M3.5 8h.01M8 8h.01M12.5 8h.01"),
  mic: svg("M8 2a2 2 0 0 1 2 2v4a2 2 0 0 1-4 0V4a2 2 0 0 1 2-2zM4.5 7.5a3.5 3.5 0 0 0 7 0M8 11v3M6 14h4"),
  star: svg("M8 1.8l1.9 3.9 4.3.6-3.1 3 .7 4.3L8 11.6l-3.8 2 .7-4.3-3.1-3 4.3-.6z"),
  folder: svg("M1.5 4.5v8h13v-6.5H7.5L6 4.5zM1.5 4.5V3h4.5l1.5 1.5"),
  plus: svg("M8 3v10M3 8h10"),
  grid: svg("M2 2h5v5H2zM9 2h5v5H9zM2 9h5v5H2zM9 9h5v5H9z"),
  effects: svg("M2 13.5l6-6M9.5 2.5v2M13.5 6.5h-2M12.3 3.7l-1.4 1.4M9 6.5l.5.5"),
};

// ---------------------------------------------------------------- helpers

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", html = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html) node.innerHTML = html;
  return node;
}

export function button(className: string, html: string, title: string, onClick: (event: MouseEvent) => void): HTMLButtonElement {
  const node = el("button", className, html);
  node.type = "button";
  if (title) {
    node.title = title;
    if (!node.textContent?.trim()) node.setAttribute("aria-label", title.split(" · ")[0]!);
  }
  node.addEventListener("click", onClick);
  return node;
}

export const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;
export const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
export const css = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

/** Seconds as hh:mm:ss.mmm. */
export function hms(seconds: number): string {
  const sign = seconds < 0 ? "-" : "";
  seconds = Math.abs(seconds);
  const ms = Math.round(seconds * 1000);
  const h = Math.floor(ms / 3600000);
  const m = Math.floor(ms / 60000) % 60;
  const s = Math.floor(ms / 1000) % 60;
  const two = (v: number) => String(v).padStart(2, "0");
  return `${sign}${two(h)}:${two(m)}:${two(s)}.${String(ms % 1000).padStart(3, "0")}`;
}

/** Reads hh:mm:ss.mmm, mm:ss.mmm or plain seconds. */
export function parseTime(text: string): number | null {
  const parts = text.trim().split(":").map(Number);
  if (!parts.length || parts.some((p) => !Number.isFinite(p))) return null;
  return parts.reduce((sum, p) => sum * 60 + p, 0);
}

export function rulerText(seconds: number, step: number): string {
  const digits = step < 0.01 ? 3 : step < 0.1 ? 2 : step < 1 ? 1 : 0;
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  const h = Math.floor(m / 60);
  const sText = s.toFixed(digits).padStart(digits ? digits + 3 : 2, "0");
  return h ? `${h}:${String(m % 60).padStart(2, "0")}:${sText}` : `${m}:${sText}`;
}

export function store<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}
export function keep(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The choice lasts for this run only.
  }
}

export interface Peaks {
  start: number;
  end: number;
  bins: number;
  version: number;
  channels: number;
  data: Float32Array;
}

export interface Row {
  id: number;
  track: AudioTrackInfo | null;
  root: HTMLElement;
  head: HTMLElement;
  lane: HTMLElement;
  canvas: HTMLCanvasElement;
  /** The "fx" button of the header, with the number of effects. */
  fx?: HTMLButtonElement;
  name: HTMLElement;
  badge: HTMLElement;
  mute?: HTMLButtonElement;
  solo?: HTMLButtonElement;
  gain?: HTMLInputElement;
  gainValue?: HTMLElement;
  pan?: HTMLInputElement;
  panValue?: HTMLElement;
  dirty: boolean;
}

/** One spectrogram, drawn for one view of one track. */
export interface Spectrogram {
  key: string;
  image: HTMLCanvasElement | null;
  busy: boolean;
  /** The highest frequency the samples hold; above it the picture is empty. */
  top: number;
}

export const reason = (error: unknown) => (typeof error === "string" ? error : error instanceof Error ? error.message : String(error));

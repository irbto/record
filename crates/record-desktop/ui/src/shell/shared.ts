// What every part of the shell shares: the bridge, the state of the program,
// and the small helpers that build elements and report to the status bar.
// It imports no other part of the shell, so its state exists before they load.

import { desktopBridge } from "../bridge";
import { demoBridge } from "../demo";
import type { FileEntry, HotkeyId, Mode, Monitor, Recorder, Region, Route, Save, Snapshot } from "../types";
import type { View } from "../files";
import type { Command } from "../keys";
import * as draw from "../draw";

export const bridge = desktopBridge() ?? demoBridge();
export const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

export type Phase = "idle" | "starting" | "countdown" | "rec" | "paused" | "saving";
export const recorders: Recorder[] = ["audio", "video"];

/** The state of the recording of one mode. */
interface Rec {
  phase: Phase;
  facts: string;
  /** The file or the session folder. */
  file: string;
  seconds: number;
  since: number;
  banked: number;
  /** Seconds until the start, while the program counts down. */
  countdown: number;
  /** The user asked to discard this recording. */
  discarding: boolean;
  /** The time of day the recording started, in ms since the epoch. 0 before the start. */
  startedAt: number;
}
export const idleRec = (): Rec => ({ phase: "idle", facts: "", file: "", seconds: 0, since: 0, banked: 0, countdown: 0, discarding: false, startedAt: 0 });

export type Browser = "recent" | "audio" | "video" | "screenshot";

/** What the interface stores through `ui_settings`. */
export interface Ui {
  startAudioAtOnce: boolean;
  startVideoAtOnce: boolean;
  thumbnails: boolean;
  /** A new screenshot opens in the image editor. */
  editAfterCapture: boolean;
  /** Home opens audio, video, and screenshots in windows of their own. */
  screenWindows: boolean;
  views: Record<Browser, View>;
  binds: Partial<Record<Command, string>>;
}
export const defaultUi = (): Ui => ({ startAudioAtOnce: false, startVideoAtOnce: false, thumbnails: false, editAfterCapture: false, screenWindows: true, views: { recent: "list", audio: "list", video: "list", screenshot: "list" }, binds: {} });

/** What a capture of this run told about its file: the size of the picture, the link, the HDR level. */
interface ShotMeta {
  width: number;
  height: number;
  url: string | null;
  hdrNits: number | null;
  copied: boolean;
}

export const app = {
  route: "home" as Route,
  snapshot: null as Snapshot | null,
  monitors: [] as Monitor[],
  files: { audio: [], video: [], screenshot: [] } as Record<Mode, FileEntry[]>,
  rec: { audio: idleRec(), video: idleRec() } as Record<Recorder, Rec>,
  video: { monitor: 0, fps: 60, region: null as Region | null, useRegion: false, picture: null as ImageBitmap | null, polling: false, problem: "" },
  shots: {
    busy: false,
    /** The path of the selected screenshot. `null` selects the newest. */
    picked: null as string | null,
    bitmap: null as ImageBitmap | null,
    shown: "",
    /** The newest capture, until its arrival has been shown. */
    fresh: "",
    meta: new Map<string, ShotMeta>(),
    /** The last capture that left no file: copied or uploaded only. */
    loose: null as (ShotMeta & { at: number }) | null,
    /** What the newest capture of this run gave, for the activity panel. */
    last: null as { path: string | null; text: string; bad: boolean; url: string | null; at: number } | null,
  },
  bands: [] as number[],
  /** The parts and clips of the newest audio session, with the time of each. */
  saves: [] as (Save & { at: number })[],
  /** The selected file of each browser that keeps a selection. */
  picked: { recent: null, audio: null } as Record<"recent" | "audio", string | null>,
  ui: defaultUi(),
  /** The mode that starts as soon as its screen is open. */
  pending: null as Recorder | null,
  activityOpen: false,
  /** Why the last change of a global hotkey was refused. */
  hotkeyProblem: null as { id: HotkeyId; text: string } | null,
};
export const traces = { left: new draw.Trace(), right: new draw.Trace() };
/** The peak meters of the two channels. They fall on their own after a recording. */
export const levels = { left: new draw.Level(), right: new draw.Level() };
/** Both channels in one, for the large waveform of the audio screen. */
export const mixTrace = new draw.Trace();

/**
 * What the timeline of the screen capture screen shows while a video
 * records: a small picture of the source about every second, and the audio
 * levels by the time of the video.
 */
export const tape = {
  thumbs: [] as draw.TapeThumb[],
  /** The time of the video, the lowest and the highest sample of each audio block. */
  audio: { t: [] as number[], low: [] as number[], high: [] as number[] },
  lastThumb: -Infinity,
};

export function clearTape(): void {
  tape.thumbs = [];
  tape.audio = { t: [], low: [], high: [] };
  tape.lastThumb = -Infinity;
}

/** Takes one small picture of the live source for the timeline, at most one a second. */
export function sampleTape(): void {
  const rec = app.rec.video;
  const picture = app.video.picture;
  if (rec.phase !== "rec" || !picture) return;
  const seconds = elapsed("video");
  if (seconds - tape.lastThumb < 1) return;
  tape.lastThumb = seconds;
  const height = 54;
  const width = Math.max(1, Math.round((picture.width / Math.max(1, picture.height)) * height));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")?.drawImage(picture, 0, 0, width, height);
  tape.thumbs.push({ t: seconds, image: canvas });
  // A long recording keeps every other picture, so the memory stays small.
  if (tape.thumbs.length > 1200) tape.thumbs = tape.thumbs.filter((_, index) => index % 2 === 0);
}

/** Keeps one audio block for the timeline of a video that records. */
export function tapeAudio(left: [number, number], right: [number, number]): void {
  if (app.rec.video.phase !== "rec") return;
  const { audio } = tape;
  audio.t.push(elapsed("video"));
  audio.low.push(Math.min(left[0], right[0]));
  audio.high.push(Math.max(left[1], right[1]));
  if (audio.t.length > 240_000) {
    const keep = (list: number[]) => list.filter((_, index) => index % 2 === 0);
    tape.audio = { t: keep(audio.t), low: keep(audio.low), high: keep(audio.high) };
  }
}

/** One thing that happened, for the list of events in the activity panel. */
interface Happening {
  id: number;
  text: string;
  tone: "" | "good" | "bad";
  /** A file to show in its folder. */
  path?: string;
  at: number;
}
export const events = { list: [] as Happening[], next: 1, /** The newest event the user has seen. */ seen: 0 };

/**
 * What this module asks of the activity panel, which sets it. With an import
 * instead, the screens would load before the state they read here exists.
 */
export const hooks = {
  /** Keeps one event for the activity panel. */
  logEvent: (_text: string, _tone: "" | "good" | "bad", _path?: string): void => {},
};

// ---- Small helpers. ----

export type Child = Node | string | null | false;

/** Creates one element with its properties and children. */
export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  const { dataset, ...rest } = props;
  Object.assign(element, rest);
  for (const [name, value] of Object.entries(dataset ?? {})) element.dataset[name] = value;
  for (const child of children) if (child !== null && child !== false) element.append(child);
  return element;
}

export const reason = (error: unknown) => (typeof error === "string" ? error : error instanceof Error ? error.message : String(error));

/**
 * Shows one line in the status bar. With a path, the text up to the first
 * separator is a link that shows that file in its folder.
 */
export function say(text: string, tone: "" | "good" | "bad" = "", path?: string): void {
  const message = $("message");
  message.className = tone;
  // A result or a failure also goes to the events of the activity panel.
  if (text && (tone || path)) hooks.logEvent(text, tone, path);
  if (!path) {
    message.textContent = text;
    return;
  }
  const cut = text.indexOf(" · ");
  const link = h("button", { className: "link", type: "button", textContent: cut < 0 ? text : text.slice(0, cut), title: "Show in folder", dataset: { id: "message-link" } });
  link.addEventListener("click", () => void bridge.reveal(path).catch(fail));
  message.replaceChildren(link, cut < 0 ? "" : text.slice(cut));
}

/** Shows the reason of a failed command in the status bar. */
export function fail(error: unknown): void {
  say(reason(error), "bad");
}

export function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(Math.floor(whole / 3600))}:${two(Math.floor(whole / 60) % 60)}:${two(whole % 60)}`;
}

export const number = (value: number) => String(Number(value.toFixed(2)));
export const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;

interface RowOptions {
  id: string;
  name: string;
  /** Keys in front of the name. */
  keys?: string;
  value?: string;
  selected?: boolean;
  /** A switch: on, off, or on without effect. Leave it out for a plain row. */
  dot?: boolean | "taken";
  /** Shown but not usable. */
  off?: boolean;
  /** Without the column of the selection mark. */
  bare?: boolean;
  title?: string;
  action?: () => void;
}

/** Adds one row: a marker, an optional switch, a name, and a value. */
export function row(parent: HTMLElement, options: RowOptions): void {
  const { id, name, keys, value = "", selected = false, dot, off = false, bare = false, title = "", action } = options;
  const marks = [
    h("span", { className: "mark", textContent: "▌" }),
    dot === undefined ? h("span") : h("span", { className: `dot${dot === true ? " on" : dot === "taken" ? " taken" : ""}`, textContent: dot ? "●" : "○" }),
    h("span", { className: "name" }, keys !== undefined && h("kbd", { textContent: keys }), name),
    h("span", { className: `val${dot === "taken" ? " taken" : ""}`, textContent: value }),
  ];
  const className = `row${selected ? " sel" : ""}${off ? " off" : ""}${bare ? " bare" : ""}`;
  if (!action) {
    parent.append(h("div", { className: `${className} plain`, title }, ...marks));
    return;
  }
  const button = h("button", { className, type: "button", title, disabled: off, dataset: { id } }, ...marks);
  if (dot !== undefined) {
    button.setAttribute("role", "switch");
    button.setAttribute("aria-checked", String(dot !== false));
  }
  button.addEventListener("click", action);
  parent.append(button);
}

export function note(parent: HTMLElement, text: string): void {
  parent.append(h("p", { className: "note", textContent: text }));
}

export function textButton(id: string, className: string, label: string, title: string, enabled: boolean, action: () => void): HTMLButtonElement {
  const element = h("button", { className: `button ${className}`, type: "button", textContent: label, title, disabled: !enabled, dataset: { id } });
  element.addEventListener("click", action);
  return element;
}

export function elapsed(mode: Recorder): number {
  const rec = app.rec[mode];
  if (mode === "audio") return rec.seconds;
  return rec.banked + (rec.phase === "rec" ? (performance.now() - rec.since) / 1000 : 0);
}

export const deckSvg = (body: string, solid = false) =>
  `<svg class="deck-ic${solid ? " solid" : ""}" viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;

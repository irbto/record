// The audio workspace: one page (#/audio) that records straight into tracks
// and edits them, in the manner of Audacity, inside the look of record.
//
// The audio lives in the engine (src/audio_editing.rs, or the demo engine of
// audio-editor.ts in a browser). The page keeps the view: the zoom, the
// selection, the tool, and two levels of waveform columns per track (the
// whole track, and the columns of the view at four sub-columns a pixel for
// RMS). The engine answers any range from its own min/max pyramid.
//
// One mapping takes a frame to a lane pixel: x = (frame - viewStart) / spp.
// The ruler, the overview, every lane, the playhead and the pointer use it.
// Canvases are drawn only when something they show changed.

import { fft, windowOf } from "./audio-dsp";
import { analyzers, effects, generators, groupsOf, type EffectInfo } from "./audio-effects";
import { easeShape, noteDemoAudioFile, setAudioOpener } from "./audio-editor";
import { addEffect, chainChanged, drawKeyShape, drawLanes, easeEntries, laneKey, lanesOf, makeLaneRow, pendingFrom, processedOn, rendered, renderPanel, setupChain, showChain, tick as chainTick, type ChainHost } from "./audio-chain";
import { confirmBox, openEffectDialog, popMenu, type DialogHost } from "./audio-dialogs";
import { mixSummary, onMixChange, onMixerTracks } from "./audio-mixer";
import { setMenuAction, type MenuEntry } from "./menu";
import type { AudioDocInfo, AudioEdit, AudioLabel, AudioSpan, AudioTrackInfo, Bridge, EnvelopePoint, MixerTrack, Save, SoundUpdate } from "./types";

/** What the workspace needs from the program around it. */
export interface WorkspaceHost {
  bridge: Bridge;
  say(text: string, tone?: "" | "good" | "bad"): void;
  /** The phase of the audio recorder of the program. */
  phase(): "idle" | "starting" | "countdown" | "rec" | "paused" | "saving";
  startRecording(): void;
  stopRecording(): void;
  togglePause(): void;
  clip(): void;
  /** A file was written: list it again. */
  saved(path: string): void;
  /** Opens a page of the dock of the audio screen. */
  openDock(pane: string): void;
  /** The menus of the program, to keep them reachable from the audio menus. */
  appMenu(name: "File" | "View" | "Capture" | "Help"): MenuEntry[];
  /** The selected recording of the Files panel. */
  pickedFile(): string | null;
  openSettings(): void;
  /** The folder of audio recordings, where an Untitled project is saved. */
  audioFolder(): string;
  /** What the workspace shows now: its name, its path ("" for a new project), and whether it has unsaved changes. */
  onViewing?(name: string, path: string, dirty: boolean): void;
  /** The folder of video recordings, where the edited audio of a timeline clip goes. */
  videoFolder(): string;
}

// ---------------------------------------------------------------- constants

const HEAD_W = 212;
const MIN_SPP = 1 / 48;
const ZOOM_STEP = 1.6;
const SUB = 4;
const TICKS = [0.001, 0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.2, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600];
const COLLAPSED_H = 44;
const CLIP = 0.999;

type Tool = "select" | "envelope" | "draw" | "multi";
type TrackView = "wave" | "spec" | "multi";

const svg = (d: string, solid = false) => `<svg class="aw-ic${solid ? " solid" : ""}" viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;
const ICONS = {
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

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", html = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html) node.innerHTML = html;
  return node;
}

function button(className: string, html: string, title: string, onClick: (event: MouseEvent) => void): HTMLButtonElement {
  const node = el("button", className, html);
  node.type = "button";
  if (title) {
    node.title = title;
    if (!node.textContent?.trim()) node.setAttribute("aria-label", title.split(" · ")[0]!);
  }
  node.addEventListener("click", onClick);
  return node;
}

const fileName = (path: string) => path.split(/[\\/]/).pop() ?? path;
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const css = (name: string, fallback: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;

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
function parseTime(text: string): number | null {
  const parts = text.trim().split(":").map(Number);
  if (!parts.length || parts.some((p) => !Number.isFinite(p))) return null;
  return parts.reduce((sum, p) => sum * 60 + p, 0);
}

function rulerText(seconds: number, step: number): string {
  const digits = step < 0.01 ? 3 : step < 0.1 ? 2 : step < 1 ? 1 : 0;
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  const h = Math.floor(m / 60);
  const sText = s.toFixed(digits).padStart(digits ? digits + 3 : 2, "0");
  return h ? `${h}:${String(m % 60).padStart(2, "0")}:${sText}` : `${m}:${sText}`;
}

function store<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}
function keep(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The choice lasts for this run only.
  }
}

interface Peaks {
  start: number;
  end: number;
  bins: number;
  version: number;
  channels: number;
  data: Float32Array;
}

interface Row {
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
interface Spectrogram {
  key: string;
  image: HTMLCanvasElement | null;
  busy: boolean;
  /** The highest frequency the samples hold; above it the picture is empty. */
  top: number;
}

// ---------------------------------------------------------------- state

let host: WorkspaceHost;
let bridge: Bridge;
let root: HTMLElement;
let ready = false;
let loading = false;

let doc: AudioDocInfo | null = null;
let version = 0;
let busy = 0;

let viewStart = 0;
let spp = 1000;
let laneWidth = 1;
let selStart = 0;
let selEnd = 0;
const selTracks = new Set<number>();
let spectral: { low: number; high: number } | null = null;
let focusTrack: number | null = null;
let tool: Tool = "select";
let snap = store("record.aw.snap", false);
const options = store("record.aw.options", { clipping: true, rms: true, autoScroll: true, follow: true, overview: true, extra: false, hidden: [] as string[] });
const heights = new Map<number, number>();
const collapsed = new Set<number>();
const views = new Map<number, TrackView>();
const peaks = new Map<number, Peaks>();
const base = new Map<number, Peaks>();
const inflight = new Set<string>();
const spectra = new Map<number, Spectrogram>();
let overview: { version: number; width: number; data: Float32Array } | null = null;
let overviewBusy = false;
let rows: Row[] = [];
/** The rows of the open automation lanes, each under its track. */
let laneRows: HTMLElement[] = [];
/** The row of + Add track, under the last track. */
let addRow: HTMLElement | null = null;

function addTrackMenu(): MenuEntry[] {
  return [
    { label: "Mono track", key: "Ctrl+Shift+N", title: "One channel: a voice, a microphone", run: () => void addTrack("mono") },
    { label: "Stereo track", title: "Left and right: music, what plays", run: () => void addTrack("stereo") },
    { label: "Label track", title: "Text marks along the time", run: () => void addTrack("label") },
  ];
}
let rowsKey = "";
let drawRequested = false;
let rulerDirty = true;

let playing: { from: number; to: number; at: number; loop: boolean } | null = null;
let playFrame = 0;
let playTimer = 0;
let loopOn = false;
let scrub = false;

/** The client side of the undo history: names of the steps, and where the document is. */
/** The undo history: the name of each step, the track it belongs to (null: several, or the project), and where the document is. */
const history = { steps: ["Opened"], owners: [null] as (number | null)[], at: 0 };
/** The last known name of each track, so a folder keeps its name after the track goes. */
const trackNames = new Map<number, string>();
/** Folders of the history that are folded. */
const foldedSteps = new Set<number>();

function pushStep(name: string, owner: number | null): void {
  history.steps = history.steps.slice(0, history.at + 1);
  history.owners = history.owners.slice(0, history.at + 1);
  history.steps.push(name);
  history.owners.push(owner);
  history.at = history.steps.length - 1;
}

/** The one track an edit acts on, or null for several tracks or the whole project. */
function stepOwner(edit: AudioEdit, next: AudioDocInfo): number | null {
  if ("track" in edit && typeof edit.track === "number") return edit.track;
  if ("tracks" in edit && edit.tracks.length === 1) return edit.tracks[0]!;
  const made = ["addTrack", "importFile", "generate", "mixDown", "duplicate", "paste"].includes(edit.kind) ? next.made : [];
  return made.length === 1 ? made[0]! : null;
}

/** The answer of a clip edit to the video timeline. */
export type ClipEditResult = { action: "replace" | "new" | "cancel"; path?: string; seconds?: number };
/** The audio of a video timeline clip being edited here, until the user replaces, adds or cancels. */
let clipSession: null | { name: string; back: string; prior: string; resolve(result: ClipEditResult): void; touched: boolean; busy: boolean; bar: HTMLElement } = null;
let lastError = "";
let lastEffect: { info: EffectInfo; kind: "effect" | "generate" } | null = null;

/** A recording into the project. */
const rec = {
  phase: "idle" as "idle" | "live" | "importing",
  mode: "new" as "new" | "append",
  track: null as number | null,
  at: 0,
  lo: [[], []] as number[][],
  hi: [[], []] as number[][],
  /** The frame of the start of each block. */
  pos: [] as number[],
  frames: 0,
  banked: 0,
  last: 0,
  saves: [] as Save[],
  intent: null as null | { mode: "new" | "append"; track: number | null; at: number },
};

const colors = {
  ground: "#0c0c0c",
  line: "#374152",
  text: "#e2e8f0",
  muted: "#7e8b9e",
  dim: "#2a313d",
  row: "#1e293b",
  bar: "#12151b",
  cyan: "#41d6e0",
  green: "#48d693",
  purple: "#ac7aff",
  amber: "#f4b749",
  red: "#f74b67",
  mono: "monospace",
};

// dom
let toolbar: HTMLElement;
/** The file actions of the toolbar. */
let fileSlot: HTMLElement | null = null;
/** The panel of the tracks; the name of what is open shows in the window title instead. */
let projectPanel: HTMLElement;
let lastViewing = "";
/** A small dot by the file actions while there are changes to save. */
let dirtyDot: HTMLElement | null = null;
let rulerCanvas: HTMLCanvasElement;
let rulerCorner: HTMLElement;
let tracksNode: HTMLElement;
let emptyNode: HTMLElement;
let overviewCanvas: HTMLCanvasElement;
let overviewRow: HTMLElement;
/** The box of the visible window over the overview, and the zoom controls beside it. */
let overviewWindow: HTMLElement;
let zoomGroup: HTMLElement;
/** The narrowest the window box gets, in pixels. */
const OVERVIEW_MIN = 30;
let playhead: HTMLElement;
let recHead: HTMLElement;
let toastNode: HTMLElement;
let selBar: HTMLElement;
const buttons: Record<string, HTMLButtonElement> = {};
const fields: Record<"start" | "end" | "length", HTMLInputElement> = {} as never;
let positionNode: HTMLElement;
let rateNode: HTMLElement;
/** The warning that the engine could not keep up with the live effects. */
let cpuNode: HTMLElement;
let cpuTimer = 0;
let panelFocus: number | null = null;
let setupButton: HTMLButtonElement;
let effectsList: HTMLElement | null = null;
let historyList: HTMLElement | null = null;
let effectQuery = "";
let favourites = new Set<string>(store<string[]>("record.aw.favourites", ["amplify", "normalize", "compressor", "eqCurve", "noiseReduction"]));

// ---------------------------------------------------------------- geometry

const rate = () => doc?.sampleRate ?? 48000;
const recEnd = () => (rec.phase === "live" ? rec.at + rec.frames : 0);
const totalFrames = () => Math.max(1, doc?.frames ?? 0, recEnd(), rate() * 10);
const maxSpp = () => Math.max(MIN_SPP, (totalFrames() / Math.max(1, laneWidth)) * 1.04);
const frameToX = (frame: number) => (frame - viewStart) / spp;
const laneLeft = () => rulerCanvas.getBoundingClientRect().left;
const frameAtClient = (clientX: number) => clamp(Math.round(viewStart + (clientX - laneLeft()) * spp), 0, totalFrames());
const audioTracks = () => doc?.tracks.filter((t) => t.type !== "label") ?? [];
const isLabel = (track: AudioTrackInfo | null | undefined) => track?.type === "label";
const trackById = (id: number | null) => (id === null ? undefined : doc?.tracks.find((t) => t.id === id));

function clampView(): void {
  spp = clamp(spp, MIN_SPP, maxSpp());
  viewStart = clamp(viewStart, 0, Math.max(0, totalFrames() - spp * laneWidth));
}

function measure(): void {
  const gutter = tracksNode.offsetWidth - tracksNode.clientWidth;
  root.style.setProperty("--aw-gutter", `${gutter}px`);
  laneWidth = Math.max(1, Math.round(rulerCanvas.getBoundingClientRect().width));
}

function fitCanvas(canvas: HTMLCanvasElement): [CanvasRenderingContext2D, number, number] {
  const rect = canvas.getBoundingClientRect();
  const ratio = window.devicePixelRatio || 1;
  const w = Math.max(1, Math.round(rect.width * ratio));
  const h = Math.max(1, Math.round(rect.height * ratio));
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const c = canvas.getContext("2d")!;
  c.setTransform(ratio, 0, 0, ratio, 0, 0);
  return [c, rect.width, rect.height];
}

/** The minor step of the ruler, in seconds, for this zoom. */
function rulerStep(): number {
  return TICKS.find((s) => s / (spp / rate()) >= 90) ?? 3600;
}

function snapFrame(frame: number): number {
  if (!snap) return frame;
  const minor = (rulerStep() / 5) * rate();
  return Math.round(frame / minor) * minor;
}

// ---------------------------------------------------------------- selection

const hasRange = () => selEnd > selStart;
/** The audio tracks an edit acts on: the selected ones, or all. */
function targetTracks(): number[] {
  const ids = audioTracks().map((t) => t.id);
  const chosen = ids.filter((id) => selTracks.has(id));
  return chosen.length ? chosen : ids;
}
const span = (): AudioSpan => ({ tracks: targetTracks(), start: Math.round(selStart), end: Math.round(selEnd) });

function setSelection(start: number, end: number, tracks?: Iterable<number>): void {
  selStart = clamp(Math.round(Math.min(start, end)), 0, totalFrames());
  selEnd = clamp(Math.round(Math.max(start, end)), 0, totalFrames());
  if (tracks) {
    selTracks.clear();
    for (const id of tracks) selTracks.add(id);
    const first = [...selTracks][0];
    if (first !== undefined) focusTrack = first;
  }
  if (!hasRange()) spectral = null;
  dirtyAll();
}

function moveCursor(frame: number, extend = false): void {
  if (extend) setSelection(frame < selStart ? selEnd : selStart, frame);
  else setSelection(frame, frame);
  ensureVisible(frame);
}

function ensureVisible(frame: number): void {
  const x = frameToX(frame);
  if (x < 0 || x > laneWidth) {
    viewStart = frame - (spp * laneWidth) / 2;
    clampView();
    dirtyAll();
  }
}

function requireRange(): boolean {
  if (hasRange()) return true;
  toast("Select a range first", "bad");
  return false;
}

function requireTracks(): boolean {
  if (audioTracks().length) return true;
  toast("The project has no audio track yet. Record or generate one.", "bad");
  return false;
}

// ---------------------------------------------------------------- edits

function toast(text: string, tone: "" | "good" | "bad" = ""): void {
  host.say(text, tone);
  toastNode.textContent = text;
  toastNode.className = `aw-toast show ${tone}`;
  window.clearTimeout(Number(toastNode.dataset.timer ?? 0));
  toastNode.dataset.timer = String(window.setTimeout(() => toastNode.classList.remove("show"), 3600));
}

const reason = (error: unknown) => (typeof error === "string" ? error : error instanceof Error ? error.message : String(error));

/** Sends one edit to the engine and takes the new document. Answers it, or null after a failure. */
async function run(edit: AudioEdit, label?: string): Promise<AudioDocInfo | null> {
  if (!doc) return null;
  if (rec.phase !== "idle" && edit.kind !== "setTrack" && edit.kind !== "copy") {
    toast("Stop the recording first", "bad");
    return null;
  }
  // The trim that opened a timeline clip is where its history starts.
  if (edit.kind === "undo" && clipSession && history.at === 0) {
    toast("This is the clip as it came from the timeline");
    return null;
  }
  if (edit.kind === "setTrack" && clipSession) clipSession.touched = true;
  busy++;
  root.classList.add("busy");
  try {
    const next = await bridge.audioDocEdit(edit);
    const changes = edit.kind !== "copy" && edit.kind !== "setTrack";
    if (edit.kind === "undo") history.at = Math.max(0, history.at - 1);
    else if (edit.kind === "redo") history.at = Math.min(history.steps.length - 1, history.at + 1);
    else if (changes) {
      pushStep(label ?? next.undo ?? edit.kind, stepOwner(edit, next));
    }
    applyInfo(next, changes);
    if (edit.kind === "undo") toast(next.redo ? `Undid ${next.redo}` : "Nothing to undo");
    if (edit.kind === "redo") toast(next.undo ? `Redid ${next.undo}` : "Nothing to redo");
    return next;
  } catch (error) {
    lastError = reason(error);
    toast(lastError, "bad");
    return null;
  } finally {
    busy--;
    if (!busy) root.classList.remove("busy");
  }
}

type RangeKind = "cut" | "copy" | "delete" | "silence" | "trim" | "duplicate";

async function rangeEdit(kind: RangeKind): Promise<void> {
  if (!requireTracks() || !requireRange()) return;
  const s = span();
  const next = await run({ kind, ...s });
  if (!next) return;
  if (kind === "cut" || kind === "delete") setSelection(s.start, s.start);
  else if (kind === "copy") toast(`Copied ${hms(next.clipboard / next.sampleRate)}`);
  else if (kind === "trim") setSelection(0, s.end - s.start);
  else if (kind === "duplicate") setSelection(s.start, s.end, next.made);
}

async function paste(): Promise<void> {
  if (!doc?.clipboard) return toast("The clipboard is empty", "bad");
  if (!requireTracks()) return;
  const s = span();
  const next = await run({ kind: "paste", ...s });
  if (next) setSelection(s.start, s.start + next.clipboard);
}

function setTrack(track: number, change: Omit<Extract<AudioEdit, { kind: "setTrack" }>, "kind" | "track">): void {
  // Gain, pan, mute and solo change the mix that a clip saves, though they are not undo steps.
  if (clipSession && (change.gainDb !== undefined || change.pan !== undefined || change.mute !== undefined || change.solo !== undefined)) clipSession.touched = true;
  void bridge
    .audioDocEdit({ kind: "setTrack", track, ...change })
    .then((next) => applyInfo(next, false))
    .catch((error) => toast(reason(error), "bad"));
}

async function addTrack(type: "mono" | "stereo" | "label", name?: string): Promise<number | null> {
  const count = (doc?.tracks.filter((t) => (type === "label" ? isLabel(t) : !isLabel(t))).length ?? 0) + 1;
  const next = await run({ kind: "addTrack", type, name: name ?? (type === "label" ? `Labels ${count}` : `Audio ${count}`) });
  const made = next?.made[0] ?? null;
  if (made !== null) {
    selTracks.clear();
    selTracks.add(made);
    focusTrack = made;
    dirtyAll();
  }
  return made;
}

async function jumpHistory(index: number): Promise<void> {
  if (!doc || busy || index === history.at) return;
  const kind = index < history.at ? "undo" : "redo";
  busy++;
  try {
    let next: AudioDocInfo | null = null;
    for (let i = Math.abs(index - history.at); i > 0; i--) next = await bridge.audioDocEdit({ kind });
    history.at = index;
    if (next) applyInfo(next, true);
    toast(`Back to ${history.steps[index]}`);
  } catch (error) {
    toast(reason(error), "bad");
  } finally {
    busy--;
  }
}

// ---------------------------------------------------------------- document

function applyInfo(next: AudioDocInfo, samplesChanged: boolean): void {
  const first = !doc;
  doc = next;
  if (samplesChanged) {
    version++;
    overview = null;
    spectra.clear();
  }
  const ids = new Set(next.tracks.map((t) => t.id));
  for (const t of next.tracks) trackNames.set(t.id, t.name);
  for (const id of [...selTracks]) if (!ids.has(id)) selTracks.delete(id);
  for (const id of [...peaks.keys()]) if (!ids.has(id)) peaks.delete(id);
  if (focusTrack !== null && !ids.has(focusTrack)) focusTrack = null;
  buildRows();
  measure();
  if (first) zoomFit();
  else clampView();
  renderHistory();
  chainChanged();
  dirtyAll();
}

/**
 * Opens a file as the project, or a new empty one. Answers whether it opened.
 * `clip` opens the audio of a timeline clip: `prepare` trims the document,
 * and that trimmed state is where the history starts. Opening anything else
 * cancels a pending clip session.
 */
async function openProject(path: string, ask = true, clip?: { title: string; prepare(info: AudioDocInfo): Promise<AudioDocInfo> }): Promise<boolean> {
  if (rec.phase !== "idle") {
    toast("Stop the recording first", "bad");
    return false;
  }
  if (ask && doc?.dirty && !(clipSession && !clipChanged())) {
    const answer = await confirmBox(`Discard the changes to ${doc.name}?`, [
      { id: "keep", label: "Keep editing" },
      { id: "discard", label: "Discard", tone: "danger" },
      ...(clipSession ? [] : [{ id: "save", label: "Save", tone: "primary" }]),
    ]);
    if (answer === "keep" || answer === null) return false;
    if (answer === "save" && !(await save(sourceFormat() ?? "mp3", false))) return false;
  }
  stopPlay(true);
  loading = true;
  emptyNode.hidden = false;
  emptyNode.innerHTML = path ? "<strong>Decoding the audio…</strong>" : "";
  emptyNode.hidden = !path;
  try {
    let info = await bridge.audioDocOpen(path);
    if (clip) info = await clip.prepare(info);
    // Another file replaces the clip that came from the timeline.
    if (!clip && clipSession) endClip({ action: "cancel" }, false);
    doc = null;
    peaks.clear();
    base.clear();
    spectra.clear();
    heights.clear();
    collapsed.clear();
    selTracks.clear();
    focusTrack = info.tracks[0]?.id ?? null;
    selStart = selEnd = 0;
    history.steps = [clip ? clip.title : path ? `Opened ${fileName(path)}` : "New project"];
    history.owners = [null];
    history.at = 0;
    rowsKey = "";
    applyInfo(info, true);
    if (!clip) keep("record.aw.project", path);
    return true;
  } catch (error) {
    toast(`Could not open ${path ? fileName(path) : "a new project"}: ${reason(error)}`, "bad");
    if (path && !clip) {
      keep("record.aw.project", "");
      if (!doc) await openProject("", false);
    }
    return false;
  } finally {
    loading = false;
    refreshEmpty();
  }
}

async function importFile(path: string): Promise<void> {
  if (!doc) await openProject("", false);
  const next = await run({ kind: "importFile", path, track: null, at: 0 }, `Import ${fileName(path)}`);
  if (next?.made.length) {
    setSelection(0, next.tracks.find((t) => t.id === next.made[0])?.frames ?? 0, next.made);
    toast(`Imported ${fileName(path)}`, "good");
  }
}

function sourceFormat(): "mp3" | "wav" | null {
  const extension = doc?.path.split(".").pop()?.toLowerCase();
  return extension === "mp3" || extension === "wav" ? extension : null;
}

async function save(format: "mp3" | "wav", copy: boolean): Promise<boolean> {
  if (!doc || busy) return false;
  if (!audioTracks().length) {
    toast("The project is empty: record or import first", "bad");
    return false;
  }
  // An Untitled project has no file yet: it takes a name and goes to the audio folder.
  if (!doc.path) return saveUntitled(format);
  if (!copy && sourceFormat() !== format) copy = true;
  busy++;
  root.classList.add("busy");
  toast(`Saving ${format.toUpperCase()}…`);
  try {
    const written = await bridge.audioDocSave(format, copy);
    if (doc) doc.dirty = false;
    toast(`Saved ${fileName(written)}`, "good");
    host.saved(written);
    return true;
  } catch (error) {
    toast(`Could not save: ${reason(error)}`, "bad");
    return false;
  } finally {
    busy--;
    if (!busy) root.classList.remove("busy");
    refreshControls();
  }
}

// ---------------------------------------------------------------- controls

/**
 * An empty project shows its empty lanes, as Audacity does: no landing page.
 * Record makes its own track. Only a file that is still decoding says so.
 */
function refreshEmpty(): void {
  emptyNode.hidden = !loading;
}

function refreshControls(): void {
  const d = doc;
  const name = d ? (d.path ? fileName(d.path) : "Untitled") : "Project";
  // What is open goes to the program (window title, Activity); a dot by Save says it changed.
  const viewingKey = `${name}|${d?.path ?? ""}|${Boolean(d?.dirty)}`;
  if (viewingKey !== lastViewing) {
    lastViewing = viewingKey;
    host.onViewing?.(name, d?.path ?? "", Boolean(d?.dirty));
  }
  if (dirtyDot) {
    dirtyDot.hidden = !d?.dirty;
    dirtyDot.title = d?.path ? `${fileName(d.path)} has changes that are not saved` : "This project is not saved yet";
  }
  const phase = host.phase();
  const recording = phase !== "idle";
  const has = audioTracks().length > 0;
  const set = (id: string, disabled: boolean, on?: boolean) => {
    const node = buttons[id];
    if (!node) return;
    node.disabled = disabled;
    if (on !== undefined) {
      node.classList.toggle("on", on);
      node.setAttribute("aria-pressed", String(on));
    }
  };
  set("play", recording || !has, Boolean(playing));
  buttons.play!.innerHTML = playing ? ICONS.stop : ICONS.play;
  set("loop", false, loopOn);
  set("stop", !playing && !recording);
  set("pause", !(phase === "rec" || phase === "paused"), phase === "paused");
  set("record", recording, phase === "rec" && rec.mode === "new");
  set("append", recording || !has, phase === "rec" && rec.mode === "append");
  buttons.clip!.hidden = !(phase === "rec" || phase === "paused");
  set("toStart", false);
  set("toEnd", false);
  for (const id of ["select", "envelope", "draw", "multi"]) set(id, false, tool === id);
  set("undo", !d?.undo || (clipSession !== null && history.at === 0));
  set("redo", !d?.redo);
  buttons.undo!.title = d?.undo ? `Undo ${d.undo} · Ctrl+Z` : "Undo · Ctrl+Z";
  buttons.redo!.title = d?.redo ? `Redo ${d.redo} · Ctrl+Y` : "Redo · Ctrl+Y";
  for (const id of ["cut", "copy", "trim", "silence"]) set(id, !has || !hasRange());
  set("paste", !d?.clipboard);
  set("zoomSel", !hasRange());
  renderFileSlot();
  // Effects light up only when there is audio selected to act on.
  const canFx = has && hasRange();
  // Not truly disabled, so the tooltip still says why.
  buttons.effects?.classList.toggle("off", !canFx);
  buttons.effects?.setAttribute("aria-disabled", String(!canFx));
  if (buttons.effects) buttons.effects.title = canFx ? "Effects for the selection: effects, generators and analysers" : "Select audio first: drag across a track";
  root.classList.toggle("recording", recording);
  for (const group of ["transport", "tools", "edit", "zoom", "meter"]) root.querySelector(`.aw-group[data-group="${group}"]`)?.toggleAttribute("hidden", options.hidden.includes(group));
  selBar.hidden = options.hidden.includes("selection");
  overviewRow.hidden = !options.overview;
  // The selection toolbar.
  const r = rate();
  rateNode.textContent = `${r} Hz`;
  const write = (input: HTMLInputElement, value: number) => {
    if (document.activeElement !== input) input.value = hms(value / r);
  };
  write(fields.start, selStart);
  write(fields.end, selEnd);
  write(fields.length, selEnd - selStart);
  buttons.snap?.classList.toggle("on", snap);
  buttons.snap?.setAttribute("aria-pressed", String(snap));
  for (const row of rows) {
    row.root.classList.toggle("selected", row.track !== null && selTracks.has(row.id));
    row.root.classList.toggle("focus", row.id === focusTrack);
  }
}

function refreshPosition(): void {
  const frame = playing ? playFrame : rec.phase === "live" ? rec.at + rec.frames : selStart;
  const text = hms(frame / rate());
  if (positionNode.textContent !== text) positionNode.textContent = text;
  if (rulerCorner.textContent !== text) rulerCorner.textContent = text;
}

// ---------------------------------------------------------------- rows

/** A track height in whole pixels, in steps of 8, within the limits. */
function snapHeight(h: number): number {
  return clamp(Math.round(h / 8) * 8, COLLAPSED_H, 600);
}

function trackHeight(track: AudioTrackInfo | null): number {
  if (!track) return 120;
  if (collapsed.has(track.id)) return COLLAPSED_H;
  return heights.get(track.id) ?? (isLabel(track) ? 64 : track.channels === 2 ? 136 : 118);
}

function buildRows(): void {
  const list: (AudioTrackInfo | null)[] = [...(doc?.tracks ?? [])];
  const virtual = rec.phase !== "idle" && rec.mode === "new";
  if (virtual) list.push(null);
  // Open automation lanes are rows of their own, under their track.
  const key = list.map((t) => (t ? `${t.id}:${t.channels}:${t.type ?? "audio"}:${collapsed.has(t.id)}:${isLabel(t) ? "" : laneKey(t.id)}` : "rec")).join("|");
  if (key === rowsKey) {
    for (const row of rows) {
      row.track = row.id < 0 ? null : (doc?.tracks.find((t) => t.id === row.id) ?? null);
      syncRow(row);
    }
    return;
  }
  rowsKey = key;
  const scroll = tracksNode.scrollTop;
  for (const row of rows) row.root.remove();
  for (const node of laneRows) node.remove();
  laneRows = [];
  rows = list.map((track, index) => makeRow(track, index));
  for (const [index, row] of rows.entries()) {
    // Every other track a little lighter, to tell them apart.
    row.root.classList.toggle("alt", index % 2 === 1);
    tracksNode.insertBefore(row.root, emptyNode);
    if (!row.track || isLabel(row.track)) continue;
    for (const lane of lanesOf(row.id)) {
      const node = makeLaneRow(row.id, lane);
      laneRows.push(node);
      tracksNode.insertBefore(node, emptyNode);
    }
  }
  tracksNode.scrollTop = scroll;
  if (addRow) {
    // Always the last row, right under the last track.
    tracksNode.insertBefore(addRow, emptyNode);
    addRow.hidden = !doc?.tracks.length;
  }
  refreshEmpty();
}

function syncRow(row: Row): void {
  const track = row.track;
  row.root.style.height = `${trackHeight(track)}px`;
  row.root.classList.toggle("collapsed", track !== null && collapsed.has(track.id));
  if (!track) {
    row.name.textContent = rec.phase === "importing" ? "Importing…" : `Recording ${recordingNumber()}`;
    row.badge.textContent = "REC";
    return;
  }
  row.name.textContent = track.name;
  row.name.title = `${track.name} · double-click to rename`;
  row.badge.textContent = isLabel(track) ? "Labels" : track.channels === 2 ? "Stereo" : "Mono";
  if (row.fx) {
    const count = (track.effects ?? []).length;
    const live = (track.effects ?? []).filter((one) => one.enabled).length;
    row.fx.innerHTML = count ? `fx <b>${count}</b>` : "fx";
    row.fx.classList.toggle("on", live > 0);
    row.fx.title = count ? `${count} effect${count === 1 ? "" : "s"} in the chain${live < count ? `, ${count - live} bypassed` : ""} · show the chain` : "Effect chain of this track · add live effects";
  }
  row.badge.title = isLabel(track) ? "Label track" : `${track.channels === 2 ? "Stereo" : "Mono"} · ${rate()} Hz`;
  if (row.mute && row.solo) {
    row.mute.classList.toggle("on", track.mute);
    row.mute.setAttribute("aria-pressed", String(track.mute));
    row.solo.classList.toggle("on", track.solo);
    row.solo.setAttribute("aria-pressed", String(track.solo));
  }
  if (row.gain && row.gainValue && document.activeElement !== row.gain) row.gain.value = String(track.gainDb);
  if (row.pan && row.panValue && document.activeElement !== row.pan) row.pan.value = String(track.pan);
  if (row.gainValue) row.gainValue.textContent = `${track.gainDb > 0 ? "+" : ""}${track.gainDb.toFixed(1)} dB`;
  if (row.panValue) row.panValue.textContent = Math.abs(track.pan) < 0.01 ? "C" : `${track.pan < 0 ? "L" : "R"}${Math.round(Math.abs(track.pan) * 100)}`;
  const anySolo = doc?.tracks.some((t) => t.solo) ?? false;
  row.root.classList.toggle("silent", !isLabel(track) && (track.mute || (anySolo && !track.solo)));
  row.dirty = true;
}

function recordingNumber(): number {
  return (doc?.tracks.filter((t) => /^Recording \d+$/.test(t.name)).length ?? 0) + 1;
}

function makeRow(track: AudioTrackInfo | null, index: number): Row {
  const id = track?.id ?? -1;
  const rowNode = el("div", `aw-row${track === null ? " live" : ""}${isLabel(track) ? " label" : ""}`);
  rowNode.dataset.track = String(id);
  const head = el("div", "aw-head");
  const lane = el("div", "aw-lane");
  const canvas = el("canvas", "aw-wave");
  lane.append(canvas);

  const top = el("div", "aw-head-top");
  const number = el("span", "aw-num", String(index + 1));
  const name = el("span", "aw-name");
  const badge = el("span", "aw-badge");
  top.append(number, name, badge);
  const row: Row = { id, track, root: rowNode, head, lane, canvas, name, badge, dirty: true };

  if (track) {
    name.addEventListener("dblclick", () => rename(row));
    const menuButton = button("aw-icon small", ICONS.more, "Track menu", (event) => {
      event.stopPropagation();
      popMenu(menuButton, trackMenu(row));
    });
    // The live effect chain of the track: a count, and a click shows it in the Effects panel.
    if (!isLabel(track)) {
      const fx = button("aw-fxbtn", "fx", "Effect chain of this track", (event) => {
        event.stopPropagation();
        focusTrack = track.id;
        showChain(track.id);
        dirtyAll();
      });
      row.fx = fx;
      top.append(fx);
    }
    top.append(menuButton);
  }
  head.append(top);

  if (track && !isLabel(track)) {
    const controls = el("div", "aw-head-controls");
    // Mute and Solo: wide labelled buttons on their own line.
    const toggles = el("div", "aw-ms");
    const mute = button("aw-toggle mute", '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 6h2.5l3.5-3v10L5 10H2.5zM11 6l4 4M15 6l-4 4"/></svg><span>Mute</span>', "Mute · leave this track out of the mix", () => row.track && setTrack(row.track.id, { mute: !row.track.mute }));
    const solo = button("aw-toggle solo", '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 12.5V4l7-1.5v8.5"/><circle cx="4" cy="12.5" r="1.8"/><circle cx="11" cy="11" r="1.8"/></svg><span>Solo</span>', "Solo · play only the tracks with solo", () => row.track && setTrack(row.track.id, { solo: !row.track.solo }));
    toggles.append(mute, solo);
    // Gain and pan: a name, the slider, and its readout, one line each.
    const slider = (cls: string, label: string, min: number, max: number, step: number, value: number, title: string, reset: () => void) => {
      const name = el("span", "aw-slide-name", label);
      const input = el("input", `aw-slide ${cls}`);
      input.type = "range";
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(value);
      input.title = title;
      input.setAttribute("aria-label", label);
      const shown = el("button", "aw-slide-value");
      shown.type = "button";
      shown.title = `${label} · double-click resets`;
      shown.addEventListener("dblclick", reset);
      input.addEventListener("dblclick", reset);
      controls.append(name, input, shown);
      return { input, shown };
    };
    controls.append(toggles);
    const gain = slider("gain", "Gain", -36, 12, 0.5, track.gainDb, "Gain in the mix · double-click resets", () => row.track && setTrack(row.track.id, { gainDb: 0 }));
    const pan = slider("pan", "Pan", -1, 1, 0.02, track.pan, "Pan · double-click centres", () => row.track && setTrack(row.track.id, { pan: 0 }));
    gain.input.addEventListener("input", () => row.track && setTrack(row.track.id, { gainDb: Number(gain.input.value) }));
    pan.input.addEventListener("input", () => row.track && setTrack(row.track.id, { pan: Number(pan.input.value) }));
    for (const input of [gain.input, pan.input]) input.addEventListener("change", () => input.blur());
    head.append(controls);
    Object.assign(row, { mute, solo, gain: gain.input, gainValue: gain.shown, pan: pan.input, panValue: pan.shown });
  } else if (!track) {
    head.append(el("div", "aw-head-note", "Recording what plays · stops into this track"));
  } else {
    head.append(el("div", "aw-head-note", "Click the lane to add a label · double-click to edit"));
  }

  head.addEventListener("pointerdown", (event) => {
    const target = event.target as HTMLElement;
    if (!row.track || target.closest("button, input, label, .aw-rename")) return;
    if (event.ctrlKey || event.metaKey) {
      if (selTracks.has(row.id)) selTracks.delete(row.id);
      else selTracks.add(row.id);
      focusTrack = row.id;
      dirtyAll();
    } else if (event.shiftKey && focusTrack !== null) {
      const ids = rows.filter((r) => r.track).map((r) => r.id);
      const [a, b] = [ids.indexOf(focusTrack), ids.indexOf(row.id)].sort((x, y) => x - y);
      for (const one of ids.slice(a, (b ?? a ?? 0) + 1)) selTracks.add(one);
      dirtyAll();
    } else {
      selTracks.clear();
      selTracks.add(row.id);
      focusTrack = row.id;
      if (!hasRange()) setSelection(0, row.track.frames, [row.id]);
      else dirtyAll();
    }
  });
  head.addEventListener("contextmenu", (event) => {
    if (!row.track) return;
    event.preventDefault();
    popMenu({ x: event.clientX, y: event.clientY }, trackMenu(row));
  });

  // The bottom edge sizes the track.
  const grip = el("div", "aw-grip");
  grip.title = "Drag to size the track · double-click to collapse or expand";
  grip.addEventListener("pointerdown", (event) => {
    if (!row.track || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    grip.setPointerCapture(event.pointerId);
    const startY = event.clientY;
    const startH = rowNode.offsetHeight;
    collapsed.delete(row.id);
    const move = (e: PointerEvent) => {
      // Whole pixels in steps of 8, so every height draws the same way.
      const h = snapHeight(startH + e.clientY - startY);
      if (h === heights.get(row.id)) return;
      heights.set(row.id, h);
      rowNode.style.height = `${h}px`;
      row.dirty = true;
      requestDraw();
    };
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      // The canvases keep their rows: they draw again at the new size.
      dirtyAll();
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  });
  grip.addEventListener("dblclick", () => row.track && toggleCollapse(row.track.id));

  rowNode.append(head, lane, grip);
  syncRow(row);
  return row;
}

function toggleCollapse(id: number): void {
  if (collapsed.has(id)) collapsed.delete(id);
  else collapsed.add(id);
  buildRows();
  dirtyAll();
}

function rename(row: Row): void {
  if (!row.track) return;
  const input = el("input", "aw-rename");
  input.value = row.track.name;
  input.maxLength = 80;
  input.spellcheck = false;
  row.name.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keepIt: boolean) => {
    if (done) return;
    done = true;
    input.replaceWith(row.name);
    const name = input.value.trim();
    if (keepIt && row.track && name && name !== row.track.name) setTrack(row.track.id, { name });
  };
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") finish(true);
    else if (event.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

function trackMenu(row: Row): MenuEntry[] {
  const track = row.track!;
  const stereo = track.channels === 2;
  const label = isLabel(track);
  const view = views.get(track.id) ?? "wave";
  const index = doc?.tracks.findIndex((t) => t.id === track.id) ?? 0;
  const count = doc?.tracks.length ?? 0;
  const setView = (v: TrackView) => () => {
    views.set(track.id, v);
    row.dirty = true;
    requestDraw();
  };
  return [
    { label: "Rename…", run: () => rename(row) },
    { label: "Select track", key: "", run: () => setSelection(0, track.frames, [track.id]) },
    "separator",
    ...(label
      ? []
      : ([
          { label: "Waveform", checked: view === "wave", run: setView("wave") },
          { label: "Spectrogram", checked: view === "spec", run: setView("spec") },
          { label: "Multi-view", checked: view === "multi", run: setView("multi") },
          "separator",
        ] as MenuEntry[])),
    { label: collapsed.has(track.id) ? "Expand" : "Collapse", run: () => toggleCollapse(track.id) },
    { label: "Move up", enabled: index > 0, run: () => void run({ kind: "moveTrack", track: track.id, to: index - 1 }) },
    { label: "Move down", enabled: index < count - 1, run: () => void run({ kind: "moveTrack", track: track.id, to: index + 1 }) },
    "separator",
    ...(label
      ? []
      : ([
          { label: "Split stereo to Left / Right", enabled: stereo, title: stereo ? "" : "Only a stereo track can be split", run: () => void run({ kind: "splitStereo", track: track.id, mode: "leftRight" }) },
          { label: "Split to Mid / Side", enabled: stereo, title: stereo ? "Mid holds the centre, Side the width. The source stays, muted." : "Only a stereo track can be split", run: () => void run({ kind: "splitStereo", track: track.id, mode: "midSide" }) },
          { label: "Duplicate track", enabled: track.frames > 0, run: () => void run({ kind: "duplicate", tracks: [track.id], start: 0, end: Math.max(1, track.frames) }) },
          "separator",
        ] as MenuEntry[])),
    { label: "Delete track", run: () => void run({ kind: "deleteTrack", track: track.id }) },
  ];
}

// ---------------------------------------------------------------- peaks

/** The columns of a track as it shows: after its effect chain, or raw. */
function peakSource(track: AudioTrackInfo): (id: number, start: number, end: number, bins: number) => Promise<Float32Array> {
  return processedOn(track) ? (id, start, end, bins) => bridge.audioDocProcessedPeaks(id, start, end, bins) : (id, start, end, bins) => bridge.audioDocPeaks(id, start, end, bins);
}

/** The processed sound of a track changed: every view asks for its columns again. */
function invalidateTrack(id: number): void {
  version++;
  overview = null;
  spectra.clear();
  markTrack(id);
  dirtyAll();
}

function dirtyPending(): void {
  for (const t of doc?.tracks ?? []) if (pendingFrom(t.id) !== null) markTrack(t.id);
}

function fetchPeaks(): void {
  if (!doc) return;
  const width = Math.max(1, Math.round(laneWidth));
  let want: { start: number; end: number; bins: number };
  if (spp <= 1) {
    const start = Math.max(0, Math.floor(viewStart));
    const end = Math.ceil(viewStart + spp * width) + 2;
    want = { start, end, bins: Math.max(1, end - start) };
  } else {
    const sub = clamp(Math.floor(spp), 1, SUB);
    want = { start: viewStart, end: viewStart + spp * width, bins: width * sub };
  }
  for (const track of audioTracks()) {
    const key = `v${track.id}`;
    const have = peaks.get(track.id);
    if (!inflight.has(key) && !(have && have.version === version && have.start === want.start && have.end === want.end && have.bins === want.bins)) {
      inflight.add(key);
      const asked = version;
      peakSource(track)(track.id, want.start, want.end, want.bins)
        .then((data) => {
          const channels = data.length / (want.bins * 2);
          if (Number.isInteger(channels) && channels > 0) peaks.set(track.id, { ...want, version: asked, channels, data });
          // Without render events from the engine, fresh processed columns mean the render is done.
          if (asked === version && !engineRenders) rendered(track.id);
        })
        .catch(() => {})
        .finally(() => {
          inflight.delete(key);
          markTrack(track.id);
        });
    }
    // The whole track at a fixed size: what shows at once while a new view loads.
    const whole = base.get(track.id);
    const bkey = `b${track.id}`;
    if (!inflight.has(bkey) && !(whole && whole.version === version) && track.frames > 0) {
      inflight.add(bkey);
      const asked = version;
      const bins = 4096;
      peakSource(track)(track.id, 0, track.frames, bins)
        .then((data) => {
          const channels = data.length / (bins * 2);
          if (Number.isInteger(channels) && channels > 0) base.set(track.id, { start: 0, end: track.frames, bins, version: asked, channels, data });
        })
        .catch(() => {})
        .finally(() => {
          inflight.delete(bkey);
          markTrack(track.id);
        });
    }
  }
  if (!overview || overview.version !== version || overview.width !== width) fetchOverview(width);
}

function fetchOverview(width: number): void {
  if (!doc || overviewBusy) return;
  overviewBusy = true;
  const asked = version;
  const frames = totalFrames();
  void Promise.all(audioTracks().map((t) => peakSource(t)(t.id, 0, frames, width).catch(() => new Float32Array(0))))
    .then((all) => {
      const data = new Float32Array(width * 2);
      for (const one of all) {
        const channels = one.length / (width * 2);
        for (let c = 0; c < channels; c++)
          for (let i = 0; i < width; i++) {
            const o = (c * width + i) * 2;
            data[i * 2] = Math.min(data[i * 2]!, one[o]!);
            data[i * 2 + 1] = Math.max(data[i * 2 + 1]!, one[o + 1]!);
          }
      }
      overview = { version: asked, width, data };
    })
    .finally(() => {
      overviewBusy = false;
      requestDraw();
    });
}

function markTrack(id: number): void {
  const row = rows.find((r) => r.id === id);
  if (row) row.dirty = true;
  requestDraw();
}

// ---------------------------------------------------------------- drawing

function dirtyAll(): void {
  for (const row of rows) row.dirty = true;
  rulerDirty = true;
  requestDraw();
}

function requestDraw(): void {
  if (drawRequested) return;
  drawRequested = true;
  requestAnimationFrame(() => {
    drawRequested = false;
    if (!root.isConnected || root.offsetParent === null) return;
    refreshControls();
    refreshPosition();
    if (rulerDirty) drawRuler();
    rulerDirty = false;
    drawOverview();
    for (const row of rows) {
      if (!row.dirty) continue;
      row.dirty = false;
      if (!row.track) drawLiveLane(row);
      else if (isLabel(row.track)) drawLabelLane(row);
      else drawLane(row);
    }
    if (laneRows.length) drawLanes();
    followFocus();
    // A part still rendering shimmers: draw again until the engine is done.
    if (doc?.tracks.some((t) => pendingFrom(t.id) !== null)) window.setTimeout(() => dirtyPending(), 70);
    placeHeads();
    fetchPeaks();
  });
}

/** The extent and energy of the columns of one channel between two frames, from the best data at hand. */
function columnsOf(track: AudioTrackInfo, ch: number, width: number): { lo: Float32Array; hi: Float32Array; rms: Float32Array; exact: boolean } | null {
  const lo = new Float32Array(width);
  const hi = new Float32Array(width);
  const rms = new Float32Array(width);
  const fresh = peaks.get(track.id);
  const sources = [fresh, base.get(track.id)].filter((p): p is Peaks => Boolean(p && p.version === version && ch < p.channels));
  if (!sources.length) return null;
  const exact = Boolean(fresh && fresh.version === version && fresh.start <= viewStart && fresh.end >= viewStart + spp * width - 2);
  for (let x = 0; x < width; x++) {
    const f0 = viewStart + x * spp;
    const f1 = f0 + spp;
    let source = sources[0]!;
    if (!(source.start <= f0 && source.end >= f1) && sources[1]) source = sources[1];
    const bf = (source.end - source.start) / source.bins;
    let b0 = Math.floor((f0 - source.start) / bf);
    let b1 = Math.max(b0 + 1, Math.ceil((f1 - source.start) / bf));
    b0 = clamp(b0, 0, source.bins);
    b1 = clamp(b1, 0, source.bins);
    let l = Infinity;
    let h = -Infinity;
    let energy = 0;
    const base0 = ch * source.bins * 2;
    for (let b = b0; b < b1; b++) {
      const a = source.data[base0 + b * 2]!;
      const z = source.data[base0 + b * 2 + 1]!;
      if (a < l) l = a;
      if (z > h) h = z;
      const mid = (a + z) / 2;
      const half = (z - a) / 2;
      energy += half * half * 0.5 + mid * mid;
    }
    if (l > h || f0 >= track.frames) {
      lo[x] = 0;
      hi[x] = 0;
      continue;
    }
    lo[x] = l;
    hi[x] = h;
    rms[x] = Math.min(Math.max(-l, h), Math.sqrt(energy / Math.max(1, b1 - b0)));
  }
  return { lo, hi, rms, exact };
}

function drawLane(row: Row): void {
  const [c, w, h] = fitCanvas(row.canvas);
  const track = row.track!;
  const selected = selTracks.size === 0 || selTracks.has(track.id);
  const view = views.get(track.id) ?? "wave";
  // Every other track sits on a slightly lighter ground.
  const alt = row.root.classList.contains("alt");
  c.fillStyle = alt ? "#11151c" : colors.ground;
  c.fillRect(0, 0, w, h);
  const endX = frameToX(track.frames);
  if (endX < w) {
    c.fillStyle = alt ? "#161b24" : colors.bar;
    c.fillRect(Math.max(0, endX), 0, w - Math.max(0, endX), h);
  }
  if (hasRange() && selected) {
    const a = clamp(frameToX(selStart), 0, w);
    const b = clamp(frameToX(selEnd), 0, w);
    c.fillStyle = "rgb(65 214 224 / 0.13)";
    c.fillRect(a, 0, Math.max(1, b - a), h);
  }
  const waveH = view === "multi" ? Math.round(h / 2) : view === "spec" ? 0 : h;
  if (waveH > 0) drawWave(c, row, track, w, 0, waveH);
  if (view !== "wave") drawSpectrogram(c, track, w, waveH, h - waveH, selected);
  if (track.envelope?.length || tool === "envelope" || tool === "multi") drawEnvelope(c, track, w, waveH || h);
  if (drawStroke && drawStroke.track === track.id) drawPencil(c, track, w, waveH || h);
  // Recording that appends to this track.
  if (rec.phase === "live" && rec.mode === "append" && rec.track === track.id) drawSketch(c, w, waveH || h, track.channels);
  // The part the engine still renders after a change of the chain shimmers.
  const renderFrom = pendingFrom(track.id);
  if (renderFrom !== null) drawShimmer(c, frameToX(renderFrom * rate()), w, h);
  // The cursor of an empty selection.
  if (!hasRange() && selected) {
    const x = Math.round(frameToX(selStart)) + 0.5;
    if (x >= 0 && x <= w) {
      c.fillStyle = colors.text;
      c.fillRect(x - 0.5, 0, 1, h);
    }
  }
}

function drawWave(c: CanvasRenderingContext2D, row: Row, track: AudioTrackInfo, w: number, top0: number, h: number): void {
  const channels = Math.max(1, track.channels);
  const half = h / channels;
  const silent = row.root.classList.contains("silent");
  const tones = channels === 2 ? [colors.cyan, colors.green] : [colors.cyan];
  const width = Math.max(1, Math.round(w));
  for (let ch = 0; ch < channels; ch++) {
    const top = top0 + ch * half;
    const mid = top + half / 2;
    const amp = half / 2 - 2;
    c.fillStyle = colors.dim;
    c.fillRect(0, Math.round(mid), w, 1);
    if (ch > 0) {
      c.fillStyle = colors.line;
      c.fillRect(0, Math.round(top), w, 1);
    }
    const tone = silent ? colors.muted : tones[ch]!;
    const fresh = peaks.get(track.id);
    if (spp <= 1 && fresh && fresh.version === version && fresh.bins === fresh.end - fresh.start && ch < fresh.channels) {
      // Close enough to see samples: a line through them, and dots when they are far apart.
      const base0 = ch * fresh.bins * 2;
      c.strokeStyle = tone;
      c.lineWidth = 1.3;
      c.beginPath();
      for (let i = 0; i < fresh.bins; i++) {
        const frame = fresh.start + i;
        if (frame >= track.frames) break;
        const x = frameToX(frame);
        const y = mid - clamp(fresh.data[base0 + i * 2]!, -1, 1) * amp;
        if (i === 0) c.moveTo(x, y);
        else c.lineTo(x, y);
      }
      c.stroke();
      if (spp < 1 / 6) {
        c.fillStyle = tone;
        for (let i = 0; i < fresh.bins; i++) {
          const frame = fresh.start + i;
          if (frame >= track.frames) break;
          const v = fresh.data[base0 + i * 2]!;
          const x = frameToX(frame);
          c.fillRect(x - 1.5, mid - clamp(v, -1, 1) * amp - 1.5, 3, 3);
          if (options.clipping && Math.abs(v) >= CLIP) {
            c.fillStyle = colors.red;
            c.fillRect(x - 2, mid - clamp(v, -1, 1) * amp - 2, 4, 4);
            c.fillStyle = tone;
          }
        }
      }
      continue;
    }
    const cols = columnsOf(track, ch, width);
    if (!cols) continue;
    // Peaks: the tone, faint; RMS inside: the tone, full; clipped columns: red.
    c.fillStyle = tone;
    c.globalAlpha = options.rms ? 0.45 : 0.9;
    for (let x = 0; x < width; x++) {
      const l = cols.lo[x]!;
      const z = cols.hi[x]!;
      if (l === 0 && z === 0) continue;
      const y0 = mid - clamp(z, -1, 1) * amp;
      const y1 = mid - clamp(l, -1, 1) * amp;
      c.fillRect(x, y0, 1, Math.max(1, y1 - y0));
    }
    c.globalAlpha = 1;
    if (options.rms) {
      for (let x = 0; x < width; x++) {
        const r = cols.rms[x]!;
        if (r <= 0) continue;
        const y = r * amp;
        c.fillRect(x, mid - y, 1, Math.max(1, 2 * y));
      }
    }
    if (options.clipping) {
      c.fillStyle = colors.red;
      for (let x = 0; x < width; x++) {
        const l = cols.lo[x]!;
        const z = cols.hi[x]!;
        if (z >= CLIP || l <= -CLIP) c.fillRect(x, mid - clamp(z, -1, 1) * amp, 1, Math.max(1, (clamp(z, -1, 1) - clamp(l, -1, 1)) * amp));
      }
    }
    if (channels === 2) {
      c.fillStyle = colors.muted;
      c.font = `10px ${colors.mono}`;
      c.textBaseline = "top";
      c.fillText(ch === 0 ? "L" : "R", 4, top + 3);
    }
  }
}

// ---- envelope

/** Where an envelope gain sits from the middle of a lane: 1 (unity) near the edge, 4 at it. */
const envReach = (gain: number) => (gain <= 1 ? gain * 0.85 : 0.85 + ((Math.min(gain, 4) - 1) / 3) * 0.15);
const envGain = (reach: number) => (reach <= 0.85 ? Math.max(0, reach / 0.85) : 1 + ((Math.min(reach, 1) - 0.85) / 0.15) * 3);

function envPoints(track: AudioTrackInfo): EnvelopePoint[] {
  if (envDrag && envDrag.track === track.id) return envDrag.points;
  return track.envelope ?? [];
}

function gainAt(points: EnvelopePoint[], frame: number): number {
  if (!points.length) return 1;
  if (frame <= points[0]!.frame) return points[0]!.gain;
  for (let i = 1; i < points.length; i++) {
    const b = points[i]!;
    if (frame <= b.frame) {
      const a = points[i - 1]!;
      // The ease of a point shapes the way to the next one (types.ts `Ease`).
      return a.gain + (b.gain - a.gain) * easeShape(a.ease, (frame - a.frame) / Math.max(1, b.frame - a.frame));
    }
  }
  return points[points.length - 1]!.gain;
}

function drawEnvelope(c: CanvasRenderingContext2D, track: AudioTrackInfo, w: number, h: number): void {
  const points = envPoints(track);
  const mid = h / 2;
  const amp = h / 2 - 2;
  c.strokeStyle = colors.amber;
  c.lineWidth = 1.5;
  for (const side of [-1, 1]) {
    c.beginPath();
    for (let x = 0; x <= w; x += 1) {
      const y = mid + side * envReach(gainAt(points, viewStart + x * spp)) * amp;
      if (x === 0) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.stroke();
  }
  // Each point by the shape of its ease; the hovered and selected ones a little larger.
  for (const [index, p] of points.entries()) {
    const x = frameToX(p.frame);
    if (x < -6 || x > w + 6) continue;
    const lit = envHover?.track === track.id && envHover.index === index;
    c.fillStyle = lit ? "#ffd27d" : colors.amber;
    for (const side of [-1, 1]) drawKeyShape(c, x, mid + side * envReach(p.gain) * amp, p.ease, lit ? 5.5 : 4.5);
  }
}

/** The envelope point under the pointer, lit. */
let envHover: { track: number; index: number } | null = null;

/** Right-click on an envelope point: its ease, hold until the playhead, delete. */
function envelopeMenu(row: Row, index: number, at: { x: number; y: number }): void {
  const track = row.track!;
  const points = (track.envelope ?? []).map((p) => ({ ...p }));
  const point = points[index];
  if (!point) return;
  const write = (label: string, next: EnvelopePoint[]) => {
    // Heard at once while it plays: the envelope is part of the mix.
    void run({ kind: "setEnvelope", track: track.id, points: next.sort((a, b) => a.frame - b.frame) }, label);
  };
  popMenu(at, [
    ...easeEntries(point.ease ?? "linear", (ease, label) => {
      if (ease === "linear") delete point.ease;
      else point.ease = ease;
      write(`Ease: ${label}`, points);
    }),
    {
      label: "Hold until next point",
      title: "Adds a point at the playhead with this point's gain: the gain holds until there",
      run: () => {
        const head = Math.round(playing ? playFrameNow() : selStart);
        if (head <= point.frame) return toast("Put the playhead after the point first", "bad");
        write("Envelope: hold until next point", [...points, { frame: head, gain: point.gain }]);
      },
    },
    "separator",
    { label: "Delete", key: "Delete", run: () => write("Envelope: delete a point", points.filter((_, i) => i !== index)) },
  ]);
}

// ---- spectrogram

const FMIN = 40;
function freqToY(freq: number, top: number, h: number): number {
  const fmax = rate() / 2;
  return top + h * (1 - Math.log(Math.max(FMIN, freq) / FMIN) / Math.log(fmax / FMIN));
}
function yToFreq(y: number, top: number, h: number): number {
  const fmax = rate() / 2;
  return FMIN * Math.pow(fmax / FMIN, 1 - clamp((y - top) / h, 0, 1));
}

/** Inferno-like colours from black through purple, red and amber to white. */
const heat: [number, number, number][] = (() => {
  const stops: [number, [number, number, number]][] = [
    [0, [8, 8, 12]],
    [0.25, [60, 20, 110]],
    [0.5, [172, 60, 140]],
    [0.68, [247, 75, 103]],
    [0.85, [244, 183, 73]],
    [1, [255, 250, 230]],
  ];
  return Array.from({ length: 256 }, (_, i) => {
    const t = i / 255;
    let k = 0;
    while (k < stops.length - 2 && stops[k + 1]![0] < t) k++;
    const [t0, a] = stops[k]!;
    const [t1, b] = stops[k + 1]!;
    const f = (t - t0) / (t1 - t0);
    return [0, 1, 2].map((j) => Math.round(a[j]! + (b[j]! - a[j]!) * f)) as [number, number, number];
  });
})();

function drawSpectrogram(c: CanvasRenderingContext2D, track: AudioTrackInfo, w: number, top: number, h: number, selected: boolean): void {
  if (h < 8) return;
  const width = Math.max(1, Math.round(w));
  const height = Math.max(1, Math.round(h));
  const key = `${version}:${viewStart}:${spp}:${width}:${height}`;
  let spec = spectra.get(track.id);
  if (!spec || spec.key !== key) {
    if (!spec?.busy) {
      spec = { key, image: spec?.image ?? null, busy: true, top: rate() / 2 };
      spectra.set(track.id, spec);
      void computeSpectrogram(track, width, height, key, spec);
    }
  }
  c.fillStyle = "#08080c";
  c.fillRect(0, top, w, h);
  if (spec?.image) c.drawImage(spec.image, 0, top, w, h);
  // Frequency marks.
  c.font = `10px ${colors.mono}`;
  c.textBaseline = "middle";
  c.fillStyle = "rgb(226 232 240 / 0.55)";
  for (const f of [100, 1000, 10000]) {
    const y = freqToY(f, top, h);
    if (y > top + 6 && y < top + h - 6) c.fillText(f >= 1000 ? `${f / 1000}k` : String(f), 3, y);
  }
  if (spectral && hasRange() && selected) {
    const a = clamp(frameToX(selStart), 0, w);
    const b = clamp(frameToX(selEnd), 0, w);
    const y0 = freqToY(spectral.high, top, h);
    const y1 = freqToY(spectral.low, top, h);
    c.strokeStyle = colors.cyan;
    c.lineWidth = 1;
    c.setLineDash([4, 3]);
    c.strokeRect(a + 0.5, y0 + 0.5, Math.max(1, b - a - 1), Math.max(1, y1 - y0 - 1));
    c.setLineDash([]);
    c.fillStyle = "rgb(65 214 224 / 0.12)";
    c.fillRect(a, y0, b - a, y1 - y0);
  }
}

/**
 * An STFT of the view from the engine's columns. At sample zoom the columns
 * are the samples; further out, the middle of each column stands for a
 * sample at a lower rate, so the picture holds less of the top end.
 */
async function computeSpectrogram(track: AudioTrackInfo, width: number, height: number, key: string, spec: Spectrogram): Promise<void> {
  const frames = Math.max(1, spp * width);
  const bins = Math.max(64, Math.min(Math.ceil(frames), 1 << 20));
  const stride = frames / bins;
  try {
    const data = await bridge.audioDocPeaks(track.id, viewStart, viewStart + frames, bins);
    const channels = Math.max(1, Math.round(data.length / (bins * 2)));
    const signal = new Float32Array(bins);
    for (let ch = 0; ch < channels; ch++) for (let i = 0; i < bins; i++) signal[i]! += (data[(ch * bins + i) * 2]! + data[(ch * bins + i) * 2 + 1]!) / 2 / channels;
    const size = bins / width > 256 ? 1024 : 512;
    const win = windowOf(size);
    const re = new Float32Array(size);
    const im = new Float32Array(size);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext("2d")!;
    const image = g.createImageData(width, height);
    const effRate = rate() / stride;
    // Each row reads the FFT bin of its frequency.
    const rowBin = new Int32Array(height);
    for (let y = 0; y < height; y++) {
      const f = yToFreq(y + 0.5, 0, height);
      rowBin[y] = f >= effRate / 2 ? -1 : Math.round((f / effRate) * size);
    }
    const mags = new Float32Array(size / 2);
    for (let x = 0; x < width; x++) {
      const centre = Math.round(((x + 0.5) / width) * bins);
      for (let i = 0; i < size; i++) {
        re[i] = (signal[centre - size / 2 + i] ?? 0) * win[i]!;
        im[i] = 0;
      }
      fft(re, im);
      for (let k = 0; k < size / 2; k++) mags[k] = Math.sqrt(re[k]! * re[k]! + im[k]! * im[k]!) / (size / 4);
      for (let y = 0; y < height; y++) {
        const k = rowBin[y]!;
        const o = (y * width + x) * 4;
        if (k < 0 || k >= size / 2) {
          image.data[o + 3] = 0;
          continue;
        }
        const db = 20 * Math.log10(mags[k]! + 1e-9);
        const v = clamp(Math.round(((db + 96) / 96) * 255), 0, 255);
        const [r, gg, b] = heat[v]!;
        image.data[o] = r;
        image.data[o + 1] = gg;
        image.data[o + 2] = b;
        image.data[o + 3] = 255;
      }
      // Hand the frame back now and then on a wide view.
      if (x % 160 === 159) await new Promise((resolve) => setTimeout(resolve));
      if (spectra.get(track.id) !== spec) return;
    }
    g.putImageData(image, 0, 0);
    spec.image = canvas;
    spec.top = effRate / 2;
  } catch {
    // An empty picture; the next view asks again.
  } finally {
    spec.busy = false;
    if (spectra.get(track.id) === spec && spec.key === key) markTrack(track.id);
    else markTrack(track.id);
  }
}

// ---- labels

function drawLabelLane(row: Row): void {
  const [c, w, h] = fitCanvas(row.canvas);
  const track = row.track!;
  c.fillStyle = "#0e1016";
  c.fillRect(0, 0, w, h);
  if (hasRange() && (selTracks.size === 0 || selTracks.has(track.id))) {
    const a = clamp(frameToX(selStart), 0, w);
    const b = clamp(frameToX(selEnd), 0, w);
    c.fillStyle = "rgb(65 214 224 / 0.12)";
    c.fillRect(a, 0, Math.max(1, b - a), h);
  }
  c.font = `12px ${colors.mono}`;
  c.textBaseline = "middle";
  const labels = track.labels ?? [];
  labels.forEach((label, index) => {
    const x0 = frameToX(label.start);
    const x1 = frameToX(label.end);
    if (x1 < -200 || x0 > w + 10) return;
    const editing = labelEdit?.track === track.id && labelEdit.index === index;
    if (x1 - x0 > 1) {
      c.fillStyle = "rgb(172 122 255 / 0.18)";
      c.fillRect(x0, 4, x1 - x0, h - 8);
      c.fillStyle = colors.purple;
      c.fillRect(x1 - 0.5, 4, 1, h - 8);
    }
    c.fillStyle = colors.purple;
    c.fillRect(Math.round(x0) - 0.5, 2, 1.5, h - 4);
    if (!editing) {
      const text = label.text || "(label)";
      const tw = c.measureText(text).width;
      c.fillStyle = "#1a1530";
      c.fillRect(x0 + 2, h / 2 - 10, tw + 12, 20);
      c.fillStyle = label.text ? colors.text : colors.muted;
      c.fillText(text, x0 + 8, h / 2);
    }
  });
  if (!hasRange() && (selTracks.size === 0 || selTracks.has(track.id))) {
    const x = Math.round(frameToX(selStart)) + 0.5;
    c.fillStyle = colors.text;
    if (x >= 0 && x <= w) c.fillRect(x - 0.5, 0, 1, h);
  }
}

let labelEdit: { track: number; index: number } | null = null;

function labelAt(track: AudioTrackInfo, clientX: number): number {
  const x = clientX - laneLeft();
  const c = document.createElement("canvas").getContext("2d")!;
  c.font = `12px ${colors.mono}`;
  const labels = track.labels ?? [];
  for (let i = labels.length - 1; i >= 0; i--) {
    const l = labels[i]!;
    const x0 = frameToX(l.start);
    const x1 = Math.max(frameToX(l.end), x0 + c.measureText(l.text || "(label)").width + 14);
    if (x >= x0 - 4 && x <= x1 + 4) return i;
  }
  return -1;
}

async function writeLabels(track: AudioTrackInfo, labels: AudioLabel[]): Promise<void> {
  await run({ kind: "setLabels", track: track.id, labels });
}

function editLabel(row: Row, index: number, fresh: boolean): void {
  const track = row.track!;
  const labels = (track.labels ?? []).map((l) => ({ ...l }));
  const label = labels[index];
  if (!label) return;
  labelEdit = { track: track.id, index };
  row.dirty = true;
  requestDraw();
  const input = el("input", "aw-label-input");
  input.value = label.text;
  input.placeholder = "Label";
  input.spellcheck = false;
  input.style.left = `${clamp(frameToX(label.start), 0, laneWidth - 160)}px`;
  row.lane.append(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keepIt: boolean) => {
    if (done) return;
    done = true;
    input.remove();
    labelEdit = null;
    row.dirty = true;
    requestDraw();
    const text = input.value.trim();
    if (!keepIt) {
      if (fresh) {
        track.labels = labels.filter((_, i) => i !== index);
        row.dirty = true;
        requestDraw();
      }
      return;
    }
    if (!text && !fresh) void writeLabels(track, labels.filter((_, i) => i !== index));
    else if (text !== label.text || fresh) {
      label.text = text;
      void writeLabels(track, labels);
    }
  };
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") finish(true);
    else if (event.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

/** Adds a label to the focused label track (or a new one) at the selection, and opens it to type. */
async function addLabelAt(start: number, end: number): Promise<void> {
  let track = trackById(focusTrack);
  if (!isLabel(track)) track = doc?.tracks.find((t) => isLabel(t));
  if (!track) {
    const id = await addTrack("label");
    track = trackById(id);
  }
  if (!track) return;
  // The label shows at once; it reaches the engine with its text, as one step.
  const label = { start, end, text: "" };
  const labels = [...(track.labels ?? []), label].sort((a, b) => a.start - b.start);
  track.labels = labels;
  const row = rows.find((r) => r.id === track!.id);
  if (row) editLabel(row, labels.indexOf(label), true);
}

/** Puts marks of an analysis on a label track named after it. */
async function addMarks(marks: number[], title: string): Promise<void> {
  if (!marks.length) return;
  let track = doc?.tracks.find((t) => isLabel(t) && t.name === title);
  if (!track) {
    const id = await addTrack("label", title);
    track = trackById(id);
  }
  if (!track) return;
  const labels = [...(track.labels ?? []), ...marks.map((m, i) => ({ start: m, end: m, text: `${title} ${i + 1}` }))];
  await run({ kind: "setLabels", track: track.id, labels });
}

// ---- pencil

let drawStroke: { track: number; channel: number; samples: Map<number, number>; last: number | null } | null = null;

function drawPencil(c: CanvasRenderingContext2D, track: AudioTrackInfo, _w: number, h: number): void {
  if (!drawStroke) return;
  const half = h / Math.max(1, track.channels);
  const mid = drawStroke.channel * half + half / 2;
  const amp = half / 2 - 2;
  c.fillStyle = colors.amber;
  for (const [frame, v] of drawStroke.samples) c.fillRect(frameToX(frame) - 2, mid - v * amp - 2, 4, 4);
}

// ---- recording sketch

function drawSketch(c: CanvasRenderingContext2D, w: number, h: number, channels: number): void {
  const count = rec.pos.length;
  if (!count) return;
  const lanesN = Math.max(1, Math.min(2, channels || 2));
  const half = h / lanesN;
  const tones = [colors.cyan, colors.green];
  for (let ch = 0; ch < lanesN; ch++) {
    const mid = ch * half + half / 2;
    const amp = half / 2 - 2;
    c.fillStyle = tones[ch]!;
    for (let i = 0; i < count; i++) {
      const x0 = frameToX(rec.at + rec.pos[i]!);
      const x1 = frameToX(rec.at + (rec.pos[i + 1] ?? rec.frames));
      if (x1 < 0 || x0 > w) continue;
      const lo = lanesN === 1 ? Math.min(rec.lo[0]![i]!, rec.lo[1]![i]!) : rec.lo[ch]![i]!;
      const hi = lanesN === 1 ? Math.max(rec.hi[0]![i]!, rec.hi[1]![i]!) : rec.hi[ch]![i]!;
      const clipped = hi >= CLIP || lo <= -CLIP;
      c.fillStyle = clipped && options.clipping ? colors.red : tones[ch]!;
      const y0 = mid - clamp(hi, -1, 1) * amp;
      const y1 = mid - clamp(lo, -1, 1) * amp;
      c.fillRect(x0, y0, Math.max(1, x1 - x0), Math.max(1, y1 - y0));
    }
  }
  // The part being recorded, tinted.
  const a = frameToX(rec.at);
  const b = frameToX(rec.at + rec.frames);
  c.fillStyle = "rgb(247 75 103 / 0.07)";
  c.fillRect(a, 0, b - a, h);
}

function drawLiveLane(row: Row): void {
  const [c, w, h] = fitCanvas(row.canvas);
  c.fillStyle = colors.ground;
  c.fillRect(0, 0, w, h);
  drawSketch(c, w, h, 2);
}

// ---- ruler, overview, heads

function drawRuler(): void {
  const [c, w, h] = fitCanvas(rulerCanvas);
  c.fillStyle = colors.bar;
  c.fillRect(0, 0, w, h);
  const r = rate();
  if (hasRange()) {
    const a = clamp(frameToX(selStart), 0, w);
    const b = clamp(frameToX(selEnd), 0, w);
    c.fillStyle = "rgb(65 214 224 / 0.22)";
    c.fillRect(a, 0, Math.max(1, b - a), h);
  }
  const step = rulerStep();
  const minor = step / 5;
  const first = Math.floor(viewStart / r / minor) * minor;
  const last = (viewStart + spp * w) / r;
  c.font = `10.5px ${colors.mono}`;
  c.textBaseline = "top";
  for (let n = Math.round(first / minor), t = n * minor; t <= last + minor; n++, t = n * minor) {
    const x = Math.round(frameToX(t * r)) + 0.5;
    if (x < 0 || x > w) continue;
    const major = n % 5 === 0;
    c.fillStyle = major ? colors.muted : colors.dim;
    c.fillRect(x - 0.5, major ? h - 10 : h - 5, 1, major ? 10 : 5);
    if (major) {
      c.fillStyle = colors.muted;
      c.fillText(rulerText(t, step), x + 3, 4);
    }
  }
  c.fillStyle = colors.line;
  c.fillRect(0, h - 1, w, 1);
  if (!playing && !hasRange()) {
    const x = frameToX(selStart);
    if (x >= -4 && x <= w + 4) {
      c.fillStyle = colors.text;
      c.beginPath();
      c.moveTo(x - 5, h - 8);
      c.lineTo(x + 5, h - 8);
      c.lineTo(x, h - 1);
      c.closePath();
      c.fill();
    }
  }
}

function drawOverview(): void {
  if (!options.overview) return;
  const [c, w, h] = fitCanvas(overviewCanvas);
  c.fillStyle = colors.ground;
  c.fillRect(0, 0, w, h);
  const frames = totalFrames();
  const mid = h / 2;
  if (overview && overview.version === version) {
    const { width, data } = overview;
    const scale = (w / width) * ((doc?.frames ?? 0) > 0 ? 1 : 0);
    c.fillStyle = colors.purple;
    c.globalAlpha = 0.8;
    for (let i = 0; i < width; i++) {
      const y0 = mid - clamp(data[i * 2 + 1]!, -1, 1) * (mid - 2);
      const y1 = mid - clamp(data[i * 2]!, -1, 1) * (mid - 2);
      c.fillRect(i * scale, y0, Math.max(1, scale), Math.max(1, y1 - y0));
    }
    c.globalAlpha = 1;
  }
  // A recording: its part of the project, growing, and its head.
  if (rec.phase === "live" && rec.pos.length) {
    const a = (rec.at / frames) * w;
    const b = ((rec.at + rec.frames) / frames) * w;
    c.fillStyle = "rgb(247 75 103 / 0.22)";
    c.fillRect(a, 0, Math.max(2, b - a), h);
    c.fillStyle = colors.red;
    for (let i = 0; i < rec.pos.length; i += Math.max(1, Math.floor(rec.pos.length / w))) {
      const x = ((rec.at + rec.pos[i]!) / frames) * w;
      const hi = Math.max(rec.hi[0]![i]!, rec.hi[1]![i]!);
      const lo = Math.min(rec.lo[0]![i]!, rec.lo[1]![i]!);
      c.fillRect(x, mid - hi * (mid - 2), 1, Math.max(1, (hi - lo) * (mid - 2)));
    }
    c.fillRect(Math.round(b), 0, 2, h);
  }
  if (hasRange()) {
    c.fillStyle = "rgb(65 214 224 / 0.25)";
    c.fillRect((selStart / frames) * w, 0, Math.max(1, ((selEnd - selStart) / frames) * w), h);
  }
  // The visible window is a box over the canvas, with grips to size it.
  const a = (viewStart / frames) * w;
  const b = ((viewStart + spp * laneWidth) / frames) * w;
  // Inside the strip, and never narrower than its grips.
  const width = Math.max(OVERVIEW_MIN, Math.min(w, b) - Math.max(0, a));
  const left = clamp(a, 0, Math.max(0, w - width));
  overviewWindow.style.left = `${left}px`;
  overviewWindow.style.width = `${width}px`;
  if (playing) {
    c.fillStyle = colors.amber;
    c.fillRect(Math.round((playFrame / frames) * w), 0, 1, h);
  }
}

function placeHeads(): void {
  const put = (node: HTMLElement, frame: number | null) => {
    if (frame === null) {
      node.hidden = true;
      return;
    }
    const x = frameToX(frame);
    node.hidden = x < 0 || x > laneWidth;
    node.style.transform = `translateX(${HEAD_W + x}px)`;
  };
  put(playhead, playing ? playFrame : null);
  put(recHead, rec.phase === "live" ? rec.at + rec.frames : null);
}

// ---------------------------------------------------------------- zoom

function zoomAt(factor: number, frame: number): void {
  const x = frameToX(frame);
  spp = clamp(spp * factor, MIN_SPP, maxSpp());
  viewStart = frame - x * spp;
  clampView();
  dirtyAll();
}

function zoomBy(factor: number): void {
  const centre = playing ? playFrame : hasRange() ? (selStart + selEnd) / 2 : selStart;
  const inView = frameToX(centre) >= 0 && frameToX(centre) <= laneWidth;
  zoomAt(factor, inView ? centre : viewStart + (spp * laneWidth) / 2);
}

function zoomFit(): void {
  measure();
  spp = maxSpp();
  viewStart = 0;
  clampView();
  dirtyAll();
}

function zoomNormal(): void {
  const centre = hasRange() ? selStart : selStart;
  spp = rate() / 100;
  viewStart = centre - (spp * laneWidth) / 3;
  clampView();
  dirtyAll();
}

function zoomToSelection(): void {
  if (!hasRange()) return;
  const length = selEnd - selStart;
  spp = clamp((length * 1.1) / laneWidth, MIN_SPP, maxSpp());
  viewStart = selStart - length * 0.05;
  clampView();
  dirtyAll();
}

let toggled = false;
function zoomToggle(): void {
  toggled = !toggled;
  if (toggled) {
    spp = clamp(rate() / 1000, MIN_SPP, maxSpp());
    viewStart = selStart - (spp * laneWidth) / 2;
    clampView();
    dirtyAll();
  } else zoomFit();
}

function scrollBy(px: number): void {
  viewStart += px * spp;
  clampView();
  dirtyAll();
}

function fitTrackHeights(): void {
  const list = rows.filter((r) => r.track);
  if (!list.length) return;
  const avail = tracksNode.clientHeight - 2;
  const each = clamp(Math.floor(avail / list.length / 8) * 8, COLLAPSED_H, 600);
  for (const r of list) {
    collapsed.delete(r.id);
    heights.set(r.id, each);
  }
  rowsKey = "";
  buildRows();
  dirtyAll();
}

// ---------------------------------------------------------------- pointer

let drag: { kind: "lanes" | "ruler"; anchor: number; anchorRow: number; pointer: number; spec: { top: number; h: number; y0: number } | null } | null = null;
let envDrag: { track: number; points: EnvelopePoint[]; index: number; row: Row } | null = null;
let press: { x: number; y: number; row: Row; moved: boolean } | null = null;

const rowAt = (clientY: number) => {
  let found = rows[0];
  for (const row of rows) if (clientY >= row.root.getBoundingClientRect().top) found = row;
  return found;
};

function laneGeometry(row: Row): { waveTop: number; waveH: number; specTop: number; specH: number } {
  const h = row.canvas.getBoundingClientRect().height;
  const view = row.track ? (views.get(row.track.id) ?? "wave") : "wave";
  const waveH = view === "multi" ? Math.round(h / 2) : view === "spec" ? 0 : h;
  return { waveTop: 0, waveH, specTop: waveH, specH: h - waveH };
}

function envHit(row: Row, clientX: number, clientY: number): { index: number; near: boolean } {
  const track = row.track!;
  const rect = row.canvas.getBoundingClientRect();
  const { waveH } = laneGeometry(row);
  const h = waveH || rect.height;
  const x = clientX - rect.left;
  const y = clientY - rect.top;
  const mid = h / 2;
  const amp = h / 2 - 2;
  const points = track.envelope ?? [];
  for (let i = 0; i < points.length; i++) {
    const p = points[i]!;
    const px = frameToX(p.frame);
    const py = envReach(p.gain) * amp;
    if (Math.abs(px - x) < 7 && (Math.abs(mid - py - y) < 7 || Math.abs(mid + py - y) < 7)) return { index: i, near: true };
  }
  const line = envReach(gainAt(points, viewStart + x * spp)) * amp;
  return { index: -1, near: Math.abs(Math.abs(y - mid) - line) < 6 };
}

function gainFromY(row: Row, clientY: number): number {
  const rect = row.canvas.getBoundingClientRect();
  const { waveH } = laneGeometry(row);
  const h = waveH || rect.height;
  const reach = Math.abs(clientY - rect.top - h / 2) / (h / 2 - 2);
  return clamp(envGain(reach), 0, 4);
}

function beginEnvelope(event: PointerEvent, row: Row, hitIndex: number): void {
  const track = row.track!;
  const points = (track.envelope ?? []).map((p) => ({ ...p }));
  let index = hitIndex;
  if (index < 0) {
    const frame = frameAtClient(event.clientX);
    points.push({ frame, gain: gainFromY(row, event.clientY) });
    points.sort((a, b) => a.frame - b.frame);
    index = points.findIndex((p) => p.frame === frame);
  }
  envDrag = { track: track.id, points, index, row };
  tracksNode.setPointerCapture(event.pointerId);
  row.dirty = true;
  requestDraw();
}

function moveEnvelope(event: PointerEvent): void {
  if (!envDrag) return;
  const rect = envDrag.row.canvas.getBoundingClientRect();
  const point = envDrag.points[envDrag.index];
  const outside = event.clientY < rect.top - 24 || event.clientY > rect.bottom + 24;
  if (outside) {
    // Dragged off the lane: the point goes.
    if (point) {
      envDrag.points.splice(envDrag.index, 1);
      envDrag.index = -1;
    }
  } else if (point) {
    const prev = envDrag.points[envDrag.index - 1]?.frame ?? 0;
    const next = envDrag.points[envDrag.index + 1]?.frame ?? Infinity;
    point.frame = clamp(frameAtClient(event.clientX), prev, next);
    point.gain = gainFromY(envDrag.row, event.clientY);
  }
  envDrag.row.dirty = true;
  requestDraw();
}

function endEnvelope(): void {
  if (!envDrag) return;
  const { track, points } = envDrag;
  envDrag = null;
  void run({ kind: "setEnvelope", track, points });
}

function beginPencil(event: PointerEvent, row: Row): void {
  const track = row.track!;
  if (spp >= 1) {
    toast("Zoom in until you see the samples to draw them (Ctrl+wheel or =)", "bad");
    return;
  }
  const rect = row.canvas.getBoundingClientRect();
  const { waveH } = laneGeometry(row);
  const h = waveH || rect.height;
  const channel = clamp(Math.floor(((event.clientY - rect.top) / h) * track.channels), 0, track.channels - 1);
  drawStroke = { track: track.id, channel, samples: new Map(), last: null };
  tracksNode.setPointerCapture(event.pointerId);
  movePencil(event, row);
}

function movePencil(event: PointerEvent, row: Row): void {
  if (!drawStroke || !row.track) return;
  const rect = row.canvas.getBoundingClientRect();
  const { waveH } = laneGeometry(row);
  const h = waveH || rect.height;
  const half = h / row.track.channels;
  const mid = rect.top + drawStroke.channel * half + half / 2;
  const value = clamp((mid - event.clientY) / (half / 2 - 2), -1, 1);
  const frame = Math.round(viewStart + (event.clientX - rect.left) * spp);
  const last = drawStroke.last;
  if (last !== null && last !== frame) {
    const from = drawStroke.samples.get(last) ?? value;
    const steps = Math.abs(frame - last);
    for (let k = 1; k < steps; k++) drawStroke.samples.set(last + Math.sign(frame - last) * k, from + ((value - from) * k) / steps);
  }
  drawStroke.samples.set(frame, value);
  drawStroke.last = frame;
  row.dirty = true;
  requestDraw();
}

function endPencil(): void {
  if (!drawStroke) return;
  const stroke = drawStroke;
  drawStroke = null;
  const frames = [...stroke.samples.keys()].sort((a, b) => a - b);
  if (!frames.length) return;
  const start = Math.max(0, frames[0]!);
  const samples = frames.filter((f) => f >= 0).map((f) => stroke.samples.get(f)!);
  void run({ kind: "drawSamples", track: stroke.track, channel: stroke.channel, start, samples });
}

function beginSelect(event: PointerEvent, kind: "lanes" | "ruler", target: HTMLElement): void {
  if (!doc || event.button !== 0) return;
  event.preventDefault();
  const frame = snapFrame(frameAtClient(event.clientX));
  const row = kind === "lanes" ? rowAt(event.clientY) : undefined;
  const rowIndex = row ? rows.indexOf(row) : 0;
  let anchor = frame;
  if (event.shiftKey) anchor = Math.abs(frame - selStart) < Math.abs(frame - selEnd) ? selEnd : selStart;
  // In a spectrogram, the drag also picks a frequency band.
  let spec: { top: number; h: number; y0: number } | null = null;
  if (row?.track && !isLabel(row.track) && (views.get(row.track.id) ?? "wave") !== "wave") {
    const g = laneGeometry(row);
    const rect = row.canvas.getBoundingClientRect();
    const y = event.clientY - rect.top;
    if (y >= g.specTop) spec = { top: rect.top + g.specTop, h: g.specH, y0: event.clientY };
  }
  spectral = null;
  drag = { kind, anchor, anchorRow: rowIndex, pointer: event.pointerId, spec };
  target.setPointerCapture(event.pointerId);
  if (row?.track) focusTrack = row.id;
  updateSelect(event);
}

function updateSelect(event: PointerEvent): void {
  if (!drag || !doc) return;
  const left = laneLeft();
  if (event.clientX > left + laneWidth) scrollBy(Math.min(40, event.clientX - left - laneWidth));
  else if (event.clientX < left) scrollBy(-Math.min(40, left - event.clientX));
  const frame = snapFrame(frameAtClient(event.clientX));
  let tracks: number[] | undefined;
  if (drag.kind === "lanes") {
    const now = rows.indexOf(rowAt(event.clientY)!);
    const [a, b] = [Math.min(drag.anchorRow, now), Math.max(drag.anchorRow, now)];
    tracks = rows.slice(a, b + 1).filter((r) => r.track).map((r) => r.id);
  }
  setSelection(drag.anchor, frame, tracks);
  if (drag.spec) {
    const f0 = yToFreq(drag.spec.y0 - drag.spec.top, 0, drag.spec.h);
    const f1 = yToFreq(event.clientY - drag.spec.top, 0, drag.spec.h);
    spectral = Math.abs(event.clientY - drag.spec.y0) > 3 ? { low: Math.round(Math.min(f0, f1)), high: Math.round(Math.max(f0, f1)) } : null;
  }
}

function endSelect(event: PointerEvent): void {
  if (!drag || event.pointerId !== drag.pointer) return;
  updateSelect(event);
  drag = null;
  if (spectral) toast(`Spectral selection ${spectral.low}–${spectral.high} Hz · the Spectral tools act on it`);
}

function setupPointer(): void {
  tracksNode.addEventListener("pointerdown", (event) => {
    const lane = (event.target as HTMLElement).closest(".aw-lane");
    if (!lane || event.button !== 0) return;
    if ((event.target as HTMLElement).closest(".aw-label-input")) return;
    const row = rows.find((r) => r.lane === lane);
    if (!row?.track) return beginSelect(event, "lanes", tracksNode);
    if (isLabel(row.track)) {
      press = { x: event.clientX, y: event.clientY, row, moved: false };
      return beginSelect(event, "lanes", tracksNode);
    }
    if (tool === "envelope") {
      const hit = envHit(row, event.clientX, event.clientY);
      event.preventDefault();
      return beginEnvelope(event, row, hit.index);
    }
    if (tool === "multi") {
      const hit = envHit(row, event.clientX, event.clientY);
      if (hit.index >= 0 || hit.near) {
        event.preventDefault();
        return beginEnvelope(event, row, hit.index);
      }
    }
    if (tool === "draw") {
      event.preventDefault();
      return beginPencil(event, row);
    }
    beginSelect(event, "lanes", tracksNode);
  });
  tracksNode.addEventListener("pointermove", (event) => {
    if (envDrag) return moveEnvelope(event);
    if (drawStroke) {
      const row = rows.find((r) => r.id === drawStroke!.track);
      if (row) movePencil(event, row);
      return;
    }
    if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) > 4) press.moved = true;
    if (drag?.kind === "lanes") updateSelect(event);
    else if (tool === "multi" || tool === "envelope") {
      const lane = (event.target as HTMLElement).closest(".aw-lane");
      const row = rows.find((r) => r.lane === lane);
      const near = row?.track && !isLabel(row.track) && (tool === "envelope" || envHit(row, event.clientX, event.clientY).near);
      tracksNode.classList.toggle("env-hover", Boolean(near));
    }
  });
  const end = (event: PointerEvent) => {
    if (envDrag) return endEnvelope();
    if (drawStroke) return endPencil();
    endSelect(event);
    if (press && !press.moved && press.row.track && isLabel(press.row.track)) {
      const row = press.row;
      const track = row.track!;
      const hit = labelAt(track, event.clientX);
      press = null;
      if (hit >= 0) return;
      // A click on an empty part adds a label there, or over the selection it was in.
      const frame = frameAtClient(event.clientX);
      void addLabelAt(frame, frame);
      return;
    }
    press = null;
  };
  tracksNode.addEventListener("pointerup", end);
  tracksNode.addEventListener("pointercancel", end);
  tracksNode.addEventListener("dblclick", (event) => {
    const lane = (event.target as HTMLElement).closest<HTMLElement>(".aw-lane");
    const row = rows.find((r) => r.lane === lane);
    if (!row?.track) return;
    if (isLabel(row.track)) {
      const hit = labelAt(row.track, event.clientX);
      if (hit >= 0) editLabel(row, hit, false);
      return;
    }
    if (tool === "select" || tool === "multi") setSelection(0, row.track.frames, [row.track.id]);
  });

  rulerCanvas.addEventListener("pointerdown", (event) => {
    if (scrub) {
      rulerCanvas.setPointerCapture(event.pointerId);
      scrubAt(event.clientX);
      return;
    }
    beginSelect(event, "ruler", rulerCanvas);
  });
  rulerCanvas.addEventListener("pointermove", (event) => {
    if (scrub && event.buttons & 1) return scrubAt(event.clientX);
    if (drag?.kind === "ruler") updateSelect(event);
  });
  rulerCanvas.addEventListener("pointerup", endSelect);
  rulerCanvas.addEventListener("pointercancel", endSelect);

  // The overview: the box of the visible window pans by its body and zooms by its edges;
  // a press outside it centres the view there and pans on from there.
  let overviewDrag: { pointer: number; mode: "pan" | "left" | "right"; offset: number } | null = null;
  const area = overviewCanvas.parentElement!;
  const frameAt = (clientX: number) => {
    const rect = area.getBoundingClientRect();
    return ((clientX - rect.left) / Math.max(1, rect.width)) * totalFrames();
  };
  const minFrames = () => Math.max(MIN_SPP * laneWidth, (OVERVIEW_MIN / Math.max(1, area.getBoundingClientRect().width)) * totalFrames());
  const overviewMove = (event: PointerEvent) => {
    if (!overviewDrag) return;
    const frame = clamp(frameAt(event.clientX), 0, totalFrames());
    const end = viewStart + spp * laneWidth;
    if (overviewDrag.mode === "pan") viewStart = frame - overviewDrag.offset;
    else if (overviewDrag.mode === "left") {
      const start = Math.min(frame, end - minFrames());
      spp = clamp((end - start) / laneWidth, MIN_SPP, maxSpp());
      viewStart = end - spp * laneWidth;
    } else {
      const right = Math.max(frame, viewStart + minFrames());
      spp = clamp((right - viewStart) / laneWidth, MIN_SPP, maxSpp());
    }
    clampView();
    dirtyAll();
  };
  area.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    const target = event.target as HTMLElement;
    const grip = target.closest<HTMLElement>(".aw-over-grip");
    let mode: "pan" | "left" | "right" = grip ? (grip.dataset.side === "left" ? "left" : "right") : "pan";
    if (!grip && !target.closest(".aw-over-win")) {
      // Outside the box: centre the view there, then the drag pans.
      viewStart = frameAt(event.clientX) - (spp * laneWidth) / 2;
      clampView();
      dirtyAll();
      mode = "pan";
    }
    overviewDrag = { pointer: event.pointerId, mode, offset: frameAt(event.clientX) - viewStart };
    area.setPointerCapture(event.pointerId);
    area.classList.add(mode === "pan" ? "panning" : "sizing");
  });
  area.addEventListener("pointermove", (event) => overviewDrag?.pointer === event.pointerId && overviewMove(event));
  const overviewEnd = () => {
    overviewDrag = null;
    area.classList.remove("panning", "sizing");
  };
  area.addEventListener("pointerup", overviewEnd);
  area.addEventListener("pointercancel", overviewEnd);

  root.addEventListener(
    "wheel",
    (event) => {
      if (!doc) return;
      const inLanes = (event.target as HTMLElement).closest(".aw-lane, .aw-ruler, .aw-over-area");
      if (!inLanes) return;
      const delta = event.deltaMode === 1 ? event.deltaY * 16 : event.deltaY;
      if (event.ctrlKey || event.metaKey) {
        event.preventDefault();
        zoomAt(Math.pow(ZOOM_STEP, clamp(delta / 100, -3, 3)), frameAtClient(event.clientX));
      } else if (event.shiftKey || Math.abs(event.deltaX) > Math.abs(event.deltaY) || !(event.target as HTMLElement).closest(".aw-lane")) {
        event.preventDefault();
        scrollBy(event.deltaX || delta);
      }
      // A plain wheel over the lanes scrolls the tracks up and down.
    },
    { passive: false },
  );
}

let lastScrub = 0;
function scrubAt(clientX: number): void {
  const now = performance.now();
  if (now - lastScrub < 90 || !audioTracks().length) return;
  lastScrub = now;
  const frame = frameAtClient(clientX);
  setSelection(frame, frame);
  void bridge.audioDocPlay(frame, frame + Math.round(rate() * 0.12)).catch(() => {});
}

// ---------------------------------------------------------------- playback

async function togglePlay(loop = loopOn): Promise<void> {
  if (!doc) return;
  if (host.phase() !== "idle") {
    host.stopRecording();
    return;
  }
  if (playing) return stopPlay(true);
  if (!audioTracks().length) return toast("Nothing to play yet", "bad");
  const from = Math.round(selStart);
  const to = hasRange() ? Math.round(selEnd) : doc.frames;
  if (from >= to) return toast(from >= doc.frames ? "The cursor is at the end" : "Nothing to play", "bad");
  try {
    const seconds = await bridge.audioDocPlay(from, to);
    playing = { from, to: Math.min(to, from + Math.round(seconds * rate())), at: performance.now(), loop };
    playFrame = from;
    tick();
  } catch (error) {
    toast(`Could not play: ${reason(error)}`, "bad");
  }
  refreshControls();
}

// ---- engine events: used when the engine sends them, with the clock of the page as the fallback.

let engineRenders = false;
let enginePlayhead: { frame: number; at: number } | null = null;

/** Where playback is: the engine's last position carried on by the clock, or the clock alone. */
function playFrameNow(): number {
  if (!playing) return selStart;
  const now = performance.now();
  if (enginePlayhead && now - enginePlayhead.at < 300) return enginePlayhead.frame + ((now - enginePlayhead.at) / 1000) * rate();
  return playing.from + ((now - playing.at) / 1000) * rate();
}

function tick(): void {
  if (!playing) return;
  playFrame = playFrameNow();
  chainTick();
  if (playFrame >= playing.to) {
    const again = playing.loop || loopOn;
    stopPlay(false);
    if (again) void togglePlay(true);
    return;
  }
  const x = frameToX(playFrame);
  if (options.follow && (x > laneWidth || x < 0)) {
    viewStart = playFrame - spp * laneWidth * 0.05;
    clampView();
    dirtyAll();
  } else {
    drawOverview();
    placeHeads();
    refreshPosition();
  }
  playTimer = requestAnimationFrame(tick);
}

function stopPlay(ask: boolean): void {
  cancelAnimationFrame(playTimer);
  if (!playing) return;
  playing = null;
  if (ask) void bridge.audioDocStop().catch(() => {});
  dirtyAll();
}

// ---------------------------------------------------------------- recording

/** Records into the project: a new track at the cursor, or appended to the selected track. */
export function record(append: boolean): void {
  if (host.phase() !== "idle") return;
  stopPlay(true);
  if (append) {
    const focused = trackById(focusTrack);
    const track = focused && !isLabel(focused) ? focused : audioTracks().find((t) => selTracks.has(t.id)) ?? audioTracks().at(-1);
    if (!track) return record(false);
    rec.intent = { mode: "append", track: track.id, at: track.frames };
  } else rec.intent = { mode: "new", track: null, at: Math.round(selStart) };
  host.startRecording();
}

function resetSketch(): void {
  rec.lo = [[], []];
  rec.hi = [[], []];
  rec.pos = [];
  rec.frames = 0;
  rec.banked = 0;
  rec.last = 0;
  rec.saves = [];
}

/** Every update of the audio recorder of the program comes here too. */
export function workspaceSound(update: SoundUpdate): void {
  if (!ready) return;
  switch (update.kind) {
    case "starting": {
      if (!doc) void openProject("", false);
      const intent = rec.intent ?? { mode: "new" as const, track: null, at: Math.round(selStart) };
      rec.intent = null;
      resetSketch();
      ownTracks = [];
      rec.mode = intent.mode;
      rec.track = intent.track;
      rec.at = intent.at;
      rec.phase = "live";
      buildRows();
      dirtyAll();
      break;
    }
    case "block": {
      if (rec.phase !== "live") return;
      // A clip starts the seconds of the next file from zero.
      if (update.seconds + 0.05 < rec.last) rec.banked += rec.last;
      rec.last = update.seconds;
      const start = rec.frames;
      rec.pos.push(start);
      rec.lo[0]!.push(update.left[0]);
      rec.hi[0]!.push(update.left[1]);
      rec.lo[1]!.push(update.right[0]);
      rec.hi[1]!.push(update.right[1]);
      rec.frames = Math.round((rec.banked + update.seconds) * rate());
      // The view follows the head of the recording.
      const head = frameToX(rec.at + rec.frames);
      if (options.autoScroll && (head > laneWidth * 0.92 || head < 0)) {
        if (spp * laneWidth < rate() * 4) spp = rate() / 60;
        viewStart = rec.at + rec.frames - spp * laneWidth * 0.6;
        clampView();
        dirtyAll();
      } else {
        const row = rows.find((r) => (rec.mode === "new" ? r.id === -1 : r.id === rec.track));
        if (row) row.dirty = true;
        rulerDirty = rulerDirty || spp * laneWidth > totalFrames();
        requestDraw();
      }
      break;
    }
    case "saved":
      if (rec.phase === "idle") return;
      rec.saves.push(update);
      if (bridge.demo) noteDemoAudioFile(update.path, update.seconds);
      break;
    case "stopped":
      if (rec.phase === "idle") return;
      if (update.discarded || update.error || !rec.saves.length) {
        rec.phase = "idle";
        resetSketch();
        rowsKey = "";
        buildRows();
        dirtyAll();
        return;
      }
      void importRecording();
      break;
  }
  refreshControls();
}

/** Brings the saved files of a recording into the project; the decoded audio replaces the sketch. */
async function importRecording(): Promise<void> {
  rec.phase = "importing";
  buildRows();
  requestDraw();
  const saves = [...rec.saves];
  let track = rec.mode === "append" ? rec.track : null;
  let at = rec.at;
  let made: number | null = null;
  let next: AudioDocInfo | null = null;
  let imported = 0;
  try {
    for (const save of saves) {
      next = await bridge.audioDocEdit({ kind: "importFile", path: save.path, track, at });
      imported++;
      if (track === null) {
        track = next.made[0] ?? next.tracks.at(-1)?.id ?? null;
        made = track;
      }
      at = next.tracks.find((t) => t.id === track)?.frames ?? at;
    }
    if (made !== null && next) {
      const name = `Recording ${recordingNumber()}`;
      next = await bridge.audioDocEdit({ kind: "setTrack", track: made, name });
    }
  } catch (error) {
    toast(`Could not bring the recording in: ${reason(error)}`, "bad");
  }
  const start = rec.at;
  const mode = rec.mode;
  rec.phase = "idle";
  resetSketch();
  rowsKey = "";
  if (next) {
    // One step for each file the recording brought in, as the engine counts them, in the folder of its track.
    for (let i = 0; i < imported; i++) pushStep(`${mode === "append" ? "Record append" : "Record"}${imported > 1 ? ` (part ${i + 1})` : ""}`, track ?? made);
    applyInfo(next, true);
    const id = track ?? made;
    if (id !== null) {
      const t = next.tracks.find((one) => one.id === id);
      setSelection(start, t?.frames ?? start, [id]);
    }
    toast(mode === "append" ? "Recording appended" : `Recorded into ${trackById(track)?.name ?? "a new track"}`, "good");
  } else {
    buildRows();
    dirtyAll();
  }
  // Sources with an own track come in beside the mix, each named after its source.
  const sources = ownTracks;
  ownTracks = [];
  if (sources.length) await importOwnTracks(sources, start, next ? made : null);
}

// ---------------------------------------------------------------- catalogue

function dialogHost(): DialogHost {
  return {
    bridge,
    say: toast,
    rate: rate(),
    span: () => (hasRange() ? span() : null),
    spectral: () => spectral,
    selectionSeconds: () => (selEnd - selStart) / rate(),
    generateTarget: () => {
      const focused = trackById(focusTrack);
      const track = focused && !isLabel(focused) ? focused.id : null;
      return { track, at: Math.round(selStart), frames: hasRange() && track !== null ? Math.round(selEnd - selStart) : undefined };
    },
    apply: async (edit) => {
      const next = await run(edit);
      if (next && edit.kind === "generate" && next.made.length) setSelection(edit.at, next.tracks.find((t) => t.id === next.made[0])?.frames ?? edit.at, next.made);
      return next !== null ? true : lastError;
    },
    addMarks,
    deviceChosen: setSetupName,
    addToChain: (info, values) => {
      const focused = trackById(focusTrack);
      const track = focused && !isLabel(focused) ? focused : audioTracks().find((t) => selTracks.has(t.id)) ?? audioTracks()[0];
      if (!track) return toast("Record, import or generate a track first", "bad");
      addEffect(track.id, info.id, values);
    },
  };
}

function openCatalogue(info: EffectInfo, kind: "effect" | "generate" | "analyze"): void {
  fxClose?.();
  if (!doc) return;
  if (info.unavailable) return toast(info.unavailable, "bad");
  if (kind !== "generate") {
    if (!requireTracks() || !requireRange()) return;
    if (info.minSeconds && (selEnd - selStart) / rate() < info.minSeconds) return toast(`${info.name} needs a selection of at least ${info.minSeconds} s`, "bad");
  }
  if (kind !== "analyze") lastEffect = { info, kind };
  openEffectDialog(info, kind, dialogHost());
}

function renderEffects(): void {
  if (!effectsList) return;
  const q = effectQuery.trim().toLowerCase();
  const matches = (info: EffectInfo) => !q || `${info.name} ${info.group} ${info.about}`.toLowerCase().includes(q);
  effectsList.replaceChildren();
  const item = (info: EffectInfo, kind: "effect" | "generate" | "analyze") => {
    const row = el("div", `aw-fx${info.unavailable ? " off" : ""}`);
    const open = button("aw-fx-open", "", info.unavailable ?? info.about, () => openCatalogue(info, kind));
    open.append(el("span", "aw-fx-name", info.name), el("span", "aw-fx-about", info.unavailable ?? info.about));
    const fav = button(`aw-fx-star${favourites.has(info.id) ? " on" : ""}`, ICONS.star, favourites.has(info.id) ? "Remove from favourites" : "Add to favourites", () => {
      if (favourites.has(info.id)) favourites.delete(info.id);
      else favourites.add(info.id);
      keep("record.aw.favourites", [...favourites]);
      renderEffects();
    });
    row.append(open, fav);
    return row;
  };
  const section = (title: string, list: [EffectInfo, "effect" | "generate" | "analyze"][]) => {
    if (!list.length) return;
    effectsList!.append(el("div", "aw-fx-head", title));
    for (const [info, kind] of list) effectsList!.append(item(info, kind));
  };
  const all: [EffectInfo, "effect" | "generate" | "analyze"][] = [
    ...effects.map((e) => [e, "effect"] as [EffectInfo, "effect"]),
    ...generators.map((g) => [g, "generate"] as [EffectInfo, "generate"]),
    ...analyzers.map((a) => [a, "analyze"] as [EffectInfo, "analyze"]),
  ];
  section("Favourites", all.filter(([info]) => favourites.has(info.id) && matches(info)));
  for (const { group, items } of groupsOf(effects)) section(group, items.filter(matches).map((i) => [i, "effect"]));
  section("Generate", generators.filter(matches).map((i) => [i, "generate"]));
  section("Analyze", analyzers.filter(matches).map((i) => [i, "analyze"]));
  if (!effectsList.childElementCount) effectsList.append(el("p", "aw-fx-none", "No effect matches"));
}

/**
 * The history as a list in time, with a folder for each track: the steps that
 * act on one track sit in its folder (placed where its first step is), the
 * steps on several tracks or the whole project stay at the top. Undo stays
 * one line in time: any step jumps the whole project there.
 */
function renderHistory(): void {
  if (!historyList) return;
  historyList.replaceChildren();
  const stepButton = (index: number) => {
    const item = button(`aw-step${index === history.at ? " on" : ""}${index > history.at ? " future" : ""}`, "", index === history.at ? "The project is here" : "Go back to this step (the whole project)", () => void jumpHistory(index));
    item.append(el("span", "aw-step-n", String(index)), el("span", "aw-step-name", history.steps[index] ?? ""));
    return item;
  };
  const folders = new Map<number, { body: HTMLElement; count: HTMLElement; steps: number[] }>();
  history.steps.forEach((_, index) => {
    const owner = history.owners[index] ?? null;
    if (owner === null) {
      historyList!.append(stepButton(index));
      return;
    }
    let folder = folders.get(owner);
    if (!folder) {
      const box = el("div", "aw-hfolder");
      const folded = foldedSteps.has(owner);
      const head = button(`aw-hfolder-head${folded ? "" : " open"}`, ICONS.folder, folded ? "Show the steps of this track" : "Fold the steps of this track", () => {
        if (foldedSteps.has(owner)) foldedSteps.delete(owner);
        else foldedSteps.add(owner);
        renderHistory();
      });
      const name = el("span", "aw-hfolder-name");
      name.textContent = trackById(owner)?.name ?? trackNames.get(owner) ?? `Track ${owner}`;
      const count = el("span", "aw-hfolder-count");
      head.append(name, count);
      const body = el("div", "aw-hfolder-body");
      body.hidden = folded;
      box.append(head, body);
      historyList!.append(box);
      folder = { body, count, steps: [] };
      folders.set(owner, folder);
    }
    folder.steps.push(index);
    folder.body.append(stepButton(index));
  });
  for (const [owner, folder] of folders) {
    folder.count.textContent = String(folder.steps.length);
    // A folded folder that holds the current step says so.
    const here = folder.steps.includes(history.at);
    folder.body.parentElement?.classList.toggle("here", here && foldedSteps.has(owner));
  }
  historyList.querySelector(".aw-step.on")?.scrollIntoView({ block: "nearest" });
}

// ---------------------------------------------------------------- menus

/** The title-bar menus of the audio screen; Controls opens the full-screen panel of every control. */
export const workspaceMenuNames = ["File", "Edit", "Select", "View", "Controls", "Help"];

function cursorTo(): MenuEntry[] {
  const focused = trackById(focusTrack);
  return [
    { label: "Selection start", key: "J", run: () => moveCursor(selStart) },
    { label: "Selection end", key: "K", run: () => moveCursor(selEnd) },
    { label: "Track start", enabled: Boolean(focused), run: () => moveCursor(0) },
    { label: "Track end", enabled: Boolean(focused), run: () => moveCursor(focused?.frames ?? 0) },
    { label: "Project start", key: "Home", run: () => moveCursor(0) },
    { label: "Project end", key: "End", run: () => moveCursor(doc?.frames ?? 0) },
  ];
}

function toggleOption(name: "clipping" | "rms" | "autoScroll" | "follow" | "overview" | "extra"): void {
  options[name] = !options[name];
  keep("record.aw.options", options);
  dirtyAll();
}

function toggleToolbar(name: string): void {
  options.hidden = options.hidden.includes(name) ? options.hidden.filter((n) => n !== name) : [...options.hidden, name];
  keep("record.aw.options", options);
  refreshControls();
  measure();
  dirtyAll();
}

/** The menus of the title bar while the audio workspace shows. */
export function workspaceMenu(name: string): MenuEntry[] {
  const d = doc;
  const has = audioTracks().length > 0;
  const range = hasRange();
  const phase = host.phase();
  const recording = phase !== "idle";
  const picked = host.pickedFile();
  const sel = targetTracks();
  switch (name) {
    case "File":
      return [
        { label: "New project", key: "Ctrl+N", run: () => void openProject("") },
        { label: "Open…", key: "Ctrl+O", title: "Pick a recording in the Files panel", run: () => host.openDock("recordings") },
        { label: "Open selected recording", enabled: Boolean(picked), title: picked ?? "Select a recording in the Files panel", run: () => picked && void openProject(picked) },
        { label: "Import audio…", key: "Ctrl+Shift+I", enabled: Boolean(picked), title: picked ? `Add ${fileName(picked)} as a track` : "Select a recording in the Files panel first", run: () => picked && void importFile(picked) },
        "separator",
        { label: "Save", key: "Ctrl+S", enabled: Boolean(d) && has && !recording, run: () => void save(sourceFormat() ?? "mp3", false) },
        { label: "Save as copy", key: "Ctrl+Shift+S", enabled: has, run: () => void save("mp3", true) },
        { label: "Export MP3", enabled: has, run: () => void save("mp3", true) },
        { label: "Export WAV", enabled: has, run: () => void save("wav", true) },
        "separator",
        { label: "Recent files", submenu: () => recentFiles() },
        { label: "Capture", submenu: () => host.appMenu("Capture") },
        "separator",
        ...host.appMenu("File"),
      ];
    case "Edit":
      return [
        { label: d?.undo ? `Undo ${d.undo}` : "Undo", key: "Ctrl+Z", enabled: Boolean(d?.undo), run: () => void run({ kind: "undo" }) },
        { label: d?.redo ? `Redo ${d.redo}` : "Redo", key: "Ctrl+Y", enabled: Boolean(d?.redo), run: () => void run({ kind: "redo" }) },
        "separator",
        { label: "Cut", key: "Ctrl+X", enabled: has && range, run: () => void rangeEdit("cut") },
        { label: "Copy", key: "Ctrl+C", enabled: has && range, run: () => void rangeEdit("copy") },
        { label: "Paste", key: "Ctrl+V", enabled: Boolean(d?.clipboard), run: () => void paste() },
        { label: "Delete", key: "Delete", enabled: has && range, run: () => void rangeEdit("delete") },
        { label: "Duplicate", key: "Ctrl+D", enabled: has && range, run: () => void rangeEdit("duplicate") },
        { label: "Split new", key: "Ctrl+Alt+I", enabled: has, title: "Move the part after the cursor to a new track", run: () => splitNew() },
        { label: "Silence audio", key: "Ctrl+L", enabled: has && range, run: () => void rangeEdit("silence") },
        { label: "Trim audio", key: "Ctrl+T", enabled: has && range, run: () => void rangeEdit("trim") },
        "separator",
        {
          label: "Labels",
          submenu: () => [
            { label: "Add label at selection", key: "Ctrl+B", run: () => void addLabelAt(Math.round(selStart), Math.round(selEnd)) },
            { label: "Add label at playback position", key: "Ctrl+M", run: () => void addLabelAt(Math.round(playing ? playFrame : selStart), Math.round(playing ? playFrame : selStart)) },
            { label: "New label track", run: () => void addTrack("label") },
          ],
        },
        "separator",
        { label: "Preferences", key: "Ctrl+,", run: () => host.openSettings() },
      ];
    case "Select":
      return [
        { label: "All", key: "Ctrl+A", enabled: Boolean(d), run: () => selectAll() },
        { label: "None", key: "Ctrl+Shift+A", run: () => setSelection(selStart, selStart, []) },
        {
          label: "Region",
          submenu: () => [
            { label: "Left at playback position", key: "[", run: () => setSelection(Math.round(playing ? playFrame : selStart), selEnd) },
            { label: "Right at playback position", key: "]", run: () => setSelection(selStart, Math.round(playing ? playFrame : selEnd)) },
            { label: "Track start to cursor", key: "Shift+J", run: () => setSelection(0, selStart) },
            { label: "Cursor to track end", key: "Shift+K", run: () => setSelection(selStart, trackById(focusTrack)?.frames ?? d?.frames ?? 0) },
            { label: "Track start to end", run: () => setSelection(0, trackById(focusTrack)?.frames ?? d?.frames ?? 0) },
            "separator",
            { label: "Clear spectral selection", enabled: Boolean(spectral), run: () => ((spectral = null), dirtyAll()) },
          ],
        },
        { label: "Cursor to", submenu: cursorTo },
        "separator",
        { label: "All tracks", key: "Ctrl+Shift+K", run: () => setSelection(selStart, selEnd, doc?.tracks.map((t) => t.id) ?? []) },
      ];
    case "View":
      return [
        {
          label: "Zoom",
          submenu: () => [
            { label: "Zoom in", key: "=", run: () => zoomBy(1 / ZOOM_STEP) },
            { label: "Zoom normal", key: "Ctrl+Shift+0", run: zoomNormal },
            { label: "Zoom out", key: "-", run: () => zoomBy(ZOOM_STEP) },
            { label: "Zoom to selection", key: "Ctrl+E", enabled: range, run: zoomToSelection },
            { label: "Fit to width", key: "Ctrl+F", run: zoomFit },
            { label: "Zoom toggle", key: "Shift+Z", run: zoomToggle },
          ],
        },
        {
          label: "Track size",
          submenu: () => [
            { label: "Fit to height", key: "Ctrl+Shift+F", run: fitTrackHeights },
            { label: "Collapse all tracks", key: "Ctrl+Shift+C", run: () => (doc?.tracks.forEach((t) => collapsed.add(t.id)), buildRows(), dirtyAll()) },
            { label: "Expand collapsed tracks", key: "Ctrl+Shift+X", run: () => (collapsed.clear(), buildRows(), dirtyAll()) },
          ],
        },
        {
          label: "Skip to",
          submenu: () => [
            { label: "Selection start", run: () => ensureVisible(selStart) },
            { label: "Selection end", run: () => ensureVisible(selEnd) },
          ],
        },
        "separator",
        { label: "History", run: () => host.openDock("history") },
        { label: "Effects panel", run: () => host.openDock("effects") },
        {
          label: "Toolbars",
          submenu: () =>
            [
              ["transport", "Transport"],
              ["tools", "Tools"],
              ["edit", "Edit"],
              ["zoom", "Zoom"],
              ["meter", "Meter"],
              ["selection", "Selection"],
            ].map(([id, label]): MenuEntry => ({ label: label!, checked: !options.hidden.includes(id!), run: () => toggleToolbar(id!) })),
        },
        {
          label: "Timeline",
          submenu: () => [
            { label: "Overview (minimap)", checked: options.overview, run: () => toggleOption("overview") },
            { label: "Snap to the grid", checked: snap, run: toggleSnap },
          ],
        },
        { label: "Extra menus", checked: options.extra, run: () => toggleOption("extra") },
        { label: "Show clipping", checked: options.clipping, run: () => toggleOption("clipping") },
        { label: "Show RMS", checked: options.rms, run: () => toggleOption("rms") },
        "separator",
        { label: "Screens", submenu: () => host.appMenu("View") },
      ];
    case "Transport":
      return [
        { label: playing ? "Stop" : "Play", key: "Space", enabled: has && !recording, run: () => void togglePlay(false) },
        { label: "Play once", enabled: has && !recording, run: () => void togglePlay(false) },
        { label: "Loop play", key: "Shift+Space", enabled: has && !recording, run: () => void togglePlay(true) },
        "separator",
        { label: "Record new track", key: "R", enabled: !recording, run: () => record(false) },
        { label: "Record append", key: "Shift+R", enabled: !recording && has, run: () => record(true) },
        { label: phase === "paused" ? "Resume" : "Pause", key: "P", enabled: phase === "rec" || phase === "paused", run: () => host.togglePause() },
        { label: "Stop recording", enabled: recording, run: () => host.stopRecording() },
        { label: "Clip", enabled: phase === "rec" || phase === "paused", title: "Save the audio since the last file as a clip", run: () => host.clip() },
        "separator",
        { label: "Scrub", checked: scrub, title: "Drag along the timeline to hear it", run: () => ((scrub = !scrub), toast(scrub ? "Scrub: drag along the timeline" : "Scrub off")) },
        { label: "Cursor to", submenu: cursorTo },
        {
          label: "Looping",
          submenu: () => [
            { label: "Looping on", checked: loopOn, key: "L", run: () => ((loopOn = !loopOn), refreshControls()) },
            { label: "Loop the selection", enabled: range, run: () => ((loopOn = true), void togglePlay(true)) },
          ],
        },
        "separator",
        { label: "Mixer…", run: () => host.openDock("mixer") },
        { label: "Rescan audio devices", run: () => void bridge.audioDevices().then((list) => toast(`${list.length} audio devices`, "good"), (e) => toast(reason(e), "bad")) },
        {
          label: "Transport options",
          submenu: () => [
            { label: "Auto-scroll while recording", checked: options.autoScroll, run: () => toggleOption("autoScroll") },
            { label: "Follow the playhead", checked: options.follow, run: () => toggleOption("follow") },
          ],
        },
      ];
    case "Tracks":
      return [
        {
          label: "Add new",
          submenu: () => [
            { label: "Mono track", key: "Ctrl+Shift+N", run: () => void addTrack("mono") },
            { label: "Stereo track", run: () => void addTrack("stereo") },
            { label: "Label track", run: () => void addTrack("label") },
          ],
        },
        {
          label: "Mix",
          submenu: () => [
            { label: "Mix stereo down to mono", enabled: has, run: () => void run({ kind: "mixDown", tracks: sel, to: "mono", replace: true }) },
            { label: "Mix and render", enabled: has, run: () => void run({ kind: "mixDown", tracks: sel, to: "stereo", replace: true }) },
            { label: "Mix and render to new track", key: "Ctrl+Shift+M", enabled: has, run: () => void run({ kind: "mixDown", tracks: sel, to: "stereo", replace: false }) },
          ],
        },
        { label: "Resample…", enabled: false, title: `The project runs at ${rate()} Hz; resampling comes with the engine` },
        "separator",
        { label: "Remove tracks", enabled: selTracks.size > 0, run: () => void removeTracks() },
        "separator",
        { label: "Mute all tracks", key: "Ctrl+U", enabled: has, run: () => audioTracks().forEach((t) => setTrack(t.id, { mute: true })) },
        { label: "Unmute all tracks", key: "Ctrl+Shift+U", enabled: has, run: () => audioTracks().forEach((t) => setTrack(t.id, { mute: false })) },
        {
          label: "Pan",
          submenu: () => [
            { label: "Left", run: () => sel.forEach((id) => setTrack(id, { pan: -1 })) },
            { label: "Centre", run: () => sel.forEach((id) => setTrack(id, { pan: 0 })) },
            { label: "Right", run: () => sel.forEach((id) => setTrack(id, { pan: 1 })) },
          ],
        },
        {
          label: "Align",
          submenu: () => [
            { label: "Start to zero", enabled: has, run: () => void run({ kind: "alignTracks", tracks: sel, mode: "zero" }) },
            { label: "Start to cursor", enabled: has, run: () => void run({ kind: "alignTracks", tracks: sel, mode: "cursor", at: Math.round(selStart) }) },
            { label: "End to cursor", enabled: has, run: () => void run({ kind: "alignTracks", tracks: sel, mode: "end", at: Math.round(selStart) }) },
            { label: "Align together", enabled: sel.length > 1, run: () => void run({ kind: "alignTracks", tracks: sel, mode: "together" }) },
          ],
        },
        {
          label: "Sort",
          submenu: () => [
            { label: "By name", enabled: (d?.tracks.length ?? 0) > 1, run: () => void sortTracks((a, b) => a.name.localeCompare(b.name)) },
            { label: "By length", enabled: (d?.tracks.length ?? 0) > 1, run: () => void sortTracks((a, b) => b.frames - a.frames) },
          ],
        },
        {
          label: "Split stereo",
          submenu: () => {
            const focused = trackById(focusTrack);
            const ok = focused?.channels === 2;
            return [
              { label: "Left / Right", enabled: ok, title: ok ? "" : "Focus a stereo track", run: () => focused && void run({ kind: "splitStereo", track: focused.id, mode: "leftRight" }) },
              { label: "Mid / Side", enabled: ok, title: ok ? "" : "Focus a stereo track", run: () => focused && void run({ kind: "splitStereo", track: focused.id, mode: "midSide" }) },
            ];
          },
        },
      ];
    case "Generate":
      return groupsOf(generators).flatMap(({ items }, index) => [
        ...(index ? (["separator"] as MenuEntry[]) : []),
        ...items.map((g): MenuEntry => ({ label: `${g.name}…`, title: g.about, enabled: !g.unavailable, run: () => openCatalogue(g, "generate") })),
      ]);
    case "Effect":
      return [
        { label: lastEffect ? `Repeat ${lastEffect.info.name}` : "Repeat last effect", key: "Ctrl+Shift+R", enabled: Boolean(lastEffect), run: () => lastEffect && openCatalogue(lastEffect.info, lastEffect.kind) },
        { label: "Effects panel", run: () => host.openDock("effects") },
        "separator",
        ...groupsOf(effects).map(
          ({ group, items }): MenuEntry => ({
            label: group,
            submenu: () => items.map((e): MenuEntry => ({ label: `${e.name}…`, enabled: !e.unavailable, title: e.unavailable ?? e.about, run: () => openCatalogue(e, "effect") })),
          }),
        ),
      ];
    case "Analyze":
      return [
        ...analyzers.map((a): MenuEntry => ({ label: `${a.name}…`, title: a.about, enabled: !a.unavailable, run: () => openCatalogue(a, "analyze") })),
        "separator",
        { label: "Add label at selection", key: "Ctrl+B", run: () => void addLabelAt(Math.round(selStart), Math.round(selEnd)) },
      ];
    case "Extra":
      return [
        { label: "Focus previous track", key: "Up", run: () => focusStep(-1) },
        { label: "Focus next track", key: "Down", run: () => focusStep(1) },
        { label: "Toggle focused track", key: "Enter", run: toggleFocused },
        { label: "Mute focused track", key: "Shift+U", run: () => focusTrack !== null && setTrack(focusTrack, { mute: !trackById(focusTrack)?.mute }) },
        { label: "Play one second before the selection", key: "Shift+F5", enabled: has, run: playBefore },
      ];
    default:
      return [
        { label: "Audio workspace keys", run: showKeys },
        "separator",
        ...host.appMenu("Help"),
      ];
  }
}

/** The names of the menus now: Extra joins when turned on. */
export function workspaceMenuList(): string[] {
  return options.extra ? [...workspaceMenuNames.slice(0, -1), "Extra", "Help"] : workspaceMenuNames;
}

function recentFiles(): MenuEntry[] {
  const recent = store<string[]>("record.aw.recent", []);
  if (!recent.length) return [{ label: "No recent files", enabled: false }];
  return recent.map((path): MenuEntry => ({ label: fileName(path), title: path, run: () => void openProject(path) }));
}

function rememberRecent(path: string): void {
  if (!path) return;
  const list = [path, ...store<string[]>("record.aw.recent", []).filter((p) => p !== path)].slice(0, 10);
  keep("record.aw.recent", list);
}

function selectAll(): void {
  if (!doc) return;
  setSelection(0, doc.frames, doc.tracks.map((t) => t.id));
}

function splitNew(): void {
  const focused = trackById(focusTrack);
  const track = focused && !isLabel(focused) ? focused : audioTracks().find((t) => selTracks.has(t.id));
  if (!track) return toast("Focus a track to split", "bad");
  void run({ kind: "splitNew", track: track.id, at: Math.round(selStart) });
}

async function removeTracks(): Promise<void> {
  for (const id of [...selTracks]) if (!(await run({ kind: "deleteTrack", track: id }))) break;
}

async function sortTracks(compare: (a: AudioTrackInfo, b: AudioTrackInfo) => number): Promise<void> {
  const order = [...(doc?.tracks ?? [])].sort(compare);
  for (const [to, track] of order.entries()) {
    const now = doc?.tracks.findIndex((t) => t.id === track.id) ?? -1;
    if (now !== to && !(await run({ kind: "moveTrack", track: track.id, to }))) return;
  }
}

function focusStep(direction: number): void {
  const ids = rows.filter((r) => r.track).map((r) => r.id);
  if (!ids.length) return;
  const at = focusTrack === null ? -1 : ids.indexOf(focusTrack);
  focusTrack = ids[clamp(at + direction, 0, ids.length - 1)]!;
  rows.find((r) => r.id === focusTrack)?.root.scrollIntoView({ block: "nearest" });
  dirtyAll();
}

function toggleFocused(): void {
  if (focusTrack === null) return;
  if (selTracks.has(focusTrack)) selTracks.delete(focusTrack);
  else selTracks.add(focusTrack);
  dirtyAll();
}

function playBefore(): void {
  const from = Math.max(0, selStart - rate());
  void bridge.audioDocPlay(from, selStart).catch((e) => toast(reason(e), "bad"));
}

function toggleSnap(): void {
  snap = !snap;
  keep("record.aw.snap", snap);
  refreshControls();
}

function setTool(next: Tool): void {
  tool = next;
  root.dataset.tool = next;
  dirtyAll();
}

function showKeys(): void {
  void confirmBox(
    [
      "Space play / stop · Shift+Space loop · R record a new track · Shift+R append · P pause",
      "F1 selection · F2 envelope · F3 draw · F6 multi-tool",
      "Ctrl+Z / Ctrl+Y undo, redo · Ctrl+X, C, V cut, copy, paste · Delete · Ctrl+D duplicate · Ctrl+L silence · Ctrl+T trim",
      "= / - zoom · Ctrl+E selection · Ctrl+F fit · Shift+Z toggle · Ctrl+wheel zoom · Shift+wheel scroll",
      "Ctrl+B label · Home / End · arrows move the cursor, Shift extends · Up / Down focus a track",
    ].join("\n"),
    [{ id: "ok", label: "OK", tone: "primary" }],
    "Audio workspace keys",
  );
}

// ---------------------------------------------------------------- keys

function onKeyDown(event: KeyboardEvent): void {
  if (!ready || root.offsetParent === null || event.defaultPrevented) return;
  if (document.querySelector("dialog[open], .aw-modal, .aw-pop, .aw-controls, #menubar .menu.open")) return;
  // A key sent to the window has no element as its target.
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (target?.closest("input:not([type=range]), textarea, select, [contenteditable], .popover")) return;
  if (event.altKey && !event.ctrlKey) return;
  const ctrl = event.ctrlKey || event.metaKey;
  const key = event.key;
  const lower = key.length === 1 ? key.toLowerCase() : key;
  const phase = host.phase();
  const handled = () => {
    event.preventDefault();
    event.stopPropagation();
  };
  if (ctrl) {
    // The program keeps Ctrl+digits (screens), Ctrl+J, Ctrl+K, and Ctrl+S, Ctrl+R and Ctrl+P while recording.
    if (/^\d$/.test(lower) && !event.shiftKey) return;
    if (phase !== "idle" && ["s", "r", "p", "k", "delete"].includes(lower)) return;
    const map: Record<string, () => void> = {
      z: () => void run({ kind: event.shiftKey ? "redo" : "undo" }),
      y: () => void run({ kind: "redo" }),
      x: () => void rangeEdit("cut"),
      c: () => void rangeEdit("copy"),
      v: () => void paste(),
      a: () => (event.shiftKey ? setSelection(selStart, selStart, []) : selectAll()),
      d: () => void rangeEdit("duplicate"),
      l: () => void rangeEdit("silence"),
      t: () => void rangeEdit("trim"),
      b: () => void addLabelAt(Math.round(selStart), Math.round(selEnd)),
      m: () => (event.shiftKey ? void run({ kind: "mixDown", tracks: targetTracks(), to: "stereo", replace: false }) : void addLabelAt(Math.round(playing ? playFrame : selStart), Math.round(playing ? playFrame : selStart))),
      s: () => void save(event.shiftKey ? "mp3" : (sourceFormat() ?? "mp3"), event.shiftKey),
      e: zoomToSelection,
      f: () => (event.shiftKey ? fitTrackHeights() : zoomFit()),
      n: () => (event.shiftKey ? void addTrack("mono") : void openProject("")),
      o: () => host.openDock("recordings"),
      u: () => audioTracks().forEach((t) => setTrack(t.id, { mute: !event.shiftKey })),
      "=": () => zoomBy(1 / ZOOM_STEP),
      "+": () => zoomBy(1 / ZOOM_STEP),
      "-": () => zoomBy(ZOOM_STEP),
    };
    if (event.shiftKey && lower === "r") return handled(), void (lastEffect && openCatalogue(lastEffect.info, lastEffect.kind));
    if (event.shiftKey && lower === "i") {
      handled();
      const picked = host.pickedFile();
      return picked ? void importFile(picked) : host.openDock("recordings");
    }
    if (event.shiftKey && lower === "c") return handled(), doc?.tracks.forEach((t) => collapsed.add(t.id)), buildRows(), dirtyAll();
    if (event.shiftKey && lower === "x") return handled(), collapsed.clear(), buildRows(), dirtyAll();
    if (event.shiftKey && lower === "k") return handled(), setSelection(selStart, selEnd, doc?.tracks.map((t) => t.id) ?? []);
    if (event.shiftKey && (lower === ")" || lower === "0")) return handled(), zoomNormal();
    if (event.altKey && lower === "i") return handled(), splitNew();
    const action = map[lower];
    if (!action) return;
    handled();
    action();
    return;
  }
  switch (key) {
    case " ":
      handled();
      if (!event.repeat) void togglePlay(event.shiftKey);
      return;
    case "F1":
      return handled(), setTool("select");
    case "F2":
      return handled(), setTool("envelope");
    case "F3":
      return handled(), setTool("draw");
    case "F6":
      return handled(), setTool("multi");
    case "Delete":
    case "Backspace":
      return handled(), void rangeEdit("delete");
    case "Home":
      return handled(), moveCursor(0, event.shiftKey);
    case "End":
      return handled(), moveCursor(doc?.frames ?? 0, event.shiftKey);
    case "ArrowUp":
    case "ArrowDown":
      return handled(), focusStep(key === "ArrowUp" ? -1 : 1);
    case "Enter":
      if (target?.closest("button")) return;
      return handled(), toggleFocused();
    case "ArrowLeft":
    case "ArrowRight": {
      handled();
      const step = Math.max(1, Math.round(spp * 10));
      if (event.shiftKey) {
        const next = clamp(selEnd + (key === "ArrowLeft" ? -step : step), selStart, totalFrames());
        setSelection(selStart, next);
        ensureVisible(next);
      } else moveCursor(clamp(selStart + (key === "ArrowLeft" ? -step : step), 0, totalFrames()));
      return;
    }
    case "=":
    case "+":
      return handled(), zoomBy(1 / ZOOM_STEP);
    case "-":
    case "_":
      return handled(), zoomBy(ZOOM_STEP);
    case "[":
      return handled(), setSelection(Math.round(playing ? playFrame : selStart), selEnd);
    case "]":
      return handled(), setSelection(selStart, Math.round(playing ? playFrame : selEnd));
  }
  if (event.repeat) return;
  switch (lower) {
    case "r":
      return handled(), record(event.shiftKey);
    case "p":
      return handled(), host.togglePause();
    case "j":
      return handled(), event.shiftKey ? setSelection(0, selStart) : moveCursor(selStart);
    case "k":
      return handled(), event.shiftKey ? setSelection(selStart, trackById(focusTrack)?.frames ?? doc?.frames ?? 0) : moveCursor(selEnd);
    case "z":
      if (event.shiftKey) return handled(), zoomToggle();
      return;
    case "l":
      return handled(), (loopOn = !loopOn), toast(loopOn ? "Looping on" : "Looping off"), refreshControls();
  }
  if (key === "F5" && event.shiftKey) return handled(), playBefore();
}

// ---------------------------------------------------------------- building

function buildToolbar(): HTMLElement {
  const bar = el("div", "aw-bar");
  const group = (name: string, label: string, ...nodes: HTMLElement[]) => {
    const node = el("div", "aw-group");
    node.dataset.group = name;
    node.setAttribute("role", "group");
    node.setAttribute("aria-label", label);
    node.append(...nodes);
    return node;
  };
  const make = (id: string, cls: string, icon: string, title: string, run: () => void) => {
    const node = button(cls, icon, title, () => run());
    node.dataset.id = `aw-${id}`;
    buttons[id] = node;
    return node;
  };
  const t = (id: string, icon: keyof typeof ICONS, title: string, runIt: () => void) => make(id, "aw-tp", ICONS[icon], title, runIt);
  const transport = group(
    "transport",
    "Transport",
    t("toStart", "toStart", "Skip to start · Home", () => moveCursor(0)),
    t("play", "play", "Play · Space", () => void togglePlay(false)),
    t("loop", "loop", "Looping · L", () => ((loopOn = !loopOn), refreshControls())),
    t("stop", "stop", "Stop", () => (host.phase() !== "idle" ? host.stopRecording() : stopPlay(true))),
    t("pause", "pause", "Pause · P", () => host.togglePause()),
    make("record", "aw-tp rec", ICONS.record, "Record a new track at the cursor · R", () => record(false)),
    make("append", "aw-tp rec", ICONS.append, "Record append: continue the selected track from its end · Shift+R", () => record(true)),
    t("toEnd", "toEnd", "Skip to end · End", () => moveCursor(doc?.frames ?? 0)),
    make("clip", "aw-btn clip", `${ICONS.clip}<span>Clip</span>`, "Save the audio since the last file as a clip", () => host.clip()),
  );
  const i = (id: string, icon: keyof typeof ICONS, title: string, runIt: () => void) => make(id, "aw-icon", ICONS[icon], title, runIt);
  const tools = group(
    "tools",
    "Tools",
    i("select", "select", "Selection tool · F1", () => setTool("select")),
    i("envelope", "envelope", "Envelope tool: drag the volume curve · F2", () => setTool("envelope")),
    i("draw", "draw", "Draw tool: pencil the samples at sample zoom · F3", () => setTool("draw")),
    i("multi", "multi", "Multi-tool: select, and drag the envelope where it is · F6", () => setTool("multi")),
  );
  const edit = group(
    "edit",
    "Edit",
    i("undo", "undo", "Undo · Ctrl+Z", () => void run({ kind: "undo" })),
    i("redo", "redo", "Redo · Ctrl+Y", () => void run({ kind: "redo" })),
    el("span", "aw-sep"),
    i("cut", "cut", "Cut · Ctrl+X", () => void rangeEdit("cut")),
    i("copy", "copy", "Copy · Ctrl+C", () => void rangeEdit("copy")),
    i("paste", "paste", "Paste · Ctrl+V", () => void paste()),
    i("trim", "trim", "Trim audio outside the selection · Ctrl+T", () => void rangeEdit("trim")),
    i("silence", "silence", "Silence the selection · Ctrl+L", () => void rangeEdit("silence")),
  );
  const zoom = group(
    "zoom",
    "Zoom",
    i("zoomIn", "zoomIn", "Zoom in · =", () => zoomBy(1 / ZOOM_STEP)),
    i("zoomOut", "zoomOut", "Zoom out · -", () => zoomBy(ZOOM_STEP)),
    i("zoomSel", "zoomSel", "Fit selection · Ctrl+E", zoomToSelection),
    i("zoomFit", "zoomFit", "Fit project · Ctrl+F", zoomFit),
    i("zoomToggle", "zoomToggle", "Zoom toggle · Shift+Z", zoomToggle),
  );
  // What the recording takes sound from is the mixer, in the panel under the tracks.
  setupButton = button("aw-setup", `${ICONS.mic}<span class="aw-setup-name">${mixSummary()}</span>`, "The mixer: the devices and programs a recording takes sound from", () => host.openDock("mixer"));
  setupButton.dataset.id = "aw-setup";
  onMixChange(() => setSetupName(mixSummary()));
  const fxButton = make("effects", "aw-btn fx", `${ICONS.effects}<span>Effects</span>`, "Effects for the selection: select audio first", () => toggleEffects());
  fxButton.setAttribute("aria-haspopup", "dialog");
  // The mixer is a tab of the panel below, so the bar needs no button for it.
  cpuNode = el("span", "aw-cpu", "CPU");
  cpuNode.title = "The engine could not keep up: the sound dropped out. Fewer live effects, or a larger buffer, help.";
  cpuNode.hidden = true;
  // The zoom controls sit at the left end of the overview strip, under the tracks.
  zoomGroup = zoom;
  // Effects at the far right; the dropout warning just before it.
  // The file actions (Save clip, or a timeline clip's Replace and Add) sit before Effects.
  fileSlot = el("div", "aw-fileslot");
  fileSlot.setAttribute("role", "group");
  fileSlot.setAttribute("aria-label", "File");
  dirtyDot = el("span", "aw-dirty-dot");
  dirtyDot.hidden = true;
  dirtyDot.setAttribute("aria-label", "Unsaved changes");
  bar.append(transport, tools, edit, el("div", "aw-spacer"), dirtyDot, fileSlot, cpuNode, group("fx", "Effects", fxButton));
  return bar;
}

// ---------------------------------------------------------------- effects popover

let fxPop: HTMLElement | null = null;
let fxClose: (() => void) | null = null;

/** Opens or closes the small searchable list of effects under its toolbar button. */
function toggleEffects(): void {
  if (!fxPop) return;
  if (fxClose) return fxClose();
  if (buttons.effects?.getAttribute("aria-disabled") === "true") return toast("Select audio first: drag across a track, then pick an effect", "bad");
  const anchor = buttons.effects!;
  const pop = fxPop;
  pop.hidden = false;
  const place = () => {
    const at = anchor.getBoundingClientRect();
    const box = pop.getBoundingClientRect();
    pop.style.left = `${clamp(at.left, 8, window.innerWidth - box.width - 8)}px`;
    pop.style.top = `${at.bottom + 6}px`;
  };
  place();
  anchor.setAttribute("aria-expanded", "true");
  const onDown = (event: PointerEvent) => {
    if (!pop.contains(event.target as Node) && !anchor.contains(event.target as Node)) close();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close();
    anchor.focus();
  };
  const close = () => {
    pop.hidden = true;
    anchor.setAttribute("aria-expanded", "false");
    window.removeEventListener("pointerdown", onDown, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", place);
    fxClose = null;
  };
  window.addEventListener("pointerdown", onDown, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("resize", place);
  fxClose = close;
  pop.querySelector<HTMLInputElement>(".aw-fx-search")?.focus();
}

// ---------------------------------------------------------------- saving an Untitled project

/** Asks for a file name in a small prompt under the project title. Answers null when cancelled. */
function askName(title: string, suggestion: string): Promise<string | null> {
  return new Promise((resolve) => {
    const box = el("form", "aw-ask");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", title);
    const input = el("input", "aw-ask-input");
    input.value = suggestion;
    input.spellcheck = false;
    input.setAttribute("aria-label", "File name");
    const cancel = button("aw-btn", "Cancel", "Keep the project unsaved", () => finish(null));
    const ok = el("button", "aw-btn primary", "Save");
    ok.type = "submit";
    box.append(el("span", "aw-ask-label", title), input, cancel, ok);
    const finish = (answer: string | null) => {
      box.remove();
      window.removeEventListener("pointerdown", onDown, true);
      resolve(answer);
    };
    const onDown = (event: PointerEvent) => {
      if (!box.contains(event.target as Node)) finish(null);
    };
    box.addEventListener("submit", (event) => {
      event.preventDefault();
      const name = input.value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "").replace(/\.(mp3|wav)$/i, "").trim().slice(0, 80);
      if (!name) return input.focus();
      finish(name);
    });
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") finish(null);
    });
    projectPanel.append(box);
    window.addEventListener("pointerdown", onDown, true);
    input.focus();
    input.select();
  });
}

/** Saves an Untitled project into the audio folder under a name the user gives. */
async function saveUntitled(format: "mp3" | "wav"): Promise<boolean> {
  const folder = host.audioFolder().replace(/[\\/]+$/, "");
  if (!folder) {
    toast("The audio folder is not known yet; try again in a moment", "bad");
    return false;
  }
  const stamp = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  const name = await askName(`Save as ${format.toUpperCase()} in ${fileName(folder)}`, `Project ${stamp.getFullYear()}-${two(stamp.getMonth() + 1)}-${two(stamp.getDate())} ${two(stamp.getHours())}.${two(stamp.getMinutes())}`);
  if (!name || !doc) return false;
  busy++;
  root.classList.add("busy");
  toast(`Saving ${format.toUpperCase()}…`);
  try {
    const written = await bridge.audioDocSaveAs(`${folder}\\${name}.${format}`, format);
    if (doc) {
      doc.path = written;
      doc.name = fileName(written).replace(/\.[^.]+$/, "");
      doc.dirty = false;
    }
    keep("record.aw.project", written);
    rememberRecent(written);
    toast(`Saved ${fileName(written)}`, "good");
    host.saved(written);
    return true;
  } catch (error) {
    toast(`Could not save: ${reason(error)}`, "bad");
    return false;
  } finally {
    busy--;
    if (!busy) root.classList.remove("busy");
    refreshControls();
  }
}

// ---------------------------------------------------------------- own tracks of the mixer

/** Own-track files of the mixer that came with the current recording. */
let ownTracks: MixerTrack[] = [];

/** Brings each own-track file in as a track named after its source, at the place of the recording. */
async function importOwnTracks(tracks: MixerTrack[], at: number, mixTrack: number | null): Promise<void> {
  if (!tracks.length) return;
  if (!doc) await openProject("", false);
  let next: AudioDocInfo | null = null;
  const made: number[] = [];
  try {
    for (const track of tracks) {
      next = await bridge.audioDocEdit({ kind: "importFile", path: track.path, track: null, at });
      const id = next.made[0];
      if (id === undefined) continue;
      next = await bridge.audioDocEdit({ kind: "setTrack", track: id, name: track.name });
      made.push(id);
    }
    // The sources are now tracks of their own; the mix of them stays, muted, so nothing plays twice.
    if (mixTrack !== null && made.length) next = await bridge.audioDocEdit({ kind: "setTrack", track: mixTrack, mute: true });
  } catch (error) {
    toast(`Could not bring the source tracks in: ${reason(error)}`, "bad");
  }
  if (!next) return;
  // One step per import and rename, and one for the mute, as the engine counts them; each in the folder of its track.
  tracks.slice(0, made.length).forEach((track, i) => {
    pushStep(`Source track ${track.name}`, made[i] ?? null);
    pushStep(`Name ${track.name}`, made[i] ?? null);
  });
  if (mixTrack !== null && made.length) pushStep("Mute the mix", mixTrack);
  applyInfo(next, true);
  toast(made.length === 1 ? `${tracks[0]!.name} came in as its own track` : `${made.length} source tracks came in${mixTrack !== null ? "; the mix track is muted" : ""}`, "good");
}

function buildSelectionBar(): HTMLElement {
  const bar = el("div", "aw-selbar");
  const item = (label: string, ...nodes: (HTMLElement | string)[]) => {
    const node = el("label", "aw-sel-item");
    node.append(el("span", "aw-sel-label", label), ...nodes);
    return node;
  };
  rateNode = el("span", "aw-sel-value");
  const snapButton = button("aw-chip", "Snap", "Snap the selection to the ruler grid", toggleSnap);
  buttons.snap = snapButton;
  const field = (name: "start" | "end" | "length") => {
    const input = el("input", "aw-time");
    input.spellcheck = false;
    input.title = "hh:mm:ss.mmm · Enter applies, arrows step by 10 ms";
    const apply = () => {
      const seconds = parseTime(input.value);
      if (seconds === null) return refreshControls();
      const frame = Math.round(seconds * rate());
      if (name === "start") setSelection(frame, Math.max(frame, selEnd));
      else if (name === "end") setSelection(Math.min(selStart, frame), frame);
      else setSelection(selStart, selStart + frame);
      ensureVisible(name === "start" ? selStart : selEnd);
    };
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        apply();
        input.blur();
      } else if (event.key === "Escape") {
        refreshControls();
        input.blur();
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const now = parseTime(input.value) ?? 0;
        input.value = hms(Math.max(0, now + (event.key === "ArrowUp" ? 0.01 : -0.01)));
        apply();
      }
    });
    input.addEventListener("change", apply);
    fields[name] = input;
    return input;
  };
  positionNode = el("span", "aw-sel-value aw-pos");
  bar.append(
    item("Project rate", rateNode),
    snapButton,
    el("span", "aw-sep"),
    item("Start", field("start")),
    item("End", field("end")),
    item("Length", field("length")),
    el("span", "aw-sep"),
    item("Audio position", positionNode),
    el("span", "aw-spacer"),
    el("span", "aw-hint", "Drag to select · Ctrl+wheel zooms · Shift+wheel scrolls"),
  );
  return bar;
}

/** Builds the workspace into its element. Called once at the start. */
export function setupWorkspace(element: HTMLElement, programHost: WorkspaceHost, dock: { effects: HTMLElement; history: HTMLElement; chain?: HTMLElement; chainCount?: HTMLElement }): void {
  host = programHost;
  bridge = host.bridge;
  root = element;
  for (const name of Object.keys(colors) as (keyof typeof colors)[]) {
    colors[name] = css(`--${name}`, colors[name]);
  }
  root.classList.add("aw");
  root.style.setProperty("--aw-head", `${HEAD_W}px`);
  root.dataset.tool = tool;
  toolbar = buildToolbar();

  const project = el("div", "panel cyan aw-project");
  projectPanel = project;
  const view = el("div", "aw-view");
  const rulerRow = el("div", "aw-ruler-row");
  // The header column's top corner: the audio position, and a + that adds a track.
  const corner = el("div", "aw-corner aw-clock");
  rulerCorner = el("span", "aw-clock-text");
  rulerCorner.title = "Audio position";
  const addCorner = button("aw-add-corner", ICONS.plus, "Add a track: mono, stereo or labels", (event) => popMenu(event.currentTarget as HTMLElement, addTrackMenu()));
  corner.append(rulerCorner, addCorner);
  rulerCanvas = el("canvas", "aw-ruler");
  rulerCanvas.title = "Click to place the cursor, drag to select";
  rulerRow.append(corner, rulerCanvas);
  tracksNode = el("div", "aw-tracks");
  // Under the last track: + Add track, in the header column.
  addRow = el("div", "aw-addrow");
  const addButton = button("aw-addtrack", `${ICONS.plus}<span>Add track</span>`, "Add a track: mono, stereo or labels", (event) => popMenu(event.currentTarget as HTMLElement, addTrackMenu()));
  addRow.append(addButton);
  tracksNode.append(addRow);
  emptyNode = el("div", "aw-empty");
  tracksNode.append(emptyNode);
  playhead = el("div", "aw-playhead");
  playhead.hidden = true;
  recHead = el("div", "aw-rechead");
  recHead.hidden = true;
  view.append(rulerRow, tracksNode, playhead, recHead);
  overviewRow = el("div", "aw-over-row");
  overviewCanvas = el("canvas", "aw-over");
  overviewCanvas.title = "The whole project: click to centre the view there";
  const overviewArea = el("div", "aw-over-area");
  overviewWindow = el("div", "aw-over-win");
  overviewWindow.title = "The visible part: drag it to move the view, drag its edges to zoom";
  for (const side of ["left", "right"]) {
    const grip = el("span", `aw-over-grip ${side}`);
    grip.dataset.side = side;
    grip.title = "Drag to zoom: how much of the project shows";
    overviewWindow.append(grip);
  }
  overviewArea.append(overviewCanvas, overviewWindow);
  const overviewCorner = el("div", "aw-corner aw-over-corner");
  overviewCorner.append(zoomGroup);
  overviewRow.append(overviewCorner, overviewArea);
  toastNode = el("div", "aw-toast");
  project.append(view, overviewRow, toastNode);
  selBar = buildSelectionBar();
  root.append(toolbar, project, selBar);

  // The dock pages.
  const search = el("input", "aw-fx-search");
  search.type = "search";
  search.placeholder = "Search effects";
  search.setAttribute("aria-label", "Search effects");
  search.spellcheck = false;
  search.addEventListener("input", () => {
    effectQuery = search.value;
    renderEffects();
  });
  search.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      search.value = "";
      effectQuery = "";
      renderEffects();
    }
  });
  effectsList = el("div", "aw-fx-list scroll");
  dock.effects.append(search, effectsList);
  fxPop = dock.effects;
  // Own tracks of the mixer come before the end of the recording; a late one comes in at once.
  onMixerTracks((mode, tracks) => {
    if (mode !== "audio") return;
    if (rec.phase !== "idle") ownTracks.push(...tracks);
    else void importOwnTracks(tracks, 0, null);
  });
  historyList = el("div", "aw-history scroll");
  dock.history.append(historyList);
  renderEffects();
  renderHistory();
  if (dock.chain) setupChain(chainHost(), dock.chain, dock.chainCount ?? null);
  listenEngine();

  setupPointer();
  setupEnvelopeMenu();
  setMenuAction("Controls", openControls);
  window.addEventListener("keydown", onKeyDown, true);
  const observer = new ResizeObserver(() => {
    measure();
    clampView();
    dirtyAll();
  });
  observer.observe(project);
  observer.observe(rulerCanvas);
  setAudioOpener((path) => void openProject(path).then(() => rememberRecent(path)));
  // The browser preview can try the clip round trip from the console.
  if (bridge.demo) (window as unknown as { __editClipAudio?: typeof editClipAudio }).__editClipAudio = editClipAudio;
  ready = true;
}

/** Called each time the audio screen renders: loads the project once, and keeps the controls current. */
export function showWorkspace(): void {
  if (!ready) return;
  if (!doc && !loading) {
    const last = store("record.aw.project", "");
    void openProject(last, false);
  }
  measure();
  refreshControls();
  requestDraw();
}

/** Opens a file as the project (from the Files panel). */
export function openInWorkspace(path: string): void {
  void openProject(path).then(() => rememberRecent(path));
}

/** Adds a file as a new track. */
export function importIntoWorkspace(path: string): void {
  void importFile(path);
}

/** The program's paint loop asks whether the meter of the toolbar shows. */
export function workspaceMeter(): HTMLCanvasElement | null {
  const meter = document.getElementById("aw-meter");
  return meter instanceof HTMLCanvasElement && meter.offsetParent !== null ? meter : null;
}

/** The device name on the setup button. */
export function setSetupName(name: string): void {
  const node = setupButton?.querySelector(".aw-setup-name");
  if (node) node.textContent = name;
}

// ---------------------------------------------------------------- the audio of a video timeline clip

/** True when the clip differs from how it came: an undo step past the trim, or a change of the mix. */
function clipChanged(): boolean {
  return Boolean(clipSession && (history.at !== 0 || clipSession.touched));
}

/** Ends the clip session: answers the video side, gives the toolbar its file actions back, and goes back to its screen. */
function endClip(result: ClipEditResult, goBack: boolean): void {
  const session = clipSession;
  if (!session) return;
  clipSession = null;
  renderFileSlot();
  session.resolve(result);
  if (goBack && location.hash.replace(/^#/, "") !== session.back) location.hash = session.back;
  // Done with the clip (saved, or cancelled by the user): the project of before comes back.
  if (goBack) void openProject(session.prior, false);
  refreshControls();
}

/** A file name from a clip name: the edits of one clip count up, never over one another. */
function clipEditPath(folder: string, name: string): string {
  const stem = (name.replace(/\.[^.\\/]+$/, "").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() || "clip").slice(0, 80);
  const used = new Set(store<string[]>("record.aw.clipEdits", []).map((p) => p.toLowerCase()));
  for (let n = 1; ; n++) {
    const path = `${folder}\\${stem}-audio-edit${n > 1 ? `-${n}` : ""}.wav`;
    if (!used.has(path.toLowerCase())) return path;
  }
}

/** Saves the clip's audio as a WAV beside the videos, and answers the timeline. */
async function finishClip(action: "replace" | "new"): Promise<void> {
  const session = clipSession;
  if (!session || session.busy || !doc) return;
  if (!audioTracks().length || !doc.frames) return toast("The clip has no audio left to save", "bad");
  if (rec.phase !== "idle") return toast("Stop the recording first", "bad");
  // The video folder is one the program reads from; the audio folder is the fallback.
  const folder = (host.videoFolder() || host.audioFolder()).replace(/[\\/]+$/, "");
  if (!folder) return toast("The video folder is not known yet; try again in a moment", "bad");
  session.busy = true;
  session.bar.classList.add("busy");
  stopPlay(true);
  toast("Saving the clip audio…");
  try {
    const written = await bridge.audioDocSaveAs(clipEditPath(folder, session.name), "wav");
    keep("record.aw.clipEdits", [...store<string[]>("record.aw.clipEdits", []), written].slice(-500));
    const seconds = doc.frames / doc.sampleRate;
    doc.path = written;
    doc.name = fileName(written).replace(/\.[^.]+$/, "");
    doc.dirty = false;
    toast(`${action === "replace" ? "Replaced the clip with" : "Added a new clip:"} ${fileName(written)}`, "good");
    endClip({ action, path: written, seconds }, true);
  } catch (error) {
    session.busy = false;
    session.bar.classList.remove("busy");
    toast(`Could not save the clip audio: ${reason(error)}`, "bad");
  }
}

/** Goes back to the timeline without changes; asks first when there are some. */
async function cancelClip(): Promise<void> {
  const session = clipSession;
  if (!session || session.busy) return;
  if (clipChanged()) {
    const answer = await confirmBox(`Discard your changes to the audio of ${session.name}? The clip on the timeline stays as it is.`, [
      { id: "keep", label: "Keep editing" },
      { id: "discard", label: "Discard", tone: "danger" },
    ]);
    if (answer !== "discard" || clipSession !== session) return;
  }
  stopPlay(true);
  endClip({ action: "cancel" }, true);
}

/**
 * The file actions at the right of the toolbar. For a clip from the video
 * timeline: its name, Cancel, Add as new clip and Replace clip. For a file
 * of its own: Save clip (a small choice of Save, Export as WAV, Export as
 * MP3) and Save as new clip. Rebuilt only when the kind changes; the
 * enabled states follow every refresh.
 */
function renderFileSlot(): void {
  if (!fileSlot) return;
  const kind = clipSession ? `clip:${clipSession.name}` : "file";
  if (fileSlot.dataset.kind !== kind) {
    fileSlot.dataset.kind = kind;
    fileSlot.replaceChildren();
    if (clipSession) {
      const name = el("span", "aw-slot-name");
      name.textContent = `Clip: ${clipSession.name}`;
      name.title = "Editing the audio of this clip from the video timeline";
      fileSlot.append(
        name,
        button("aw-filebtn dither neutral", "Cancel", "Go back to the timeline without changes", () => void cancelClip()),
        button("aw-filebtn dither add", "Add as new clip", "Save, and place it on a new audio track at the same time on the timeline", () => void finishClip("new")),
        button("aw-filebtn dither replace", "Replace clip", "Save, and put it in place of the clip on its track", () => void finishClip("replace")),
      );
    } else {
      const saveClip = button("aw-filebtn dither add", "Save clip", "Save, or export as WAV or MP3", (event) => {
        const has = audioTracks().length > 0;
        const changed = Boolean(doc?.dirty);
        popMenu(event.currentTarget as HTMLElement, [
          {
            label: doc?.path ? `Save ${sourceFormat()?.toUpperCase() ?? "MP3"}` : "Save…",
            key: "Ctrl+S",
            enabled: has && changed,
            title: changed ? (doc?.path ? `Over ${fileName(doc.path)}, in its own format` : "Name it, into the audio folder") : "Nothing has changed yet",
            run: () => void save(sourceFormat() ?? "mp3", false),
          },
          "separator",
          { label: "Export as WAV", enabled: has, title: "A new -edited WAV beside the file", run: () => void save("wav", true) },
          { label: "Export as MP3", enabled: has, title: "A new -edited MP3 beside the file", run: () => void save("mp3", true) },
        ]);
      });
      saveClip.dataset.role = "save";
      const copy = button("aw-filebtn dither neutral", "Save as new clip", "Save a copy under a new name, in the audio folder", () => void saveUntitled(sourceFormat() ?? "mp3"));
      copy.dataset.role = "copy";
      fileSlot.append(saveClip, copy);
    }
  }
  // Busy while a clip saves; Save as new clip only once something changed.
  const busyNow = Boolean(clipSession?.busy) || busy > 0;
  fileSlot.classList.toggle("busy", busyNow);
  const copy = fileSlot.querySelector<HTMLButtonElement>('[data-role="copy"]');
  if (copy) copy.disabled = !doc?.dirty || !audioTracks().length;
  const saveButton = fileSlot.querySelector<HTMLButtonElement>('[data-role="save"]');
  if (saveButton) saveButton.disabled = !audioTracks().length;
}

/**
 * Edits the audio of one clip of the video timeline here. The workspace
 * opens the file (an mp4 decodes to its first audio stream), trims it to the
 * clip's range, and starts its history there. A banner offers Replace clip,
 * Add as new clip and Cancel. Replace and Add save a WAV into the video folder
 * as "<name>-audio-edit[-n].wav" and go back to the screen the user came
 * from; the promise answers the action, the written path and its length in
 * seconds. Cancel answers { action: "cancel" }. Leaving by a tab keeps the
 * session; opening another file or a new project cancels it.
 */
export function editClipAudio(request: { path: string; inSeconds: number; outSeconds: number; name: string }): Promise<ClipEditResult> {
  return new Promise((resolve) => {
    void (async () => {
      if (!ready) return resolve({ action: "cancel" });
      if (rec.phase !== "idle") {
        host.say("Stop the audio recording first", "bad");
        return resolve({ action: "cancel" });
      }
      // A clip that waits is answered first: one session at a time.
      if (clipSession) endClip({ action: "cancel" }, false);
      const here = location.hash.replace(/^#/, "");
      // The project that was open comes back when the clip is done.
      const prior = doc ? doc.path : store("record.aw.project", "");
      const back = !here || /^\/?audio$/.test(here) ? "/video" : here;
      const name = request.name.trim() || fileName(request.path).replace(/\.[^.]+$/, "");
      if (!/^\/?audio$/.test(here)) location.hash = "/audio";
      const opened = await openProject(request.path, true, {
        title: `Clip ${name}`,
        prepare: async (info) => {
          const r = info.sampleRate;
          const start = clamp(Math.round(Math.min(request.inSeconds, request.outSeconds) * r), 0, info.frames);
          const end = clamp(Math.round(Math.max(request.inSeconds, request.outSeconds) * r), start, info.frames);
          const tracks = info.tracks.filter((t) => !isLabel(t)).map((t) => t.id);
          if (!tracks.length || end <= start) throw "the clip has no audio in its range";
          if (start === 0 && end >= info.frames) return info;
          return bridge.audioDocEdit({ kind: "trim", tracks, start, end });
        },
      });
      if (!opened) {
        if (location.hash.replace(/^#/, "") !== back) location.hash = back;
        return resolve({ action: "cancel" });
      }
      // The clip's actions take the file slot of the toolbar; the menus stay as they are.
      clipSession = { name, back, prior, resolve, touched: false, busy: false, bar: fileSlot! };
      renderFileSlot();
      setSelection(0, 0, []);
      refreshControls();
      measure();
      dirtyAll();
    })();
  });
}

// ---------------------------------------------------------------- the effect chains and the engine's events

function chainHost(): ChainHost {
  return {
    bridge,
    toast,
    rate,
    tracks: () => audioTracks(),
    focusTrack: () => focusTrack,
    setFocus: (id) => {
      focusTrack = id;
      dirtyAll();
    },
    playing: () => Boolean(playing),
    playSeconds: () => (playing ? playFrameNow() : selStart) / rate(),
    commit: async (track, chain, name) => (await run({ kind: "setEffects", track, effects: chain, name }, name)) !== null,
    invalidate: (id) => invalidateTrack(id),
    layout: () => {
      rowsKey = "";
      buildRows();
      dirtyAll();
    },
    draw: () => {
      dirtyPending();
      requestDraw();
    },
    frameToX,
    clientToFrame: (clientX) => viewStart + (clientX - laneLeft()) * spp,
    snapFrame,
    openPanel: () => host.openDock("chain"),
  };
}

/** The panel shows the chain of the focused track; it follows a new focus. */
function followFocus(): void {
  if (focusTrack === panelFocus) return;
  panelFocus = focusTrack;
  if (focusTrack !== null && !isLabel(trackById(focusTrack))) renderPanel();
}

/**
 * The engine's events for the live chains, when it sends them: its playhead,
 * the parts it has rendered again, and dropouts. Without them the page keeps
 * its own clock and refreshes the processed waveform after each change.
 */
function listenEngine(): void {
  const listen = bridge.on.bind(bridge) as unknown as (event: string, handler: (payload: unknown) => void) => void;
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  for (const name of ["audioPlayhead", "audioPosition", "audioDocPosition"]) {
    listen(name, (payload) => {
      const p = (payload ?? {}) as Record<string, unknown>;
      const seconds = num(p.seconds);
      const frame = num(p.frame) ?? (seconds !== null ? seconds * rate() : null);
      if (frame !== null) enginePlayhead = { frame, at: performance.now() };
    });
  }
  let renderTimer = 0;
  listen("audioRendered", (payload) => {
    const p = (payload ?? {}) as Record<string, unknown>;
    const track = num(p.track);
    if (track === null) return;
    engineRenders = true;
    const length = (trackById(track)?.frames ?? 0) / rate();
    let to = num(p.to) ?? Infinity;
    // Seconds by the contract; a value far past the length in seconds is read as frames.
    if (Number.isFinite(to) && to > length + 1) to /= rate();
    rendered(track, to);
    window.clearTimeout(renderTimer);
    renderTimer = window.setTimeout(() => invalidateTrack(track), 120);
  });
  for (const name of ["audioUnderrun", "audioXrun", "audioDropout"]) listen(name, () => warnCpu());
}

function warnCpu(): void {
  if (!cpuNode) return;
  cpuNode.hidden = false;
  window.clearTimeout(cpuTimer);
  cpuTimer = window.setTimeout(() => (cpuNode.hidden = true), 4000);
}

/** A soft moving sheen over the part of a lane that is still rendering. */
function drawShimmer(c: CanvasRenderingContext2D, fromX: number, w: number, h: number): void {
  const a = Math.max(0, fromX);
  if (a >= w) return;
  c.fillStyle = "rgb(12 12 12 / 0.28)";
  c.fillRect(a, 0, w - a, h);
  const period = 1400;
  const phase = (performance.now() % period) / period;
  const band = 140;
  const x = a + phase * (w - a + band) - band;
  const sheen = c.createLinearGradient(x, 0, x + band, 0);
  sheen.addColorStop(0, "rgb(65 214 224 / 0)");
  sheen.addColorStop(0.5, "rgb(65 214 224 / 0.16)");
  sheen.addColorStop(1, "rgb(65 214 224 / 0)");
  c.fillStyle = sheen;
  c.fillRect(Math.max(a, x), 0, Math.min(band, w - Math.max(a, x)), h);
  c.fillStyle = "rgb(226 232 240 / 0.55)";
  c.font = `10px ${colors.mono}`;
  c.textBaseline = "top";
  if (w - a > 90) c.fillText("rendering…", a + 6, 4);
}

/** Envelope points light under the pointer, and a right-click on one opens its menu. */
function setupEnvelopeMenu(): void {
  const rowOf = (target: EventTarget | null) => {
    const lane = (target as HTMLElement | null)?.closest?.(".aw-lane");
    return rows.find((r) => r.lane === lane && r.track && !isLabel(r.track));
  };
  tracksNode.addEventListener("pointermove", (event) => {
    const row = rowOf(event.target);
    const visible = row?.track && (row.track.envelope?.length || tool === "envelope" || tool === "multi");
    const index = row && visible ? envHit(row, event.clientX, event.clientY).index : -1;
    const next = row && index >= 0 ? { track: row.id, index } : null;
    if (next?.track === envHover?.track && next?.index === envHover?.index) return;
    const before = envHover;
    envHover = next;
    if (before) markTrack(before.track);
    if (next) markTrack(next.track);
  });
  tracksNode.addEventListener("contextmenu", (event) => {
    const row = rowOf(event.target);
    if (!row?.track || !row.track.envelope?.length) return;
    const { index } = envHit(row, event.clientX, event.clientY);
    if (index < 0) return;
    event.preventDefault();
    event.stopPropagation();
    envelopeMenu(row, index, { x: event.clientX, y: event.clientY });
  });
}

// ---------------------------------------------------------------- the Controls panel

/** One control of the Controls panel. */
interface ControlTile {
  section: string;
  group: string;
  label: string;
  about: string;
  icon: string;
  enabled: boolean;
  run: () => void;
}

const TILE_ICONS: Record<string, string> = {
  Transport: svg("M4 2.5v11l9.5-5.5z", true),
  Tracks: svg("M2 3.5h12M2 8h12M2 12.5h12M4.5 2v3M10 6.5v3M7 11v3"),
  Generate: svg("M1.5 8c1.5-5 3-5 4.5 0s3 5 4.5 0 2.5-4 4-2"),
  Effects: svg("M2 13.5l6-6M9.5 2.5v2M13.5 6.5h-2M12.3 3.7l-1.4 1.4M9 6.5l.5.5"),
  Analyze: svg("M2.5 13.5v-3M5.5 13.5v-7M8.5 13.5v-9M11.5 13.5v-5M14 13.5v-2"),
};

/** Menu entries as tiles: a submenu becomes a group of its own. */
function tilesOf(section: string, entries: MenuEntry[], group = section): ControlTile[] {
  const out: ControlTile[] = [];
  for (const entry of entries) {
    if (entry === "separator") continue;
    if (entry.submenu) {
      out.push(...tilesOf(section, entry.submenu(), entry.label));
      continue;
    }
    out.push({ section, group, label: entry.label.replace(/…$/, ""), about: entry.title || (entry.key ? `Keys: ${entry.key}` : ""), icon: TILE_ICONS[section] ?? "", enabled: entry.enabled !== false, run: () => entry.run?.() });
  }
  return out;
}

/** Every control of the workspace, grouped: transport options without a button, tracks, generators, effects, analysers. */
function allControls(): ControlTile[] {
  // The transport items that have buttons in the toolbar stay there.
  const onButtons = /^(Play|Stop|Play once|Loop play|Record new track|Record append|Pause|Resume|Stop recording|Clip)$/;
  const transport = tilesOf("Transport", workspaceMenu("Transport")).filter((tile) => !onButtons.test(tile.label));
  const tracks = tilesOf("Tracks", workspaceMenu("Tracks"));
  const catalogue = (section: string, list: EffectInfo[], kind: "effect" | "generate" | "analyze"): ControlTile[] =>
    list.map((info) => ({ section, group: kind === "effect" ? info.group : section, label: info.name, about: info.unavailable ?? info.about, icon: TILE_ICONS[section] ?? "", enabled: !info.unavailable, run: () => openCatalogue(info, kind) }));
  return [...transport, ...tracks, ...catalogue("Generate", generators, "generate"), ...catalogue("Effects", effects, "effect"), ...catalogue("Analyze", analyzers, "analyze")];
}

let controlsClose: (() => void) | null = null;

/** The full-screen panel of every control: searchable, grouped, with icons and a line on each. */
export function openControls(): void {
  if (controlsClose) return controlsClose();
  const top = Math.max(0, document.querySelector(".titlebar")?.getBoundingClientRect().bottom ?? 0);
  const shade = el("div", "aw-controls");
  shade.style.top = `${top}px`;
  shade.setAttribute("role", "dialog");
  shade.setAttribute("aria-label", "Controls");
  const head = el("div", "aw-controls-head");
  const search = el("input", "aw-controls-search");
  search.type = "search";
  search.placeholder = "Search every control: effects, generators, tracks, transport…";
  search.spellcheck = false;
  search.setAttribute("aria-label", "Search the controls");
  const close = button("aw-btn", "Close", "Close · Esc", () => done());
  const hint = el("span", "aw-controls-hint");
  hint.textContent = hasRange() ? `Effects act on the selection (${hms((selEnd - selStart) / rate())})` : "Select audio first for effects and analysers; generators write at the cursor";
  head.append(el("span", "aw-controls-title", "Controls"), search, hint, close);
  const body = el("div", "aw-controls-body");
  shade.append(head, body);
  document.body.append(shade);
  const tiles = allControls();
  const render = () => {
    const q = search.value.trim().toLowerCase();
    body.replaceChildren();
    const shown = tiles.filter((t) => !q || `${t.label} ${t.about} ${t.group} ${t.section}`.toLowerCase().includes(q));
    const sections = [...new Set(shown.map((t) => t.section))];
    for (const section of sections) {
      const box = el("section", "aw-controls-section");
      const title = el("h3", "aw-controls-section-title");
      title.innerHTML = TILE_ICONS[section] ?? "";
      title.append(section);
      box.append(title);
      const inSection = shown.filter((t) => t.section === section);
      for (const group of [...new Set(inSection.map((t) => t.group))]) {
        if (group !== section) box.append(el("h4", "aw-controls-group", group));
        const grid = el("div", "aw-controls-grid");
        for (const tile of inSection.filter((t) => t.group === group)) {
          const node = button(`aw-tile${tile.enabled ? "" : " off"}`, tile.icon, tile.about, () => {
            if (!tile.enabled) return;
            done();
            tile.run();
          });
          node.setAttribute("aria-disabled", String(!tile.enabled));
          const text = el("span", "aw-tile-text");
          text.append(el("span", "aw-tile-name", tile.label), el("span", "aw-tile-about", tile.about));
          node.append(text);
          grid.append(node);
        }
        box.append(grid);
      }
      body.append(box);
    }
    if (!shown.length) body.append(el("p", "aw-controls-none", "Nothing matches"));
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      done();
    } else if (event.key === "Enter" && event.target === search) {
      event.preventDefault();
      body.querySelector<HTMLButtonElement>(".aw-tile:not(.off)")?.click();
    } else event.stopPropagation();
  };
  const done = () => {
    shade.remove();
    window.removeEventListener("keydown", onKey, true);
    controlsClose = null;
  };
  search.addEventListener("input", render);
  window.addEventListener("keydown", onKey, true);
  controlsClose = done;
  render();
  search.focus();
}

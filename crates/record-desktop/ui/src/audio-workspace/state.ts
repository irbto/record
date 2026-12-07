// The audio workspace: the state of the page that its modules share.

import type { AudioDocInfo, Bridge, EnvelopePoint, MixerTrack, Save } from "../types";
import type { MenuEntry } from "../menu";
import type { EffectInfo } from "../audio-effects";
import { type Peaks, type Row, type Spectrogram, store, type Tool, type TrackView } from "./core";
import type { ClipEditResult } from "./clip";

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
export const selTracks = new Set<number>();
export const options = store("record.aw.options", { clipping: true, rms: true, autoScroll: true, follow: true, overview: true, extra: false, hidden: [] as string[] });
export const heights = new Map<number, number>();
export const collapsed = new Set<number>();
export const views = new Map<number, TrackView>();
export const peaks = new Map<number, Peaks>();
export const base = new Map<number, Peaks>();
export const inflight = new Set<string>();
export const spectra = new Map<number, Spectrogram>();

/**
 * The undo history: the name of each step, the track it belongs to (null:
 * several, or the project), the recorded file it brought in (null: none), and
 * where the document is. The three lists stay aligned.
 */
export const history = { steps: ["Opened"], owners: [null] as (number | null)[], files: [null] as (string | null)[], at: 0 };
/** The last known name of each track, so a folder keeps its name after the track goes. */
export const trackNames = new Map<number, string>();
/** Folders of the history that are folded. */
export const foldedSteps = new Set<number>();

/** A recording into the project. */
export const rec = {
  phase: "idle" as "idle" | "live" | "importing",
  mode: "new" as "new" | "append" | "over",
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
  intent: null as null | { mode: "new" | "append" | "over"; track: number | null; at: number },
};

export const colors = {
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
/** The narrowest the window box gets, in pixels. */
export const OVERVIEW_MIN = 30;
export const buttons: Record<string, HTMLButtonElement> = {};
export const fields: Record<"start" | "end" | "length", HTMLInputElement> = {} as never;

/** What the modules of the workspace read and write of the page. */
export const ws = {
  host: undefined as unknown as WorkspaceHost,
  bridge: undefined as unknown as Bridge,
  root: undefined as unknown as HTMLElement,
  ready: false,
  loading: false,
  doc: null as AudioDocInfo | null,
  version: 0,
  busy: 0,
  viewStart: 0,
  spp: 1000,
  laneWidth: 1,
  selStart: 0,
  selEnd: 0,
  spectral: null as { low: number; high: number } | null,
  focusTrack: null as number | null,
  tool: "select" as Tool,
  snap: store("record.aw.snap", false),
  overview: null as { version: number; width: number; data: Float32Array } | null,
  overviewBusy: false,
  rows: [] as Row[],
  /** The rows of the open automation lanes, each under its track. */
  laneRows: [] as HTMLElement[],
  /** The row of + Add track, under the last track. */
  addRow: null as HTMLElement | null,
  rowsKey: "",
  drawRequested: false,
  rulerDirty: true,
  playing: null as { from: number; to: number; at: number; loop: boolean } | null,
  playFrame: 0,
  playTimer: 0,
  loopOn: false,
  scrub: false,
  /** The audio of a video timeline clip being edited here, until the user replaces, adds or cancels. */
  clipSession: null as null | { name: string; back: string; prior: string; resolve(result: ClipEditResult): void; touched: boolean; busy: boolean; bar: HTMLElement },
  lastError: "",
  lastEffect: null as { info: EffectInfo; kind: "effect" | "generate" } | null,
  // dom
  toolbar: undefined as unknown as HTMLElement,
  /** The file actions of the toolbar. */
  fileSlot: null as HTMLElement | null,
  /** The panel of the tracks; the name of what is open shows in the window title instead. */
  projectPanel: undefined as unknown as HTMLElement,
  lastViewing: "",
  /** A small dot by the file actions while there are changes to save. */
  dirtyDot: null as HTMLElement | null,
  rulerCanvas: undefined as unknown as HTMLCanvasElement,
  rulerCorner: undefined as unknown as HTMLElement,
  tracksNode: undefined as unknown as HTMLElement,
  emptyNode: undefined as unknown as HTMLElement,
  overviewCanvas: undefined as unknown as HTMLCanvasElement,
  overviewRow: undefined as unknown as HTMLElement,
  /** The box of the visible window over the overview, and the zoom controls beside it. */
  overviewWindow: undefined as unknown as HTMLElement,
  zoomGroup: undefined as unknown as HTMLElement,
  playhead: undefined as unknown as HTMLElement,
  recHead: undefined as unknown as HTMLElement,
  toastNode: undefined as unknown as HTMLElement,
  selBar: undefined as unknown as HTMLElement,
  positionNode: undefined as unknown as HTMLElement,
  rateNode: undefined as unknown as HTMLElement,
  /** The warning that the engine could not keep up with the live effects. */
  cpuNode: undefined as unknown as HTMLElement,
  cpuTimer: 0,
  panelFocus: null as number | null,
  setupButton: undefined as unknown as HTMLButtonElement,
  effectsList: null as HTMLElement | null,
  historyList: null as HTMLElement | null,
  effectQuery: "",
  favourites: new Set<string>(store<string[]>("record.aw.favourites", ["amplify", "normalize", "compressor", "eqCurve", "noiseReduction"])),
  drawStroke: null as { track: number; channel: number; samples: Map<number, number>; last: number | null } | null,
  envDrag: null as { track: number; points: EnvelopePoint[]; index: number; row: Row } | null,
  engineRenders: false,
  fxPop: null as HTMLElement | null,
  fxClose: null as (() => void) | null,
  /** Own-track files of the mixer that came with the current recording. */
  ownTracks: [] as MixerTrack[],
};

import { desktopBridge } from "../bridge";
import { demoBridge } from "../demo";
import type { Bridge } from "../types";
import type { IconKey } from "./icons";
import type { MenuLevel } from "./menu";
import { defaultStyles } from "./model";
import type { Adjust, BaseOp, Blend, Filter, Handle, ImageEditorOptions, Kind, Point, Rect, Shape, Snap, Style, ToolId } from "./model";
import type { Drag } from "./pointer";

// The state of the open editor. One editor is open at a time, so its state is
// one object, `E`, that every module of the editor reads and writes. It is
// made anew by `newEditor` each time a picture is opened, and filled by the
// `init…` function of each module, in the order `openImageEditor` calls them.

/** What outlives one editor: whether one is open, and the bridge made when none is given. */
export const session = { open: false, fallbackBridge: null as Bridge | null };

/** The editor that is open. */
export let E: Editor;

/** Starts the state of a new editor. */
export function newEditor(path: string, options: ImageEditorOptions): void {
  E = { path, options } as Editor;
}

/**
 * Runs `run` with `editor` as the open one. Work that resumes later (after an
 * await, on the next frame) belongs to the editor that began it, even when
 * that one was closed and another opened meanwhile.
 */
export function within<T>(editor: Editor, run: () => T): T {
  const now = E;
  E = editor;
  try {
    return run();
  } finally {
    E = now;
  }
}

/** History: one step per change. The current state is `steps[cursor]`. */
export interface Step {
  label: string;
  icon: IconKey;
  /** The state after the step; kept once the editor moves away from it. */
  snap: Snap | null;
}
export const HISTORY_CAP = 100;

export interface Editor {
  bridge: Bridge;
  say: (text: string, tone?: "" | "good" | "bad") => void;
  returnFocus: HTMLElement | null;
  original: HTMLCanvasElement;
  ops: BaseOp[];
  baseCanvas: HTMLCanvasElement;
  baseId: number;
  baseMemo: Map<string, HTMLCanvasElement>;
  shapes: Shape[];
  adjust: Adjust;
  bgFilters: Filter[];
  selected: Set<number>;
  backgroundActive: boolean;
  nextId: number;
  version: number;
  versionCounter: number;
  savedVersion: number;
  steps: Step[];
  cursor: number;
  droppedSteps: number;
  lastRecord: { key: string; at: number; step: number; };
  styles: Record<Kind, Style>;
  nameCounts: Partial<Record<Kind, number>>;
  clipboard: Shape[];
  styleClip: { style: Style; filters: Filter[] } | null;
  pasteCount: number;
  ready: boolean;
  busy: boolean;
  maskEdit: number;
  previewBlend: Blend | null;
  pickColor: ((hex: string) => void) | null;
  zoom: number;
  panX: number;
  panY: number;
  tool: ToolId;
  spaceDown: boolean;
  altDown: boolean;
  hoverId: number;
  hoverHandle: Handle | null;
  editingId: number;
  editPre: Snap | null;
  cropRect: Rect | null;
  pointer: Point | null;
  filtered: HTMLCanvasElement;
  composite: HTMLCanvasElement;
  bgKey: string;
  compositeStale: boolean;
  layerCache: Map<number, { key: string; canvas: HTMLCanvasElement; x: number; y: number; }>;
  frameRequested: boolean;
  top: number;
  root: HTMLDivElement;
  bar: HTMLElement;
  fileBox: HTMLDivElement;
  nameNode: HTMLSpanElement;
  dirtyNode: HTMLSpanElement;
  sizeNode: HTMLSpanElement;
  undoButton: HTMLButtonElement;
  redoButton: HTMLButtonElement;
  historyGroup: HTMLDivElement;
  zoomLabel: HTMLButtonElement;
  zoomGroup: HTMLDivElement;
  actions: HTMLDivElement;
  copyButton: HTMLButtonElement;
  saveCopyButton: HTMLButtonElement;
  saveButton: HTMLButtonElement;
  toolStrip: HTMLElement;
  toolButtons: Map<ToolId, HTMLButtonElement>;
  swatch: HTMLDivElement;
  swatchStroke: HTMLSpanElement;
  swatchFill: HTMLSpanElement;
  stage: HTMLDivElement;
  view: HTMLCanvasElement;
  textBox: HTMLTextAreaElement;
  loading: HTMLDivElement;
  g: CanvasRenderingContext2D;
  side: HTMLElement;
  tabs: HTMLDivElement;
  panes: { properties: HTMLDivElement; layers: HTMLDivElement; adjust: HTMLDivElement; history: HTMLDivElement; };
  tabButtons: Map<"properties" | "layers" | "adjust" | "history", HTMLButtonElement>;
  activeTab: keyof Editor["panes"];
  status: HTMLElement;
  statusHint: HTMLSpanElement;
  statusInfo: HTMLSpanElement;
  statusPointer: HTMLSpanElement;
  dialog: HTMLElement | null;
  /** Takes the next key while new keys for a command are asked. */
  capture: ((event: KeyboardEvent) => void) | null;
  drag: Drag | null;
  panelKey: string;
  layersKey: string;
  historyKey: string;
  updaters: (() => void)[];
  dragLayer: number;
  renaming: number;
  renameFinish: ((keep: boolean) => void) | null;
  menus: MenuLevel[];
  menuKeyAt: number;
  picker: { node: HTMLElement; anchor: HTMLElement; close(): void } | null;
  gestures: number;
  observer: ResizeObserver;
  path: string;
  options: ImageEditorOptions;
}

export function initState(): void {
  E.bridge = E.options.bridge ?? (session.fallbackBridge ??= desktopBridge() ?? demoBridge());
  E.say = E.options.say;
  E.returnFocus = document.activeElement as HTMLElement | null;

  // ---- document state
  /** The picture as loaded. Every later bitmap is made from it by `ops`. */
  E.original = document.createElement("canvas");
  E.ops = [];
  E.baseCanvas = E.original;
  /** Counts each new bitmap, so caches can tell them apart. */
  E.baseId = 0;
  /** The last few bitmaps made from `ops`, newest last, so history jumps are quick. */
  E.baseMemo = new Map<string, HTMLCanvasElement>();
  E.shapes = [];
  E.adjust = { brightness: 0, contrast: 0, saturation: 0 };
  /** The filters of the Background layer. */
  E.bgFilters = [];
  E.selected = new Set<number>();
  /** The Background layer is the current layer. */
  E.backgroundActive = false;
  E.nextId = 1;
  E.version = 0;
  E.versionCounter = 0;
  E.savedVersion = 0;
  E.steps = [{ label: "Open", icon: "open", snap: null }];
  E.cursor = 0;
  E.droppedSteps = 0;
  E.lastRecord = { key: "", at: 0, step: -1 };
  E.styles = defaultStyles();
  E.nameCounts = {};
  E.clipboard = [];
  E.styleClip = null;
  E.pasteCount = 0;
  E.ready = false;
  E.busy = false;
  /** The shape whose mask is edited in the canvas, 0 for none. */
  E.maskEdit = 0;
  /** A blend mode shown while the pointer rests on it in a menu. */
  E.previewBlend = null;
  /** Set while the colour picker waits for a click on the picture. */
  E.pickColor = null;

  // ---- view state
  E.zoom = 1;
  E.panX = 0;
  E.panY = 0;
  E.tool = "select";
  E.spaceDown = false;
  E.altDown = false;
  E.hoverId = 0;
  E.hoverHandle = null;
  E.editingId = 0;
  E.editPre = null;
  E.cropRect = null;
  E.pointer = null;

  E.filtered = document.createElement("canvas");
  E.composite = document.createElement("canvas");
  E.bgKey = "";
  E.compositeStale = true;
  /** The rendered result of each layer, kept while its inputs stay the same. */
  E.layerCache = new Map<number, { key: string; canvas: HTMLCanvasElement; x: number; y: number }>();
  E.frameRequested = false;
  E.capture = null;
}

// The scene editor: the layers of the current profile in a full window, laid
// out as the image editor is. A top bar with the profile, undo, the zoom and
// Done; a tool strip at the left; the scene at the size of the recording in
// the middle, over the live picture; and a panel of pages at the right:
// Layers, Properties, Filters, Page and History.
//
// It edits the same scene model as the live dock, and saves as it goes, so
// the dock, the live viewer and the recording follow it. Undo keeps whole
// copies of the profile's layers, which are small. While a recording runs
// the scene is fixed, so the editor opens read-only.

import * as vdraw from "./vdraw";
import { token } from "./draw";
import { addFilter, addLayer, drawLayerAt, drawLayers, drawNow, duplicateLayer, filterKinds, inMinutes, placeOf, presets, profile, readPicture, save, scene } from "./scene";
import type { Filter, FilterKind, Layer, Rect } from "./scene";
import { listCameras, mediaStatus, putMedia, reloadMedia, resolutions, restartMedia } from "./media";
import { addMenu, icon, kindIcon, kindName, layerThumb, liveHost, menuOpen, pageFrames, popMenu, previewBox, recordBox } from "./live";
import type { MenuEntry, MenuItem } from "./live";

type Child = Node | string | null | false;
type Tool = "select" | "crop" | "hand";
type Tab = "layers" | "properties" | "filters" | "page" | "history";
type Background = "capture" | "solid" | "check";
type Side = "left" | "top" | "right" | "bottom";
interface Frac {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** What the pointer holds on the canvas. */
type Drag =
  | { kind: "move"; x0: number; y0: number; from: Map<string, Frac>; moved: boolean }
  | { kind: "resize"; handle: vdraw.FrameHandle; x0: number; y0: number; id: string; from: Frac; moved: boolean }
  | { kind: "crop"; handle: vdraw.FrameHandle; x0: number; y0: number; id: string; from: Record<Side, number>; moved: boolean }
  | { kind: "pan"; sx: number; sy: number; px: number; py: number; moved: boolean }
  | { kind: "marquee"; x0: number; y0: number; x1: number; y1: number; base: Set<string>; moved: boolean };

interface Step {
  label: string;
  json: string;
}

// ---- Icons: thin line icons on a 16 unit grid, as the dock's. ----

const extraIcons: Record<string, string> = {
  crop: '<path d="M4 1.5v10h10.5M1.5 4h10v10.5"/>',
  hand: '<path d="M5.5 8.5V4a1 1 0 0 1 2 0v3.5M7.5 7V3a1 1 0 0 1 2 0v4M9.5 7V4a1 1 0 0 1 2 0v4.5M11.5 8V6.5a1 1 0 0 1 2 0V10c0 2.6-1.8 4.5-4.3 4.5-1.8 0-3-.8-3.9-2.3L3.4 9.4a1 1 0 0 1 1.7-1z"/>',
  undo: '<path d="M5 3.5L2 6.5l3 3M2 6.5h7.5a3.5 3.5 0 0 1 0 7H7"/>',
  redo: '<path d="M11 3.5l3 3-3 3M14 6.5H6.5a3.5 3.5 0 0 0 0 7H9"/>',
  minus: '<path d="M3.5 8h9"/>',
  alignLeft: '<path d="M2.5 2v12M4.5 4h8v3h-8zM4.5 9h5v3h-5z"/>',
  alignCenter: '<path d="M8 2v12M3.5 4h9v3h-9zM5 9h6v3H5z"/>',
  alignRight: '<path d="M13.5 2v12M3.5 4h8v3h-8zM6.5 9h5v3h-5z"/>',
  alignTop: '<path d="M2 2.5h12M4 4.5v8h3v-8zM9 4.5v5h3v-5z"/>',
  alignMiddle: '<path d="M2 8h12M4 3.5v9h3v-9zM9 5v6h3V5z"/>',
  alignBottom: '<path d="M2 13.5h12M4 3.5v8h3v-8zM9 6.5v5h3v-5z"/>',
  distH: '<path d="M2 2v12M14 2v12M6 5h4v6H6z"/>',
  distV: '<path d="M2 2h12M2 14h12M5 6h6v4H5z"/>',
  history: '<path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v2.5H5M8 5v3l2 1.5"/>',
  open: '<path d="M2.5 3.5h11v9h-11zM2.5 10.5l3.5-3 3 2.5 2-1.5 2.5 2"/>',
  move: '<path d="M8 1.5v13M1.5 8h13M8 1.5L6.3 3.2M8 1.5l1.7 1.7M8 14.5l-1.7-1.7M8 14.5l1.7-1.7M1.5 8l1.7-1.7M1.5 8l1.7 1.7M14.5 8l-1.7-1.7M14.5 8l-1.7 1.7"/>',
  resize: '<path d="M2.5 9.5v4h4M13.5 6.5v-4h-4M2.5 13.5l5-5M13.5 2.5l-5 5"/>',
  page: '<rect x="2" y="1.5" width="12" height="13" rx="1"/><path d="M4.5 5h7M4.5 8h7M4.5 11h4"/>',
  sliders: '<path d="M2 4h7M12.5 4H14M2 8h2M7 8h7M2 12h9M14 12h0"/><circle cx="10.5" cy="4" r="1.5"/><circle cx="5.5" cy="8" r="1.5"/><circle cx="12.5" cy="12" r="1.5"/>',
  layers: '<path d="M8 1.5l6.5 3.5L8 8.5 1.5 5z"/><path d="M1.5 8L8 11.5 14.5 8M1.5 11L8 14.5 14.5 11"/>',
};

function ic(name: string): SVGSVGElement {
  const path = extraIcons[name];
  if (!path) return icon(name);
  const template = document.createElement("template");
  template.innerHTML = `<svg class="lic" viewBox="0 0 16 16" aria-hidden="true">${path}</svg>`;
  return template.content.firstElementChild as SVGSVGElement;
}

// ---- State. ----

const stored = <T>(key: string, fallback: T): T => {
  try {
    const value = localStorage.getItem(key);
    return value === null ? fallback : (JSON.parse(value) as T);
  } catch {
    return fallback;
  }
};
const store = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Kept for this session only.
  }
};

const ed = {
  open: false,
  root: null as HTMLElement | null,
  stage: null as HTMLElement | null,
  view: null as HTMLCanvasElement | null,
  over: null as HTMLCanvasElement | null,
  anchor: null as HTMLElement | null,
  panes: {} as Record<Tab, HTMLElement>,
  tabButtons: new Map<Tab, HTMLButtonElement>(),
  toolButtons: new Map<Tool, HTMLButtonElement>(),
  top: {} as { name: HTMLElement; facts: HTMLElement; undo: HTMLButtonElement; redo: HTMLButtonElement; zoom: HTMLButtonElement; lock: HTMLElement },
  status: {} as { hint: HTMLElement; pointer: HTMLElement; picked: HTMLElement },
  tool: "select" as Tool,
  tab: stored<Tab>("record.scene-editor.tab", "properties"),
  picked: new Set<string>(),
  zoom: 1,
  panX: 0,
  panY: 0,
  fit: true,
  background: stored<Background>("record.scene-editor.bg", "capture"),
  solid: stored("record.scene-editor.solid", "#1e293b"),
  closed: new Set(stored<string[]>("record.scene-editor.closed", [])),
  steps: [] as Step[],
  cursor: 0,
  last: { key: "", at: 0, step: -1 },
  checked: 0,
  drag: null as Drag | null,
  guides: { x: [] as number[], y: [] as number[] },
  hover: "",
  hoverHandle: null as vdraw.FrameHandle | null,
  space: false,
  pointer: null as { x: number; y: number } | null,
  panelKey: "",
  openFilter: "",
  renaming: "",
  dragRow: "",
  /** Fields that follow the model while it changes on the canvas. */
  live: [] as { input: HTMLInputElement; get: () => string }[],
  frame: 0,
  returnFocus: null as HTMLElement | null,
  checker: null as CanvasPattern | null,
};

export const sceneEditorOpen = () => ed.open;

const layers = () => profile().layers;
const byId = (id: string) => layers().find((one) => one.id === id) ?? null;
const primary = () => byId(scene.selected);
const pickedLayers = () => layers().filter((one) => ed.picked.has(one.id));
const locked = () => liveHost().recording().phase !== "idle";
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** The recorded area: the size the layers are placed in. */
function area(): { width: number; height: number } {
  const box = recordBox();
  return box && box.width > 0 && box.height > 0 ? { width: box.width, height: box.height } : { width: 1920, height: 1080 };
}

function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> } = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  return liveHost().h(tag, props, ...children);
}

/** A button; one with only an icon is named by its title. */
function btn(className: string, content: Child[], title: string, action: (event: MouseEvent) => void, options: { id?: string; disabled?: boolean; pressed?: boolean } = {}): HTMLButtonElement {
  const node = h("button", { type: "button", className, title, disabled: Boolean(options.disabled) }, ...content);
  if (options.id) node.dataset.id = options.id;
  if (!content.some((one) => typeof one === "string" || (one instanceof HTMLElement && one.tagName === "SPAN"))) node.setAttribute("aria-label", title.replace(/\s*\(.*\)$/, ""));
  if (options.pressed !== undefined) node.setAttribute("aria-pressed", String(options.pressed));
  node.addEventListener("click", (event) => {
    event.stopPropagation();
    action(event);
  });
  return node;
}
const iconBtn = (name: string, title: string, action: (event: MouseEvent) => void, options: { id?: string; disabled?: boolean; pressed?: boolean } = {}) => btn("se-ic", [ic(name)], title, action, options);

// ---- History. ----

const snapshot = () => JSON.stringify(profile().layers);

/**
 * Records the scene as a step named `label`. Changes with the same key in a
 * short time share one step, so a slider makes one step, not hundreds.
 */
function commit(label: string, key = ""): void {
  if (!ed.open) return;
  const json = snapshot();
  const top = ed.steps[ed.cursor];
  if (!top || json === top.json) return;
  const now = performance.now();
  if (key && ed.last.key === key && ed.last.step === ed.cursor && ed.cursor === ed.steps.length - 1 && ed.cursor > 0 && now - ed.last.at < 1200) {
    top.json = json;
    top.label = label;
    ed.last.at = now;
    return;
  }
  ed.steps.length = ed.cursor + 1;
  ed.steps.push({ label, json });
  ed.cursor++;
  while (ed.steps.length > 101) {
    ed.steps.shift();
    ed.cursor--;
  }
  ed.last = { key, at: now, step: ed.cursor };
}

function restore(json: string): void {
  profile().layers = JSON.parse(json) as Layer[];
  for (const id of [...ed.picked]) if (!byId(id)) ed.picked.delete(id);
  if (!byId(scene.selected)) scene.selected = [...ed.picked][0] ?? "";
  save();
  liveHost().render();
  renderPanel();
}

function jump(index: number): void {
  if (locked() || index < 0 || index >= ed.steps.length || index === ed.cursor) return;
  ed.cursor = index;
  ed.last.key = "";
  restore(ed.steps[index]!.json);
}
const undo = () => jump(ed.cursor - 1);
const redo = () => jump(ed.cursor + 1);

/** Changes the scene: applies, saves, records the step, and redraws the panel when asked. */
function edit(label: string, key: string, apply: () => void, rebuild = false): void {
  if (locked()) return;
  apply();
  save();
  commit(label, key);
  if (rebuild) {
    renderPanel();
    liveHost().render();
  }
}

// ---- Selection. ----

function pick(ids: string[], first?: string): void {
  ed.picked = new Set(ids);
  scene.selected = first ?? ids[ids.length - 1] ?? "";
  ed.renaming = "";
}

/** Keeps the picked set and the primary layer together, as the dock may change them. */
function syncPicked(): void {
  for (const id of [...ed.picked]) if (!byId(id)) ed.picked.delete(id);
  if (scene.selected && !byId(scene.selected)) scene.selected = "";
  if (scene.selected && !ed.picked.has(scene.selected)) ed.picked = new Set([scene.selected]);
  if (!scene.selected && ed.picked.size) scene.selected = [...ed.picked][0]!;
}

// ---- The view. ----

function stageSize(): { width: number; height: number } {
  return { width: ed.stage?.clientWidth ?? 0, height: ed.stage?.clientHeight ?? 0 };
}

function pageBox(): Rect {
  const a = area();
  return { x: ed.panX, y: ed.panY, width: a.width * ed.zoom, height: a.height * ed.zoom };
}

const toWorld = (x: number, y: number) => ({ x: (x - ed.panX) / ed.zoom, y: (y - ed.panY) / ed.zoom });
const screenRect = (layer: Layer) => placeOf(layer, pageBox());

function fitView(): void {
  const size = stageSize();
  const a = area();
  if (!size.width || !size.height) return;
  const zoom = Math.max(0.02, Math.min((size.width - 64) / a.width, (size.height - 64) / a.height));
  ed.zoom = zoom;
  ed.panX = Math.round((size.width - a.width * zoom) / 2);
  ed.panY = Math.round((size.height - a.height * zoom) / 2);
  ed.fit = true;
}

function setZoom(zoom: number, cx?: number, cy?: number): void {
  const size = stageSize();
  const x = cx ?? size.width / 2;
  const y = cy ?? size.height / 2;
  const world = toWorld(x, y);
  ed.zoom = clamp(zoom, 0.05, 8);
  ed.panX = x - world.x * ed.zoom;
  ed.panY = y - world.y * ed.zoom;
  ed.fit = false;
}

function setTool(tool: Tool): void {
  ed.tool = tool;
  for (const [id, node] of ed.toolButtons) node.setAttribute("aria-pressed", String(id === tool));
  updateStatus();
}

// ---- Painting. ----

function sizeCanvas(canvas: HTMLCanvasElement, width: number, height: number, ratio: number): CanvasRenderingContext2D {
  const [w, hh] = [Math.max(1, Math.round(width * ratio)), Math.max(1, Math.round(height * ratio))];
  if (canvas.width !== w || canvas.height !== hh) {
    canvas.width = w;
    canvas.height = hh;
  }
  const g = canvas.getContext("2d")!;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  return g;
}

function checker(g: CanvasRenderingContext2D): CanvasPattern | null {
  if (ed.checker) return ed.checker;
  const tile = document.createElement("canvas");
  tile.width = tile.height = 16;
  const t = tile.getContext("2d")!;
  t.fillStyle = "#2a313d";
  t.fillRect(0, 0, 16, 16);
  t.fillStyle = "#1b212b";
  t.fillRect(0, 0, 8, 8);
  t.fillRect(8, 8, 8, 8);
  ed.checker = g.createPattern(tile, "repeat");
  return ed.checker;
}

/** Draws the live picture of the recorded area, as the viewer shows it. */
function drawCapture(g: CanvasRenderingContext2D, box: Rect): boolean {
  const { source } = liveHost();
  const picture = source.picture;
  const preview = previewBox();
  const record = recordBox();
  if (!picture || !preview || !record) return false;
  const scale = picture.width / preview.width;
  g.imageSmoothingQuality = "high";
  g.drawImage(picture, (record.left - preview.left) * scale, (record.top - preview.top) * scale, record.width * scale, record.height * scale, box.x, box.y, box.width, box.height);
  return true;
}

function paint(): void {
  const { stage, view, over } = ed;
  if (!stage || !view || !over) return;
  const size = stageSize();
  if (!size.width || !size.height) return;
  if (ed.fit) fitView();
  const ratio = window.devicePixelRatio || 1;
  const g = sizeCanvas(view, size.width, size.height, ratio);
  const box = pageBox();
  // The page lifts off the ground with a soft shadow.
  g.save();
  g.shadowColor = "rgb(0 0 0 / 0.6)";
  g.shadowBlur = 28;
  g.shadowOffsetY = 8;
  g.fillStyle = "#07090c";
  g.fillRect(box.x, box.y, box.width, box.height);
  g.restore();
  g.save();
  g.beginPath();
  g.rect(box.x, box.y, box.width, box.height);
  g.clip();
  if (ed.background === "check") {
    g.fillStyle = checker(g) ?? "#1b212b";
    g.fillRect(box.x, box.y, box.width, box.height);
  } else if (ed.background === "solid") {
    g.fillStyle = ed.solid;
    g.fillRect(box.x, box.y, box.width, box.height);
  } else if (!drawCapture(g, box)) {
    g.fillStyle = "#4a5568";
    g.font = `12px ${getComputedStyle(document.body).fontFamily}`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("No live picture yet", box.x + box.width / 2, box.y + box.height / 2);
  }
  drawLayers(g, box, { ...drawNow(liveHost().recording().seconds), ghost: true });
  g.restore();
  // Pages that only preview show in frames over the picture, as on the viewer.
  pageFrames(view, box);
  paintOver(size.width, size.height, ratio, box);
}

const handlePoints = (r: Rect): [vdraw.FrameHandle, number, number][] => [
  ["nw", r.x, r.y], ["n", r.x + r.width / 2, r.y], ["ne", r.x + r.width, r.y], ["e", r.x + r.width, r.y + r.height / 2],
  ["se", r.x + r.width, r.y + r.height], ["s", r.x + r.width / 2, r.y + r.height], ["sw", r.x, r.y + r.height], ["w", r.x, r.y + r.height / 2],
];

function drawHandles(g: CanvasRenderingContext2D, r: Rect, tone: string): void {
  for (const [handle, x, y] of handlePoints(r)) {
    const big = ed.hoverHandle === handle;
    const half = big ? 5 : 4;
    g.fillStyle = big ? tone : "#0c0c0c";
    g.strokeStyle = tone;
    g.lineWidth = 1;
    g.fillRect(Math.round(x - half), Math.round(y - half), half * 2, half * 2);
    g.strokeRect(Math.round(x - half) + 0.5, Math.round(y - half) + 0.5, half * 2 - 1, half * 2 - 1);
  }
}

function tag(g: CanvasRenderingContext2D, text: string, x: number, y: number, tone: string, page: Rect): void {
  g.font = `600 11px ${getComputedStyle(document.body).fontFamily}`;
  const width = g.measureText(text).width + 10;
  const top = y - 20 >= page.y - 22 ? y - 20 : y + 4;
  g.fillStyle = tone;
  g.fillRect(Math.round(x), Math.round(top), width, 16);
  g.fillStyle = "#0c0c0c";
  g.textBaseline = "middle";
  g.textAlign = "left";
  g.fillText(text, Math.round(x) + 5, Math.round(top) + 8.5);
}

/** The crop of a layer as a rectangle on the screen. */
function cropRect(layer: Layer, filter: Filter | undefined): Rect {
  const r = screenRect(layer);
  const [l, t, rr, b] = [(filter?.left ?? 0) / 100, (filter?.top ?? 0) / 100, (filter?.right ?? 0) / 100, (filter?.bottom ?? 0) / 100];
  return { x: r.x + r.width * l, y: r.y + r.height * t, width: r.width * (1 - l - rr), height: r.height * (1 - t - b) };
}

const cropFilter = (layer: Layer) => layer.filters?.find((one) => one.kind === "crop");

function paintOver(width: number, height: number, ratio: number, page: Rect): void {
  const g = sizeCanvas(ed.over!, width, height, ratio);
  const cyan = token("--cyan") || "#41d6e0";
  const purple = token("--purple") || "#ac7aff";
  const amber = token("--amber") || "#f4b749";
  // The edge of the page.
  g.strokeStyle = "rgb(255 255 255 / 0.12)";
  g.lineWidth = 1;
  g.strokeRect(Math.round(page.x) - 0.5, Math.round(page.y) - 0.5, Math.round(page.width) + 1, Math.round(page.height) + 1);
  const hover = byId(ed.hover);
  if (hover && !ed.picked.has(hover.id) && !ed.drag) {
    const r = screenRect(hover);
    g.strokeStyle = "rgb(65 214 224 / 0.55)";
    g.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.round(r.width) - 1, Math.round(r.height) - 1);
  }
  const picked = pickedLayers();
  const main = primary();
  for (const layer of picked) {
    const r = screenRect(layer);
    g.setLineDash(layer.locked || !layer.visible ? [3, 3] : []);
    g.strokeStyle = layer.id === scene.selected ? purple : "rgb(172 122 255 / 0.65)";
    g.lineWidth = layer.id === scene.selected ? 1.5 : 1;
    g.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.round(r.width) - 1, Math.round(r.height) - 1);
  }
  g.setLineDash([]);
  if (picked.length > 1) {
    const bounds = boundsOf(picked);
    const r = placeOf({ ...bounds } as Layer, page);
    g.setLineDash([5, 4]);
    g.strokeStyle = "rgb(172 122 255 / 0.5)";
    g.lineWidth = 1;
    g.strokeRect(Math.round(r.x) - 3.5, Math.round(r.y) - 3.5, Math.round(r.width) + 7, Math.round(r.height) + 7);
    g.setLineDash([]);
  }
  if (main && main.visible) {
    const r = screenRect(main);
    if (ed.tool === "crop" && picked.length === 1) {
      // The crop: what is trimmed darkens, and its edges take handles.
      const c = cropRect(main, cropFilter(main));
      g.fillStyle = "rgb(0 0 0 / 0.55)";
      g.beginPath();
      g.rect(r.x, r.y, r.width, r.height);
      g.rect(c.x, c.y, c.width, c.height);
      g.fill("evenodd");
      g.setLineDash([4, 3]);
      g.strokeStyle = "rgb(244 183 73 / 0.6)";
      g.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.round(r.width) - 1, Math.round(r.height) - 1);
      g.setLineDash([]);
      g.strokeStyle = amber;
      g.lineWidth = 1.5;
      g.strokeRect(Math.round(c.x) + 0.5, Math.round(c.y) + 0.5, Math.round(c.width) - 1, Math.round(c.height) - 1);
      if (!main.locked && !locked()) drawHandles(g, c, amber);
      const f = cropFilter(main);
      tag(g, f ? `Crop ${Math.round(f.left ?? 0)} ${Math.round(f.top ?? 0)} ${Math.round(f.right ?? 0)} ${Math.round(f.bottom ?? 0)} %` : "Drag an edge to crop", c.x, c.y, amber, page);
    } else if (picked.length === 1) {
      if (!main.locked && !locked() && ed.tool === "select") drawHandles(g, r, purple);
      const a = area();
      const sizeText = ed.drag && ed.drag.kind !== "pan" && ed.drag.kind !== "marquee" ? `${Math.round(main.w * a.width)} × ${Math.round(main.h * a.height)}  ${Math.round(main.x * a.width)}, ${Math.round(main.y * a.height)}` : main.name;
      tag(g, sizeText, r.x, r.y, purple, page);
    }
  }
  // Snap guides across the page.
  g.strokeStyle = "rgb(247 75 103 / 0.85)";
  g.lineWidth = 1;
  g.setLineDash([4, 3]);
  for (const x of ed.guides.x) {
    const sx = Math.round(page.x + x * page.width) + 0.5;
    g.beginPath();
    g.moveTo(sx, Math.min(page.y, 0));
    g.lineTo(sx, Math.max(page.y + page.height, height));
    g.stroke();
  }
  for (const y of ed.guides.y) {
    const sy = Math.round(page.y + y * page.height) + 0.5;
    g.beginPath();
    g.moveTo(Math.min(page.x, 0), sy);
    g.lineTo(Math.max(page.x + page.width, width), sy);
    g.stroke();
  }
  g.setLineDash([]);
  const drag = ed.drag;
  if (drag?.kind === "marquee" && drag.moved) {
    const [x0, y0, x1, y1] = [Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1), Math.max(drag.x0, drag.x1), Math.max(drag.y0, drag.y1)];
    const sx = ed.panX + x0 * ed.zoom;
    const sy = ed.panY + y0 * ed.zoom;
    g.fillStyle = "rgb(65 214 224 / 0.08)";
    g.fillRect(sx, sy, (x1 - x0) * ed.zoom, (y1 - y0) * ed.zoom);
    g.strokeStyle = cyan;
    g.strokeRect(Math.round(sx) + 0.5, Math.round(sy) + 0.5, Math.round((x1 - x0) * ed.zoom), Math.round((y1 - y0) * ed.zoom));
  }
}

// ---- Geometry of layers. ----

function boundsOf(list: Layer[]): Frac {
  const x = Math.min(...list.map((one) => one.x));
  const y = Math.min(...list.map((one) => one.y));
  return { x, y, w: Math.max(...list.map((one) => one.x + one.w)) - x, h: Math.max(...list.map((one) => one.y + one.h)) - y };
}

/** The topmost layer under a point of the screen that the pointer may take. */
function layerUnder(x: number, y: number): Layer | null {
  for (const layer of layers()) {
    if (!layer.visible || layer.locked) continue;
    const r = screenRect(layer);
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return layer;
  }
  return null;
}

/** Where a moving set of edges may snap: the page, its centre, and the other layers. */
function snapTargets(skip: Set<string>): { xs: number[]; ys: number[] } {
  const xs = [0, 0.5, 1];
  const ys = [0, 0.5, 1];
  for (const layer of layers()) {
    if (!layer.visible || skip.has(layer.id)) continue;
    xs.push(layer.x, layer.x + layer.w / 2, layer.x + layer.w);
    ys.push(layer.y, layer.y + layer.h / 2, layer.y + layer.h);
  }
  return { xs, ys };
}

/** The nearest snap of some edges to the targets, within `reach`: the shift and the line. */
function nearest(edges: number[], targets: number[], reach: number): { shift: number; at: number } | null {
  let best: { shift: number; at: number } | null = null;
  for (const edge of edges) {
    for (const target of targets) {
      const shift = target - edge;
      if (Math.abs(shift) <= reach && (!best || Math.abs(shift) < Math.abs(best.shift))) best = { shift, at: target };
    }
  }
  return best;
}

// ---- The pointer on the canvas. ----

function cropHit(layer: Layer, x: number, y: number): vdraw.FrameHandle | null {
  return vdraw.frameHit(cropRect(layer, cropFilter(layer)), x, y);
}

function updateCursor(x: number, y: number): void {
  const over = ed.over!;
  ed.hover = "";
  ed.hoverHandle = null;
  if (ed.tool === "hand" || ed.space) {
    over.style.cursor = ed.drag?.kind === "pan" ? "grabbing" : "grab";
    return;
  }
  const main = primary();
  const editable = main && main.visible && !main.locked && !locked() && ed.picked.size === 1;
  if (ed.tool === "crop" && editable) {
    const handle = cropHit(main, x, y);
    if (handle) {
      ed.hoverHandle = handle === "move" ? null : handle;
      over.style.cursor = vdraw.handleCursors[handle];
      return;
    }
  }
  if (ed.tool === "select" && editable) {
    const handle = vdraw.frameHit(screenRect(main), x, y);
    if (handle && handle !== "move") {
      ed.hoverHandle = handle;
      over.style.cursor = vdraw.handleCursors[handle];
      return;
    }
  }
  const under = layerUnder(x, y);
  ed.hover = under?.id ?? "";
  over.style.cursor = under ? (locked() ? "pointer" : "move") : "default";
}

function startCrop(layer: Layer, handle: vdraw.FrameHandle, x: number, y: number): void {
  const filter = cropFilter(layer);
  ed.drag = { kind: "crop", handle, x0: x, y0: y, id: layer.id, from: { left: filter?.left ?? 0, top: filter?.top ?? 0, right: filter?.right ?? 0, bottom: filter?.bottom ?? 0 }, moved: false };
}

function onPointerDown(event: PointerEvent): void {
  const over = ed.over!;
  const { x, y } = vdraw.pointerAt(over, event);
  over.focus({ preventScroll: true });
  if (event.button === 1 || (event.button === 0 && (ed.tool === "hand" || ed.space))) {
    ed.drag = { kind: "pan", sx: x, sy: y, px: ed.panX, py: ed.panY, moved: false };
    over.setPointerCapture(event.pointerId);
    event.preventDefault();
    updateCursor(x, y);
    return;
  }
  if (event.button === 2) {
    const under = layerUnder(x, y);
    if (under) {
      if (!ed.picked.has(under.id)) pick([under.id]);
      else scene.selected = under.id;
      showLayerMenu(under, event.clientX, event.clientY);
    }
    return;
  }
  if (event.button !== 0) return;
  const world = toWorld(x, y);
  const main = primary();
  const editable = main && main.visible && !main.locked && !locked() && ed.picked.size === 1;
  if (ed.tool === "crop" && editable) {
    const handle = cropHit(main, x, y);
    if (handle) {
      startCrop(main, handle, world.x, world.y);
      over.setPointerCapture(event.pointerId);
      return;
    }
  }
  if (ed.tool === "select" && editable) {
    const handle = vdraw.frameHit(screenRect(main), x, y);
    if (handle && handle !== "move") {
      ed.drag = { kind: "resize", handle, x0: world.x, y0: world.y, id: main.id, from: { x: main.x, y: main.y, w: main.w, h: main.h }, moved: false };
      over.setPointerCapture(event.pointerId);
      return;
    }
  }
  const under = layerUnder(x, y);
  if (under) {
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      const next = new Set(ed.picked);
      if (next.has(under.id)) next.delete(under.id);
      else next.add(under.id);
      pick([...next], next.has(under.id) ? under.id : [...next][0]);
      if (!next.has(under.id)) return;
    } else if (!ed.picked.has(under.id)) pick([under.id]);
    else scene.selected = under.id;
    if (ed.tool === "crop") return;
    if (!locked()) {
      const from = new Map<string, Frac>();
      for (const layer of pickedLayers()) if (!layer.locked) from.set(layer.id, { x: layer.x, y: layer.y, w: layer.w, h: layer.h });
      ed.drag = { kind: "move", x0: world.x, y0: world.y, from, moved: false };
      over.setPointerCapture(event.pointerId);
    }
    return;
  }
  // A drag over the empty page draws a box that picks.
  const base = event.shiftKey || event.ctrlKey ? new Set(ed.picked) : new Set<string>();
  if (!base.size) pick([]);
  ed.drag = { kind: "marquee", x0: world.x, y0: world.y, x1: world.x, y1: world.y, base, moved: false };
  over.setPointerCapture(event.pointerId);
}

function onPointerMove(event: PointerEvent): void {
  const over = ed.over!;
  const { x, y } = vdraw.pointerAt(over, event);
  const world = toWorld(x, y);
  const a = area();
  ed.pointer = { x: world.x, y: world.y };
  const drag = ed.drag;
  if (!drag) {
    updateCursor(x, y);
    return;
  }
  ed.guides = { x: [], y: [] };
  const snaps = !(event.ctrlKey || event.metaKey);
  const reachX = 6 / (ed.zoom * a.width);
  const reachY = 6 / (ed.zoom * a.height);
  switch (drag.kind) {
    case "pan":
      ed.panX = drag.px + (x - drag.sx);
      ed.panY = drag.py + (y - drag.sy);
      ed.fit = false;
      drag.moved = true;
      return;
    case "marquee": {
      drag.x1 = world.x;
      drag.y1 = world.y;
      drag.moved = drag.moved || Math.abs(drag.x1 - drag.x0) * ed.zoom > 3 || Math.abs(drag.y1 - drag.y0) * ed.zoom > 3;
      if (!drag.moved) return;
      const [x0, y0, x1, y1] = [Math.min(drag.x0, drag.x1) / a.width, Math.min(drag.y0, drag.y1) / a.height, Math.max(drag.x0, drag.x1) / a.width, Math.max(drag.y0, drag.y1) / a.height];
      const inside = layers().filter((one) => one.visible && !one.locked && one.x < x1 && one.x + one.w > x0 && one.y < y1 && one.y + one.h > y0).map((one) => one.id);
      const ids = [...new Set([...drag.base, ...inside])];
      ed.picked = new Set(ids);
      scene.selected = ids.includes(scene.selected) ? scene.selected : (ids[0] ?? "");
      return;
    }
    case "move": {
      let dx = (world.x - drag.x0) / a.width;
      let dy = (world.y - drag.y0) / a.height;
      if (!drag.moved && Math.hypot(dx * a.width, dy * a.height) * ed.zoom < 3) return;
      drag.moved = true;
      if (event.shiftKey) {
        // Shift keeps the move on one axis.
        if (Math.abs(dx * a.width) > Math.abs(dy * a.height)) dy = 0;
        else dx = 0;
      }
      const list = [...drag.from.values()];
      if (!list.length) return;
      const b = { x: Math.min(...list.map((one) => one.x)), y: Math.min(...list.map((one) => one.y)) };
      const b2 = { x: Math.max(...list.map((one) => one.x + one.w)), y: Math.max(...list.map((one) => one.y + one.h)) };
      if (snaps) {
        const targets = snapTargets(new Set(drag.from.keys()));
        const [l, r, t, bb] = [b.x + dx, b2.x + dx, b.y + dy, b2.y + dy];
        const sx = nearest([l, (l + r) / 2, r], targets.xs, reachX);
        const sy = nearest([t, (t + bb) / 2, bb], targets.ys, reachY);
        if (sx) {
          dx += sx.shift;
          ed.guides.x.push(sx.at);
        }
        if (sy) {
          dy += sy.shift;
          ed.guides.y.push(sy.at);
        }
      }
      for (const [id, from] of drag.from) {
        const layer = byId(id);
        if (layer) Object.assign(layer, { x: from.x + dx, y: from.y + dy });
      }
      return;
    }
    case "resize": {
      const layer = byId(drag.id);
      if (!layer) return;
      drag.moved = true;
      const f = drag.from;
      const handle = drag.handle;
      const dx = (world.x - drag.x0) / a.width;
      const dy = (world.y - drag.y0) / a.height;
      let [l, t, r, b] = [f.x, f.y, f.x + f.w, f.y + f.h];
      if (handle.includes("w")) l += dx;
      if (handle.includes("e")) r += dx;
      if (handle.includes("n")) t += dy;
      if (handle.includes("s")) b += dy;
      if (snaps) {
        const targets = snapTargets(new Set([layer.id]));
        const snapOne = (value: number, list: number[], reach: number, guides: number[]) => {
          const found = nearest([value], list, reach);
          if (!found) return value;
          guides.push(found.at);
          return value + found.shift;
        };
        if (handle.includes("w")) l = snapOne(l, targets.xs, reachX, ed.guides.x);
        if (handle.includes("e")) r = snapOne(r, targets.xs, reachX, ed.guides.x);
        if (handle.includes("n")) t = snapOne(t, targets.ys, reachY, ed.guides.y);
        if (handle.includes("s")) b = snapOne(b, targets.ys, reachY, ed.guides.y);
      }
      if (event.altKey) {
        // Alt resizes about the centre: the far side moves the other way.
        if (handle.includes("w")) r = f.x + f.w + (f.x - l);
        if (handle.includes("e")) l = f.x - (r - f.x - f.w);
        if (handle.includes("n")) b = f.y + f.h + (f.y - t);
        if (handle.includes("s")) t = f.y - (b - f.y - f.h);
      }
      const least = { w: 4 / a.width, h: 4 / a.height };
      if (r - l < least.w) handle.includes("w") ? (l = r - least.w) : (r = l + least.w);
      if (b - t < least.h) handle.includes("n") ? (t = b - least.h) : (b = t + least.h);
      if (event.shiftKey) {
        // Shift keeps the shape. A corner follows the width; an edge sizes the other way about the centre.
        const aspect = (f.w * a.width) / Math.max(1e-6, f.h * a.height);
        if (handle.length === 2 || handle === "e" || handle === "w") {
          const height = ((r - l) * a.width) / aspect / a.height;
          if (handle.length === 1 || event.altKey) {
            const cy = f.y + f.h / 2;
            [t, b] = [cy - height / 2, cy + height / 2];
          } else if (handle.includes("n")) t = b - height;
          else b = t + height;
        } else {
          const width = ((b - t) * a.height * aspect) / a.width;
          const cx = f.x + f.w / 2;
          [l, r] = [cx - width / 2, cx + width / 2];
        }
      }
      Object.assign(layer, { x: l, y: t, w: r - l, h: b - t });
      return;
    }
    case "crop": {
      const layer = byId(drag.id);
      if (!layer) return;
      drag.moved = true;
      const dx = ((world.x - drag.x0) / (layer.w * a.width)) * 100;
      const dy = ((world.y - drag.y0) / (layer.h * a.height)) * 100;
      const f = drag.from;
      const next = { ...f };
      const room = 95;
      if (drag.handle === "move") {
        const sx = clamp(dx, -f.left, f.right);
        const sy = clamp(dy, -f.top, f.bottom);
        Object.assign(next, { left: f.left + sx, right: f.right - sx, top: f.top + sy, bottom: f.bottom - sy });
      } else {
        if (drag.handle.includes("w")) next.left = clamp(f.left + dx, 0, room - f.right);
        if (drag.handle.includes("e")) next.right = clamp(f.right - dx, 0, room - f.left);
        if (drag.handle.includes("n")) next.top = clamp(f.top + dy, 0, room - f.bottom);
        if (drag.handle.includes("s")) next.bottom = clamp(f.bottom - dy, 0, room - f.top);
      }
      let filter = cropFilter(layer);
      if (!filter) filter = addFilter(layer, "crop");
      for (const side of ["left", "top", "right", "bottom"] as const) filter[side] = Math.round(next[side] * 10) / 10;
      return;
    }
  }
}

function onPointerUp(event: PointerEvent): void {
  const drag = ed.drag;
  if (!drag) return;
  ed.drag = null;
  ed.guides = { x: [], y: [] };
  if (ed.over?.hasPointerCapture(event.pointerId)) ed.over.releasePointerCapture(event.pointerId);
  if (!drag.moved) return;
  if (drag.kind === "move" || drag.kind === "resize" || drag.kind === "crop") {
    save();
    const count = drag.kind === "move" ? drag.from.size : 1;
    commit(drag.kind === "move" ? `Move ${count > 1 ? `${count} layers` : (byId([...drag.from.keys()][0] ?? "")?.name ?? "layer")}` : drag.kind === "resize" ? `Resize ${byId(drag.id)?.name ?? "layer"}` : `Crop ${byId(drag.id)?.name ?? "layer"}`);
    liveHost().render();
  }
}

/** Cancels a drag in progress and puts the scene back as it was. */
function cancelDrag(): boolean {
  const drag = ed.drag;
  if (!drag) return false;
  ed.drag = null;
  ed.guides = { x: [], y: [] };
  if (drag.kind === "pan") {
    ed.panX = drag.px;
    ed.panY = drag.py;
  } else if (drag.kind !== "marquee" && drag.moved) restore(ed.steps[ed.cursor]!.json);
  return true;
}

function onWheel(event: WheelEvent): void {
  event.preventDefault();
  const { x, y } = vdraw.pointerAt(ed.over!, event);
  if (event.shiftKey && !event.ctrlKey) {
    ed.panX -= event.deltaY;
    ed.fit = false;
    return;
  }
  setZoom(ed.zoom * Math.exp(-event.deltaY * 0.0015), x, y);
}

function onDoubleClick(event: MouseEvent): void {
  const { x, y } = vdraw.pointerAt(ed.over!, event);
  const under = layerUnder(x, y);
  if (!under) return;
  pick([under.id]);
  showTab("properties");
  ed.closed.delete("content");
  renderPanel();
  ed.panes.properties.querySelector<HTMLElement>("[data-focus]")?.focus();
}

// ---- Commands. ----

function nudge(dx: number, dy: number): void {
  const a = area();
  const list = pickedLayers().filter((one) => !one.locked);
  if (!list.length) return;
  edit("Nudge", "nudge", () => {
    for (const layer of list) {
      layer.x += dx / a.width;
      layer.y += dy / a.height;
    }
  });
}

function removePicked(): void {
  const list = pickedLayers();
  if (!list.length) return;
  edit(list.length > 1 ? `Delete ${list.length} layers` : `Delete ${list[0]!.name}`, "", () => {
    const at = layers().findIndex((one) => ed.picked.has(one.id));
    profile().layers = layers().filter((one) => !ed.picked.has(one.id));
    const next = layers()[Math.min(at, layers().length - 1)];
    pick(next ? [next.id] : []);
  }, true);
}

function duplicatePicked(): void {
  const list = pickedLayers();
  if (!list.length) return;
  edit(list.length > 1 ? `Duplicate ${list.length} layers` : `Duplicate ${list[0]!.name}`, "", () => {
    const made: string[] = [];
    for (const layer of list) {
      duplicateLayer(layer.id);
      made.push(scene.selected);
    }
    pick(made);
  }, true);
}

type AlignHow = "left" | "center" | "right" | "top" | "middle" | "bottom";

/** Lines up the picked layers: one to the page, several to their bounds. */
function align(how: AlignHow): void {
  const list = pickedLayers().filter((one) => !one.locked);
  if (!list.length) return;
  const b = list.length === 1 ? { x: 0, y: 0, w: 1, h: 1 } : boundsOf(list);
  edit(`Align ${how}`, "", () => {
    for (const layer of list) {
      if (how === "left") layer.x = b.x;
      if (how === "center") layer.x = b.x + (b.w - layer.w) / 2;
      if (how === "right") layer.x = b.x + b.w - layer.w;
      if (how === "top") layer.y = b.y;
      if (how === "middle") layer.y = b.y + (b.h - layer.h) / 2;
      if (how === "bottom") layer.y = b.y + b.h - layer.h;
    }
  });
}

/** Spaces three or more layers evenly between the outer two. */
function distribute(axis: "x" | "y"): void {
  const list = pickedLayers().filter((one) => !one.locked);
  if (list.length < 3) return;
  const size = axis === "x" ? "w" : "h";
  list.sort((a, b) => a[axis] - b[axis]);
  const start = list[0]![axis];
  const end = Math.max(...list.map((one) => one[axis] + one[size]));
  const gap = (end - start - list.reduce((sum, one) => sum + one[size], 0)) / (list.length - 1);
  edit(axis === "x" ? "Distribute across" : "Distribute down", "", () => {
    let at = start;
    for (const layer of list) {
      layer[axis] = at;
      at += layer[size] + gap;
    }
  });
}

function reorder(layer: Layer, to: number, label: string): void {
  edit(label, "", () => {
    const list = layers();
    const at = list.indexOf(layer);
    if (at < 0) return;
    list.splice(at, 1);
    list.splice(clamp(to, 0, list.length), 0, layer);
  }, true);
}

function layerMenu(layer: Layer): MenuEntry[] {
  const list = layers();
  const at = list.indexOf(layer);
  const ro = locked();
  return [
    { label: "Properties", icon: "rename", run: () => (pick([layer.id]), showTab("properties")) },
    { label: "Filters", icon: "filter", hint: String((layer.filters ?? []).length || ""), run: () => (pick([layer.id]), showTab("filters")) },
    "-",
    { label: "Rename…", icon: "rename", disabled: ro, run: () => ((ed.renaming = layer.id), showTab("layers")) },
    { label: "Duplicate", icon: "copy", hint: "Ctrl+D", disabled: ro, run: () => (pick([layer.id]), duplicatePicked()) },
    ...(layer.kind === "browser" ? [{ label: "Refresh page", icon: "refresh", run: () => reloadMedia(layer) } as MenuItem] : []),
    ...(layer.kind === "video" || (layer.kind === "image" && mediaStatus(layer).frames > 1) ? [{ label: "Restart", icon: "refresh", run: () => restartMedia(layer) } as MenuItem] : []),
    "-",
    { label: layer.visible ? "Hide" : "Show", icon: layer.visible ? "hidden" : "eye", disabled: ro, run: () => edit(layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`, "", () => (layer.visible = !layer.visible), true) },
    { label: layer.locked ? "Unlock" : "Lock in place", icon: layer.locked ? "unlock" : "lock", disabled: ro, run: () => edit(layer.locked ? `Unlock ${layer.name}` : `Lock ${layer.name}`, "", () => (layer.locked = !layer.locked), true) },
    "-",
    { label: "Bring to front", icon: "up", disabled: ro || at <= 0, run: () => reorder(layer, 0, "Bring to front") },
    { label: "Bring forward", disabled: ro || at <= 0, run: () => reorder(layer, at - 1, "Bring forward") },
    { label: "Send backward", disabled: ro || at >= list.length - 1, run: () => reorder(layer, at + 1, "Send backward") },
    { label: "Send to back", icon: "down", disabled: ro || at >= list.length - 1, run: () => reorder(layer, list.length, "Send to back") },
    "-",
    { label: "Fill the frame", icon: "region", disabled: ro, run: () => edit("Fill the frame", "", () => Object.assign(layer, { x: 0, y: 0, w: 1, h: 1 })) },
    { label: "Centre", disabled: ro, run: () => edit("Centre", "", () => Object.assign(layer, { x: (1 - layer.w) / 2, y: (1 - layer.h) / 2 })) },
    "-",
    { label: "Delete", icon: "trash", hint: "Del", danger: true, disabled: ro, run: () => (pick([layer.id]), removePicked()) },
  ];
}

function showLayerMenu(layer: Layer, x: number, y: number): void {
  const anchor = ed.anchor!;
  anchor.style.left = `${x}px`;
  anchor.style.top = `${y}px`;
  popMenu(anchor, layerMenu(layer));
}

function addSource(anchor: HTMLElement): void {
  popMenu(
    anchor,
    addMenu((layer) => {
      pick([layer.id]);
      commit(`Add ${layer.name}`);
      ed.tab = "properties";
      renderPanel();
    }),
  );
}

// ---- Controls of the panel. ----

/** Splits #rrggbbaa into its colour and its opacity. */
function splitColor(value: string): [string, number] {
  const match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(value);
  if (!match) return ["#ffffff", 1];
  return [`#${match[1]}`, match[2] ? parseInt(match[2], 16) / 255 : 1];
}
const joinColor = (color: string, alpha: number) => (alpha >= 1 ? color : `${color}${Math.round(Math.max(0, alpha) * 255).toString(16).padStart(2, "0")}`);

function section(id: string, title: string, children: Child[], summary = ""): HTMLElement {
  const open = !ed.closed.has(id);
  const fold = h("button", { type: "button", className: "se-fold", title: `${open ? "Close" : "Open"} ${title}` }, h("span", { className: "se-caret" }, ic("caret-right")), h("span", { className: "se-sec-title", textContent: title }), h("span", { className: "se-sum", textContent: summary }));
  fold.setAttribute("aria-expanded", String(open));
  const body = h("div", { className: "se-sec-body" }, ...children);
  body.hidden = !open;
  const element = h("section", { className: `se-sec${open ? " open" : ""}`, dataset: { section: id } }, fold, body);
  fold.addEventListener("click", () => {
    const now = ed.closed.has(id);
    if (now) ed.closed.delete(id);
    else ed.closed.add(id);
    store("record.scene-editor.closed", [...ed.closed]);
    element.classList.toggle("open", now);
    body.hidden = !now;
    fold.setAttribute("aria-expanded", String(now));
    fold.title = `${now ? "Close" : "Open"} ${title}`;
  });
  return element;
}

function row(label: string, ...controls: Child[]): HTMLElement {
  return h("div", { className: "se-row" }, h("span", { className: "se-label", textContent: label }), h("div", { className: "se-val" }, ...controls));
}

const hint = (text: string) => h("p", { className: "se-hint", textContent: text });

interface NumOptions {
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  prefix?: string;
  digits?: number;
  disabled?: boolean;
  /** Reads the value again as the canvas changes it. */
  live?: () => number;
}

function num(id: string, value: number, set: (value: number) => void, options: NumOptions = {}): HTMLElement {
  const digits = options.digits ?? 0;
  const show = (v: number) => (digits ? v.toFixed(digits) : String(Math.round(v)));
  const input = h("input", { type: "number", className: "se-num-in", value: show(value), disabled: locked() || Boolean(options.disabled), spellcheck: false, dataset: { id } });
  if (options.min !== undefined) input.min = String(options.min);
  if (options.max !== undefined) input.max = String(options.max);
  input.step = String(options.step ?? 1);
  input.setAttribute("aria-label", options.prefix ?? id);
  input.addEventListener("input", () => {
    const v = Number(input.value);
    if (input.value === "" || !Number.isFinite(v)) return;
    set(clamp(v, options.min ?? -Infinity, options.max ?? Infinity));
  });
  if (options.live) {
    const read = options.live;
    ed.live.push({ input, get: () => show(read()) });
    input.addEventListener("change", () => (input.value = show(read())));
  }
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") input.blur();
  });
  return h("label", { className: "se-num" }, options.prefix ? h("span", { className: "se-num-key", textContent: options.prefix }) : null, input, options.unit ? h("i", { textContent: options.unit }) : null);
}

/** A slider with its number beside it. */
function range(id: string, value: number, min: number, max: number, unit: string, set: (value: number) => void, live?: () => number): Child[] {
  const slider = h("input", { type: "range", className: "se-slider", min: String(min), max: String(max), step: "1", value: String(Math.round(value)), disabled: locked(), dataset: { id } });
  slider.setAttribute("aria-label", id);
  const box = num(`${id}-value`, value, (v) => {
    slider.value = String(v);
    set(v);
  }, { min, max, unit, live });
  const field = box.querySelector("input")!;
  slider.addEventListener("input", () => {
    field.value = slider.value;
    set(Number(slider.value));
  });
  if (live) ed.live.push({ input: slider, get: () => String(Math.round(live())) });
  return [slider, box];
}

function seg<T extends string | number>(id: string, options: { value: T; text: string; title?: string }[], current: T, set: (value: T) => void): HTMLElement {
  const group = h("span", { className: "se-seg", role: "group" });
  for (const option of options) {
    const node = h("button", { type: "button", textContent: option.text, title: option.title ?? option.text, disabled: locked(), dataset: { id: `${id}-${option.value}` } });
    node.setAttribute("aria-pressed", String(option.value === current));
    node.addEventListener("click", () => set(option.value));
    group.append(node);
  }
  return group;
}

function toggle(id: string, label: string, on: boolean, set: (on: boolean) => void): HTMLButtonElement {
  const node = h("button", { type: "button", className: `se-toggle${on ? " on" : ""}`, title: label, disabled: locked(), dataset: { id } }, h("i"));
  node.setAttribute("aria-pressed", String(on));
  node.setAttribute("aria-label", label);
  node.addEventListener("click", () => set(!on));
  return node;
}

function textField(id: string, label: string, value: string, placeholder: string, commitValue: (value: string) => void, live = false): HTMLInputElement {
  const input = h("input", { type: "text", className: "se-text", value, placeholder, disabled: locked(), spellcheck: false, dataset: { id } });
  input.setAttribute("aria-label", label);
  input.addEventListener(live ? "input" : "change", () => commitValue(input.value));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") input.blur();
  });
  return input;
}

function colorRow(id: string, label: string, value: string, optional: boolean, set: (value: string) => void): HTMLElement {
  const [color, alpha] = splitColor(value || "#ffffff");
  const on = Boolean(value);
  let now = { color, alpha };
  const well = h("input", { type: "color", value: color, disabled: locked() || !on, dataset: { id } });
  well.setAttribute("aria-label", label);
  const swatch = h("label", { className: `se-swatch${on ? "" : " none"}`, title: on ? `${label}: ${value}` : `No ${label.toLowerCase()}` }, well);
  swatch.style.setProperty("--swatch", on ? value : "transparent");
  const hex = h("span", { className: "se-hex", textContent: on ? color : "None" });
  const push = () => {
    const next = joinColor(now.color, now.alpha);
    swatch.style.setProperty("--swatch", next);
    hex.textContent = now.color;
    set(next);
  };
  well.addEventListener("input", () => {
    now = { ...now, color: well.value };
    push();
  });
  const alphaBox = num(`${id}-alpha`, alpha * 100, (v) => {
    now = { ...now, alpha: v / 100 };
    push();
  }, { min: 0, max: 100, unit: "%", disabled: !on });
  const parts: Child[] = [];
  if (optional) parts.push(toggle(`${id}-on`, on ? `Remove the ${label.toLowerCase()}` : `Add a ${label.toLowerCase()}`, on, (next) => set(next ? joinColor(now.color, now.alpha) : "")));
  parts.push(swatch, hex, alphaBox);
  return row(label, ...parts);
}

function smallButton(id: string, text: string, iconName: string, action: () => void, disabled = false): HTMLButtonElement {
  return btn("se-btn", [ic(iconName), h("span", { textContent: text })], text, action, { id, disabled });
}

function chips(id: string, choices: { value: string; text: string }[], current: string, set: (value: string) => void): HTMLElement {
  const group = h("div", { className: "se-chips" });
  for (const choice of choices) {
    const node = h("button", { type: "button", className: "se-chip", textContent: choice.text, disabled: locked(), dataset: { id: `${id}-${choice.value}` } });
    node.setAttribute("aria-pressed", String(current === choice.value));
    node.addEventListener("click", () => set(choice.value));
    group.append(node);
  }
  return group;
}

// ---- Files. ----

const presetNames = new Set(presets.map((one) => one.make().name));

/** Keeps a picked file in the media store and points the layer at it. */
async function takeFile(layer: Layer, file: File): Promise<void> {
  const a = area();
  let blob: Blob = file;
  let size: { width: number; height: number } | null = null;
  if (layer.kind === "image") {
    if (/svg/i.test(file.type) || /\.svg$/i.test(file.name)) {
      // SVG has no frames to keep; it becomes a PNG.
      const url = URL.createObjectURL(file);
      try {
        const image = new Image();
        image.src = url;
        await image.decode();
        const canvas = document.createElement("canvas");
        const scale = Math.min(4, 1600 / Math.max(image.naturalWidth || 300, image.naturalHeight || 150));
        canvas.width = Math.max(1, Math.round((image.naturalWidth || 300) * scale));
        canvas.height = Math.max(1, Math.round((image.naturalHeight || 150) * scale));
        canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
        blob = await new Promise<Blob>((done, fail) => canvas.toBlob((made) => (made ? done(made) : fail("encode")), "image/png"));
        size = { width: canvas.width, height: canvas.height };
      } finally {
        URL.revokeObjectURL(url);
      }
    } else if (/jpe?g|bmp/i.test(file.type)) {
      const picture = await readPicture(file);
      blob = picture.blob;
      size = picture;
    } else {
      // GIF, PNG (APNG) and WebP keep their frames.
      const bitmap = await createImageBitmap(file);
      size = { width: bitmap.width, height: bitmap.height };
      bitmap.close();
    }
  }
  const media = await putMedia(blob);
  edit(`Choose ${file.name}`, "", () => {
    layer.media = media;
    layer.mediaName = file.name;
    delete layer.src;
    if (size) {
      // The box takes the shape of the picture, kept at its width.
      layer.h = Math.min(1, (layer.w * a.width * (size.height / size.width)) / a.height);
      if (layer.y + layer.h > 1) layer.y = Math.max(0, 1 - layer.h);
    }
    if (presetNames.has(layer.name)) layer.name = file.name.replace(/\.[^.]+$/, "").slice(0, 40) || layer.name;
  }, true);
}

function fileButton(id: string, text: string, accept: string, chosen: (file: File) => void): HTMLElement {
  const file = h("input", { type: "file", accept, hidden: true });
  file.addEventListener("change", () => {
    const one = file.files?.[0];
    file.value = "";
    if (one) chosen(one);
  });
  const node = smallButton(id, text, "open", () => file.click(), locked());
  return h("span", { className: "se-file" }, node, file);
}

function statusLine(layer: Layer): HTMLElement | null {
  const status = mediaStatus(layer);
  if (status.state === "none" || (!status.note && status.state !== "loading")) return null;
  const text = status.state === "loading" ? "Loading…" : status.note;
  return h("p", { className: `se-status ${status.state}`, textContent: text, title: text });
}

// ---- Pages of the panel. ----

function renderPanel(): void {
  if (!ed.open) return;
  for (const [id, node] of ed.tabButtons) node.setAttribute("aria-selected", String(id === ed.tab));
  for (const [id, pane] of Object.entries(ed.panes) as [Tab, HTMLElement][]) pane.hidden = id !== ed.tab;
  const pane = ed.panes[ed.tab];
  const scroll = pane.scrollTop;
  pane.replaceChildren();
  ed.live = [];
  if (locked()) pane.append(h("p", { className: "se-lockline", textContent: "Recording — the scene is read-only until it ends." }));
  switch (ed.tab) {
    case "layers":
      layersPage(pane);
      break;
    case "properties":
      propertiesPage(pane);
      break;
    case "filters":
      filtersPage(pane);
      break;
    case "page":
      pagePage(pane);
      break;
    case "history":
      historyPage(pane);
      break;
  }
  pane.scrollTop = scroll;
  ed.panelKey = panelKey();
}

function showTab(tab: Tab): void {
  ed.tab = tab;
  store("record.scene-editor.tab", tab);
  renderPanel();
}

/** What the panel shows; it is built again only when this changes. */
function panelKey(): string {
  const p = profile();
  return [
    ed.tab, locked(), scene.current, [...ed.picked].join(","), scene.selected, ed.renaming, ed.openFilter, ed.cursor, ed.steps.length, ed.steps[ed.cursor]?.label,
    p.layers
      .map((one) => {
        const status = mediaStatus(one);
        return [one.id, one.name, one.visible, one.locked, one.kind, Boolean(one.fill), Boolean(one.stroke), one.gradient, one.stops?.length, one.media, one.mediaName, Boolean(one.src), status.state, status.note, status.frames, (one.filters ?? []).map((f) => `${f.id}${f.on}${f.kind}`).join(".")].join("|");
      })
      .join(";"),
  ].join("#");
}

function layersPage(pane: HTMLElement): void {
  const list = layers();
  const ro = locked();
  const add = btn("se-btn accent", [ic("plus"), h("span", { textContent: "Add source" }), ic("caret")], "Add a source", (event) => addSource(event.currentTarget as HTMLElement), { id: "se-add", disabled: ro });
  add.setAttribute("aria-haspopup", "menu");
  pane.append(h("div", { className: "se-pane-head" }, h("span", { className: "se-pane-title", textContent: `${list.length} layer${list.length === 1 ? "" : "s"}` }), h("span", { className: "se-pane-sub", textContent: "front first" }), add));
  const stack = h("div", { className: "se-layers", role: "listbox" });
  stack.setAttribute("aria-label", "Layers, front first");
  stack.setAttribute("aria-multiselectable", "true");
  list.forEach((layer, index) => stack.append(layerRow(layer, index)));
  const host = liveHost();
  const monitor = host.monitors().find((one) => one.index === host.source.monitor);
  stack.append(
    h(
      "div",
      { className: "se-layer base", title: "The captured picture is always the bottom layer" },
      h("span", { className: "se-ic static" }, ic("eye")),
      layerThumb(null),
      h("span", { className: "se-layer-name", textContent: host.source.useRegion ? "Region capture" : `Display ${(monitor?.index ?? 0) + 1}` }),
      h("span", { className: "se-ic static" }, ic("lock")),
    ),
  );
  pane.append(stack);
  const main = primary();
  const at = main ? list.indexOf(main) : -1;
  pane.append(
    h(
      "div",
      { className: "se-foot" },
      iconBtn("up", "Bring forward", () => main && reorder(main, at - 1, "Bring forward"), { disabled: ro || at <= 0 }),
      iconBtn("down", "Send backward", () => main && reorder(main, at + 1, "Send backward"), { disabled: ro || at < 0 || at >= list.length - 1 }),
      iconBtn("copy", "Duplicate (Ctrl+D)", duplicatePicked, { disabled: ro || !ed.picked.size }),
      h("span", { className: "se-gap" }),
      iconBtn("trash", "Delete (Del)", removePicked, { disabled: ro || !ed.picked.size }),
    ),
    hint("Shift-click picks several. Drag a row to reorder; double-click a name to rename; right-click for more."),
  );
}

function layerRow(layer: Layer, index: number): HTMLElement {
  const ro = locked();
  const picked = ed.picked.has(layer.id);
  const row = h("div", { className: `se-layer${picked ? " on" : ""}${layer.id === scene.selected ? " main" : ""}${layer.visible ? "" : " off"}`, tabIndex: 0, dataset: { id: `se-layer-${layer.id}`, layer: layer.id } });
  row.setAttribute("role", "option");
  row.setAttribute("aria-selected", String(picked));
  row.draggable = !ro && ed.renaming !== layer.id;
  const eye = iconBtn(layer.visible ? "eye" : "hidden", layer.visible ? "Hide" : "Show", () => edit(layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`, "", () => (layer.visible = !layer.visible), true), { disabled: ro, pressed: layer.visible });
  let name: HTMLElement;
  if (ed.renaming === layer.id && !ro) {
    const input = h("input", { type: "text", className: "se-rename", value: layer.name, maxLength: 40 });
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return;
      done = true;
      ed.renaming = "";
      const next = input.value.trim();
      if (keep && next && next !== layer.name) edit(`Rename to ${next}`, "", () => (layer.name = next), true);
      else renderPanel();
    };
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") finish(true);
      if (event.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
    input.addEventListener("click", (event) => event.stopPropagation());
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
    name = input;
  } else {
    name = h("span", { className: "se-layer-name", textContent: layer.name, title: "Double-click to rename" });
    name.addEventListener("dblclick", (event) => {
      event.stopPropagation();
      if (ro) return;
      ed.renaming = layer.id;
      renderPanel();
    });
  }
  const count = (layer.filters ?? []).length;
  const fx = count ? h("span", { className: `se-fx${(layer.filters ?? []).some((one) => one.on) ? "" : " off"}`, textContent: `fx ${count}`, title: `${count} filter${count === 1 ? "" : "s"}` }) : h("span");
  const lock = iconBtn(layer.locked ? "lock" : "unlock", layer.locked ? "Unlock" : "Lock in place", () => edit(layer.locked ? `Unlock ${layer.name}` : `Lock ${layer.name}`, "", () => (layer.locked = !layer.locked), true), { disabled: ro, pressed: layer.locked });
  lock.classList.add("se-lock");
  row.append(eye, layerThumb(layer), name, fx, lock);
  row.addEventListener("click", (event) => {
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      const next = new Set(ed.picked);
      if (next.has(layer.id)) next.delete(layer.id);
      else next.add(layer.id);
      pick([...next], next.has(layer.id) ? layer.id : [...next][0]);
    } else pick([layer.id]);
    renderPanel();
  });
  row.addEventListener("dblclick", (event) => {
    if ((event.target as Element).closest("button, input")) return;
    pick([layer.id]);
    showTab("properties");
  });
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (!ed.picked.has(layer.id)) pick([layer.id]);
    showLayerMenu(layer, event.clientX, event.clientY);
  });
  row.addEventListener("keydown", (event) => {
    if (event.target !== row) return;
    const list = layers();
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      event.stopPropagation();
      const step = event.key === "ArrowUp" ? -1 : 1;
      if (event.altKey) reorder(layer, index + step, step < 0 ? "Bring forward" : "Send backward");
      else {
        const next = list[index + step];
        if (next) pick([next.id]);
        renderPanel();
      }
      ed.panes.layers.querySelector<HTMLElement>(`[data-layer="${scene.selected}"]`)?.focus();
    } else if (event.key === "F2" && !ro) {
      event.preventDefault();
      ed.renaming = layer.id;
      renderPanel();
    }
  });
  row.addEventListener("dragstart", (event) => {
    ed.dragRow = layer.id;
    event.dataTransfer?.setData("text/plain", layer.name);
    row.classList.add("dragging");
  });
  row.addEventListener("dragend", () => {
    ed.dragRow = "";
    row.classList.remove("dragging");
    ed.panes.layers.querySelectorAll(".drop-above, .drop-below").forEach((one) => one.classList.remove("drop-above", "drop-below"));
  });
  row.addEventListener("dragover", (event) => {
    if (!ed.dragRow || ed.dragRow === layer.id) return;
    event.preventDefault();
    const rect = row.getBoundingClientRect();
    const above = event.clientY < rect.top + rect.height / 2;
    row.classList.toggle("drop-above", above);
    row.classList.toggle("drop-below", !above);
  });
  row.addEventListener("dragleave", () => row.classList.remove("drop-above", "drop-below"));
  row.addEventListener("drop", (event) => {
    event.preventDefault();
    const moving = byId(ed.dragRow);
    ed.dragRow = "";
    if (!moving) return;
    const rect = row.getBoundingClientRect();
    const above = event.clientY < rect.top + rect.height / 2;
    const from = layers().indexOf(moving);
    let to = index + (above ? 0 : 1);
    if (to > from) to--;
    pick([moving.id]);
    reorder(moving, to, `Move ${moving.name} in the stack`);
  });
  return row;
}

/** The nine places a layer can go, with a margin from the edges. */
function anchors(list: Layer[]): HTMLElement {
  const grid = h("div", { className: "se-anchors", role: "group", title: "Place on the page" });
  grid.setAttribute("aria-label", "Place");
  const margin = 0.03;
  for (const [rowName, y] of [["top", margin], ["middle", 0.5], ["bottom", 1 - margin]] as const) {
    for (const [column, x] of [["left", margin], ["center", 0.5], ["right", 1 - margin]] as const) {
      const node = h("button", { type: "button", disabled: locked(), title: `${rowName} ${column}`, dataset: { id: `se-anchor-${rowName}-${column}` } }, h("i"));
      node.addEventListener("click", () =>
        edit(`Place ${rowName} ${column}`, "", () => {
          for (const layer of list) {
            layer.x = x === 0.5 || layer.w >= 1 - margin * 2 ? (1 - layer.w) / 2 : x === margin ? margin : 1 - margin - layer.w;
            layer.y = y === 0.5 || layer.h >= 1 - margin * 2 ? (1 - layer.h) / 2 : y === margin ? margin : 1 - margin - layer.h;
          }
        }),
      );
      grid.append(node);
    }
  }
  return grid;
}

function alignRow(count: number): HTMLElement {
  const ro = locked();
  const to = count > 1 ? "the picked layers" : "the page";
  return h(
    "div",
    { className: "se-align" },
    iconBtn("alignLeft", `Align left edges to ${to}`, () => align("left"), { disabled: ro }),
    iconBtn("alignCenter", `Centre across ${to}`, () => align("center"), { disabled: ro }),
    iconBtn("alignRight", `Align right edges to ${to}`, () => align("right"), { disabled: ro }),
    iconBtn("alignTop", `Align tops to ${to}`, () => align("top"), { disabled: ro }),
    iconBtn("alignMiddle", `Centre down ${to}`, () => align("middle"), { disabled: ro }),
    iconBtn("alignBottom", `Align bottoms to ${to}`, () => align("bottom"), { disabled: ro }),
    h("span", { className: "se-gap" }),
    iconBtn("distH", "Space evenly across (3 or more)", () => distribute("x"), { disabled: ro || count < 3 }),
    iconBtn("distV", "Space evenly down (3 or more)", () => distribute("y"), { disabled: ro || count < 3 }),
  );
}

function transformSection(layer: Layer): HTMLElement {
  const a = area();
  const key = (part: string) => `t-${layer.id}-${part}`;
  const px = (fraction: number, of: number) => Math.round(fraction * of);
  const children: Child[] = [
    h(
      "div",
      { className: "se-grid" },
      num("se-x", layer.x * a.width, (v) => edit(`Move ${layer.name}`, key("x"), () => (layer.x = v / a.width)), { prefix: "X", live: () => layer.x * a.width, disabled: layer.locked }),
      num("se-y", layer.y * a.height, (v) => edit(`Move ${layer.name}`, key("y"), () => (layer.y = v / a.height)), { prefix: "Y", live: () => layer.y * a.height, disabled: layer.locked }),
      num("se-w", layer.w * a.width, (v) => edit(`Resize ${layer.name}`, key("w"), () => (layer.w = Math.max(4, v) / a.width)), { prefix: "W", min: 4, live: () => layer.w * a.width, disabled: layer.locked }),
      num("se-h", layer.h * a.height, (v) => edit(`Resize ${layer.name}`, key("h"), () => (layer.h = Math.max(4, v) / a.height)), { prefix: "H", min: 4, live: () => layer.h * a.height, disabled: layer.locked }),
    ),
    row("Opacity", ...range("se-opacity", layer.opacity * 100, 0, 100, "%", (v) => edit(`Opacity of ${layer.name}`, key("o"), () => (layer.opacity = v / 100)), () => layer.opacity * 100)),
    h(
      "div",
      { className: "se-place" },
      anchors([layer]),
      h(
        "div",
        { className: "se-place-side" },
        smallButton("se-fill", "Fill the frame", "region", () => edit("Fill the frame", "", () => Object.assign(layer, { x: 0, y: 0, w: 1, h: 1 })), locked() || layer.locked),
        smallButton("se-centre", "Centre", "move", () => edit("Centre", "", () => Object.assign(layer, { x: (1 - layer.w) / 2, y: (1 - layer.h) / 2 })), locked() || layer.locked),
      ),
    ),
    alignRow(1),
  ];
  if (layer.locked) children.push(hint("Locked in place: unlock it in Layers to move it."));
  return section("transform", "Transform", children, `${px(layer.w, a.width)} × ${px(layer.h, a.height)} at ${px(layer.x, a.width)}, ${px(layer.y, a.height)}`);
}

/** The look of a text: size, weight, alignment, colour and backing. */
function textLook(layer: Layer): Child[] {
  const a = area();
  return [
    row("Size", num("se-size", (layer.size ?? 0.05) * a.height, (v) => edit(`Text size of ${layer.name}`, `size-${layer.id}`, () => (layer.size = Math.max(6, v) / a.height)), { min: 6, unit: "px" }), seg("se-bold", [{ value: "regular", text: "Regular" }, { value: "bold", text: "Bold" }], layer.bold ? "bold" : "regular", (v) => edit("Text weight", "", () => (layer.bold = v === "bold"), true))),
    row("Align", seg("se-align-text", [{ value: "left", text: "Left" }, { value: "center", text: "Centre" }, { value: "right", text: "Right" }], layer.align ?? "left", (v) => edit("Text alignment", "", () => (layer.align = v as Layer["align"]), true))),
    colorRow("se-color", "Colour", layer.color ?? "#ffffff", false, (v) => edit(`Colour of ${layer.name}`, `color-${layer.id}`, () => (layer.color = v))),
    colorRow("se-backing", "Backing", layer.fill ?? "", true, (v) => edit(`Backing of ${layer.name}`, `fill-${layer.id}`, () => (layer.fill = v), !layer.fill !== !v)),
  ];
}

function contentSection(layer: Layer): HTMLElement | null {
  const set = (label: string, apply: () => void, rebuild = false, key = "") => edit(label, key, apply, rebuild);
  switch (layer.kind) {
    case "text": {
      const text = h("textarea", { className: "se-area", value: layer.text ?? "", rows: 3, disabled: locked(), dataset: { id: "se-text", focus: "" } });
      text.setAttribute("aria-label", "Text");
      text.addEventListener("input", () => set(`Text of ${layer.name}`, () => (layer.text = text.value), false, `text-${layer.id}`));
      return section("content", "Content", [text], (layer.text ?? "").split("\n")[0] ?? "");
    }
    case "clock":
      return section("content", "Clock", [
        row("Format", textField("se-format", "Format", layer.format ?? "", "HH:mm:ss", (v) => set("Clock format", () => (layer.format = v), false, `format-${layer.id}`), true)),
        chips("se-format", ["HH:mm:ss", "HH:mm", "h:mm A", "ddd D MMM", "YYYY-MM-DD"].map((one) => ({ value: one, text: one })), layer.format ?? "", (v) => set("Clock format", () => (layer.format = v), true)),
        hint("YYYY MM MMM DD ddd HH hh mm ss A · [text] stays as typed"),
      ], layer.format ?? "");
    case "timer":
      return section("content", "Timer", [
        row("Format", seg("se-timer", [{ value: "HH:mm:ss", text: "00:00:00" }, { value: "mm:ss", text: "00:00" }, { value: "H:mm:ss", text: "0:00:00" }], layer.format ?? "HH:mm:ss", (v) => set("Timer format", () => (layer.format = v), true))),
        hint("Counts the time recorded; it holds while the recording pauses."),
      ], layer.format ?? "");
    case "countdown": {
      const when = h("input", { type: "datetime-local", className: "se-text", value: layer.target ?? "", disabled: locked(), dataset: { id: "se-target" } });
      when.setAttribute("aria-label", "Counts to");
      when.addEventListener("change", () => set("Countdown target", () => (layer.target = when.value)));
      return section("content", "Countdown", [
        row("To", when),
        chips("se-soon", [1, 5, 10, 30].map((one) => ({ value: String(one), text: `+${one} min` })), "", (v) => set("Countdown target", () => (layer.target = inMinutes(Number(v))), true)),
        row("Format", seg("se-countdown", [{ value: "mm:ss", text: "00:00" }, { value: "HH:mm:ss", text: "00:00:00" }, { value: "s", text: "Seconds" }], layer.format ?? "mm:ss", (v) => set("Countdown format", () => (layer.format = v), true))),
        row("At zero", textField("se-done", "At zero", layer.done ?? "", "Text when it ends", (v) => set("Countdown end text", () => (layer.done = v), false, `done-${layer.id}`), true)),
      ], layer.target?.replace("T", " ") ?? "");
    }
    case "image":
    case "video": {
      const video = layer.kind === "video";
      const status = mediaStatus(layer);
      const has = Boolean(layer.media || layer.src);
      const preview = h("canvas", { className: "se-picture-canvas", width: 128, height: 72 });
      if (has) {
        const g = preview.getContext("2d")!;
        drawLayerAt(g, { ...layer, x: 0, y: 0, w: 1, h: 1, visible: true, opacity: 1 }, { x: 0, y: 0, width: 128, height: 72 }, drawNow());
      }
      const name = layer.mediaName ?? (layer.src ? "Picture" : video ? "No video yet" : "No picture yet");
      const pickFile = fileButton("se-file", has ? "Replace…" : video ? "Choose video…" : "Choose file…", video ? "video/mp4,video/webm,video/ogg,.mp4,.webm,.m4v,.mov" : "image/png,image/jpeg,image/webp,image/gif,image/apng,image/avif,image/bmp,image/svg+xml", (file) => void takeFile(layer, file).catch(() => renderPanel()));
      const children: Child[] = [
        h("div", { className: "se-picture" }, has ? preview : h("span", { className: "se-picture-none", textContent: video ? "No video" : "No picture" }), h("div", { className: "se-picture-side" }, h("span", { className: "se-picture-name", textContent: name, title: name }), pickFile)),
        statusLine(layer),
      ];
      if (video) {
        children.push(
          row("Loop", toggle("se-loop", "Loop", layer.loop ?? true, (on) => set(on ? "Loop on" : "Loop off", () => (layer.loop = on), true)), h("span", { className: "se-note", textContent: "Plays again at the end" })),
          row("Sound", toggle("se-sound", "Sound", !(layer.muted ?? true), (on) => set(on ? "Sound on" : "Sound off", () => (layer.muted = !on), true)), h("span", { className: "se-note", textContent: "The recording takes it in" })),
        );
      }
      if (video || status.frames > 1) children.push(h("div", { className: "se-actions" }, smallButton("se-restart", "Restart", "refresh", () => restartMedia(layer), status.state !== "ready")));
      return section("content", video ? "Video" : status.frames > 1 ? "Animation" : "Picture", children, name);
    }
    case "camera": {
      const select = h("select", { className: "se-select", disabled: locked(), dataset: { id: "se-device" } });
      select.setAttribute("aria-label", "Camera");
      select.append(h("option", { value: "", textContent: layer.deviceLabel && layer.device ? layer.deviceLabel : "Default camera" }));
      void listCameras().then((cameras) => {
        select.replaceChildren(h("option", { value: "", textContent: "Default camera" }), ...cameras.map((one) => h("option", { value: one.id, textContent: one.label })));
        select.value = cameras.some((one) => one.id === layer.device) ? (layer.device ?? "") : "";
      });
      select.addEventListener("change", () =>
        set("Camera device", () => {
          layer.device = select.value;
          layer.deviceLabel = select.selectedOptions[0]?.textContent ?? "";
        }, true),
      );
      return section("content", "Camera", [
        row("Device", select),
        statusLine(layer),
        row("Size", seg("se-res", resolutions.map((one) => ({ value: one.id, text: one.label, title: `${one.width} × ${one.height}` })), layer.resolution ?? "720p", (v) => set("Camera size", () => (layer.resolution = v), true))),
      ], layer.deviceLabel || "Default camera");
    }
    case "browser": {
      const status = mediaStatus(layer);
      return section("content", "Web page", [
        row("URL", textField("se-url", "Web address", layer.url ?? "", "https://", (v) => set("Page address", () => (layer.url = v.trim()), true))),
        h("div", { className: "se-actions" }, smallButton("se-reload", "Refresh", "refresh", () => reloadMedia(layer)), btn("se-btn", [h("span", { textContent: "Page size, CSS…" }), ic("caret-right")], "Open the Page settings of this source", () => showTab("page"), { id: "se-to-page" })),
        browserBadge(layer, status),
      ], layer.url ?? "");
    }
    default:
      return null;
  }
}

function browserBadge(layer: Layer, status = mediaStatus(layer)): HTMLElement | null {
  if (status.state === "preview") return h("p", { className: "se-badge warn", title: status.note }, h("b", { textContent: "Preview only — not recorded" }), h("span", { textContent: "This build cannot capture pages, so the editor shows the page in a frame; custom CSS does not apply to it." }));
  if (status.state === "ready") return h("p", { className: "se-badge ok" }, h("b", { textContent: "Recorded" }), h("span", { textContent: status.note }));
  return statusLine(layer);
}

function appearanceSection(layer: Layer): HTMLElement | null {
  const a = area();
  const set = (label: string, apply: () => void, rebuild = false, key = "") => edit(label, key, apply, rebuild);
  const fit = () => row("Fit", seg("se-fit", [{ value: "contain", text: "Fit" }, { value: "cover", text: "Fill" }, { value: "stretch", text: "Stretch" }], layer.fit ?? (layer.kind === "camera" ? "cover" : "contain"), (v) => set("Fit", () => (layer.fit = v as Layer["fit"]), true)));
  switch (layer.kind) {
    case "text":
    case "clock":
    case "timer":
    case "countdown":
      return section("appearance", "Appearance", textLook(layer), `${Math.round((layer.size ?? 0.05) * a.height)}px ${layer.bold ? "bold" : "regular"}`);
    case "image":
    case "video":
    case "browser":
      return section("appearance", "Appearance", [fit()], layer.fit ?? "contain");
    case "camera":
      return section("appearance", "Appearance", [
        fit(),
        row("Shape", seg("se-shape", [{ value: "rect", text: "Square" }, { value: "rounded", text: "Rounded" }, { value: "circle", text: "Circle" }], layer.shape ?? "rect", (v) => set("Camera shape", () => (layer.shape = v as Layer["shape"]), true))),
        row("Mirror", toggle("se-mirror", "Mirror", Boolean(layer.mirror), (on) => set(on ? "Mirror on" : "Mirror off", () => (layer.mirror = on), true)), h("span", { className: "se-note", textContent: "Flips it as a mirror does" })),
      ], layer.shape ?? "rect");
    case "gradient": {
      const stops = (layer.stops ??= [{ at: 0, color: "#000000" }, { at: 1, color: "#ffffff" }]);
      const list = h("div", { className: "se-stops" });
      stops.forEach((stop, index) => {
        list.append(
          h(
            "div",
            { className: "se-stop" },
            colorRow(`se-stop-${index}`, `Stop ${index + 1}`, stop.color, false, (v) => set("Gradient colour", () => (stop.color = v), false, `stop-${layer.id}-${index}`)),
            row("At", ...range(`se-stop-at-${index}`, stop.at * 100, 0, 100, "%", (v) => set("Gradient stop", () => (stop.at = v / 100), false, `stopat-${layer.id}-${index}`)), iconBtn("trash", "Remove the stop", () => set("Remove a stop", () => stops.splice(index, 1), true), { disabled: locked() || stops.length <= 2 })),
          ),
        );
      });
      return section("appearance", "Gradient", [
        row("Type", seg("se-gradient", [{ value: "linear", text: "Linear" }, { value: "radial", text: "Radial" }], layer.gradient ?? "linear", (v) => set("Gradient type", () => (layer.gradient = v as Layer["gradient"]), true))),
        layer.gradient === "radial" ? null : row("Angle", ...range("se-angle", layer.angle ?? 180, 0, 360, "°", (v) => set("Gradient angle", () => (layer.angle = v), false, `angle-${layer.id}`))),
        list,
        h("div", { className: "se-actions" }, smallButton("se-stop-add", "Add stop", "plus", () => set("Add a stop", () => stops.push({ at: 0.5, color: "#41d6e0" }), true), locked() || stops.length >= 6)),
      ], `${layer.gradient ?? "linear"} · ${stops.length} stops`);
    }
    default:
      return section("appearance", "Appearance", [
        colorRow("se-fill", "Fill", layer.fill ?? "", true, (v) => set(`Fill of ${layer.name}`, () => (layer.fill = v), !layer.fill !== !v, `fill-${layer.id}`)),
        colorRow("se-stroke", "Outline", layer.stroke ?? "", true, (v) =>
          set(`Outline of ${layer.name}`, () => {
            layer.stroke = v;
            if (v && !layer.strokeWidth) layer.strokeWidth = 6;
          }, !layer.stroke !== !v, `stroke-${layer.id}`),
        ),
        row(
          "Width",
          num("se-stroke-width", layer.strokeWidth ?? 0, (v) => set("Outline width", () => (layer.strokeWidth = Math.max(0, v)), false, `sw-${layer.id}`), { min: 0, unit: "px", disabled: !layer.stroke }),
          h("span", { className: "se-label inline", textContent: "Corner" }),
          num("se-radius", (layer.radius ?? 0) * a.height, (v) => set("Corner radius", () => (layer.radius = Math.max(0, v) / a.height), false, `radius-${layer.id}`), { min: 0, unit: "px" }),
        ),
      ], layer.fill || layer.stroke || "none");
  }
}

function propertiesPage(pane: HTMLElement): void {
  const list = pickedLayers();
  if (!list.length) {
    pane.append(h("div", { className: "se-empty" }, ic("select"), h("b", { textContent: "Nothing picked" }), h("span", { textContent: "Click a layer on the canvas or in Layers to see its settings." })));
    return;
  }
  if (list.length > 1) {
    pane.append(
      h("div", { className: "se-pane-head" }, h("span", { className: "se-pane-title", textContent: `${list.length} layers picked` }), h("span", { className: "se-pane-sub", textContent: list.map((one) => one.name).join(", ") })),
      section("arrange", "Arrange", [alignRow(list.length), h("div", { className: "se-place" }, anchors(list.filter((one) => !one.locked)), hint("Places each picked layer on the page. Align lines them up with each other."))]),
      section("opacity", "Opacity", [row("Opacity", ...range("se-opacity-all", (list[0]!.opacity ?? 1) * 100, 0, 100, "%", (v) => edit("Opacity", "opacity-all", () => list.forEach((one) => (one.opacity = v / 100)))))]),
    );
    return;
  }
  const layer = list[0]!;
  const ro = locked();
  const nameInput = h("input", { type: "text", className: "se-title-in", value: layer.name, maxLength: 40, disabled: ro, spellcheck: false, dataset: { id: "se-name" } });
  nameInput.setAttribute("aria-label", "Layer name");
  nameInput.addEventListener("change", () => {
    const next = nameInput.value.trim();
    if (next && next !== layer.name) edit(`Rename to ${next}`, "", () => (layer.name = next), true);
    else nameInput.value = layer.name;
  });
  nameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") nameInput.blur();
  });
  pane.append(
    h(
      "div",
      { className: "se-layer-head" },
      h("span", { className: "se-kind", title: kindName[layer.kind] }, ic(kindIcon[layer.kind])),
      nameInput,
      iconBtn(layer.visible ? "eye" : "hidden", layer.visible ? "Hide" : "Show", () => edit(layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`, "", () => (layer.visible = !layer.visible), true), { disabled: ro, pressed: layer.visible }),
      iconBtn(layer.locked ? "lock" : "unlock", layer.locked ? "Unlock" : "Lock in place", () => edit(layer.locked ? `Unlock ${layer.name}` : `Lock ${layer.name}`, "", () => (layer.locked = !layer.locked), true), { disabled: ro, pressed: layer.locked }),
    ),
  );
  pane.append(transformSection(layer));
  const content = contentSection(layer);
  if (content) pane.append(content);
  const look = appearanceSection(layer);
  if (look) pane.append(look);
  const filters = layer.filters ?? [];
  const link = btn("se-link", [ic("filter"), h("span", { textContent: filters.length ? `${filters.length} filter${filters.length === 1 ? "" : "s"} · ${filters.filter((one) => one.on).length} on` : "No filters" }), ic("caret-right")], "Open the filters of this layer", () => showTab("filters"), { id: "se-to-filters" });
  pane.append(link);
}

// ---- Filters. ----

const filterIcon: Record<FilterKind, string> = { chroma: "camera", crop: "region", color: "fill", corners: "frame", shadow: "shape" };

function filterBody(layer: Layer, filter: Filter): Child[] {
  const set = (label: string, apply: () => void, key: string, rebuild = false) => edit(label, `${filter.id}-${key}`, apply, rebuild);
  const value = (key: keyof Filter, label: string, min: number, max: number, unit: string) =>
    row(label, ...range(`se-filter-${filter.kind}-${String(key)}`, Number(filter[key] ?? 0), min, max, unit, (v) => set(`${label} of ${layer.name}`, () => ((filter as unknown as Record<string, number>)[key] = v), String(key))));
  switch (filter.kind) {
    case "chroma":
      return [
        colorRow("se-filter-key", "Key", filter.key ?? "#00b140", false, (v) => set("Key colour", () => (filter.key = v.slice(0, 7)), "key")),
        chips("se-key", [["Green", "#00b140"], ["Blue", "#0047bb"], ["Magenta", "#ff00ff"]].map(([text, v]) => ({ value: v!, text: text! })), (filter.key ?? "").toLowerCase(), (v) => set("Key colour", () => (filter.key = v), "key", true)),
        value("similarity", "Similar", 1, 100, ""),
        value("smoothness", "Smooth", 1, 100, ""),
        value("spill", "Spill", 1, 100, ""),
      ];
    case "crop":
      return [
        h(
          "div",
          { className: "se-grid" },
          ...(["left", "top", "right", "bottom"] as const).map((side) =>
            num(`se-crop-${side}`, Number(filter[side] ?? 0), (v) => set(`Crop ${side}`, () => (filter[side] = clamp(v, 0, 95 - Number(filter[side === "left" ? "right" : side === "right" ? "left" : side === "top" ? "bottom" : "top"] ?? 0))), side), { prefix: side[0]!.toUpperCase(), min: 0, max: 95, unit: "%", digits: 0, live: () => Number(filter[side] ?? 0) }),
          ),
        ),
        h("div", { className: "se-actions" }, btn(`se-btn${ed.tool === "crop" ? " on" : ""}`, [ic("crop"), h("span", { textContent: ed.tool === "crop" ? "Cropping on the canvas" : "Crop on the canvas" })], "Drag the edges of the layer on the canvas (C)", () => (setTool(ed.tool === "crop" ? "select" : "crop"), renderPanel()), { id: "se-crop-tool", disabled: locked() })),
      ];
    case "color":
      return [value("brightness", "Bright", -100, 100, ""), value("contrast", "Contrast", -100, 100, ""), value("saturation", "Saturate", -100, 100, ""), value("gamma", "Gamma", -100, 100, ""), value("hue", "Hue", -180, 180, "°")];
    case "corners":
      return [value("radius", "Radius", 0, 270, "px")];
    case "shadow":
      return [
        colorRow("se-shadow-color", "Colour", filter.color ?? "#000000a6", false, (v) => set("Shadow colour", () => (filter.color = v), "color")),
        value("blur", "Blur", 0, 100, "px"),
        row("Offset", num("se-shadow-x", filter.dx ?? 0, (v) => set("Shadow offset", () => (filter.dx = v), "dx"), { prefix: "X", unit: "px" }), num("se-shadow-y", filter.dy ?? 0, (v) => set("Shadow offset", () => (filter.dy = v), "dy"), { prefix: "Y", unit: "px" })),
      ];
  }
}

function filtersPage(pane: HTMLElement): void {
  const list = pickedLayers();
  if (list.length !== 1) {
    pane.append(h("div", { className: "se-empty" }, ic("filter"), h("b", { textContent: list.length ? "One layer at a time" : "Nothing picked" }), h("span", { textContent: "Filters belong to one layer. Pick a single layer to see and change its filters." })));
    return;
  }
  const layer = list[0]!;
  const ro = locked();
  const filters = layer.filters ?? [];
  const add = btn("se-btn accent", [ic("plus"), h("span", { textContent: "Add filter" }), ic("caret")], "Add a filter", (event) =>
    popMenu(
      event.currentTarget as HTMLElement,
      filterKinds.map((one): MenuItem => ({
        label: one.label,
        icon: filterIcon[one.kind],
        hint: one.hint,
        run: () =>
          edit(`Add ${one.label}`, "", () => {
            ed.openFilter = addFilter(layer, one.kind).id;
          }, true),
      })),
    ), { id: "se-filter-add", disabled: ro });
  add.setAttribute("aria-haspopup", "menu");
  pane.append(h("div", { className: "se-pane-head" }, h("span", { className: "se-kind" }, ic(kindIcon[layer.kind])), h("span", { className: "se-pane-title", textContent: layer.name }), add));
  if (!filters.length) {
    pane.append(h("div", { className: "se-empty" }, ic("filter"), h("b", { textContent: "No filters yet" }), h("span", { textContent: "Chroma key, crop, colour correction, rounded corners and drop shadow. They show the same on the canvas, the viewer and the recording." })));
    return;
  }
  const stack = h("div", { className: "se-filters" });
  filters.forEach((filter, index) => {
    const label = filterKinds.find((one) => one.kind === filter.kind)?.label ?? filter.kind;
    const open = ed.openFilter === filter.id;
    const name = h("button", { type: "button", className: "se-filter-name", dataset: { id: `se-filter-${filter.id}` } }, h("span", { className: "se-caret" }, ic("caret-right")), ic(filterIcon[filter.kind]), h("span", { textContent: label }));
    name.setAttribute("aria-expanded", String(open));
    name.addEventListener("click", () => {
      ed.openFilter = open ? "" : filter.id;
      renderPanel();
    });
    const move = (to: number, text: string) =>
      edit(text, "", () => {
        filters.splice(index, 1);
        filters.splice(to, 0, filter);
      }, true);
    const item = h(
      "div",
      { className: `se-filter${filter.on ? "" : " off"}${open ? " open" : ""}`, dataset: { filter: filter.id } },
      h(
        "div",
        { className: "se-filter-head" },
        iconBtn(filter.on ? "eye" : "hidden", filter.on ? "Turn off" : "Turn on", () => edit(`${filter.on ? "Turn off" : "Turn on"} ${label}`, "", () => (filter.on = !filter.on), true), { id: `se-filter-eye-${filter.id}`, disabled: ro, pressed: filter.on }),
        name,
        iconBtn("up", "Move up", () => move(index - 1, `Move ${label} up`), { id: `se-filter-up-${filter.id}`, disabled: ro || index === 0 }),
        iconBtn("down", "Move down", () => move(index + 1, `Move ${label} down`), { id: `se-filter-down-${filter.id}`, disabled: ro || index === filters.length - 1 }),
        iconBtn("trash", "Remove", () => edit(`Remove ${label}`, "", () => (layer.filters = filters.filter((one) => one !== filter)), true), { id: `se-filter-remove-${filter.id}`, disabled: ro }),
      ),
    );
    if (open) item.append(h("div", { className: "se-filter-body" }, ...filterBody(layer, filter)));
    stack.append(item);
  });
  pane.append(stack, hint("Changes show on the canvas as you make them. The first filter of a kind that is on is the one drawn."));
}

// ---- Page. ----

function pagePage(pane: HTMLElement): void {
  const host = liveHost();
  const record = recordBox();
  const a = area();
  const monitor = host.monitors().find((one) => one.index === host.source.monitor);
  const capture = host.source.useRegion && host.source.region ? `Region at ${host.source.region.left}, ${host.source.region.top}` : monitor ? `Display ${monitor.index + 1}${monitor.primary ? " · primary" : ""}` : "No display";
  const toSource = smallButton("se-to-source", "Capture settings", "display", () => {
    closeSceneEditor();
    document.querySelector<HTMLButtonElement>('#dock .dock-tab[data-pane="source"]')?.click();
  });
  pane.append(
    section("scene", "Scene", [
      row("Canvas", h("b", { className: "se-value", textContent: `${a.width} × ${a.height}` }), record ? null : h("span", { className: "se-note", textContent: "no capture yet" })),
      row("Capture", h("span", { className: "se-value", textContent: capture })),
      row("Profile", h("span", { className: "se-value", textContent: `${profile().name} · ${host.source.fps} fps` })),
      h("div", { className: "se-actions" }, toSource),
      hint("Layers are placed as fractions of the recorded area, so the scene fits another display or region."),
    ], `${a.width} × ${a.height}`),
  );
  const backgroundRows: Child[] = [
    row("Show", seg<Background>("se-bg", [{ value: "capture", text: "Capture" }, { value: "solid", text: "Solid" }, { value: "check", text: "Clear" }], ed.background, (v) => {
      ed.background = v;
      store("record.scene-editor.bg", v);
      renderPanel();
    })),
  ];
  if (ed.background === "solid") {
    const well = h("input", { type: "color", value: ed.solid, dataset: { id: "se-bg-color" } });
    well.setAttribute("aria-label", "Background colour");
    const swatch = h("label", { className: "se-swatch", title: "Background colour" }, well);
    swatch.style.setProperty("--swatch", ed.solid);
    well.addEventListener("input", () => {
      ed.solid = well.value;
      swatch.style.setProperty("--swatch", well.value);
      store("record.scene-editor.solid", well.value);
    });
    backgroundRows.push(row("Colour", swatch));
  }
  backgroundRows.push(hint("Only while editing: the recording always has the capture under the layers."));
  pane.append(section("background", "Editing background", backgroundRows, ed.background === "check" ? "clear" : ed.background));
  const layer = primary();
  if (layer?.kind === "browser" && ed.picked.size === 1) pane.append(browserSection(layer));
  else {
    const pages = layers().filter((one) => one.kind === "browser");
    const items: Child[] = pages.length
      ? [hint("Pick a browser source to set its page:"), ...pages.map((one) => btn("se-link", [ic("globe"), h("span", { textContent: one.name }), ic("caret-right")], `Pick ${one.name}`, () => (pick([one.id]), renderPanel())))]
      : [hint("No browser sources in this scene."), h("div", { className: "se-actions" }, smallButton("se-add-browser", "Add a browser source", "globe", () => {
          const preset = presets.find((one) => one.id === "browser");
          if (!preset) return;
          edit("Add Browser", "", () => {
            const made = addLayer(preset);
            const ratio = (made.pageHeight ?? 720) / (made.pageWidth ?? 1280);
            made.h = Math.min(1, (made.w * a.width * ratio) / a.height);
            pick([made.id]);
          }, true);
        }, locked()))];
    pane.append(section("browser", "Browser page", items));
  }
}

function browserSection(layer: Layer): HTMLElement {
  const set = (label: string, apply: () => void, rebuild = true, key = "") => edit(label, key, apply, rebuild);
  const css = h("textarea", { className: "se-area mono", value: layer.css ?? "", rows: 5, placeholder: "body { font-size: 24px; }", disabled: locked(), spellcheck: false, dataset: { id: "se-css" } });
  css.setAttribute("aria-label", "Custom CSS");
  css.addEventListener("change", () => set("Page CSS", () => (layer.css = css.value)));
  const r = { w: Math.round(layer.w * area().width), h: Math.round(layer.h * area().height) };
  const pageW = layer.pageWidth ?? 1280;
  const pageH = layer.pageHeight ?? 720;
  return section("browser", "Browser page", [
    row("URL", textField("se-page-url", "Web address", layer.url ?? "", "https://", (v) => set("Page address", () => (layer.url = v.trim())))),
    row(
      "Page",
      num("se-page-w", pageW, (v) => set("Page width", () => (layer.pageWidth = clamp(v, 16, 3840)), false, `pw-${layer.id}`), { prefix: "W", min: 16, max: 3840, unit: "px" }),
      num("se-page-h", pageH, (v) => set("Page height", () => (layer.pageHeight = clamp(v, 16, 2160)), false, `ph-${layer.id}`), { prefix: "H", min: 16, max: 2160, unit: "px" }),
    ),
    chips("se-page-size", [
      { value: "1280x720", text: "1280 × 720" },
      { value: "1920x1080", text: "1920 × 1080" },
      { value: "800x600", text: "800 × 600" },
      { value: `${r.w}x${r.h}`, text: "Layer size" },
    ], `${pageW}x${pageH}`, (v) => {
      const [w, hh] = v.split("x").map(Number);
      set("Page size", () => {
        layer.pageWidth = clamp(w ?? 1280, 16, 3840);
        layer.pageHeight = clamp(hh ?? 720, 16, 2160);
      });
    }),
    row("Reload", num("se-refresh", layer.refresh ?? 0, (v) => set("Reload interval", () => (layer.refresh = Math.max(0, v)), false, `refresh-${layer.id}`), { min: 0, unit: "s" }), h("span", { className: "se-note", textContent: "every; 0 never" })),
    row("Scroll bars", toggle("se-hide-scroll", "Hide scroll bars", layer.hideScrollbars ?? true, (on) => set(on ? "Hide scroll bars" : "Show scroll bars", () => (layer.hideScrollbars = on))), h("span", { className: "se-note", textContent: (layer.hideScrollbars ?? true) ? "Hidden" : "Shown" })),
    h("div", { className: "se-css" }, h("span", { className: "se-label", textContent: "Custom CSS" }), css),
    h("div", { className: "se-actions" }, smallButton("se-page-reload", "Refresh page", "refresh", () => reloadMedia(layer))),
    browserBadge(layer),
  ], layer.url ?? "");
}

// ---- History. ----

function historyPage(pane: HTMLElement): void {
  const list = h("div", { className: "se-history", role: "list" });
  ed.steps.forEach((step, index) => {
    const node = btn(`se-step${index === ed.cursor ? " on" : ""}${index > ed.cursor ? " future" : ""}`, [ic(index === 0 ? "open" : "history"), h("span", { className: "se-step-label", textContent: step.label })], index === ed.cursor ? "The scene now" : `Go back to: ${step.label}`, () => jump(index), { id: `se-step-${index}`, disabled: locked() && index !== ed.cursor });
    list.append(node);
  });
  pane.append(
    h("div", { className: "se-pane-head" }, h("span", { className: "se-pane-title", textContent: "History" }), h("span", { className: "se-pane-sub", textContent: `${ed.steps.length - 1} step${ed.steps.length === 2 ? "" : "s"}` })),
    list,
    hint("Click a step to go back to it; later steps stay until a new change. Ctrl+Z and Ctrl+Shift+Z step through them."),
  );
}

// ---- The window. ----

function updateTop(): void {
  const { top } = ed;
  const p = profile();
  const a = area();
  const text = (node: HTMLElement, value: string) => node.textContent !== value && (node.textContent = value);
  text(top.name, p.name);
  text(top.facts, `${a.width} × ${a.height} · ${p.layers.length} layer${p.layers.length === 1 ? "" : "s"}`);
  top.undo.disabled = locked() || ed.cursor <= 0;
  top.redo.disabled = locked() || ed.cursor >= ed.steps.length - 1;
  top.undo.title = ed.cursor > 0 ? `Undo ${ed.steps[ed.cursor]!.label} (Ctrl+Z)` : "Undo (Ctrl+Z)";
  top.redo.title = ed.cursor < ed.steps.length - 1 ? `Redo ${ed.steps[ed.cursor + 1]!.label} (Ctrl+Shift+Z)` : "Redo (Ctrl+Shift+Z)";
  text(top.zoom, `${Math.round(ed.zoom * 100)}%`);
  top.lock.hidden = !locked();
  ed.root?.classList.toggle("read-only", locked());
}

const hints: Record<Tool, string> = {
  select: "Click or drag a box to pick; Shift adds. Drag to move, handles resize: Shift keeps the shape, Alt from the centre, Ctrl stops snapping. Arrows nudge.",
  crop: "Drag the edges of the picked layer to crop it, inside to move the crop. Ctrl stops snapping.",
  hand: "Drag to pan. The wheel zooms; Space pans from any tool.",
};

function updateStatus(): void {
  const { status } = ed;
  if (!status.hint) return;
  const a = area();
  status.hint.textContent = locked() ? "Recording: the scene is read-only. You can look, pick and zoom." : hints[ed.tool];
  status.pointer.textContent = ed.pointer ? `${Math.round(ed.pointer.x)}, ${Math.round(ed.pointer.y)}` : "";
  const list = pickedLayers();
  const main = primary();
  status.picked.textContent = list.length > 1 ? `${list.length} picked` : main ? `${Math.round(main.w * a.width)} × ${Math.round(main.h * a.height)}` : "";
}

function syncFields(): void {
  for (const field of ed.live) {
    if (document.activeElement === field.input || !field.input.isConnected) continue;
    const value = field.get();
    if (field.input.value !== value) field.input.value = value;
  }
}

/** True while the user types in a field of the panel. */
function typing(): boolean {
  const active = document.activeElement;
  return Boolean(active && ed.root?.contains(active) && active.matches("input:not([type=range]):not([type=color]), textarea, select"));
}

function tick(): void {
  if (!ed.open) return;
  ed.frame = requestAnimationFrame(tick);
  syncPicked();
  paint();
  syncFields();
  const now = performance.now();
  if (!ed.drag && now - ed.checked > 500) {
    // Changes made elsewhere, such as a file that finished loading, become steps too.
    ed.checked = now;
    commit("Change");
  }
  if (!typing() && panelKey() !== ed.panelKey) renderPanel();
  updateTop();
  updateStatus();
}

function onKeyDown(event: KeyboardEvent): void {
  if (!ed.open) return;
  const target = event.target instanceof Element ? event.target : null;
  if (menuOpen() || document.querySelector("dialog[open]") || target?.closest(".titlebar, .pop-menu")) return;
  if (target?.closest("input, textarea, select")) {
    // Fields keep their keys; Esc leaves the field.
    if (event.key === "Escape" && !target.classList.contains("se-rename")) {
      event.preventDefault();
      event.stopPropagation();
      (target as HTMLElement).blur();
    }
    return;
  }
  // The editor owns the keyboard: no key reaches the program behind it.
  event.stopPropagation();
  const ctrl = event.ctrlKey || event.metaKey;
  const key = event.key.length === 1 ? event.key.toLowerCase() : event.key;
  const done = () => event.preventDefault();
  if (key === "Escape") {
    done();
    if (cancelDrag()) return;
    closeSceneEditor();
  } else if (ctrl && key === "z") {
    done();
    if (event.shiftKey) redo();
    else undo();
  } else if (ctrl && key === "y") {
    done();
    redo();
  } else if (ctrl && key === "0") {
    done();
    fitView();
  } else if (ctrl && key === "1") {
    done();
    setZoom(1);
  } else if (ctrl && (key === "=" || key === "+")) {
    done();
    setZoom(ed.zoom * 1.25);
  } else if (ctrl && key === "-") {
    done();
    setZoom(ed.zoom / 1.25);
  } else if (ctrl && key === "a") {
    done();
    pick(layers().filter((one) => one.visible && !one.locked).map((one) => one.id));
  } else if (ctrl && key === "d") {
    done();
    duplicatePicked();
  } else if ((key === "Delete" || key === "Backspace") && !ctrl) {
    done();
    removePicked();
  } else if (key.startsWith("Arrow") && !ctrl) {
    done();
    const step = event.shiftKey ? 10 : 1;
    nudge(key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0, key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0);
  } else if (key === " ") {
    done();
    ed.space = true;
  } else if (!ctrl && !event.altKey && (key === "v" || key === "c" || key === "h")) {
    done();
    setTool(key === "v" ? "select" : key === "c" ? "crop" : "hand");
    if (ed.tab === "filters") renderPanel();
  }
}

function onKeyUp(event: KeyboardEvent): void {
  if (!ed.open) return;
  if (event.key === " ") {
    ed.space = false;
    const target = event.target instanceof Element ? event.target : null;
    if (!target?.closest("input, textarea, select")) event.preventDefault();
  }
}

function onRoute(): void {
  // The title bar stays usable: leaving the screen closes the editor.
  if (!/^#\/video/.test(location.hash)) closeSceneEditor();
}

function build(): HTMLElement {
  const titlebar = document.querySelector(".titlebar");
  const topEdge = Math.max(0, titlebar?.getBoundingClientRect().bottom ?? 0);
  const root = h("div", { className: "se" });
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", "Scene editor");
  root.style.top = `${topEdge}px`;

  // Top bar.
  const name = h("span", { className: "se-name" });
  const facts = h("span", { className: "se-facts" });
  const undoButton = iconBtn("undo", "Undo (Ctrl+Z)", undo, { id: "se-undo" });
  const redoButton = iconBtn("redo", "Redo (Ctrl+Shift+Z)", redo, { id: "se-redo" });
  const zoomLabel = btn("se-zoom", ["100%"], "Fit to the window (Ctrl+0)", fitView, { id: "se-zoom" });
  const lock = h("span", { className: "se-locknote", textContent: "Recording · read-only" });
  const doneButton = btn("se-btn primary", ["Done"], "Close the scene editor (Esc)", () => closeSceneEditor(), { id: "se-done" });
  const bar = h(
    "header",
    { className: "se-top" },
    h("span", { className: "se-title" }, ic("layers"), h("span", { className: "se-key", textContent: "Scene" }), name, facts),
    h("div", { className: "se-group" }, undoButton, redoButton),
    h(
      "div",
      { className: "se-group" },
      iconBtn("minus", "Zoom out (Ctrl+-)", () => setZoom(ed.zoom / 1.25)),
      zoomLabel,
      iconBtn("plus", "Zoom in (Ctrl+=)", () => setZoom(ed.zoom * 1.25)),
      btn("se-btn ghost", ["Fit"], "Fit to the window (Ctrl+0)", fitView, { id: "se-fit" }),
      btn("se-btn ghost", ["100%"], "Actual pixels (Ctrl+1)", () => setZoom(1), { id: "se-100" }),
    ),
    h("span", { className: "se-spacer" }),
    lock,
    doneButton,
  );
  ed.top = { name, facts, undo: undoButton, redo: redoButton, zoom: zoomLabel, lock };

  // Tool strip.
  const tools = h("nav", { className: "se-tools" });
  tools.setAttribute("aria-label", "Tools");
  ed.toolButtons.clear();
  for (const [id, label, key, iconName] of [["select", "Select and transform", "V", "select"], ["crop", "Crop", "C", "crop"], ["hand", "Hand", "H", "hand"]] as const) {
    const node = btn("se-tool", [ic(iconName), h("kbd", { textContent: key })], `${label} (${key})`, () => {
      setTool(id);
      if (ed.tab === "filters") renderPanel();
    }, { id: `se-tool-${id}`, pressed: ed.tool === id });
    ed.toolButtons.set(id, node);
    tools.append(node);
  }
  tools.append(h("span", { className: "se-sep" }));
  const addTool = btn("se-tool", [ic("plus")], "Add a source", (event) => addSource(event.currentTarget as HTMLElement), { id: "se-tool-add" });
  addTool.setAttribute("aria-haspopup", "menu");
  tools.append(addTool);

  // Canvas.
  const stage = h("div", { className: "se-stage" });
  const view = h("canvas", { className: "se-view" });
  const over = h("canvas", { className: "se-over", tabIndex: 0 });
  over.setAttribute("aria-label", "Scene canvas");
  stage.append(view, over);
  over.addEventListener("pointerdown", onPointerDown);
  over.addEventListener("pointermove", onPointerMove);
  over.addEventListener("pointerup", onPointerUp);
  over.addEventListener("pointercancel", onPointerUp);
  over.addEventListener("pointerleave", () => {
    if (!ed.drag) {
      ed.hover = "";
      ed.hoverHandle = null;
      ed.pointer = null;
    }
  });
  over.addEventListener("wheel", onWheel, { passive: false });
  over.addEventListener("dblclick", onDoubleClick);
  over.addEventListener("contextmenu", (event) => event.preventDefault());

  // Panel.
  const side = h("aside", { className: "se-side" });
  const tabs = h("div", { className: "se-tabs", role: "tablist" });
  ed.tabButtons.clear();
  ed.panes = {} as Record<Tab, HTMLElement>;
  for (const [id, label] of [["layers", "Layers"], ["properties", "Properties"], ["filters", "Filters"], ["page", "Page"], ["history", "History"]] as const) {
    const node = btn("se-tab", [h("span", { textContent: label })], label, () => showTab(id), { id: `se-tab-${id}` });
    node.setAttribute("role", "tab");
    ed.tabButtons.set(id, node);
    tabs.append(node);
    const pane = h("div", { className: "se-pane", role: "tabpanel", dataset: { pane: id } });
    ed.panes[id] = pane;
  }
  side.append(tabs, ...Object.values(ed.panes));

  // Status line.
  const hintNode = h("span", { className: "se-hint-line" });
  const pointer = h("span", { className: "se-info" });
  const picked = h("span", { className: "se-info" });
  const status = h("footer", { className: "se-statusbar" }, hintNode, picked, pointer);
  ed.status = { hint: hintNode, pointer, picked };

  const anchor = h("div", { className: "se-anchor" });
  root.append(bar, tools, stage, side, status, anchor);
  // Keys from inside the editor go no further than the editor.
  root.addEventListener("keydown", (event) => event.stopPropagation());
  ed.root = root;
  ed.stage = stage;
  ed.view = view;
  ed.over = over;
  ed.anchor = anchor;
  return root;
}

/** Opens the scene editor, on one layer when given. */
export function openSceneEditor(layerId?: string): void {
  if (ed.open) {
    if (layerId && byId(layerId)) {
      pick([layerId]);
      showTab("properties");
    }
    return;
  }
  ed.returnFocus = document.activeElement as HTMLElement | null;
  if (layerId && byId(layerId)) {
    pick([layerId]);
    ed.tab = "properties";
  } else ed.picked = scene.selected && byId(scene.selected) ? new Set([scene.selected]) : new Set();
  ed.open = true;
  ed.steps = [{ label: "Opened", json: snapshot() }];
  ed.cursor = 0;
  ed.last = { key: "", at: 0, step: -1 };
  ed.drag = null;
  ed.renaming = "";
  ed.fit = true;
  ed.tool = "select";
  const root = build();
  document.body.append(root);
  document.body.classList.add("se-open");
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("hashchange", onRoute);
  fitView();
  renderPanel();
  updateTop();
  updateStatus();
  ed.over?.focus({ preventScroll: true });
  ed.frame = requestAnimationFrame(tick);
}

export function closeSceneEditor(): void {
  if (!ed.open) return;
  ed.open = false;
  cancelAnimationFrame(ed.frame);
  window.removeEventListener("keydown", onKeyDown, true);
  window.removeEventListener("keyup", onKeyUp, true);
  window.removeEventListener("hashchange", onRoute);
  ed.root?.remove();
  ed.root = ed.stage = ed.view = ed.over = ed.anchor = null;
  ed.live = [];
  ed.space = false;
  document.body.classList.remove("se-open");
  save();
  liveHost().render();
  if (ed.returnFocus?.isConnected) ed.returnFocus.focus({ preventScroll: true });
}

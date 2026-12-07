// State of the scene editor, its icons and element helpers.

import * as vdraw from "../vdraw";
import { canvasOf, profile, scene, screenId, screenLayer } from "../scene";
import { icon, liveHost } from "../live";

export type Child = Node | string | null | false;
export type Tool = "select" | "crop" | "hand";
export type Tab = "layers" | "properties" | "filters" | "page" | "history";
export type Background = "capture" | "solid" | "check";
type Side = "left" | "top" | "right" | "bottom";
export interface Frac {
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

export function ic(name: string): SVGSVGElement {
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
export const store = (key: string, value: unknown) => {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Kept for this session only.
  }
};

export const ed = {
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

export const layers = () => profile().layers;
export const byId = (id: string) => (id === screenId ? screenLayer() : (layers().find((one) => one.id === id) ?? null));
export const primary = () => byId(scene.selected);
export const pickedLayers = () => [...layers(), screenLayer()].filter((one) => ed.picked.has(one.id));
/** The picked overlays, without the screen, which cannot be copied or deleted. */
export const pickedOverlays = () => layers().filter((one) => ed.picked.has(one.id));
export const locked = () => liveHost().recording().phase !== "idle";
export const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

/** The output canvas: the size the layers are placed in. */
export function area(): { width: number; height: number } {
  return canvasOf();
}

export function h<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> } = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  return liveHost().h(tag, props, ...children);
}

/** A button; one with only an icon is named by its title. */
export function btn(className: string, content: Child[], title: string, action: (event: MouseEvent) => void, options: { id?: string; disabled?: boolean; pressed?: boolean } = {}): HTMLButtonElement {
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
export const iconBtn = (name: string, title: string, action: (event: MouseEvent) => void, options: { id?: string; disabled?: boolean; pressed?: boolean } = {}) => btn("se-ic", [ic(name)], title, action, options);

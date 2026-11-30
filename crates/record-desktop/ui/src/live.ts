// The live side of the screen capture screen: the source map, the region
// on the viewer, the output settings, and the recording display over the
// picture.

import * as draw from "./draw";
import * as vdraw from "./vdraw";
import type { Bridge, Monitor, Region } from "./types";
import { addLayer, addProfile, bitrateOf, drawLayerAt, drawLayers, drawNow, duplicateLayer, isLive, layerAt, liveRegions, load as loadScene, moveLayer, placeLayer, placeOf, presets, profile, qualities, rasterizeStill, removeLayer, removeProfile, save, scene, selectedLayer, whenPicturesLoad } from "./scene";
import type { Layer, LayerKind, PresetGroup } from "./scene";
import { listCameras, mediaSettled, mediaStatus, pageGeneration, reloadMedia, restartMedia, setupMedia, syncMedia } from "./media";
import { startLiveOverlay } from "./overlay";
import { openSceneEditor, sceneEditorOpen } from "./scene-editor";

type Child = Node | string | null | false;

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

let host: LiveHost;
/** The program's side of the live screen, for the scene editor. */
export const liveHost = () => host;
const $ =<T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

/** The smallest region the recorder takes. */
const least = 32;

/** What the pointer does on the viewer. */
const pointer = { hover: null as vdraw.FrameHandle | null, held: false };

const idle = () => host.recording().phase === "idle";

/** The part of the desktop that the next recording takes. */
export function recordBox(): Region | null {
  const { source } = host;
  if (source.useRegion && source.region) return source.region;
  return host.monitors().find((one) => one.index === source.monitor) ?? null;
}

/** The monitor that holds most of a region. */
function monitorOf(region: Region): Monitor | null {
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

const size = (box: { width: number; height: number }) => `${box.width} × ${box.height}`;

// ---- The side panels. ----

function chooseMonitor(index: number): void {
  const { source } = host;
  if (!idle()) return;
  const changed = source.monitor !== index || source.useRegion;
  source.monitor = index;
  source.useRegion = false;
  if (changed) {
    source.picture?.close();
    source.picture = null;
  }
  host.render();
}

function useRegion(): void {
  const { source } = host;
  if (!idle()) return;
  if (!source.region) {
    host.pickRegion();
    return;
  }
  source.useRegion = true;
  host.render();
}

/** Small line icons of the side panels, drawn on a 16 unit grid. */
const icons: Record<string, string> = {
  display: '<rect x="1.5" y="2.5" width="13" height="9" rx="1"/><path d="M5.5 14.5h5M8 11.5v3"/>',
  region: '<path d="M1.5 5V2.5a1 1 0 0 1 1-1H5M11 1.5h2.5a1 1 0 0 1 1 1V5M14.5 11v2.5a1 1 0 0 1-1 1H11M5 14.5H2.5a1 1 0 0 1-1-1V11"/><rect x="5" y="5" width="6" height="6" rx=".5"/>',
  select: '<path d="M2.5 2.5l4.2 11 1.6-4.6 4.6-1.6z"/>',
  eye: '<path d="M1 8s2.6-4.5 7-4.5S15 8 15 8s-2.6 4.5-7 4.5S1 8 1 8z"/><circle cx="8" cy="8" r="2"/>',
  hidden: '<path d="M2 2l12 12M6.4 3.8A7 7 0 0 1 8 3.5C12.4 3.5 15 8 15 8a12 12 0 0 1-2 2.5M10.2 12A7 7 0 0 1 8 12.5C3.6 12.5 1 8 1 8a12 12 0 0 1 2.6-3"/>',
  lock: '<rect x="3" y="7" width="10" height="7.5" rx="1"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/>',
  unlock: '<rect x="3" y="7" width="10" height="7.5" rx="1"/><path d="M5 7V5a3 3 0 0 1 5.8-1"/>',
  text: '<path d="M3 3.5h10M8 3.5v10M6 13.5h4"/>',
  image: '<rect x="1.5" y="2.5" width="13" height="11" rx="1"/><circle cx="5.5" cy="6" r="1.3"/><path d="M1.5 12l4-4 3 3 2-2 4 4"/>',
  shape: '<rect x="2.5" y="2.5" width="11" height="11" rx="2"/>',
  up: '<path d="M8 13V3M3.5 7.5L8 3l4.5 4.5"/>',
  down: '<path d="M8 3v10M3.5 8.5L8 13l4.5-4.5"/>',
  copy: '<rect x="5" y="5" width="9" height="9" rx="1"/><path d="M11 5V3a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h2"/>',
  trash: '<path d="M2.5 4.5h11M6 4.5V2.5h4v2M4 4.5l.8 9.2a1 1 0 0 0 1 .8h4.4a1 1 0 0 0 1-.8l.8-9.2"/>',
  plus: '<path d="M8 2.5v11M2.5 8h11"/>',
  rename: '<path d="M10.5 2.5l3 3-8 8H2.5v-3z"/>',
  grip: '<circle cx="6" cy="4" r=".9"/><circle cx="10" cy="4" r=".9"/><circle cx="6" cy="8" r=".9"/><circle cx="10" cy="8" r=".9"/><circle cx="6" cy="12" r=".9"/><circle cx="10" cy="12" r=".9"/>',
  profile: '<path d="M2 4.5h12M2 8h12M2 11.5h12"/><circle cx="5" cy="4.5" r="1.4"/><circle cx="11" cy="8" r="1.4"/><circle cx="7" cy="11.5" r="1.4"/>',
  caret: '<path d="M5 6.5l3 3 3-3"/>',
  "caret-right": '<path d="M6.5 5l3 3-3 3"/>',
  check: '<path d="M3.5 8.5l3 3 6-7"/>',
  camera: '<rect x="1.5" y="4" width="9.5" height="8" rx="1.5"/><path d="M11 7l3.5-2v6L11 9"/>',
  gif: '<rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M6.5 6v4l3.5-2z"/>',
  film: '<rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M4.5 2.5v11M11.5 2.5v11M1.5 6h3M1.5 10h3M11.5 6h3M11.5 10h3"/>',
  globe: '<circle cx="8" cy="8" r="6.5"/><path d="M1.5 8h13M8 1.5c2 2 2.8 4.2 2.8 6.5S10 12.5 8 14.5M8 1.5C6 3.5 5.2 5.7 5.2 8S6 12.5 8 14.5"/>',
  lower: '<rect x="1.5" y="9.5" width="13" height="4" rx="1"/><path d="M3.5 11.5h6"/>',
  clock: '<circle cx="8" cy="8" r="6.5"/><path d="M8 4.5V8l2.5 1.5"/>',
  timer: '<circle cx="8" cy="9" r="5.5"/><path d="M6.5 1.5h3M8 9V6.2M12.2 4.8l1-1"/>',
  hourglass: '<path d="M4 1.5h8M4 14.5h8M5 1.5c0 3.5 6 3.5 6 6.5s-6 3-6 6.5M11 1.5c0 3.5-6 3.5-6 6.5s6 3 6 6.5"/>',
  fill: '<rect x="1.5" y="2.5" width="13" height="11" rx="1" fill="currentColor" fill-opacity=".35"/>',
  gradient: '<rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M5 2.5v11M8 2.5v11M11 2.5v11" stroke-dasharray="1 1.5"/>',
  border: '<rect x="1.5" y="2.5" width="13" height="11"/><rect x="4" y="5" width="8" height="6" stroke-dasharray="1.5 1.5"/>',
  frame: '<rect x="1.5" y="2.5" width="13" height="11" rx="3"/>',
  filter: '<path d="M2 3h12l-4.5 5.5V13l-3-1.5v-3z"/>',
  refresh: '<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3.5H10"/>',
  pencil: '<path d="M10.8 2.7l2.5 2.5-7.8 7.8-3.2.7.7-3.2z"/><path d="M9.3 4.2l2.5 2.5"/>',
};

export function icon(name: string): SVGSVGElement {
  const template = document.createElement("template");
  template.innerHTML = `<svg class="lic" viewBox="0 0 16 16" aria-hidden="true">${icons[name] ?? ""}</svg>`;
  return template.content.firstElementChild as SVGSVGElement;
}

/** A small button with an icon, for the bars of the panels. */
function iconButton(id: string, name: string, title: string, enabled: boolean, action: () => void, pressed?: boolean): HTMLButtonElement {
  const button = host.h("button", { type: "button", className: "icon", disabled: !enabled, title, dataset: { id } }, icon(name));
  button.setAttribute("aria-label", title);
  if (pressed !== undefined) button.setAttribute("aria-pressed", String(pressed));
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    action();
  });
  return button;
}

/** The monitors drawn in their places, each a button; the region shows on them. */
function sourceMap(parent: HTMLElement): void {
  const { h, source } = host;
  const monitors = host.monitors();
  const map = h("div", { className: "map" });
  const frame = h("div", { className: "source-map" }, map);
  parent.append(frame);
  if (!monitors.length) {
    map.append(h("p", { className: "note", textContent: "No monitors" }));
    return;
  }
  const left = Math.min(...monitors.map((one) => one.left));
  const top = Math.min(...monitors.map((one) => one.top));
  const width = Math.max(...monitors.map((one) => one.left + one.width)) - left;
  const height = Math.max(...monitors.map((one) => one.top + one.height)) - top;
  map.style.setProperty("--ratio", String(width / height));
  const place = (element: HTMLElement, box: Region) => {
    element.style.left = `${((box.left - left) / width) * 100}%`;
    element.style.top = `${((box.top - top) / height) * 100}%`;
    element.style.width = `${(box.width / width) * 100}%`;
    element.style.height = `${(box.height / height) * 100}%`;
  };
  const free = idle();
  for (const monitor of monitors) {
    const chosen = monitor.index === source.monitor;
    const button = h(
      "button",
      {
        type: "button",
        className: `mon${chosen ? " sel" : ""}${chosen && source.useRegion ? " holds" : ""}${monitor.primary ? " primary" : ""}`,
        disabled: !free && !chosen,
        dataset: { id: `monitor-${monitor.index}` },
        title: `Display ${monitor.index + 1} · ${size(monitor)}${monitor.primary ? " · primary" : ""}`,
      },
      h("b", { textContent: String(monitor.index + 1) }),
      h("span", { textContent: size(monitor) }),
    );
    button.setAttribute("aria-pressed", String(chosen && !source.useRegion));
    button.addEventListener("click", () => chooseMonitor(monitor.index));
    place(button, monitor);
    map.append(button);
  }
  if (source.region) {
    const region = h("div", { className: `map-region${source.useRegion ? " on" : ""}` });
    place(region, source.region);
    map.append(region);
  }
  fitMap(frame);
}

/** Sizes the map to the largest box of its shape inside its frame. */
function fitMap(frame: HTMLElement): void {
  const map = frame.firstElementChild as HTMLElement | null;
  if (!map) return;
  const ratio = Number(map.style.getPropertyValue("--ratio")) || 16 / 9;
  const box = frame.getBoundingClientRect();
  if (!box.width || !box.height) return;
  const width = Math.max(40, box.width - 4);
  const height = Math.max(30, box.height - 4);
  const [mapWidth, mapHeight] = width / height > ratio ? [height * ratio, height] : [width, width / ratio];
  map.style.width = `${mapWidth}px`;
  map.style.height = `${mapHeight}px`;
}

/** The sizes a region can take at once, centred on its display. */
const regionPresets: { label: string; width: number; height: number; title: string }[] = [
  { label: "720p", width: 1280, height: 720, title: "1280 × 720, 16:9" },
  { label: "1080p", width: 1920, height: 1080, title: "1920 × 1080, 16:9" },
  { label: "Square", width: 1080, height: 1080, title: "1080 × 1080, 1:1" },
  { label: "Vertical", width: 1080, height: 1920, title: "1080 × 1920, 9:16, scaled to fit the display" },
];

const even = (value: number) => Math.max(least, Math.round(value / 2) * 2);

/** Sets the region inside the monitor that holds it, and records it. */
function setRegion(next: Region): void {
  const { source } = host;
  const monitor = (source.region && monitorOf(source.region)) ?? host.monitors().find((one) => one.index === source.monitor);
  if (!monitor) return;
  const width = Math.min(monitor.width, even(next.width));
  const height = Math.min(monitor.height, even(next.height));
  const left = Math.round(Math.min(monitor.left + monitor.width - width, Math.max(monitor.left, next.left)));
  const top = Math.round(Math.min(monitor.top + monitor.height - height, Math.max(monitor.top, next.top)));
  source.region = { left, top, width, height };
  source.useRegion = true;
  host.render();
}

function presetRegion(width: number, height: number): void {
  const { source } = host;
  const monitor = host.monitors().find((one) => one.index === source.monitor);
  if (!monitor || !idle()) return;
  const scale = Math.min(1, monitor.width / width, monitor.height / height);
  const [w, h] = [even(width * scale), even(height * scale)];
  setRegion({ left: monitor.left + (monitor.width - w) / 2, top: monitor.top + (monitor.height - h) / 2, width: w, height: h });
}

/** A labelled number field that commits on Enter or when it loses the focus. */
function numberField(id: string, label: string, value: number, enabled: boolean, commit: (value: number) => void, options: { min?: number; max?: number; step?: number; unit?: string } = {}): HTMLElement {
  const { h } = host;
  const input = h("input", { type: "number", value: String(Math.round(value)), disabled: !enabled, dataset: { id } });
  if (options.min !== undefined) input.min = String(options.min);
  if (options.max !== undefined) input.max = String(options.max);
  input.step = String(options.step ?? 1);
  input.setAttribute("aria-label", label);
  input.addEventListener("change", () => {
    const number = Number(input.value);
    if (Number.isFinite(number)) commit(number);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") input.blur();
  });
  return h("label", { className: "num-field" }, h("span", { textContent: label }), input, options.unit ? h("i", { textContent: options.unit }) : null);
}

/** The capture: the displays, the way to pick, and the exact region. */
function renderSource(): void {
  const { h, source } = host;
  const free = idle();
  const root = $("sources");
  root.replaceChildren();
  const monitor = host.monitors().find((one) => one.index === source.monitor);

  const head = h("div", { className: "src-head" }, h("span", { className: "dock-label", textContent: "Capture" }), h("span", { className: "src-what", textContent: source.useRegion && source.region ? `Region on display ${(monitorOf(source.region)?.index ?? source.monitor) + 1}` : monitor ? `Display ${monitor.index + 1}${monitor.primary ? " · primary" : ""}` : "No display" }));
  root.append(head);
  sourceMap(root);

  const way = (id: string, name: string, label: string, value: string, pressed: boolean, action: () => void, title: string) => {
    const button = h("button", { type: "button", className: "way", disabled: !free, dataset: { id }, title }, icon(name), h("span", { className: "way-label", textContent: label }), h("span", { className: "way-val", textContent: value }));
    button.setAttribute("aria-pressed", String(pressed));
    button.addEventListener("click", action);
    return button;
  };
  root.append(
    h(
      "div",
      { className: "ways", role: "group" },
      way("source-display", "display", "Display", monitor ? size(monitor) : "–", !source.useRegion, () => chooseMonitor(source.monitor), "Record the whole display"),
      way("source-region", "region", "Region", source.region ? size(source.region) : "none yet", source.useRegion, useRegion, "Record a part of the display"),
      way("source-select", "select", "Select", "on screen", false, () => host.pickRegion(), "Draw a region on the desktop itself"),
    ),
  );

  // The exact region, as numbers, and the sizes it can take at once.
  const region = source.region;
  const box = h("section", { className: `region-box${source.useRegion ? "" : " off"}` });
  box.append(h("div", { className: "src-head" }, h("span", { className: "dock-label", textContent: "Region" }), h("span", { className: "hint", textContent: source.useRegion ? "Drag on the viewer to move or resize" : "Drag on the viewer to draw one" })));
  const editable = free && Boolean(region);
  const r = region ?? { left: 0, top: 0, width: 0, height: 0 };
  box.append(
    h(
      "div",
      { className: "num-grid" },
      numberField("region-x", "X", r.left, editable, (value) => setRegion({ ...r, left: value })),
      numberField("region-y", "Y", r.top, editable, (value) => setRegion({ ...r, top: value })),
      numberField("region-w", "W", r.width, editable, (value) => setRegion({ ...r, width: value }), { min: least, step: 2 }),
      numberField("region-h", "H", r.height, editable, (value) => setRegion({ ...r, height: value }), { min: least, step: 2 }),
    ),
  );
  const presets = h("div", { className: "chips" });
  for (const preset of regionPresets) {
    const fits = monitor ? preset.width <= monitor.width && preset.height <= monitor.height : true;
    const button = h("button", { type: "button", className: "chip", disabled: !free, title: fits ? preset.title : `${preset.title} · larger than the display, so it is scaled down`, dataset: { id: `region-${preset.label}` } }, h("span", { textContent: preset.label }));
    const active = region && source.useRegion && region.width * preset.height === region.height * preset.width && (region.width === preset.width || !fits);
    button.setAttribute("aria-pressed", String(Boolean(active)));
    button.addEventListener("click", () => presetRegion(preset.width, preset.height));
    presets.append(button);
  }
  box.append(presets);
  root.append(box);
  // The sound of the recording has its own page beside the viewer: Audio sources.
  if (!free) root.append(h("p", { className: "hint lockout", textContent: "The capture is fixed while recording." }));
}

// ---- A small menu that drops from a button. ----

export interface MenuItem {
  label: string;
  icon?: string;
  hint?: string;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  /** Keeps the menu open after the item runs. */
  stay?: boolean;
  run?: () => void;
}
export type MenuEntry = MenuItem | "-" | { heading: string };

let closeMenu: (() => void) | null = null;

/** True while a menu of this module is open. */
export const menuOpen = () => closeMenu !== null;

/** Opens a menu under a button. Arrow keys move, Enter runs, Esc closes. */
export function popMenu(anchor: HTMLElement, entries: MenuEntry[] | (() => MenuEntry[])): void {
  if (closeMenu) {
    const wasMine = anchor.getAttribute("aria-expanded") === "true";
    closeMenu();
    if (wasMine) return;
  }
  const { h } = host;
  const list = () => (typeof entries === "function" ? entries() : entries);
  const menu = h("div", { className: "pop-menu", role: "menu" });
  const build = () => {
    menu.replaceChildren();
    for (const entry of list()) {
      if (entry === "-") {
        menu.append(h("div", { className: "pop-sep", role: "separator" }));
        continue;
      }
      if ("heading" in entry) {
        menu.append(h("div", { className: "pop-head", role: "presentation", textContent: entry.heading }));
        continue;
      }
      const item = h(
        "button",
        { type: "button", className: `pop-item${entry.danger ? " danger" : ""}${entry.checked ? " checked" : ""}`, disabled: Boolean(entry.disabled), role: "menuitem" },
        h("span", { className: "pop-ic" }, entry.checked ? icon("check") : entry.icon ? icon(entry.icon) : ""),
        h("span", { className: "pop-label", textContent: entry.label }),
        entry.hint ? h("span", { className: "pop-hint", textContent: entry.hint }) : null,
      );
      item.addEventListener("click", () => {
        entry.run?.();
        if (entry.stay) build();
        else close();
      });
      menu.append(item);
    }
  };
  build();
  document.body.append(menu);
  const place = anchor.getBoundingClientRect();
  const box = menu.getBoundingClientRect();
  const fitsRight = place.left + box.width <= window.innerWidth - 8;
  const left = Math.max(8, fitsRight ? place.left : place.right - box.width);
  const below = place.bottom + 4 + box.height <= window.innerHeight - 8;
  menu.style.left = `${left}px`;
  menu.style.top = `${below ? place.bottom + 4 : Math.max(8, place.top - box.height - 4)}px`;
  anchor.setAttribute("aria-expanded", "true");
  const items = () => [...menu.querySelectorAll<HTMLButtonElement>(".pop-item:enabled")];
  items()[0]?.focus();
  const onKey = (event: KeyboardEvent) => {
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      close();
      anchor.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      all[(at + (event.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
    } else if (event.key === "Home") all[0]?.focus();
    else if (event.key === "End") all[all.length - 1]?.focus();
    else if (event.key === "Tab") close();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const onPointer = (event: PointerEvent) => {
    if (!menu.contains(event.target as Node) && !anchor.contains(event.target as Node)) close();
  };
  function close(): void {
    menu.remove();
    anchor.setAttribute("aria-expanded", "false");
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("pointerdown", onPointer, true);
    window.removeEventListener("resize", close);
    closeMenu = null;
  }
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("pointerdown", onPointer, true);
  window.addEventListener("resize", close);
  closeMenu = close;
}

/** A box with its title set into the top edge, as the panels of the program. */
function box(title: string, ...children: Child[]): HTMLElement {
  const { h } = host;
  return h("section", { className: "lbox" }, h("span", { className: "lbox-title", textContent: title }), h("div", { className: "lbox-body" }, ...children));
}

/** Opens one page of the live dock. */
function openPane(pane: string): void {
  document.querySelector<HTMLButtonElement>(`#dock .dock-tab[data-pane="${pane}"]`)?.click();
}

// ---- The profile bar. ----

const profileUi = { renaming: false, deleteArmed: 0 };

function switchProfile(id: string): void {
  if (!idle()) return;
  scene.current = id;
  scene.selected = "";
  host.source.fps = profile().fps;
  save();
  host.render();
}

/** One line that says what the profile records. */
function profileSummary(): string {
  const current = profile();
  const box = recordBox();
  const height = box ? `${box.height}p` : "";
  const quality = qualities.find((one) => one.id === current.quality)?.label ?? "";
  const layers = current.layers.filter((one) => one.visible).length;
  return [height, `${host.source.fps} fps`, quality, layers ? `${layers} layer${layers === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
}

function renderProfiles(): void {
  const { h } = host;
  const free = idle();
  const root = $("profile-bar");
  root.replaceChildren();
  const current = profile();
  if (profileUi.renaming) {
    const input = h("input", { type: "text", className: "profile-name", value: current.name, maxLength: 40, dataset: { id: "profile-rename" } });
    input.setAttribute("aria-label", "Profile name");
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      if (keep && name) current.name = name;
      profileUi.renaming = false;
      save();
      host.render();
    };
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") finish(true);
      if (event.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
    root.append(h("span", { className: "profile-key", textContent: "Name" }), input);
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
    return;
  }
  const pick = h(
    "button",
    { type: "button", className: "profile-btn", disabled: !free, title: free ? "Profiles: output settings and layers kept together" : "The profile is fixed while recording", dataset: { id: "profile-pick" } },
    h("span", { className: "profile-key", textContent: "Profile" }),
    h("span", { className: "profile-current", textContent: current.name }),
    icon("caret"),
  );
  pick.setAttribute("aria-haspopup", "menu");
  pick.addEventListener("click", () =>
    popMenu(pick, () => {
      const armed = Date.now() - profileUi.deleteArmed < 3000;
      return [
        ...scene.profiles.map((one): MenuItem => ({ label: one.name, checked: one.id === scene.current, run: () => switchProfile(one.id) })),
        "-",
        {
          label: "New profile",
          icon: "plus",
          run: () => {
            addProfile();
            host.source.fps = profile().fps;
            profileUi.renaming = true;
            host.render();
          },
        },
        {
          label: "Duplicate",
          icon: "copy",
          hint: current.name,
          run: () => {
            addProfile(current);
            profileUi.renaming = true;
            host.render();
          },
        },
        {
          label: "Rename…",
          icon: "rename",
          hint: "F2",
          run: () => {
            profileUi.renaming = true;
            host.render();
          },
        },
        "-",
        {
          label: armed ? "Click again to delete" : "Delete profile",
          icon: "trash",
          danger: true,
          stay: !armed,
          disabled: scene.profiles.length < 2,
          hint: scene.profiles.length < 2 ? "the last one stays" : current.name,
          run: () => {
            if (armed) {
              profileUi.deleteArmed = 0;
              removeProfile();
              host.source.fps = profile().fps;
              host.render();
            } else profileUi.deleteArmed = Date.now();
          },
        },
      ];
    }),
  );
  pick.addEventListener("keydown", (event) => {
    if (event.key === "F2" && free) {
      event.preventDefault();
      profileUi.renaming = true;
      host.render();
    }
  });
  root.append(pick, h("span", { className: "profile-sum", textContent: profileSummary() }));
}

// ---- Layers. ----

export const kindIcon: Record<LayerKind, string> = { text: "text", image: "image", shape: "shape", gradient: "gradient", camera: "camera", video: "film", browser: "globe", clock: "clock", timer: "timer", countdown: "hourglass" };
export const kindName: Record<LayerKind, string> = { text: "Text", image: "Picture", shape: "Shape", gradient: "Gradient", camera: "Camera", video: "Video", browser: "Browser", clock: "Clock", timer: "Timer", countdown: "Countdown" };
let renamingLayer = "";
let dragLayer = "";
/** The small pictures of the list that move: a camera, a video, a page, an animation. */
const liveThumbs = new Map<HTMLCanvasElement, Layer>();
let thumbsDrawn = 0;

function changed(rebuild = false): void {
  save();
  if (rebuild) {
    // A rebuild asked for is a rebuild done, whatever the key says.
    shown.layers = "";
    host.render();
  }
}

function select(layerId: string): void {
  scene.selected = layerId;
  host.render();
}

/** Media sources fill their small picture; the rest show in their place on the recording. */
const fillsThumb = (layer: Layer) => layer.kind === "camera" || layer.kind === "video" || layer.kind === "browser" || layer.kind === "image";

function paintThumb(canvas: HTMLCanvasElement, layer: Layer): void {
  const g = canvas.getContext("2d")!;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.clearRect(0, 0, canvas.width, canvas.height);
  g.setTransform(2, 0, 0, 2, 0, 0);
  const shown = fillsThumb(layer) ? { ...layer, x: 0, y: 0, w: 1, h: 1, fit: "cover" as const } : layer;
  drawLayerAt(g, { ...shown, visible: true, opacity: Math.max(0.35, layer.opacity) }, { x: 0, y: 0, width: 34, height: 20 }, drawNow(host.recording().seconds));
}

/** A small picture of one layer, as the layer list of a paint program shows. */
export function layerThumb(layer: Layer | null): HTMLElement {
  const { h } = host;
  const frame = h("span", { className: `lthumb${layer ? ` ${layer.kind}` : " capture"}` });
  if (!layer) {
    frame.append(icon(host.source.useRegion ? "region" : "display"));
    return frame;
  }
  if (layer.kind === "text") {
    frame.append(h("b", { textContent: "T" }));
    if (layer.fill) frame.style.background = layer.fill;
    if (layer.color) frame.style.color = layer.color;
    return frame;
  }
  if (layer.kind === "clock" || layer.kind === "timer" || layer.kind === "countdown") {
    frame.append(icon(kindIcon[layer.kind]));
    if (layer.fill) frame.style.background = layer.fill;
    return frame;
  }
  const status = mediaStatus(layer);
  // Until a source has a picture, its icon stands in.
  if (fillsThumb(layer) && status.state !== "ready" && !(layer.kind === "image" && layer.src)) {
    frame.append(icon(status.state === "error" ? "hidden" : kindIcon[layer.kind]));
    if (status.state === "error") frame.classList.add("bad");
    return frame;
  }
  const canvas = h("canvas", { width: 68, height: 40 });
  paintThumb(canvas, layer);
  if (fillsThumb(layer) && isLive(layer)) liveThumbs.set(canvas, layer);
  frame.append(canvas);
  return frame;
}

/** Draws the moving small pictures again, a few times a second. */
function paintLiveThumbs(): void {
  const now = performance.now();
  if (now - thumbsDrawn < 125) return;
  thumbsDrawn = now;
  for (const [canvas, layer] of liveThumbs) {
    if (!canvas.isConnected) liveThumbs.delete(canvas);
    else paintThumb(canvas, layer);
  }
}

function layerRow(layer: Layer, index: number, free: boolean): HTMLElement {
  const { h } = host;
  const picked = layer.id === scene.selected;
  const row = h("div", { className: `lrow${picked ? " sel" : ""}${layer.visible ? "" : " off"}${layer.locked ? " locked" : ""}`, tabIndex: 0, dataset: { id: `layer-${layer.id}`, layer: layer.id } });
  row.setAttribute("role", "option");
  row.setAttribute("aria-selected", String(picked));
  row.draggable = free && renamingLayer !== layer.id;
  const box = recordBox();
  const status = mediaStatus(layer);
  const state = status.state === "preview" ? " · preview only" : status.state === "error" ? " · not working" : status.state === "loading" ? " · loading" : "";
  const sub = `${kindName[layer.kind]}${state}${box ? ` · ${Math.round(layer.w * box.width)} × ${Math.round(layer.h * box.height)}` : ""}${layer.opacity < 1 ? ` · ${Math.round(layer.opacity * 100)}%` : ""}`;
  let name: HTMLElement;
  if (renamingLayer === layer.id) {
    const input = h("input", { type: "text", className: "lrow-rename", value: layer.name, maxLength: 40 });
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return;
      done = true;
      if (keep && input.value.trim()) layer.name = input.value.trim();
      renamingLayer = "";
      changed(true);
    };
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") finish(true);
      if (event.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
    input.addEventListener("click", (event) => event.stopPropagation());
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
    name = h("span", { className: "lrow-text" }, input);
  } else {
    name = h("span", { className: "lrow-text" }, h("span", { className: "lrow-name", textContent: layer.name, title: "Double-click to rename" }), h("span", { className: "lrow-sub", textContent: sub }));
  }
  const edit = iconButton(`layer-edit-${layer.id}`, "pencil", "Edit in the scene editor", true, () => openSceneEditor(layer.id));
  edit.classList.add("lrow-edit");
  const eye = iconButton(`layer-eye-${layer.id}`, layer.visible ? "eye" : "hidden", layer.visible ? "Hide" : "Show", free, () => {
    layer.visible = !layer.visible;
    changed(true);
  }, layer.visible);
  eye.classList.add("lrow-eye");
  const lock = iconButton(`layer-lock-${layer.id}`, layer.locked ? "lock" : "unlock", layer.locked ? "Unlock" : "Lock in place", free, () => {
    layer.locked = !layer.locked;
    changed(true);
  }, layer.locked);
  lock.classList.add("lrow-lock");
  row.append(eye, layerThumb(layer), name, edit, lock);
  row.addEventListener("click", () => select(layer.id));
  row.addEventListener("dblclick", (event) => {
    if ((event.target as Element).closest("button, input")) return;
    // The name renames; the rest of the row opens the editor on the layer.
    if (!(event.target as Element).closest(".lrow-name")) {
      openSceneEditor(layer.id);
      return;
    }
    if (!free) return;
    renamingLayer = layer.id;
    host.render();
  });
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (!free) return;
    scene.selected = layer.id;
    host.render();
    const again = document.querySelector<HTMLElement>(`#layers [data-layer="${layer.id}"]`) ?? row;
    popMenu(again, layerMenu(layer));
  });
  row.addEventListener("keydown", (event) => {
    if (event.target !== row || !free) return;
    const list = profile().layers;
    if (event.key === "ArrowUp" || event.key === "ArrowDown") {
      event.preventDefault();
      const next = list[index + (event.key === "ArrowUp" ? -1 : 1)];
      if (event.altKey) {
        moveLayer(layer.id, event.key === "ArrowUp" ? -1 : 1);
        scene.selected = layer.id;
      } else if (next) scene.selected = next.id;
      host.render();
    } else if (event.key === "Delete" || event.key === "Backspace") {
      event.preventDefault();
      removeLayer(layer.id);
      host.render();
    } else if (event.key === "F2") {
      event.preventDefault();
      renamingLayer = layer.id;
      host.render();
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      select(layer.id);
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      popMenu(row, layerMenu(layer));
    }
  });
  row.addEventListener("dragstart", (event) => {
    dragLayer = layer.id;
    event.dataTransfer?.setData("text/plain", layer.name);
    row.classList.add("dragging");
  });
  row.addEventListener("dragend", () => {
    dragLayer = "";
    row.classList.remove("dragging");
    document.querySelectorAll(".lrow.drop-above, .lrow.drop-below").forEach((one) => one.classList.remove("drop-above", "drop-below"));
  });
  row.addEventListener("dragover", (event) => {
    if (!dragLayer || dragLayer === layer.id) return;
    event.preventDefault();
    const rect = row.getBoundingClientRect();
    const above = event.clientY < rect.top + rect.height / 2;
    row.classList.toggle("drop-above", above);
    row.classList.toggle("drop-below", !above);
  });
  row.addEventListener("dragleave", () => row.classList.remove("drop-above", "drop-below"));
  row.addEventListener("drop", (event) => {
    event.preventDefault();
    if (!dragLayer) return;
    const rect = row.getBoundingClientRect();
    const above = event.clientY < rect.top + rect.height / 2;
    placeLayer(dragLayer, index + (above ? 0 : 1));
    scene.selected = dragLayer;
    dragLayer = "";
    host.render();
  });
  return row;
}

/** The items of a right click that only some kinds have. */
function kindItems(layer: Layer): MenuEntry[] {
  if (layer.kind === "browser") return ["-", { label: "Refresh page", icon: "refresh", run: () => reloadMedia(layer) }];
  if (layer.kind === "video" || (layer.kind === "image" && mediaStatus(layer).frames > 1)) return ["-", { label: "Restart", icon: "refresh", run: () => restartMedia(layer) }];
  if (layer.kind === "camera") return ["-", { label: "Device…", icon: "camera", run: () => void chooseDevice(layer) }];
  return [];
}

/** Opens the list of cameras under the row of a camera layer. */
async function chooseDevice(layer: Layer): Promise<void> {
  const cameras = await listCameras();
  const row = document.querySelector<HTMLElement>(`#layers [data-layer="${layer.id}"]`);
  if (!row) return;
  popMenu(
    row,
    cameras.length
      ? cameras.map((one): MenuItem => ({ label: one.label, icon: "camera", checked: (layer.device ?? "") === one.id, run: () => setDevice(layer, one) }))
      : [{ label: "No camera found", disabled: true }],
  );
}

function setDevice(layer: Layer, camera: { id: string; label: string }): void {
  layer.device = camera.id;
  layer.deviceLabel = camera.label;
  changed(true);
}

/** What a right click on a layer offers. */
function layerMenu(layer: Layer): MenuEntry[] {
  const list = profile().layers;
  const at = list.indexOf(layer);
  return [
    { label: "Edit in the scene editor", icon: "pencil", hint: "Double-click", run: () => openSceneEditor(layer.id) },
    "-",
    { label: "Rename…", icon: "rename", hint: "F2", run: () => ((renamingLayer = layer.id), host.render()) },
    { label: "Duplicate", icon: "copy", run: () => (duplicateLayer(layer.id), host.render()) },
    ...kindItems(layer),
    "-",
    { label: layer.visible ? "Hide" : "Show", icon: layer.visible ? "hidden" : "eye", run: () => ((layer.visible = !layer.visible), changed(true)) },
    { label: layer.locked ? "Unlock" : "Lock in place", icon: layer.locked ? "unlock" : "lock", run: () => ((layer.locked = !layer.locked), changed(true)) },
    "-",
    { label: "Bring to front", icon: "up", disabled: at <= 0, run: () => (placeLayer(layer.id, 0), host.render()) },
    { label: "Bring forward", hint: "Alt+Up", disabled: at <= 0, run: () => (moveLayer(layer.id, -1), host.render()) },
    { label: "Send backward", hint: "Alt+Down", disabled: at >= list.length - 1, run: () => (moveLayer(layer.id, 1), host.render()) },
    { label: "Send to back", icon: "down", disabled: at >= list.length - 1, run: () => (placeLayer(layer.id, list.length), host.render()) },
    "-",
    { label: "Fill the frame", icon: "region", run: () => (Object.assign(layer, { x: 0, y: 0, w: 1, h: 1 }), changed(true)) },
    { label: "Centre", run: () => (Object.assign(layer, { x: (1 - layer.w) / 2, y: (1 - layer.h) / 2 }), changed(true)) },
    "-",
    { label: "Delete", icon: "trash", hint: "Del", danger: true, run: () => (removeLayer(layer.id), host.render()) },
  ];
}

/** One line that says where the picked layer is, how large, and what it carries. */
function pickedSummary(layer: Layer): string {
  const area = recordBox() ?? { width: 1920, height: 1080 };
  const filters = (layer.filters ?? []).filter((one) => one.on).length;
  return [
    `${Math.round(layer.w * area.width)} × ${Math.round(layer.h * area.height)}`,
    `at ${Math.round(layer.x * area.width)}, ${Math.round(layer.y * area.height)}`,
    layer.opacity < 1 ? `${Math.round(layer.opacity * 100)}%` : "",
    filters ? `${filters} filter${filters === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join(" · ");
}

/** Puts the place and size of the picked layer into its summary, as the viewer moves it. */
export function syncLayerFields(): void {
  const layer = selectedLayer();
  const line = document.querySelector<HTMLElement>('#layers [data-id="layer-summary"]');
  if (layer && line) line.textContent = pickedSummary(layer);
}

/** A new camera, video or page takes the 16:9 shape of its picture on the recorded area. */
function fitNew(layer: Layer): void {
  const area = recordBox();
  if (!area || !(layer.kind === "camera" || layer.kind === "video" || layer.kind === "browser")) return;
  const ratio = layer.kind === "browser" ? (layer.pageHeight ?? 720) / (layer.pageWidth ?? 1280) : 9 / 16;
  layer.h = Math.min(1, (layer.w * area.width * ratio) / area.height);
  layer.y = Math.min(layer.y, 1 - layer.h - 0.03);
  save();
}

/** The menu of the kinds of layer; `added` hears of the new one. */
export function addMenu(added?: (layer: Layer) => void): MenuEntry[] {
  const groups: PresetGroup[] = ["Capture", "Media", "Web", "Text", "Graphics"];
  return groups.flatMap((group): MenuEntry[] => [
    { heading: group },
    ...presets
      .filter((one) => one.group === group)
      .map((preset): MenuItem => ({
        label: preset.label,
        icon: preset.icon,
        hint: preset.hint,
        run: () => {
          const layer = addLayer(preset);
          fitNew(layer);
          added?.(layer);
          host.render();
        },
      })),
  ]);
}

function renderLayers(): void {
  const { h } = host;
  const free = idle();
  const root = $("layers");
  root.replaceChildren();
  const layers = profile().layers;
  $("layers-count").textContent = layers.length ? String(layers.length) : "";

  const add = h("button", { type: "button", className: "lbutton accent", disabled: !free, title: "Add a source", dataset: { id: "layer-add" } }, icon("plus"), h("span", { textContent: "Add source" }), icon("caret"));
  add.setAttribute("aria-haspopup", "menu");
  add.addEventListener("click", () => popMenu(add, addMenu()));
  const editScene = h("button", { type: "button", className: "lbutton", title: free ? "Open the scene editor: transform, content, filters and page of every layer" : "Open the scene editor, read-only while recording", dataset: { id: "scene-edit" } }, icon("pencil"), h("span", { textContent: "Edit scene" }));
  editScene.addEventListener("click", () => openSceneEditor());
  root.append(h("div", { className: "lhead" }, h("span", { className: "lhead-title", textContent: "Scene" }), h("span", { className: "lhead-sub", textContent: "Front to back" }), editScene, add));

  // The stack: the front on top, the capture always at the bottom.
  const list = h("div", { className: "llist", role: "listbox" });
  list.setAttribute("aria-label", "Layers, front first");
  layers.forEach((layer, index) => list.append(layerRow(layer, index, free)));
  const monitor = host.monitors().find((one) => one.index === host.source.monitor);
  const area = recordBox();
  list.append(
    h(
      "div",
      { className: "lrow base", title: "The captured picture is always the bottom layer" },
      h("span", { className: "icon static lrow-eye" }, icon("eye")),
      layerThumb(null),
      h(
        "span",
        { className: "lrow-text" },
        h("span", { className: "lrow-name", textContent: host.source.useRegion ? "Region capture" : `Display ${(monitor?.index ?? 0) + 1}` }),
        h("span", { className: "lrow-sub", textContent: `Capture${area ? ` · ${size(area)}` : ""}` }),
      ),
      h("span", { className: "icon static lrow-lock" }, icon("lock")),
    ),
  );
  root.append(list);

  const picked = selectedLayer();
  const at = picked ? layers.indexOf(picked) : -1;
  // The bar under the stack, as in a paint program.
  root.append(
    h(
      "div",
      { className: "lfoot" },
      iconButton("layer-up", "up", "Bring forward · Alt+Up", free && at > 0, () => (picked && moveLayer(picked.id, -1), host.render())),
      iconButton("layer-down", "down", "Send backward · Alt+Down", free && at >= 0 && at < layers.length - 1, () => (picked && moveLayer(picked.id, 1), host.render())),
      iconButton("layer-duplicate", "copy", "Duplicate", free && Boolean(picked), () => (picked && duplicateLayer(picked.id), host.render())),
      h("span", { className: "lfoot-gap" }),
      iconButton("layer-delete", "trash", "Delete · Del", free && Boolean(picked), () => (picked && removeLayer(picked.id), host.render())),
    ),
  );

  if (picked) {
    // The settings live in the scene editor; the dock says where the layer is.
    const open = h("button", { type: "button", className: "lpicked", title: `Edit ${picked.name} in the scene editor`, dataset: { id: "layer-picked" } }, icon(kindIcon[picked.kind]), h("b", { textContent: kindName[picked.kind] }), h("span", { className: "lpicked-sum", textContent: pickedSummary(picked), dataset: { id: "layer-summary" } }), icon("pencil"));
    open.addEventListener("click", () => openSceneEditor(picked.id));
    root.append(open);
  } else if (!layers.length) {
    // Three quick starts instead of an empty list.
    const quick = h("div", { className: "lquick" });
    for (const id of ["camera", "text", "clock"]) {
      const preset = presets.find((one) => one.id === id);
      if (!preset) continue;
      const tile = h("button", { type: "button", className: "lquick-tile", disabled: !free, dataset: { id: `quick-${id}` } }, icon(preset.icon), h("b", { textContent: preset.label }), h("span", { textContent: preset.hint }));
      tile.addEventListener("click", () => (addLayer(preset), host.render()));
      quick.append(tile);
    }
    root.append(h("p", { className: "lnote", textContent: "Sources are drawn into the recording itself. Start with one of these:" }), quick);
  } else root.append(h("p", { className: "lnote", textContent: "Drag a layer on the viewer to move it; double-click it or press Edit scene for its settings and filters." }));
  if (!free) root.append(h("p", { className: "lnote warn", textContent: "The scene is fixed while recording; live sources keep moving in the recording. It unlocks when the recording ends." }));
}

// ---- Output. ----

const fpsChoices: { fps: number; name: string }[] = [
  { fps: 24, name: "Film" },
  { fps: 30, name: "Standard" },
  { fps: 60, name: "Smooth" },
];

const megabytesPerMinute = (bitrate: number) => ((bitrate + 192_000) / 8) * 60 / 1_000_000;
const amount = (megabytes: number) => (megabytes >= 1000 ? `${(megabytes / 1000).toFixed(1)} GB` : `${Math.round(megabytes)} MB`);

function renderOutput(): void {
  const { h, source } = host;
  const free = idle();
  const root = $("video-settings");
  root.replaceChildren();
  const current = profile();
  const area = recordBox();
  const bitrate = bitrateOf(current);

  // The sheet: what one minute of this recording is.
  root.append(
    h(
      "div",
      { className: "ohero" },
      h(
        "div",
        { className: "ohero-main" },
        h("span", { className: "ohero-key", textContent: "Records" }),
        h("b", { className: "ohero-size", textContent: area ? size(area) : "–" }),
        h("span", { className: "ohero-line", textContent: `${source.fps} fps · H.264 ${bitrate / 1_000_000} Mbps · AAC 192 kbps · MP4` }),
      ),
      h("div", { className: "ohero-side" }, h("span", { className: "ohero-key", textContent: "Per minute" }), h("b", { className: "ohero-mb", textContent: `≈ ${amount(megabytesPerMinute(bitrate))}` }), h("span", { className: "ohero-line", textContent: `≈ ${amount(megabytesPerMinute(bitrate) * 60)} an hour` })),
    ),
  );

  const tiles = <T>(className: string, choices: { value: T; title: string; sub: string; extra?: string }[], currentValue: T, choose: (value: T) => void, idBase: string) => {
    const group = h("div", { className: `otiles ${className}`, role: "radiogroup" });
    for (const choice of choices) {
      const tile = h(
        "button",
        { type: "button", className: "otile", disabled: !free, role: "radio", dataset: { id: `${idBase}-${String(choice.value)}` } },
        h("b", { textContent: choice.title }),
        h("span", { textContent: choice.sub }),
        choice.extra ? h("i", { textContent: choice.extra }) : null,
      );
      tile.setAttribute("aria-checked", String(choice.value === currentValue));
      tile.addEventListener("click", () => choose(choice.value));
      group.append(tile);
    }
    return group;
  };

  root.append(
    box(
      "Frame rate",
      tiles(
        "three",
        fpsChoices.map((one) => ({ value: one.fps, title: `${one.fps}`, sub: one.name })),
        source.fps,
        (fps) => {
          source.fps = fps;
          current.fps = fps;
          save();
          host.render();
        },
        "fps",
      ),
    ),
    box(
      "Quality",
      tiles(
        "four",
        qualities.map((one) => ({ value: one.id, title: one.label, sub: `${one.bitrate / 1_000_000} Mbps`, extra: `${amount(megabytesPerMinute(one.bitrate))}/min` })),
        current.quality,
        (quality) => {
          current.quality = quality;
          save();
          host.render();
        },
        "quality",
      ),
    ),
  );

  const visible = current.layers.filter((one) => one.visible).length;
  const layersLink = h("button", { type: "button", className: "olink", dataset: { id: "output-layers" } }, h("span", { textContent: visible ? `${visible} drawn in` : "None" }), icon("caret-right"));
  layersLink.addEventListener("click", () => openPane("layers"));
  const sourceLink = h("button", { type: "button", className: "olink", dataset: { id: "output-source" } }, h("span", { textContent: source.useRegion ? "Region" : "Whole display" }), icon("caret-right"));
  sourceLink.addEventListener("click", () => openPane("source"));
  root.append(
    box(
      "File",
      h(
        "dl",
        { className: "ofacts" },
        h("dt", { textContent: "Video" }),
        h("dd", { textContent: "H.264, constant bit rate" }),
        h("dt", { textContent: "Audio" }),
        h("dd", { textContent: "AAC 192 kbps, what the speakers play" }),
        h("dt", { textContent: "Container" }),
        h("dd", { textContent: "MP4, plays everywhere" }),
        h("dt", { textContent: "Capture" }),
        h("dd", {}, sourceLink),
        h("dt", { textContent: "Layers" }),
        h("dd", {}, layersLink),
      ),
    ),
    h("p", { className: "lnote", textContent: `Saved with profile ${current.name}.` }),
  );
}


/** What each part of the side shows; a part is drawn again only when this changes. */
const shown = { profiles: "", source: "", layers: "", output: "" };

/** Draws the profile bar and the source, layers and output pages. */
export function renderLiveSide(): void {
  const { source } = host;
  const free = idle();
  const current = profile();
  // The sources of the layers that show run; the rest stop.
  if (free) syncMedia(current.layers);
  const monitors = host.monitors().map((one) => `${one.index}:${one.left},${one.top},${one.width}x${one.height}`).join(";");
  const where = `${source.monitor}|${source.useRegion}|${source.region ? Object.values(source.region).join(",") : ""}`;
  const keys = {
    profiles: `${free}|${scene.current}|${scene.profiles.map((one) => one.name).join("/")}|${profileUi.renaming}|${profileSummary()}`,
    source: `${free}|${monitors}|${where}`,
    layers: `${free}|${monitors}|${scene.current}|${scene.selected}|${renamingLayer}|${where}|${current.layers.map((one) => `${one.id}${one.name}${one.visible}${one.locked}${one.kind}${Math.round(one.x * 1000)},${Math.round(one.y * 1000)},${Math.round(one.w * 1000)}x${Math.round(one.h * 1000)},${Math.round(one.opacity * 100)}${one.bold}${one.align}${one.fit}${Boolean(one.src)}${Boolean(one.fill)}${Boolean(one.stroke)}|${layerShape(one)}`).join(";")}`,
    output: `${free}|${scene.current}|${source.fps}|${current.quality}|${where}|${current.layers.filter((one) => one.visible).length}`,
  };
  if (keys.profiles !== shown.profiles) renderProfiles();
  if (keys.source !== shown.source) renderSource();
  if (keys.layers !== shown.layers) renderLayers();
  if (keys.output !== shown.output) renderOutput();
  Object.assign(shown, keys);
}

/** The settings of a layer that change the boxes of its properties, and how its source is doing. */
function layerShape(layer: Layer): string {
  const status = mediaStatus(layer);
  return [
    layer.media, layer.mediaName, layer.device, layer.resolution, layer.shape, layer.mirror, layer.loop, layer.muted, layer.gradient, layer.stops?.length, layer.url, layer.pageWidth, layer.pageHeight, layer.refresh, layer.css?.length,
    status.state, status.note, status.frames,
    (layer.filters ?? []).map((one) => `${one.id}${one.on}${one.key}`).join(","),
  ].join("/");
}

/**
 * The scene of the recording that starts now: the still layers as one
 * picture, the bit rate, and the rectangles of the live layers. `start`
 * begins sending those once the engine has the scene.
 */
export async function sceneForRecording(): Promise<{ png: Uint8Array | null; bitrate: number; dynamic: number; start(): Promise<void> }> {
  const box = recordBox();
  const bitrate = bitrateOf(profile());
  if (!box) return { png: null, bitrate, dynamic: 0, start: async () => {} };
  syncMedia(profile().layers);
  // A source that still loads would count as still; wait for it a moment.
  await mediaSettled();
  const regions = liveRegions(box.width, box.height);
  const png = await rasterizeStill(box.width, box.height, regions);
  return {
    png,
    bitrate,
    dynamic: regions.length,
    start: () => startLiveOverlay(host.bridge, regions, box.width, box.height, Math.min(30, host.source.fps), () => host.recording()),
  };
}

// ---- The viewer. ----

/** Where the picture, the region, and one desktop pixel lie on the canvas. */
function geometry(canvas: HTMLCanvasElement): { box: vdraw.Box; picture: vdraw.Box; unit: number; preview: Region; region: Region | null } | null {
  const { source } = host;
  const picture = source.picture;
  const preview = previewBox();
  if (!picture || !preview) return null;
  const scale = picture.width / preview.width;
  const region = source.useRegion ? source.region : null;
  const margins = region
    ? {
        left: Math.max(0, region.left - preview.left) * scale,
        top: Math.max(0, region.top - preview.top) * scale,
        right: Math.max(0, preview.left + preview.width - region.left - region.width) * scale,
        bottom: Math.max(0, preview.top + preview.height - region.top - region.height) * scale,
      }
    : { left: 0, top: 0, right: 0, bottom: 0 };
  const placed = vdraw.frameBox(canvas, picture.width, picture.height, margins);
  return { box: placed.box, picture: placed.picture, unit: placed.scale * scale, preview, region };
}

const two = (value: number) => String(value).padStart(2, "0");
const clock = (seconds: number) => {
  const whole = Math.max(0, Math.floor(seconds));
  return `${two(Math.floor(whole / 3600))}:${two(Math.floor(whole / 60) % 60)}:${two(whole % 60)}`;
};

let hudKey = "";

/** What the pointer does to a layer on the viewer. */
const layerPointer = { hover: null as vdraw.FrameHandle | null, snapX: null as number | null, snapY: null as number | null };

/**
 * Shows the browser sources that cannot be captured as frames over the
 * viewer, each marked as a preview: a page of another site cannot be drawn
 * into a canvas, so it does not reach the recording.
 */
export function pageFrames(canvas: HTMLCanvasElement, box: vdraw.Box | null): void {
  const stage = canvas.parentElement;
  if (!stage) return;
  let holder = stage.querySelector<HTMLElement>(".lpages");
  const pages = box ? profile().layers.filter((one) => one.visible && one.kind === "browser" && mediaStatus(one).state === "preview") : [];
  if (!pages.length) {
    holder?.remove();
    return;
  }
  if (!holder) {
    holder = host.h("div", { className: "lpages" });
    stage.append(holder);
  }
  holder.style.left = `${box!.x}px`;
  holder.style.top = `${box!.y}px`;
  holder.style.width = `${box!.width}px`;
  holder.style.height = `${box!.height}px`;
  const keep = new Set<string>();
  for (const layer of pages) {
    keep.add(layer.id);
    let item = holder.querySelector<HTMLElement>(`[data-page="${layer.id}"]`);
    const source = `${layer.url ?? ""}#${pageGeneration(layer)}`;
    if (!item) {
      const frame = host.h("iframe", { title: layer.name, referrerPolicy: "no-referrer" });
      frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
      frame.tabIndex = -1;
      // The page's own scroll bars stay hidden, as in the recorded page.
      frame.setAttribute("scrolling", "no");
      item = host.h("div", { className: "lpage", dataset: { page: layer.id } }, frame, host.h("span", { className: "lpage-badge", textContent: "Preview only — not recorded" }));
      holder.append(item);
    }
    const frame = item.querySelector("iframe")!;
    if (frame.dataset.source !== source) {
      frame.dataset.source = source;
      frame.src = layer.url ?? "about:blank";
    }
    const r = placeOf(layer, { x: 0, y: 0, width: box!.width, height: box!.height });
    const [pw, ph] = [layer.pageWidth ?? 1280, layer.pageHeight ?? 720];
    frame.style.width = `${pw}px`;
    frame.style.height = `${ph}px`;
    frame.style.transform = `scale(${r.width / pw}, ${r.height / ph})`;
    Object.assign(item.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px`, opacity: String(layer.opacity) });
  }
  for (const item of [...holder.querySelectorAll<HTMLElement>("[data-page]")]) if (!keep.has(item.dataset.page!)) item.remove();
}

/** Draws the layers into the recorded box, and the frame of the picked one. */
function paintLayers(canvas: HTMLCanvasElement, box: vdraw.Box, free: boolean): void {
  const g = canvas.getContext("2d")!;
  const ratio = canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.save();
  g.beginPath();
  g.rect(box.x, box.y, box.width, box.height);
  g.clip();
  drawLayers(g, box, { ...drawNow(host.recording().seconds), ghost: free });
  g.restore();
  pageFrames(canvas, box);
  const layer = selectedLayer();
  if (!free || !layer || !layer.visible) return;
  const r = placeOf(layer, box);
  const tone = draw.token("--purple");
  g.save();
  // Snap guides while a layer moves.
  g.strokeStyle = "rgb(172 122 255 / 0.7)";
  g.lineWidth = 1;
  g.setLineDash([4, 4]);
  if (layerPointer.snapX !== null) {
    g.beginPath();
    g.moveTo(Math.round(layerPointer.snapX) + 0.5, box.y);
    g.lineTo(Math.round(layerPointer.snapX) + 0.5, box.y + box.height);
    g.stroke();
  }
  if (layerPointer.snapY !== null) {
    g.beginPath();
    g.moveTo(box.x, Math.round(layerPointer.snapY) + 0.5);
    g.lineTo(box.x + box.width, Math.round(layerPointer.snapY) + 0.5);
    g.stroke();
  }
  g.setLineDash(layer.locked ? [3, 3] : []);
  g.strokeStyle = tone;
  g.lineWidth = 1.5;
  g.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.round(r.width) - 1, Math.round(r.height) - 1);
  g.setLineDash([]);
  if (!layer.locked) {
    const points: [vdraw.FrameHandle, number, number][] = [
      ["nw", r.x, r.y], ["n", r.x + r.width / 2, r.y], ["ne", r.x + r.width, r.y], ["e", r.x + r.width, r.y + r.height / 2],
      ["se", r.x + r.width, r.y + r.height], ["s", r.x + r.width / 2, r.y + r.height], ["sw", r.x, r.y + r.height], ["w", r.x, r.y + r.height / 2],
    ];
    for (const [handle, x, y] of points) {
      const big = layerPointer.hover === handle;
      const half = big ? 5 : 4;
      g.fillStyle = big ? tone : "#0c0c0c";
      g.strokeStyle = tone;
      g.fillRect(Math.round(x - half), Math.round(y - half), half * 2, half * 2);
      g.strokeRect(Math.round(x - half) + 0.5, Math.round(y - half) + 0.5, half * 2 - 1, half * 2 - 1);
    }
  }
  // The name of the layer in a tag above it.
  g.font = `600 11px ${getComputedStyle(document.body).fontFamily}`;
  const label = layer.name;
  const width = g.measureText(label).width + 10;
  const tagY = r.y - 20 >= box.y ? r.y - 20 : r.y + r.height + 4;
  g.fillStyle = tone;
  g.fillRect(Math.round(r.x), Math.round(tagY), width, 16);
  g.fillStyle = "#0c0c0c";
  g.textBaseline = "middle";
  g.fillText(label, Math.round(r.x) + 5, Math.round(tagY) + 8.5);
  g.restore();
}

/** Draws the live picture with the region over it, and the recording display. */
export function paintLive(): void {
  const { source } = host;
  const canvas = $<HTMLCanvasElement>("desktop");
  const picture = source.picture;
  draw.contain(canvas, picture, picture?.width ?? 0, picture?.height ?? 0);
  const rec = host.recording();
  const free = rec.phase === "idle";
  const placed = geometry(canvas);
  if (placed?.region && picture) {
    const scale = picture.width / placed.preview.width;
    const { preview, region } = placed;
    vdraw.frameOverlay(
      canvas,
      picture.width,
      picture.height,
      {
        left: Math.max(0, region.left - preview.left) * scale,
        top: Math.max(0, region.top - preview.top) * scale,
        right: Math.max(0, preview.left + preview.width - region.left - region.width) * scale,
        bottom: Math.max(0, preview.top + preview.height - region.top - region.height) * scale,
      },
      {
        shade: free ? 0.55 : 0.7,
        tone: free ? draw.token("--cyan") : rec.phase === "rec" ? draw.token("--red") : draw.token("--amber"),
        handles: free,
        hover: free ? pointer.hover : null,
        guides: pointer.held,
        label: size(region),
        dashed: free && !pointer.hover && !pointer.held,
      },
    );
  }
  if (free) syncMedia(profile().layers);
  // While the scene editor is open it draws the layers, and holds the page previews.
  if (placed && picture && !sceneEditorOpen()) paintLayers(canvas, placed.box, free);
  else pageFrames(canvas, null);
  paintLiveThumbs();
  // The head of the viewer: the source and the time recorded.
  const box = recordBox();
  const monitor = host.monitors().find((one) => one.index === source.monitor);
  const name = source.useRegion && source.region ? `Region · ${size(source.region)}` : monitor ? `Display ${monitor.index + 1} · ${size(monitor)}` : "No source";
  setText("viewer-name", name);
  setText("viewer-tc", clock(rec.seconds));
  $("viewer-tc").classList.toggle("rec", rec.phase === "rec");
  // The recording display: rebuilt when its state changes.
  const facts = rec.facts ? rec.facts.replace(/(\d+)x(\d+)/, "$1 × $2").replace(/ H\.264 AAC$/, "") : box ? `${size(box)} ${source.fps} fps` : `${source.fps} fps`;
  const key = `${rec.phase}|${rec.countdown}|${facts}`;
  const hud = $("rec-hud");
  if (key !== hudKey && rec.phase === "idle") {
    // Ready shows in the activity panel; the picture stays clear.
    hudKey = key;
    hud.replaceChildren();
    hud.className = "hud live-only idle";
  } else if (key !== hudKey) {
    hudKey = key;
    const { h } = host;
    const labels: Record<LiveRecording["phase"], string> = { idle: "READY", starting: "STARTING", countdown: "STARTS IN", rec: "REC", paused: "PAUSED", saving: "SAVING" };
    const parts: Child[] = [
      h("span", { className: `pill ${rec.phase}` }, h("i"), labels[rec.phase]),
      h("span", { className: "facts", textContent: facts.replace(/ (\d+) fps/, " · $1 fps") }),
    ];
    if (rec.phase !== "idle") parts.push(h("span", { className: "drop", textContent: "DROP –", title: "The recorder does not report dropped frames" }));
    hud.replaceChildren(h("div", { className: "hud-line" }, ...parts));
    if (rec.phase === "countdown") hud.append(h("div", { className: "count", textContent: String(rec.countdown) }));
    hud.className = `hud live-only ${rec.phase}`;
  }
}

function setText(id: string, text: string): void {
  const element = document.getElementById(id);
  if (element && element.textContent !== text) element.textContent = text;
}

/**
 * Lets the pointer draw and change the region on the viewer while nothing
 * records: a corner or an edge moves those sides, the inside moves the region,
 * and a drag anywhere else draws a new one.
 */
function setupRegion(canvas: HTMLCanvasElement): void {
  let held: { handle: vdraw.FrameHandle | "draw"; x: number; y: number; region: Region } | null = null;
  const even = (value: number) => Math.round(value / 2) * 2;
  /** A point of the canvas in desktop pixels, kept inside the preview. */
  const desktopAt = (placed: NonNullable<ReturnType<typeof geometry>>, x: number, y: number) => ({
    x: Math.min(placed.preview.left + placed.preview.width, Math.max(placed.preview.left, placed.preview.left + (x - placed.picture.x) / placed.unit)),
    y: Math.min(placed.preview.top + placed.preview.height, Math.max(placed.preview.top, placed.preview.top + (y - placed.picture.y) / placed.unit)),
  });
  canvas.addEventListener("pointermove", (event) => {
    const placed = geometry(canvas);
    if (!placed || !idle()) {
      canvas.style.cursor = "";
      return;
    }
    const { x, y } = vdraw.pointerAt(canvas, event);
    if (!held) {
      const handle = placed.region ? vdraw.frameHit(placed.box, x, y) : null;
      const onPicture = x >= placed.picture.x && x <= placed.picture.x + placed.picture.width && y >= placed.picture.y && y <= placed.picture.y + placed.picture.height;
      canvas.style.cursor = handle ? vdraw.handleCursors[handle] : onPicture ? "crosshair" : "";
      pointer.hover = handle;
      return;
    }
    const { preview } = placed;
    const from = held.region;
    const [dx, dy] = [(x - held.x) / placed.unit, (y - held.y) / placed.unit];
    const right = preview.left + preview.width;
    const bottom = preview.top + preview.height;
    let next: Region;
    if (held.handle === "draw") {
      const a = desktopAt(placed, held.x, held.y);
      const b = desktopAt(placed, x, y);
      next = { left: Math.round(Math.min(a.x, b.x)), top: Math.round(Math.min(a.y, b.y)), width: even(Math.abs(b.x - a.x)), height: even(Math.abs(b.y - a.y)) };
      if (next.width < least || next.height < least) return;
    } else if (held.handle === "move") {
      next = {
        ...from,
        left: Math.round(Math.min(right - from.width, Math.max(preview.left, from.left + dx))),
        top: Math.round(Math.min(bottom - from.height, Math.max(preview.top, from.top + dy))),
      };
    } else {
      let [l, t, r, b] = [from.left, from.top, from.left + from.width, from.top + from.height];
      if (held.handle.includes("w")) l = Math.min(r - least, Math.max(preview.left, l + dx));
      if (held.handle.includes("e")) r = Math.max(l + least, Math.min(right, r + dx));
      if (held.handle.includes("n")) t = Math.min(b - least, Math.max(preview.top, t + dy));
      if (held.handle.includes("s")) b = Math.max(t + least, Math.min(bottom, b + dy));
      next = { left: Math.round(l), top: Math.round(t), width: even(r - l), height: even(b - t) };
    }
    host.source.region = next;
    host.source.useRegion = true;
  });
  canvas.addEventListener("pointerdown", (event) => {
    const placed = geometry(canvas);
    if (!placed || !idle() || event.button !== 0) return;
    const { x, y } = vdraw.pointerAt(canvas, event);
    const onPicture = x >= placed.picture.x && x <= placed.picture.x + placed.picture.width && y >= placed.picture.y && y <= placed.picture.y + placed.picture.height;
    const handle = placed.region ? vdraw.frameHit(placed.box, x, y) : null;
    if (!handle && !onPicture) return;
    const region = placed.region ?? { ...placed.preview };
    held = { handle: handle ?? "draw", x, y, region: { ...region } };
    pointer.held = true;
    canvas.setPointerCapture(event.pointerId);
  });
  const end = () => {
    if (!held) return;
    held = null;
    pointer.held = false;
    // The side panels show the new region.
    host.render();
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => {
    if (!held) pointer.hover = null;
  });
}

/**
 * Lets the pointer pick, move and resize layers on the viewer. It runs before
 * the region, and takes the pointer only over a layer or the frame of the
 * picked one. Shift keeps the shape while resizing; Alt stops the snapping.
 */
function setupLayerPointer(canvas: HTMLCanvasElement): void {
  let held: { handle: vdraw.FrameHandle; x: number; y: number; layer: Layer; from: { x: number; y: number; w: number; h: number } } | null = null;
  const reach = 6;
  const hit = (x: number, y: number) => {
    const placed = geometry(canvas);
    if (!placed || !idle()) return null;
    const picked = selectedLayer();
    if (picked && picked.visible && !picked.locked) {
      const handle = vdraw.frameHit(placeOf(picked, placed.box), x, y);
      if (handle) return { placed, layer: picked, handle };
    }
    const under = layerAt(placed.box, x, y);
    return under ? { placed, layer: under, handle: "move" as vdraw.FrameHandle } : null;
  };
  canvas.addEventListener("pointermove", (event) => {
    const { x, y } = vdraw.pointerAt(canvas, event);
    if (!held) {
      const found = hit(x, y);
      layerPointer.hover = found && found.layer.id === scene.selected ? found.handle : null;
      if (found) {
        canvas.style.cursor = vdraw.handleCursors[found.handle];
        event.stopImmediatePropagation();
        pointer.hover = null;
      }
      return;
    }
    event.stopImmediatePropagation();
    const placed = geometry(canvas);
    if (!placed) return;
    const { box } = placed;
    const [dx, dy] = [(x - held.x) / box.width, (y - held.y) / box.height];
    const { from, layer } = held;
    const least = 8 / box.width;
    let [l, t, r, b] = [from.x, from.y, from.x + from.w, from.y + from.h];
    layerPointer.snapX = null;
    layerPointer.snapY = null;
    if (held.handle === "move") {
      [l, t] = [from.x + dx, from.y + dy];
      [r, b] = [l + from.w, t + from.h];
      if (!event.altKey) {
        // Snap the edges and the centre to the edges and the centre of the box.
        const snap = (start: number, length: number, scale: number): [number, number | null] => {
          for (const target of [0, 0.5, 1]) {
            for (const [edge, offset] of [[start, 0], [start + length / 2, length / 2], [start + length, length]] as const) {
              if (Math.abs((edge - target) * scale) <= reach) return [target - offset, target];
            }
          }
          return [start, null];
        };
        const [nl, sx] = snap(l, from.w, box.width);
        const [nt, sy] = snap(t, from.h, box.height);
        [l, t] = [nl, nt];
        [r, b] = [l + from.w, t + from.h];
        layerPointer.snapX = sx === null ? null : box.x + sx * box.width;
        layerPointer.snapY = sy === null ? null : box.y + sy * box.height;
      }
    } else {
      const handle = held.handle;
      if (handle.includes("w")) l = Math.min(r - least, from.x + dx);
      if (handle.includes("e")) r = Math.max(l + least, from.x + from.w + dx);
      if (handle.includes("n")) t = Math.min(b - least, from.y + dy);
      if (handle.includes("s")) b = Math.max(t + least, from.y + from.h + dy);
      if (event.shiftKey && handle.length === 2) {
        // Keep the shape: the width leads, the height follows.
        const aspect = (from.w * box.width) / Math.max(1e-6, from.h * box.height);
        const height = ((r - l) * box.width) / aspect / box.height;
        if (handle.includes("n")) t = b - height;
        else b = t + height;
      }
    }
    Object.assign(layer, { x: l, y: t, w: r - l, h: b - t });
    syncLayerFields();
  });
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const { x, y } = vdraw.pointerAt(canvas, event);
    const found = hit(x, y);
    if (!found) {
      // A press away from every layer lets go of the picked one.
      if (scene.selected && geometry(canvas) && idle()) {
        scene.selected = "";
        host.render();
      }
      return;
    }
    event.stopImmediatePropagation();
    const { layer } = found;
    if (scene.selected !== layer.id) {
      scene.selected = layer.id;
      host.render();
    }
    held = { handle: found.handle, x, y, layer, from: { x: layer.x, y: layer.y, w: layer.w, h: layer.h } };
    canvas.setPointerCapture(event.pointerId);
  });
  const end = (event: PointerEvent) => {
    if (!held) return;
    event.stopImmediatePropagation();
    held = null;
    layerPointer.snapX = null;
    layerPointer.snapY = null;
    save();
    host.render();
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => {
    if (!held) layerPointer.hover = null;
  });
  // Arrow keys nudge the picked layer while the viewer or the list has the focus.
  document.addEventListener("keydown", (event) => {
    const layer = selectedLayer();
    if (!layer || layer.locked || !idle() || sceneEditorOpen() || !/^Arrow/.test(event.key)) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, .layer")) return;
    if (document.getElementById("video")?.offsetParent === null) return;
    const box = recordBox();
    if (!box || docksHide()) return;
    const step = event.shiftKey ? 10 : 1;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const [dx, dy] = moves[event.key] ?? [0, 0];
    layer.x += dx / box.width;
    layer.y += dy / box.height;
    event.preventDefault();
    event.stopPropagation();
    syncLayerFields();
    save();
  }, true);
}

/** True when the layers page is not the open page of the dock. */
function docksHide(): boolean {
  const pane = document.querySelector<HTMLElement>('#dock .dock-pane[data-pane="layers"]');
  return !pane || pane.hidden;
}

export function setupLive(context: LiveHost): void {
  host = context;
  loadScene();
  host.source.fps = profile().fps;
  whenPicturesLoad(() => host.render());
  setupMedia({ bridge: host.bridge, onChange: () => host.render() });
  syncMedia(profile().layers);
  setupLayerPointer($<HTMLCanvasElement>("desktop"));
  setupRegion($<HTMLCanvasElement>("desktop"));
  if ("ResizeObserver" in window) {
    const observer = new ResizeObserver(() => {
      const frame = document.querySelector<HTMLElement>("#sources .source-map");
      if (frame) fitMap(frame);
    });
    observer.observe($("sources"));
  }
}

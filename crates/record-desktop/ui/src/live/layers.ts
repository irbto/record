// The layers pane: rows, thumbnails, menus.

import { activeScene, addLayer, canvasOf, drawLayerAt, drawNow, duplicateLayer, isLive, moveLayer, placeLayer, presets, profile, removeLayer, save, scene, screenId, screenLayer, selectedLayer } from "../scene";
import type { Layer, LayerKind, PresetGroup } from "../scene";
import { listCameras, mediaStatus, reloadMedia, restartMedia } from "../media";
import { openSceneEditor } from "../scene-editor";
import { $, fitScreen, host, idle, least, monitorOf, placed as onCanvas, previewBox, recordBox, screenOnCanvas, size, stretchScreen } from "./host";
import type { SplitWindowEntry } from "../types";
import { isHidden, splitFound, toggleHidden, windowThumb } from "./overview";
import { setCaptureEdit } from "./viewer";
import { icon, iconButton, popMenu } from "./controls";
import type { MenuEntry, MenuItem } from "./controls";
import { shown } from "./setup";
import { renderScenes } from "./scenes";

// ---- Layers. ----

export const kindIcon: Record<LayerKind, string> = { text: "text", image: "image", shape: "shape", gradient: "gradient", camera: "camera", video: "film", browser: "globe", clock: "clock", timer: "timer", countdown: "hourglass", capture: "display" };
export const kindName: Record<LayerKind, string> = { text: "Text", image: "Picture", shape: "Shape", gradient: "Gradient", camera: "Camera", video: "Video", browser: "Browser", clock: "Clock", timer: "Timer", countdown: "Countdown", capture: "Screen" };
export let renamingLayer = "";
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
export function paintLiveThumbs(): void {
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
  const box = canvasOf();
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
  const area = canvasOf();
  const at = onCanvas(layer);
  const filters = (layer.filters ?? []).filter((one) => one.on).length;
  return [
    `${Math.round(at.w * area.width)} × ${Math.round(at.h * area.height)}`,
    `at ${Math.round(at.x * area.width)}, ${Math.round(at.y * area.height)}`,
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
  const area = canvasOf();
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

/** What the screen shows: the display or the region. */
function captureName(): string {
  const { source } = host;
  const monitor = host.monitors().find((one) => one.index === source.monitor);
  return source.useRegion && source.region ? "Region" : `Display ${(monitor?.index ?? 0) + 1}`;
}

/** The screen at the bottom of the stack: the display or region, placed on the canvas. */
function screenRow(free: boolean): HTMLElement {
  const { h } = host;
  const picked = scene.selected === screenId;
  const area = recordBox();
  const at = screenOnCanvas();
  const row = h(
    "div",
    { className: `lrow base${picked ? " sel" : ""}`, tabIndex: 0, title: "The display or region, always under the other layers. Drag it on the viewer to move it on the canvas.", dataset: { id: "layer-screen", layer: screenId } },
    h("span", { className: "icon static lrow-eye" }, icon("eye")),
    layerThumb(null),
    h(
      "span",
      { className: "lrow-text" },
      h("span", { className: "lrow-name", textContent: `Screen · ${captureName()}` }),
      h("span", { className: "lrow-sub", textContent: `${area ? `${size(area)} → ` : ""}${at.width} × ${at.height}${screenLayer().auto ? " · fits the canvas" : ` at ${at.x}, ${at.y}`}` }),
    ),
    h("span", { className: "icon static lrow-lock" }, icon("lock")),
  );
  row.setAttribute("role", "option");
  row.setAttribute("aria-selected", String(picked));
  row.addEventListener("click", () => select(screenId));
  row.addEventListener("keydown", (event) => {
    if (event.target !== row) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      select(screenId);
    } else if (event.key === "ArrowUp" && free) {
      const last = profile().layers.at(-1);
      if (last) select(last.id);
    }
  });
  row.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (!free) return;
    popMenu(row, [
      { label: "Fit to the canvas", icon: "region", run: () => (fitScreen(), changed(true)) },
      { label: "Stretch to the canvas", run: () => (stretchScreen(), changed(true)) },
      "-",
      { label: "Edit capture area…", icon: "display", run: () => setCaptureEdit(true) },
    ]);
  });
  return row;
}

/** The place of the screen on the canvas, and the way to the capture area. */
function screenTools(free: boolean): HTMLElement {
  const { h } = host;
  const layer = screenLayer();
  const button = (id: string, text: string, title: string, run: () => void, pressed?: boolean) => {
    const node = h("button", { type: "button", className: "lbutton", textContent: text, title, disabled: !free, dataset: { id } });
    if (pressed !== undefined) node.setAttribute("aria-pressed", String(pressed));
    node.addEventListener("click", run);
    return node;
  };
  return h(
    "div",
    { className: "lscreen" },
    h("div", { className: "lpicked static" }, icon("display"), h("b", { textContent: "Screen" }), h("span", { className: "lpicked-sum", textContent: pickedSummary(layer), dataset: { id: "layer-summary" } })),
    h(
      "div",
      { className: "lscreen-row" },
      button("screen-fit", "Fit", "Fit the screen in the canvas, with bars where the shapes differ", () => (fitScreen(), changed(true)), Boolean(layer.auto)),
      button("screen-stretch", "Stretch", "Stretch the screen over the whole canvas", () => (stretchScreen(), changed(true))),
      button("screen-area", "Capture area…", "Choose the part of the display that the screen shows", () => setCaptureEdit(true)),
    ),
  );
}

export function renderLayers(): void {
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
  root.append(renderScenes());
  root.append(h("div", { className: "lhead" }, h("span", { className: "lhead-title", textContent: activeScene().name }), h("span", { className: "lhead-sub", textContent: "Front to back" }), editScene, add));

  // The stack: the front on top, the capture always at the bottom.
  const list = h("div", { className: "llist", role: "listbox" });
  list.setAttribute("aria-label", "Layers, front first");
  layers.forEach((layer, index) => list.append(layerRow(layer, index, free)));
  list.append(screenRow(free));
  const programs = screenWindows(free);
  if (programs) list.append(programs);
  root.append(list);

  const picked = selectedLayer();
  const at = picked ? layers.indexOf(picked) : -1;
  const own = Boolean(picked) && picked?.kind !== "capture";
  // The bar under the stack, as in a paint program.
  root.append(
    h(
      "div",
      { className: "lfoot" },
      iconButton("layer-up", "up", "Bring forward · Alt+Up", free && at > 0, () => (picked && moveLayer(picked.id, -1), host.render())),
      iconButton("layer-down", "down", "Send backward · Alt+Down", free && at >= 0 && at < layers.length - 1, () => (picked && moveLayer(picked.id, 1), host.render())),
      iconButton("layer-duplicate", "copy", "Duplicate", free && own, () => (picked && duplicateLayer(picked.id), host.render())),
      h("span", { className: "lfoot-gap" }),
      iconButton("layer-delete", "trash", "Delete · Del", free && own, () => (picked && removeLayer(picked.id), host.render())),
    ),
  );

  if (picked?.kind === "capture") {
    root.append(screenTools(free));
  } else if (picked) {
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

/** Points the capture at one window's rectangle: its display, cut to the window. */
function captureWindow(window: SplitWindowEntry): void {
  const { source } = host;
  const monitor = monitorOf({ left: window.left, top: window.top, width: window.width, height: window.height });
  if (!monitor || !idle()) return;
  const left = Math.max(monitor.left, window.left);
  const top = Math.max(monitor.top, window.top);
  const right = Math.min(monitor.left + monitor.width, window.left + window.width);
  const bottom = Math.min(monitor.top + monitor.height, window.top + window.height);
  const even = (value: number) => Math.max(least, Math.floor(value / 2) * 2);
  source.monitor = monitor.index;
  source.region = { left, top, width: even(right - left), height: even(bottom - top) };
  source.useRegion = true;
  source.picture?.close();
  source.picture = null;
  host.render();
}

/** The programs on the captured display, under the screen row: each can be hidden or captured alone. */
function screenWindows(free: boolean): HTMLElement | null {
  const { h } = host;
  const found = splitFound();
  const display = previewBox();
  if (!found || !display) return null;
  const on = found.windows.filter((one) => !one.minimized && one.left < display.left + display.width && one.left + one.width > display.left && one.top < display.top + display.height && one.top + one.height > display.top);
  if (!on.length) return null;
  const list = h("div", { className: "lwins", role: "group" });
  list.setAttribute("aria-label", "Programs on this display");
  for (const window of on) {
    const hidden = isHidden(window);
    const eye = h("button", { type: "button", className: "icon lrow-eye", disabled: !free, title: hidden ? "Hidden: painted black in the recording. Click to show it" : "In the recording. Click to hide it (painted black wherever it moves)", dataset: { id: `layer-window-eye-${window.hwnd}` } }, icon(hidden ? "hidden" : "eye"));
    eye.setAttribute("aria-pressed", String(!hidden));
    eye.addEventListener("click", (event) => {
      event.stopPropagation();
      toggleHidden(window);
    });
    const alone = h("button", { type: "button", className: "icon", disabled: !free, title: "Capture just this window: the capture area becomes its rectangle", dataset: { id: `layer-window-alone-${window.hwnd}` } }, icon("region"));
    alone.addEventListener("click", (event) => {
      event.stopPropagation();
      captureWindow(window);
    });
    list.append(
      h(
        "div",
        { className: `lwin${hidden ? " off" : ""}`, title: `${window.title} · ${window.process} · ${window.width} × ${window.height}` },
        eye,
        windowThumb(window, 32, 20),
        h("span", { className: "lrow-text" }, h("span", { className: "lrow-name", textContent: window.title }), h("span", { className: "lrow-sub", textContent: `${window.process}${hidden ? " · hidden" : ""}` })),
        alone,
      ),
    );
  }
  return list;
}

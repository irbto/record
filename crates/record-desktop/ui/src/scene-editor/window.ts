// The window: top bar, status, keys, opening and closing.

import { profile, save, scene } from "../scene";
import { liveHost, menuOpen } from "../live";
import { area, btn, byId, ed, h, ic, iconBtn, layers, locked, pickedLayers, primary } from "./state";
import type { Tab, Tool } from "./state";
import { commit, pick, redo, snapshot, syncPicked, undo } from "./history";
import { fitView, paint, setTool, setZoom } from "./canvas";
import { cancelDrag, onDoubleClick, onPointerDown, onPointerMove, onPointerUp, onWheel } from "./pointer";
import { addSource, duplicatePicked, nudge, removePicked } from "./commands";
import { panelKey, renderPanel, showTab } from "./panel";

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

export function updateStatus(): void {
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

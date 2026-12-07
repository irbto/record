// The panel: its tabs, the layers page, the history page.

import { profile, scene, screenId } from "../scene";
import type { Layer } from "../scene";
import { mediaStatus } from "../media";
import { layerThumb, liveHost } from "../live";
import { btn, byId, ed, h, ic, iconBtn, layers, locked, primary, store } from "./state";
import type { Tab } from "./state";
import { edit, jump, pick } from "./history";
import { addSource, duplicatePicked, removePicked, reorder, showLayerMenu } from "./commands";
import { hint } from "./controls";
import { propertiesPage } from "./properties";
import { filtersPage } from "./filters";
import { pagePage } from "./page";

// ---- Pages of the panel. ----

export function renderPanel(): void {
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

export function showTab(tab: Tab): void {
  ed.tab = tab;
  store("record.scene-editor.tab", tab);
  renderPanel();
}

/** What the panel shows; it is built again only when this changes. */
export function panelKey(): string {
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
  const onScreen = ed.picked.has(screenId);
  const base = h(
    "div",
    { className: `se-layer base${onScreen ? " on" : ""}${scene.selected === screenId ? " main" : ""}`, tabIndex: 0, title: "The display or region, always under the other layers. Drag it on the canvas to move it.", dataset: { id: "se-layer-screen", layer: screenId } },
    h("span", { className: "se-ic static" }, ic("eye")),
    layerThumb(null),
    h("span", { className: "se-layer-name", textContent: `Screen · ${host.source.useRegion ? "Region" : `Display ${(monitor?.index ?? 0) + 1}`}` }),
    h("span", { className: "se-ic static" }, ic("lock")),
  );
  base.addEventListener("click", () => {
    pick([screenId]);
    renderPanel();
    host.render();
  });
  stack.append(base);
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

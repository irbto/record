import { button, el } from "./dom";
import { jumpTo, record } from "./history";
import { ICONS } from "./icons";
import { BG, setFlag } from "./layer-ops";
import { openMenu } from "./menu";
import { backgroundMenu, shapeMenu } from "./menus";
import { blendName } from "./model";
import type { Shape } from "./model";
import { members, select, selectBackground } from "./selection";
import { E, HISTORY_CAP } from "./state";
import { changed, invalidate } from "./view";

// ---- history

export function buildHistory(): void {
  const pane = E.panes.history;
  pane.replaceChildren();
  const head = el("div", "ie-pane-head");
  head.textContent = `${E.steps.length - 1 + E.droppedSteps} change${E.steps.length - 1 + E.droppedSteps === 1 ? "" : "s"} · step ${E.cursor + E.droppedSteps} shown`;
  const list = el("ol", "ie-history");
  if (E.droppedSteps) {
    const item = el("li", "ie-step dropped");
    item.textContent = `${E.droppedSteps} older step${E.droppedSteps === 1 ? "" : "s"} dropped`;
    list.append(item);
  }
  let current: HTMLElement | null = null;
  E.steps.forEach((step, index) => {
    const item = el("li");
    const row = button(`ie-step${index === E.cursor ? " on" : ""}${index > E.cursor ? " future" : ""}`, ICONS[step.icon], index === E.cursor ? "" : `Go back to: ${step.label}`, () => jumpTo(index));
    const label = el("span", "ie-step-label");
    label.textContent = step.label;
    row.append(label);
    if (index === E.cursor) {
      row.setAttribute("aria-current", "step");
      current = row;
    }
    item.append(row);
    list.append(item);
  });
  pane.append(head, list, el("p", "ie-note", `Click a step to show it. Later steps stay, dimmed, until the next change. The last ${HISTORY_CAP} steps are kept.`));
  (current as HTMLElement | null)?.scrollIntoView({ block: "nearest" });
}

export function buildLayers(): void {
  const pane = E.panes.layers;
  if (E.renaming && pane.querySelector(".ie-rename")) return;
  const scroll = pane.scrollTop;
  pane.replaceChildren();
  const head = el("div", "ie-pane-head");
  head.textContent = `${E.shapes.length} object${E.shapes.length === 1 ? "" : "s"} · right-click for more`;
  pane.append(head);
  const listNode = el("ul", "ie-layers");
  const groupNames = new Map<number, number>();
  for (const shape of E.shapes) if (shape.group && !groupNames.has(shape.group)) groupNames.set(shape.group, groupNames.size + 1);
  for (const listed of [...E.shapes].reverse()) {
    const id = listed.id;
    // The rows outlive undo and transforms, which put new objects in the list.
    const live = () => E.shapes.find((s) => s.id === id) ?? listed;
    const shape = listed;
    const row = el("li", "ie-layer");
    row.dataset.id = String(shape.id);
    row.classList.toggle("on", E.selected.has(shape.id));
    row.classList.toggle("hidden", shape.hidden);
    row.classList.toggle("locked", shape.locked);
    row.classList.toggle("grouped", !!shape.group);
    row.draggable = !E.renaming;
    const eye = button("ie-icon small", shape.hidden ? ICONS.eyeOff : ICONS.eye, shape.hidden ? "Show" : "Hide", (event) => {
      event.stopPropagation();
      setFlag([live()], "hidden", !live().hidden);
    });
    const lock = button("ie-icon small", shape.locked ? ICONS.lock : ICONS.unlock, shape.locked ? "Unlock" : "Lock", (event) => {
      event.stopPropagation();
      setFlag([live()], "locked", !live().locked);
    });
    const kind = el("span", "ie-layer-kind", ICONS[shape.kind === "blur" ? "blur" : shape.kind]);
    if (shape.kind !== "blur") kind.style.color = shape.stroke;
    const name = el("span", "ie-layer-name");
    name.textContent = shape.kind === "text" && shape.text ? `${shape.name} · ${shape.text.split("\n")[0]}` : shape.name;
    name.title = "Double-click to rename";
    const tags = el("span", "ie-layer-tags");
    const tag = (text: string, title: string, cls = "") => {
      const node = el("span", cls, "");
      node.textContent = text;
      node.title = title;
      tags.append(node);
    };
    if (shape.group) tag(`G${groupNames.get(shape.group)}`, "In a group", "group");
    if (shape.blend !== "source-over" && !(shape.kind === "highlight" && shape.blend === "multiply")) tag(blendName(shape.blend).slice(0, 4), `Blend: ${blendName(shape.blend)}`);
    if (shape.mask) tag("M", shape.mask.enabled ? "Masked" : "Mask off", shape.mask.enabled ? "mask" : "mask off");
    if (shape.filters.length) tag("fx", `${shape.filters.length} filter${shape.filters.length === 1 ? "" : "s"}`, "fx");
    const remove = button("ie-icon small danger", ICONS.trash, "Delete", (event) => {
      event.stopPropagation();
      record(`Delete ${live().name}`, "trash");
      E.shapes = E.shapes.filter((s) => s.id !== id);
      E.selected.delete(id);
      changed();
    });
    row.append(eye, lock, kind, name, tags, remove);
    row.addEventListener("click", (event) => {
      if (live().hidden || live().locked) return;
      const group = members(shape.id);
      if (event.shiftKey || event.ctrlKey) {
        const next = new Set(E.selected);
        const had = next.has(shape.id);
        for (const one of group) {
          if (had) next.delete(one);
          else next.add(one);
        }
        select(next);
      } else select(group);
    });
    row.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (performance.now() - E.menuKeyAt < 600) return;
      if (!E.selected.has(id)) select(live().hidden || live().locked ? [id] : members(id));
      openMenu(shapeMenu(), event.clientX, event.clientY, false);
    });
    row.addEventListener("dblclick", () => rename(shape, name));
    row.addEventListener("pointerenter", () => {
      E.hoverId = shape.hidden ? 0 : shape.id;
      invalidate();
    });
    row.addEventListener("pointerleave", () => {
      E.hoverId = 0;
      invalidate();
    });
    row.addEventListener("dragstart", (event) => {
      E.dragLayer = shape.id;
      event.dataTransfer?.setData("text/plain", String(shape.id));
      if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
      row.classList.add("dragging");
    });
    row.addEventListener("dragend", () => {
      E.dragLayer = 0;
      row.classList.remove("dragging");
    });
    row.addEventListener("dragover", (event) => {
      if (!E.dragLayer || E.dragLayer === shape.id) return;
      event.preventDefault();
      const r = row.getBoundingClientRect();
      const above = event.clientY < r.top + r.height / 2;
      row.classList.toggle("drop-above", above);
      row.classList.toggle("drop-below", !above);
    });
    row.addEventListener("dragleave", () => row.classList.remove("drop-above", "drop-below"));
    row.addEventListener("drop", (event) => {
      event.preventDefault();
      const moving = E.shapes.find((s) => s.id === E.dragLayer);
      if (!moving || moving.id === id) return;
      const r = row.getBoundingClientRect();
      const above = event.clientY < r.top + r.height / 2;
      record(`Reorder ${moving.name}`, "forward");
      E.shapes = E.shapes.filter((s) => s !== moving);
      // The list shows the top first, so "above" in the list is later in the stack.
      const index = E.shapes.findIndex((s) => s.id === id);
      E.shapes.splice(above ? index + 1 : index, 0, moving);
      changed();
    });
    listNode.append(row);
  }
  const background = el("li", "ie-layer background");
  background.dataset.id = String(BG);
  background.classList.toggle("on", E.backgroundActive);
  const bgTags = el("span", "ie-layer-tags");
  if (E.bgFilters.length) {
    const fx = el("span", "fx", "fx");
    fx.title = `${E.bgFilters.length} filter${E.bgFilters.length === 1 ? "" : "s"}`;
    bgTags.append(fx);
  }
  background.append(el("span", "ie-icon small", ICONS.lock), el("span", "ie-layer-kind", ICONS.open), el("span", "ie-layer-name", "Background"), bgTags);
  background.title = "The picture. Click for its filters and colour.";
  background.addEventListener("click", () => selectBackground());
  background.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    if (performance.now() - E.menuKeyAt < 600) return;
    selectBackground();
    openMenu(backgroundMenu(), event.clientX, event.clientY, false);
  });
  listNode.append(background);
  pane.append(listNode);
  if (!E.shapes.length) pane.append(el("p", "ie-note", "Every shape you draw becomes a layer here. Drag rows to reorder them, right-click for blend, mask, and filters."));
  pane.scrollTop = scroll;
}

export function highlightLayer(): void {
  if (E.activeTab !== "layers") return;
  for (const row of E.panes.layers.querySelectorAll<HTMLElement>(".ie-layer")) row.classList.toggle("hover", Number(row.dataset.id) === E.hoverId);
}

export function rename(shape: Shape, name: HTMLElement): void {
  E.renaming = shape.id;
  const input = el("input", "ie-rename");
  input.value = shape.name;
  const row = name.closest<HTMLElement>(".ie-layer");
  if (row) row.draggable = false;
  name.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keep: boolean) => {
    if (done) return;
    done = true;
    E.renaming = 0;
    E.renameFinish = null;
    const value = input.value.trim();
    const current = E.shapes.find((s) => s.id === shape.id);
    if (keep && current && value && value !== current.name) {
      record(`Rename to ${value}`, "rename");
      current.name = value;
    }
    E.layersKey = "";
    changed(false);
  };
  input.addEventListener("blur", () => finish(true));
  E.renameFinish = finish;
}

export function initLayersPanel(): void {
  E.dragLayer = 0;
  E.renaming = 0;
  E.renameFinish = null;
}

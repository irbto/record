import { buildAdjust } from "./adjust";
import { button, el } from "./dom";
import { BG } from "./layer-ops";
import { buildHistory, buildLayers } from "./layers-panel";
import { BLENDS, COLORS, STYLE_LABELS } from "./model";
import type { Blend, Shape, Style } from "./model";
import { openPicker } from "./picker";
import { buildProperties } from "./properties";
import { selectedShapes } from "./selection";
import { E } from "./state";
import { setStyle, styleTargets } from "./tools";

export function showTab(id: keyof typeof E.panes): void {
  E.activeTab = id;
  for (const [key, node] of E.tabButtons) {
    node.classList.toggle("on", key === id);
    node.setAttribute("aria-selected", String(key === id));
  }
  for (const [key, pane] of Object.entries(E.panes)) pane.hidden = key !== id;
  E.panelKey = "";
  E.layersKey = "";
  E.historyKey = "";
  refreshPanels();
}

/** What decides the controls of Properties, beyond the values they show. */
function structureKey(): string {
  const list = selectedShapes()
    .map((s) => `${s.id}:${s.kind}:${s.mask ? s.mask.kind : "-"}:${s.filters.map((f) => f.id).join(".")}:${s.group}`)
    .join(",");
  return `${+E.backgroundActive}|${E.maskEdit}|${list}|${E.bgFilters.map((f) => f.id).join(".")}`;
}

export function refreshPanels(): void {
  E.swatchStroke.style.background = styleOf().stroke;
  const fill = styleOf().fill;
  E.swatchFill.style.background = fill || "transparent";
  E.swatchFill.classList.toggle("none", !fill);
  if (E.activeTab === "layers") {
    // Rebuilt only when the list changes, so a click and a double-click land on the same row.
    const layers =
      E.shapes
        .map(
          (s) =>
            `${s.id}:${s.name}:${+s.hidden}${+s.locked}:${s.stroke}:${s.kind === "text" ? s.text : ""}:${s.blend}:${s.filters.length}:${s.mask ? +s.mask.enabled : "-"}:${s.group}`,
        )
        .join("|") + `|bg:${E.bgFilters.length}`;
    if (layers !== E.layersKey) {
      E.layersKey = layers;
      buildLayers();
    }
    for (const row of E.panes.layers.querySelectorAll<HTMLElement>(".ie-layer")) {
      const id = Number(row.dataset.id);
      row.classList.toggle("on", id === BG ? E.backgroundActive : E.selected.has(id));
    }
    return;
  }
  if (E.activeTab === "history") {
    const key = `${E.droppedSteps}|${E.cursor}|${E.steps.map((s) => s.label).join("\u0001")}`;
    if (key !== E.historyKey) {
      E.historyKey = key;
      buildHistory();
    }
    return;
  }
  const key = `${E.activeTab}|${E.tool}|${[...E.selected].join(",")}|${E.shapes.length}|${E.cropRect ? 1 : 0}|${E.baseCanvas.width}x${E.baseCanvas.height}|${structureKey()}`;
  if (key !== E.panelKey) {
    E.panelKey = key;
    E.updaters.length = 0;
    const scroll = E.panes[E.activeTab].scrollTop;
    if (E.activeTab === "properties") buildProperties();
    else buildAdjust();
    E.panes[E.activeTab].scrollTop = scroll;
  }
  for (const update of E.updaters) update();
}

/** The style that the controls show: the first selected shape, or the tool. */
export function styleOf(): Shape | Style {
  const { shapes: list, kinds } = styleTargets();
  return list[0] ?? E.styles[kinds[0]!];
}

export function field(label: string, control: HTMLElement): HTMLElement {
  const row = el("label", "ie-field");
  row.append(el("span", "ie-label", label), control);
  return row;
}

/** A button that shows a colour and opens the picker for it. */
export function colorWell(title: string, get: () => string, set: (value: string, gesture: string) => void, allowNone = false): HTMLButtonElement {
  const well = button("ie-well", "<span></span>", title, () => openPicker(well, { title, get, set, allowNone }));
  const inner = well.firstElementChild as HTMLElement;
  E.updaters.push(() => {
    const value = get();
    inner.style.background = value || "transparent";
    well.classList.toggle("none", !value);
  });
  return well;
}

export function colorControl(key: "stroke" | "fill", allowNone: boolean): HTMLElement {
  const wrap = el("div", "ie-color");
  const well = colorWell(STYLE_LABELS[key], () => styleOf()[key], (value, gesture) => setStyle(key, value, gesture), allowNone);
  const swatches = el("div", "ie-swatches");
  if (allowNone) {
    const none = button("ie-chip none", "", "No fill", () => setStyle(key, ""));
    swatches.append(none);
  }
  for (const color of COLORS) {
    const chip = button("ie-chip", "", color, () => setStyle(key, color));
    chip.style.background = color;
    chip.dataset.color = color;
    swatches.append(chip);
  }
  wrap.append(well, swatches);
  E.updaters.push(() => {
    const value = styleOf()[key];
    for (const chip of swatches.children) (chip as HTMLElement).classList.toggle("on", (chip as HTMLElement).dataset.color === value || (!value && chip.classList.contains("none")));
  });
  return wrap;
}

export function rangeControl(min: number, max: number, step: number, get: () => number, set: (value: number) => void, unit = ""): HTMLElement {
  const wrap = el("div", "ie-range");
  const range = el("input");
  range.type = "range";
  range.min = String(min);
  range.max = String(max);
  range.step = String(step);
  const number = el("input", "ie-number");
  number.type = "number";
  number.step = String(step);
  const tail = el("span", "ie-unit", unit);
  range.addEventListener("input", () => set(Number(range.value)));
  number.addEventListener("change", () => {
    const value = Number(number.value);
    if (Number.isFinite(value)) set(value);
  });
  wrap.append(range, number);
  if (unit) wrap.append(tail);
  E.updaters.push(() => {
    const value = get();
    if (document.activeElement !== range) range.value = String(value);
    if (document.activeElement !== number) number.value = String(Math.round(value * 100) / 100);
  });
  return wrap;
}

export function numberInput(get: () => number, set: (value: number) => void): HTMLInputElement {
  const input = el("input", "ie-number");
  input.type = "number";
  input.addEventListener("change", () => {
    const value = Number(input.value);
    if (Number.isFinite(value)) set(value);
  });
  E.updaters.push(() => {
    if (document.activeElement !== input) input.value = String(Math.round(get() * 10) / 10);
  });
  return input;
}

export function checkbox(get: () => boolean, set: (value: boolean) => void): HTMLInputElement {
  const input = el("input");
  input.type = "checkbox";
  input.addEventListener("change", () => set(input.checked));
  E.updaters.push(() => (input.checked = get()));
  return input;
}

export function blendSelect(get: () => Blend, set: (value: Blend) => void): HTMLSelectElement {
  const select = el("select", "ie-select");
  for (const [value, label] of BLENDS) {
    const option = el("option");
    option.value = value;
    option.textContent = label;
    select.append(option);
  }
  select.addEventListener("change", () => set(select.value as Blend));
  E.updaters.push(() => {
    if (document.activeElement !== select) select.value = get();
  });
  return select;
}

export function initPanels(): void {
  E.panelKey = "";
  E.layersKey = "";
  E.historyKey = "";
  E.updaters = [];
}

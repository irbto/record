// The filters page.

import { addFilter, filterKinds } from "../scene";
import type { Filter, FilterKind, Layer } from "../scene";
import { kindIcon, popMenu } from "../live";
import type { MenuItem } from "../live";
import { btn, clamp, ed, h, ic, iconBtn, locked, pickedLayers } from "./state";
import type { Child } from "./state";
import { edit } from "./history";
import { setTool } from "./canvas";
import { chips, colorRow, hint, num, range, row } from "./controls";
import { renderPanel } from "./panel";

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

export function filtersPage(pane: HTMLElement): void {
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

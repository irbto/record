import { boundsOf, layout } from "./geometry";
import { record } from "./history";
import { rename } from "./layers-panel";
import { FILTERS, STYLE_KEYS, blendName } from "./model";
import type { Blend, Filter, FilterKind, Mask, Shape, Style } from "./model";
import { refreshPanels, showTab } from "./panels";
import { select, selectedShapes } from "./selection";
import { countLabel } from "./shapes";
import { E } from "./state";
import { setTool } from "./tools";
import { changed } from "./view";

// ---- layer commands: visibility, groups, blend, masks, filters, styles

export function setFlag(list: Shape[], key: "hidden" | "locked", value: boolean): void {
  if (!list.length) return;
  const verb = key === "hidden" ? (value ? "Hide" : "Show") : value ? "Lock" : "Unlock";
  record(countLabel(verb, list), key === "hidden" ? (value ? "eyeOff" : "eye") : value ? "lock" : "unlock");
  for (const shape of list) {
    const live = E.shapes.find((s) => s.id === shape.id);
    if (!live) continue;
    live[key] = value;
    if (value) E.selected.delete(live.id);
  }
  changed();
}

export function groupSelection(): void {
  const list = selectedShapes();
  if (list.length < 2) return;
  record(`Group ${list.length} objects`, "group");
  const gid = E.nextId++;
  // A group keeps together in the stack, where its top member was.
  const top = E.shapes.indexOf(list[list.length - 1]!);
  const below = E.shapes.slice(0, top + 1).filter((s) => !E.selected.has(s.id));
  const above = E.shapes.slice(top + 1);
  for (const shape of list) shape.group = gid;
  E.shapes = [...below, ...list, ...above];
  changed();
}

export function ungroupSelection(): void {
  const list = selectedShapes().filter((s) => s.group);
  if (!list.length) return;
  record("Ungroup", "group");
  for (const shape of list) shape.group = 0;
  changed();
}

export function setBlend(list: Shape[], blend: Blend): void {
  if (!list.length) return;
  record(`Blend mode: ${blendName(blend)}`, "blend", "style:blend");
  for (const shape of list) shape.blend = blend;
  for (const kind of new Set(list.map((s) => s.kind))) E.styles[kind].blend = blend;
  changed();
}

export function addMask(list: Shape[], kind: Mask["kind"]): void {
  if (!list.length) return;
  record(`Add ${kind === "rect" ? "rectangle" : "ellipse"} mask`, "mask");
  for (const shape of list) {
    const b = boundsOf(shape);
    shape.mask = { kind, x: b.x + b.w * 0.15, y: b.y + b.h * 0.15, w: b.w * 0.7, h: b.h * 0.7, feather: 12, inverted: false, enabled: true };
  }
  if (list.length === 1) E.maskEdit = list[0]!.id;
  changed();
}

export function changeMask(list: Shape[], label: string, patch: (mask: Mask, shape: Shape) => void, key = ""): void {
  const masked = list.filter((s) => s.mask);
  if (!masked.length) return;
  record(label, "mask", key);
  for (const shape of masked) patch(shape.mask!, shape);
  changed();
}

export function deleteMask(list: Shape[]): void {
  const masked = list.filter((s) => s.mask);
  if (!masked.length) return;
  record("Delete mask", "mask");
  for (const shape of masked) {
    shape.mask = null;
    if (E.maskEdit === shape.id) E.maskEdit = 0;
  }
  changed();
}

export function toggleMaskEdit(id: number): void {
  E.maskEdit = E.maskEdit === id ? 0 : id;
  if (E.maskEdit) {
    if (E.tool !== "select") setTool("select");
    if (!E.selected.has(id) || E.selected.size !== 1) select([id]);
    E.maskEdit = id;
  }
  changed(false);
}

/** The id that stands for the Background layer in filter commands. */
export const BG = -1;

export function filtersOf(target: number): Filter[] | null {
  if (target === BG) return E.bgFilters;
  return E.shapes.find((s) => s.id === target)?.filters ?? null;
}

function newFilter(kind: FilterKind): Filter {
  const info = FILTERS[kind];
  return {
    id: E.nextId++,
    kind,
    on: true,
    amount: info.value,
    dx: kind === "shadow" ? 6 : 0,
    dy: kind === "shadow" ? 6 : 0,
    color: kind === "shadow" ? "#00000099" : kind === "glow" ? "#41d6e0" : "#000000",
  };
}

export function addFilter(targets: number[], kind: FilterKind): void {
  if (!targets.length) return;
  record(`Add filter: ${FILTERS[kind].label}`, "fx");
  for (const target of targets) filtersOf(target)?.push(newFilter(kind));
  changed();
}

export function changeFilter(target: number, id: number, label: string, patch: (f: Filter) => void, key = ""): void {
  const f = filtersOf(target)?.find((x) => x.id === id);
  if (!f) return;
  record(label, "fx", key);
  patch(f);
  changed();
}

export function removeFilter(target: number, id: number): void {
  const list = filtersOf(target);
  const index = list?.findIndex((f) => f.id === id) ?? -1;
  if (!list || index < 0) return;
  record(`Remove filter: ${FILTERS[list[index]!.kind].label}`, "fx");
  list.splice(index, 1);
  changed();
}

export function moveFilter(target: number, id: number, step: number): void {
  const list = filtersOf(target);
  const index = list?.findIndex((f) => f.id === id) ?? -1;
  if (!list || index < 0 || index + step < 0 || index + step >= list.length) return;
  record(`Reorder filter: ${FILTERS[list[index]!.kind].label}`, "fx");
  [list[index], list[index + step]] = [list[index + step]!, list[index]!];
  changed();
}

export function clearFilters(targets: number[]): void {
  if (!targets.some((t) => filtersOf(t)?.length)) return;
  record("Clear filters", "fx");
  for (const target of targets) filtersOf(target)?.splice(0);
  changed();
}

export function copyStyle(): void {
  const shape = selectedShapes()[0];
  if (!shape) return;
  const style = {} as Style;
  for (const key of STYLE_KEYS) (style as unknown as Record<string, unknown>)[key] = shape[key];
  E.styleClip = { style, filters: structuredClone(shape.filters) };
  E.say(`Copied the style of ${shape.name}`);
}

export function pasteStyle(): void {
  const list = selectedShapes();
  if (!E.styleClip || !list.length) return;
  record(countLabel("Paste style to", list), "style");
  for (const shape of list) {
    for (const key of STYLE_KEYS) {
      if ((key === "fontSize" || key === "bold") && shape.kind !== "text" && shape.kind !== "step") continue;
      (shape as unknown as Record<string, unknown>)[key] = E.styleClip.style[key];
    }
    shape.filters = E.styleClip.filters.map((f) => ({ ...f, id: E.nextId++ }));
    layout(shape);
  }
  changed();
}

export function renameShape(id: number): void {
  if (E.activeTab !== "layers") showTab("layers");
  E.layersKey = "";
  refreshPanels();
  const row = E.panes.layers.querySelector<HTMLElement>(`.ie-layer[data-id="${id}"]`);
  const name = row?.querySelector<HTMLElement>(".ie-layer-name");
  const shape = E.shapes.find((s) => s.id === id);
  if (row && name && shape) {
    row.scrollIntoView({ block: "nearest" });
    rename(shape, name);
  }
}

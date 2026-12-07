import { boundsOf, shifted, union } from "./geometry";
import { record } from "./history";
import type { IconKey } from "./icons";
import { LABELS } from "./model";
import type { Kind, Shape } from "./model";
import { select, selectedShapes } from "./selection";
import { E } from "./state";
import { changed } from "./view";

// ---------------------------------------------------------------- shapes

export function newShape(kind: Kind, extra: Partial<Shape> = {}): Shape {
  const count = (E.nameCounts[kind] = (E.nameCounts[kind] ?? 0) + 1);
  const shape: Shape = {
    ...structuredClone(E.styles[kind]),
    id: E.nextId++,
    kind,
    name: `${LABELS[kind]} ${count}`,
    x: 0,
    y: 0,
    w: 0,
    h: 0,
    rot: 0,
    pts: [],
    text: "",
    num: 0,
    hidden: false,
    locked: false,
    filters: [],
    mask: null,
    group: 0,
    ...extra,
  };
  if (kind === "step") shape.name = `Step ${shape.num}`;
  return shape;
}

export function nextStep(): number {
  return E.shapes.reduce((most, s) => (s.kind === "step" ? Math.max(most, s.num) : most), 0) + 1;
}

export const countLabel = (verb: string, list: Shape[]) => (list.length === 1 ? `${verb} ${list[0]!.name}` : `${verb} ${list.length} objects`);

export function deleteSelection(verb = "Delete"): void {
  if (!E.selected.size) return;
  record(countLabel(verb, selectedShapes()), "trash");
  E.shapes = E.shapes.filter((s) => !E.selected.has(s.id));
  E.selected.clear();
  E.hoverId = 0;
  changed();
}

export function cloneShapes(list: Shape[], offset: number): Shape[] {
  const groups = new Map<number, number>();
  return list.map((orig) => {
    const shape = structuredClone(orig);
    shape.id = E.nextId++;
    shape.name = orig.name.endsWith(" copy") ? orig.name : `${orig.name} copy`;
    shifted(shape, orig, offset, offset);
    shape.filters = shape.filters.map((f) => ({ ...f, id: E.nextId++ }));
    if (orig.group) {
      if (!groups.has(orig.group)) groups.set(orig.group, E.nextId++);
      shape.group = groups.get(orig.group)!;
    }
    shape.locked = false;
    shape.hidden = false;
    return shape;
  });
}

export function copySelection(): void {
  const list = selectedShapes();
  if (!list.length) return;
  E.clipboard = structuredClone(list);
  E.pasteCount = 0;
}

export function paste(): void {
  if (!E.clipboard.length) return;
  record(E.clipboard.length === 1 ? `Paste ${E.clipboard[0]!.name}` : `Paste ${E.clipboard.length} objects`, "paste");
  E.pasteCount++;
  const copies = cloneShapes(E.clipboard, 12 * E.pasteCount);
  E.shapes.push(...copies);
  select(copies.map((s) => s.id));
  changed();
}

export function duplicate(): void {
  const list = selectedShapes();
  if (!list.length) return;
  record(countLabel("Duplicate", list), "duplicate");
  const copies = cloneShapes(list, 12);
  E.shapes.push(...copies);
  select(copies.map((s) => s.id));
  changed();
}

function moveShapes(list: Shape[], dx: number, dy: number): void {
  for (const shape of list) shifted(shape, structuredClone(shape), dx, dy);
}

export function nudge(dx: number, dy: number): void {
  const list = selectedShapes().filter((s) => !s.locked);
  if (!list.length) return;
  record("Nudge", "move", "nudge");
  moveShapes(list, dx, dy);
  changed();
}

/** Moves the selection in the stack: +1 forward, -1 backward, Infinity to the front, -Infinity to the back. */
export function arrange(step: number): void {
  if (!E.selected.size) return;
  const label = step === Infinity ? "Bring to front" : step === -Infinity ? "Send to back" : step > 0 ? "Bring forward" : "Send backward";
  record(label, step > 0 ? "forward" : "backward");
  const picked = E.shapes.filter((s) => E.selected.has(s.id));
  const rest = E.shapes.filter((s) => !E.selected.has(s.id));
  if (step === Infinity) E.shapes = [...rest, ...picked];
  else if (step === -Infinity) E.shapes = [...picked, ...rest];
  else {
    const order = [...E.shapes];
    const indexes = order.map((s, i) => (E.selected.has(s.id) ? i : -1)).filter((i) => i >= 0);
    if (step > 0) indexes.reverse();
    for (const index of indexes) {
      const target = index + step;
      if (target < 0 || target >= order.length || E.selected.has(order[target]!.id)) continue;
      [order[index], order[target]] = [order[target]!, order[index]!];
    }
    E.shapes = order;
  }
  changed();
}

type Where = "left" | "center" | "right" | "top" | "middle" | "bottom";
export const ALIGN: [Where, string, IconKey][] = [
  ["left", "Left", "alignLeft"],
  ["center", "Centre", "alignCenter"],
  ["right", "Right", "alignRight"],
  ["top", "Top", "alignTop"],
  ["middle", "Middle", "alignMiddle"],
  ["bottom", "Bottom", "alignBottom"],
];

export function align(where: Where, toCanvas = false): void {
  const list = selectedShapes().filter((s) => !s.locked);
  if (!list.length) return;
  const canvas = toCanvas || list.length === 1;
  const target = canvas ? { x: 0, y: 0, w: E.baseCanvas.width, h: E.baseCanvas.height } : union(list.map(boundsOf))!;
  const info = ALIGN.find(([w]) => w === where)!;
  record(`Align ${info[1].toLowerCase()}${canvas ? " to canvas" : ""}`, info[2]);
  for (const shape of list) {
    const b = boundsOf(shape);
    let dx = 0;
    let dy = 0;
    if (where === "left") dx = target.x - b.x;
    if (where === "center") dx = target.x + target.w / 2 - (b.x + b.w / 2);
    if (where === "right") dx = target.x + target.w - (b.x + b.w);
    if (where === "top") dy = target.y - b.y;
    if (where === "middle") dy = target.y + target.h / 2 - (b.y + b.h / 2);
    if (where === "bottom") dy = target.y + target.h - (b.y + b.h);
    moveShapes([shape], dx, dy);
  }
  changed();
}

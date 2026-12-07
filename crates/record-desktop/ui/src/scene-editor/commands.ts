// Commands on the picked layers.

import { duplicateLayer, profile, scene } from "../scene";
import type { Layer } from "../scene";
import { mediaStatus, reloadMedia, restartMedia } from "../media";
import { addMenu, popMenu } from "../live";
import type { MenuEntry, MenuItem } from "../live";
import { area, clamp, ed, layers, locked, pickedLayers, pickedOverlays } from "./state";
import { commit, edit, pick } from "./history";
import { boundsOf } from "./pointer";
import { renderPanel, showTab } from "./panel";

// ---- Commands. ----

export function nudge(dx: number, dy: number): void {
  const a = area();
  const list = pickedLayers().filter((one) => !one.locked);
  if (!list.length) return;
  edit("Nudge", "nudge", () => {
    for (const layer of list) {
      layer.x += dx / a.width;
      layer.y += dy / a.height;
    }
  });
}

export function removePicked(): void {
  const list = pickedOverlays();
  if (!list.length) return;
  edit(list.length > 1 ? `Delete ${list.length} layers` : `Delete ${list[0]!.name}`, "", () => {
    const at = layers().findIndex((one) => ed.picked.has(one.id));
    profile().layers = layers().filter((one) => !ed.picked.has(one.id));
    const next = layers()[Math.min(at, layers().length - 1)];
    pick(next ? [next.id] : []);
  }, true);
}

export function duplicatePicked(): void {
  const list = pickedOverlays();
  if (!list.length) return;
  edit(list.length > 1 ? `Duplicate ${list.length} layers` : `Duplicate ${list[0]!.name}`, "", () => {
    const made: string[] = [];
    for (const layer of list) {
      duplicateLayer(layer.id);
      made.push(scene.selected);
    }
    pick(made);
  }, true);
}

type AlignHow = "left" | "center" | "right" | "top" | "middle" | "bottom";

/** Lines up the picked layers: one to the page, several to their bounds. */
export function align(how: AlignHow): void {
  const list = pickedLayers().filter((one) => !one.locked);
  if (!list.length) return;
  const b = list.length === 1 ? { x: 0, y: 0, w: 1, h: 1 } : boundsOf(list);
  edit(`Align ${how}`, "", () => {
    for (const layer of list) {
      if (how === "left") layer.x = b.x;
      if (how === "center") layer.x = b.x + (b.w - layer.w) / 2;
      if (how === "right") layer.x = b.x + b.w - layer.w;
      if (how === "top") layer.y = b.y;
      if (how === "middle") layer.y = b.y + (b.h - layer.h) / 2;
      if (how === "bottom") layer.y = b.y + b.h - layer.h;
    }
  });
}

/** Spaces three or more layers evenly between the outer two. */
export function distribute(axis: "x" | "y"): void {
  const list = pickedLayers().filter((one) => !one.locked);
  if (list.length < 3) return;
  const size = axis === "x" ? "w" : "h";
  list.sort((a, b) => a[axis] - b[axis]);
  const start = list[0]![axis];
  const end = Math.max(...list.map((one) => one[axis] + one[size]));
  const gap = (end - start - list.reduce((sum, one) => sum + one[size], 0)) / (list.length - 1);
  edit(axis === "x" ? "Distribute across" : "Distribute down", "", () => {
    let at = start;
    for (const layer of list) {
      layer[axis] = at;
      at += layer[size] + gap;
    }
  });
}

export function reorder(layer: Layer, to: number, label: string): void {
  edit(label, "", () => {
    const list = layers();
    const at = list.indexOf(layer);
    if (at < 0) return;
    list.splice(at, 1);
    list.splice(clamp(to, 0, list.length), 0, layer);
  }, true);
}

function layerMenu(layer: Layer): MenuEntry[] {
  const list = layers();
  const at = list.indexOf(layer);
  const ro = locked();
  return [
    { label: "Properties", icon: "rename", run: () => (pick([layer.id]), showTab("properties")) },
    { label: "Filters", icon: "filter", hint: String((layer.filters ?? []).length || ""), run: () => (pick([layer.id]), showTab("filters")) },
    "-",
    { label: "Rename…", icon: "rename", disabled: ro, run: () => ((ed.renaming = layer.id), showTab("layers")) },
    { label: "Duplicate", icon: "copy", hint: "Ctrl+D", disabled: ro, run: () => (pick([layer.id]), duplicatePicked()) },
    ...(layer.kind === "browser" ? [{ label: "Refresh page", icon: "refresh", run: () => reloadMedia(layer) } as MenuItem] : []),
    ...(layer.kind === "video" || (layer.kind === "image" && mediaStatus(layer).frames > 1) ? [{ label: "Restart", icon: "refresh", run: () => restartMedia(layer) } as MenuItem] : []),
    "-",
    { label: layer.visible ? "Hide" : "Show", icon: layer.visible ? "hidden" : "eye", disabled: ro, run: () => edit(layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`, "", () => (layer.visible = !layer.visible), true) },
    { label: layer.locked ? "Unlock" : "Lock in place", icon: layer.locked ? "unlock" : "lock", disabled: ro, run: () => edit(layer.locked ? `Unlock ${layer.name}` : `Lock ${layer.name}`, "", () => (layer.locked = !layer.locked), true) },
    "-",
    { label: "Bring to front", icon: "up", disabled: ro || at <= 0, run: () => reorder(layer, 0, "Bring to front") },
    { label: "Bring forward", disabled: ro || at <= 0, run: () => reorder(layer, at - 1, "Bring forward") },
    { label: "Send backward", disabled: ro || at >= list.length - 1, run: () => reorder(layer, at + 1, "Send backward") },
    { label: "Send to back", icon: "down", disabled: ro || at >= list.length - 1, run: () => reorder(layer, list.length, "Send to back") },
    "-",
    { label: "Fill the frame", icon: "region", disabled: ro, run: () => edit("Fill the frame", "", () => Object.assign(layer, { x: 0, y: 0, w: 1, h: 1 })) },
    { label: "Centre", disabled: ro, run: () => edit("Centre", "", () => Object.assign(layer, { x: (1 - layer.w) / 2, y: (1 - layer.h) / 2 })) },
    "-",
    { label: "Delete", icon: "trash", hint: "Del", danger: true, disabled: ro, run: () => (pick([layer.id]), removePicked()) },
  ];
}

export function showLayerMenu(layer: Layer, x: number, y: number): void {
  const anchor = ed.anchor!;
  anchor.style.left = `${x}px`;
  anchor.style.top = `${y}px`;
  popMenu(anchor, layerMenu(layer));
}

export function addSource(anchor: HTMLElement): void {
  popMenu(
    anchor,
    addMenu((layer) => {
      pick([layer.id]);
      commit(`Add ${layer.name}`);
      ed.tab = "properties";
      renderPanel();
    }),
  );
}

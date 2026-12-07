// History and selection.

import { profile, save, scene } from "../scene";
import type { Layer } from "../scene";
import { liveHost } from "../live";
import { byId, ed, locked } from "./state";
import { renderPanel } from "./panel";

// ---- History. ----

export const snapshot = () => JSON.stringify({ layers: profile().layers, screen: profile().screen ?? null });

/**
 * Records the scene as a step named `label`. Changes with the same key in a
 * short time share one step, so a slider makes one step, not hundreds.
 */
export function commit(label: string, key = ""): void {
  if (!ed.open) return;
  const json = snapshot();
  const top = ed.steps[ed.cursor];
  if (!top || json === top.json) return;
  const now = performance.now();
  if (key && ed.last.key === key && ed.last.step === ed.cursor && ed.cursor === ed.steps.length - 1 && ed.cursor > 0 && now - ed.last.at < 1200) {
    top.json = json;
    top.label = label;
    ed.last.at = now;
    return;
  }
  ed.steps.length = ed.cursor + 1;
  ed.steps.push({ label, json });
  ed.cursor++;
  while (ed.steps.length > 101) {
    ed.steps.shift();
    ed.cursor--;
  }
  ed.last = { key, at: now, step: ed.cursor };
}

export function restore(json: string): void {
  const saved = JSON.parse(json) as { layers: Layer[]; screen: Layer | null } | Layer[];
  if (Array.isArray(saved)) profile().layers = saved;
  else {
    profile().layers = saved.layers;
    if (saved.screen) profile().screen = saved.screen;
  }
  for (const id of [...ed.picked]) if (!byId(id)) ed.picked.delete(id);
  if (!byId(scene.selected)) scene.selected = [...ed.picked][0] ?? "";
  save();
  liveHost().render();
  renderPanel();
}

export function jump(index: number): void {
  if (locked() || index < 0 || index >= ed.steps.length || index === ed.cursor) return;
  ed.cursor = index;
  ed.last.key = "";
  restore(ed.steps[index]!.json);
}
export const undo = () => jump(ed.cursor - 1);
export const redo = () => jump(ed.cursor + 1);

/** Changes the scene: applies, saves, records the step, and redraws the panel when asked. */
export function edit(label: string, key: string, apply: () => void, rebuild = false): void {
  if (locked()) return;
  apply();
  save();
  commit(label, key);
  if (rebuild) {
    renderPanel();
    liveHost().render();
  }
}

// ---- Selection. ----

export function pick(ids: string[], first?: string): void {
  ed.picked = new Set(ids);
  scene.selected = first ?? ids[ids.length - 1] ?? "";
  ed.renaming = "";
}

/** Keeps the picked set and the primary layer together, as the dock may change them. */
export function syncPicked(): void {
  for (const id of [...ed.picked]) if (!byId(id)) ed.picked.delete(id);
  if (scene.selected && !byId(scene.selected)) scene.selected = "";
  if (scene.selected && !ed.picked.has(scene.selected)) ed.picked = new Set([scene.selected]);
  if (!scene.selected && ed.picked.size) scene.selected = [...ed.picked][0]!;
}

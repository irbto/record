import { applyOp } from "./filters";
import type { IconKey } from "./icons";
import type { BaseOp, Snap } from "./model";
import { E, HISTORY_CAP } from "./state";
import { commitText } from "./tools";
import { changed, resizeWork } from "./view";

// ---------------------------------------------------------------- history

export const dirty = () => E.version !== E.savedVersion;

// A snapshot holds the shapes (small) and the recipe of the bitmap, never a
// copy of the bitmap: crops, turns, and resizes are made again from the
// original picture when a step is shown, with the last few kept at hand.
export function snapshot(): Snap {
  return { shapes: structuredClone(E.shapes), ops: E.ops, adjust: { ...E.adjust }, bgFilters: structuredClone(E.bgFilters), version: E.version };
}

function baseFor(list: BaseOp[]): HTMLCanvasElement {
  if (!list.length) return E.original;
  const key = JSON.stringify(list);
  const hit = E.baseMemo.get(key);
  if (hit) {
    E.baseMemo.delete(key);
    E.baseMemo.set(key, hit);
    return hit;
  }
  let canvas = E.original;
  let start = 0;
  for (let n = list.length - 1; n > 0; n--) {
    const prefix = E.baseMemo.get(JSON.stringify(list.slice(0, n)));
    if (prefix) {
      canvas = prefix;
      start = n;
      break;
    }
  }
  for (let i = start; i < list.length; i++) canvas = applyOp(canvas, list[i]!);
  E.baseMemo.set(key, canvas);
  while (E.baseMemo.size > 3) E.baseMemo.delete(E.baseMemo.keys().next().value!);
  return canvas;
}

export function setBase(list: BaseOp[]): void {
  E.ops = list;
  const next = baseFor(list);
  if (next === E.baseCanvas) return;
  E.baseCanvas = next;
  E.baseId++;
  resizeWork();
}

function restore(snap: Snap): void {
  E.shapes = structuredClone(snap.shapes);
  setBase(snap.ops);
  E.adjust = { ...snap.adjust };
  E.bgFilters = structuredClone(snap.bgFilters);
  E.version = snap.version;
  for (const id of [...E.selected]) if (!E.shapes.some((s) => s.id === id)) E.selected.delete(id);
  changed(true);
}

/**
 * Starts a history step named `label` before a change. Changes with the same
 * key in a short time share one step; a key that starts with "g:" names one
 * gesture and shares its step however long the gesture takes.
 */
export function record(label: string, icon: IconKey, key = ""): void {
  const now = performance.now();
  const same = key && E.lastRecord.key === key && E.lastRecord.step === E.cursor && E.cursor === E.steps.length - 1;
  if (same && (key.startsWith("g:") || now - E.lastRecord.at < 900)) {
    E.lastRecord.at = now;
    E.steps[E.cursor]!.label = label;
    E.version = ++E.versionCounter;
    return;
  }
  pushStep(snapshot(), label, icon);
  E.lastRecord = { key, at: now, step: E.cursor };
}

/** Adds a step whose state before is `pre`. Later steps are dropped. */
export function pushStep(pre: Snap, label: string, icon: IconKey): void {
  E.steps[E.cursor]!.snap = pre;
  E.steps.length = E.cursor + 1;
  E.steps.push({ label, icon, snap: null });
  E.cursor++;
  while (E.steps.length > HISTORY_CAP + 1) {
    E.steps.shift();
    E.cursor--;
    E.droppedSteps++;
  }
  E.version = ++E.versionCounter;
}

/** Shows the state of one step. Later steps stay until a new change drops them. */
export function jumpTo(index: number): void {
  commitText();
  if (E.drag || index < 0 || index >= E.steps.length || index === E.cursor) return;
  E.steps[E.cursor]!.snap = snapshot();
  E.cursor = index;
  restore(E.steps[index]!.snap!);
  E.lastRecord = { key: "", at: 0, step: -1 };
}

export const undo = () => jumpTo(E.cursor - 1);
export const redo = () => jumpTo(E.cursor + 1);

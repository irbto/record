// The History tab of the Pan/Crop editor: every step of the project's history
// that touched this clip, as a compact table of what changed, from what to
// what, and on which keyframe. Editor modes (the tool, Auto key, the view)
// are noted between the steps. A click on a row goes back (or forward) to
// that step.

import type { ClipMask, Ease, Key, KeyedProperty, TimelineClip, VideoProject } from "../types";
import { channelNames } from "../vkeys";
import { ed, jumpHistory } from "../vstate";
import { ce } from "./view";

export interface Change {
  what: string;
  from?: string;
  to?: string;
  where?: string;
}

const PROPS: KeyedProperty[] = ["x", "y", "scale", "rotation", "rotateX", "rotateY", "perspective", "cropLeft", "cropRight", "cropTop", "cropBottom"];
const easeNames: Record<Ease, string> = { linear: "Linear", easeIn: "Ease in", easeOut: "Ease out", easeInOut: "Ease in and out", hold: "Hold" };

function fmt(property: KeyedProperty, value: number): string {
  switch (property) {
    case "x":
    case "y":
    case "scale":
      return `${trim(value * 100, 1)}%`;
    case "rotation":
    case "rotateX":
    case "rotateY":
      return `${trim(value, 1)}°`;
    case "perspective":
      return `${trim(value, 2)}×`;
    default:
      return `${trim(value, 0)} px`;
  }
}
const trim = (value: number, digits: number) => String(Number(value.toFixed(digits)));

export function clock(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s.toFixed(3).padStart(6, "0")}`;
}

function plain(clip: TimelineClip, property: KeyedProperty): number {
  if (property.startsWith("crop")) return (clip as unknown as Record<string, number>)[property] ?? 0;
  const value = (clip.transform as unknown as Record<string, number | undefined>)[property];
  return value ?? (property === "scale" ? 1 : property === "perspective" ? 2 : 0);
}

const keyLabel = (keys: Key[], key: Key) => `Keyframe ${keys.indexOf(key) + 1} at ${clock(key[0])}`;
const sameT = (a: number, b: number) => Math.abs(a - b) < 1e-4;

function diffKeys(property: KeyedProperty, was: Key[], now: Key[], out: Change[]): void {
  const name = channelNames[property];
  // One key that changed only its time: a move.
  if (was.length === now.length) {
    const gone = was.filter((a) => !now.some((b) => sameT(a[0], b[0])));
    const come = now.filter((b) => !was.some((a) => sameT(a[0], b[0])));
    if (gone.length === 1 && come.length === 1 && gone[0]![1] === come[0]![1]) {
      out.push({ what: `${name} keyframe moved`, from: clock(gone[0]![0]), to: clock(come[0]![0]), where: `Keyframe ${now.indexOf(come[0]!) + 1}` });
      return;
    }
  }
  for (const a of was) {
    if (!now.some((b) => sameT(a[0], b[0]))) out.push({ what: `${name} keyframe removed`, from: fmt(property, a[1]), where: keyLabel(was, a) });
  }
  for (const b of now) {
    const a = was.find((one) => sameT(one[0], b[0]));
    if (!a) {
      out.push({ what: `${name} keyframe added`, to: fmt(property, b[1]), where: keyLabel(now, b) });
      continue;
    }
    if (a[1] !== b[1]) out.push({ what: name, from: fmt(property, a[1]), to: fmt(property, b[1]), where: keyLabel(now, b) });
    const ea = a[2] ?? "linear";
    const eb = b[2] ?? "linear";
    if (ea !== eb) out.push({ what: `${name} ease`, from: easeNames[ea], to: easeNames[eb], where: keyLabel(now, b) });
  }
}

function diffMasks(was: ClipMask[], now: ClipMask[], out: Change[]): void {
  for (const a of was) if (!now.some((b) => b.id === a.id)) out.push({ what: "Mask removed", from: a.name });
  for (const b of now) {
    const a = was.find((one) => one.id === b.id);
    if (!a) {
      out.push({ what: "Mask added", to: `${b.name} (${b.shape})` });
      continue;
    }
    const tag = { where: b.name };
    if (a.name !== b.name) out.push({ what: "Mask renamed", from: a.name, to: b.name });
    if (a.enabled !== b.enabled) out.push({ what: b.enabled ? "Mask turned on" : "Mask turned off", ...tag });
    if (a.invert !== b.invert) out.push({ what: b.invert ? "Invert turned on" : "Invert turned off", ...tag });
    if (a.mode !== b.mode) out.push({ what: "Mask mode", from: a.mode, to: b.mode, ...tag });
    if (a.feather !== b.feather) out.push({ what: "Feather", from: `${a.feather} px`, to: `${b.feather} px`, ...tag });
    if (a.opacity !== b.opacity) out.push({ what: "Mask opacity", from: `${Math.round(a.opacity * 100)}%`, to: `${Math.round(b.opacity * 100)}%`, ...tag });
    const ka = a.keys ?? [];
    const kb = b.keys ?? [];
    if (JSON.stringify(a.points) !== JSON.stringify(b.points) && !kb.length) out.push({ what: "Mask shape edited", ...tag });
    for (const key of kb) {
      const old = ka.find((one) => sameT(one.t, key.t));
      const label = `${b.name} · Keyframe ${kb.indexOf(key) + 1} at ${clock(key.t)}`;
      if (!old) out.push({ what: "Mask keyframe added", where: label });
      else if (JSON.stringify(old.points) !== JSON.stringify(key.points)) out.push({ what: "Mask shape edited", where: label });
    }
    for (const key of ka) if (!kb.some((one) => sameT(one.t, key.t))) out.push({ what: "Mask keyframe removed", where: `${b.name} at ${clock(key.t)}` });
  }
}

export function diffClip(was: TimelineClip, now: TimelineClip): Change[] {
  const out: Change[] = [];
  for (const property of PROPS) {
    const ka = was.keys?.[property] ?? [];
    const kb = now.keys?.[property] ?? [];
    if (ka.length || kb.length) diffKeys(property, ka, kb, out);
    const pa = plain(was, property);
    const pb = plain(now, property);
    if (Math.abs(pa - pb) > 1e-9) out.push({ what: channelNames[property], from: fmt(property, pa), to: fmt(property, pb), where: kb.length ? "Base value" : undefined });
  }
  diffMasks(was.masks ?? [], now.masks ?? [], out);
  return out;
}

// ---- Steps, cached by their JSON. ----

const clipCache = new Map<string, TimelineClip | null>();
function clipIn(json: string, id: string): TimelineClip | null {
  const key = `${id}|${json.length}|${json.slice(-64)}|${json.slice(0, 32)}`;
  let found = clipCache.get(key);
  if (found === undefined) {
    const project = JSON.parse(json) as VideoProject;
    found = project.tracks.flatMap((track) => track.clips).find((clip) => clip.id === id) ?? null;
    if (clipCache.size > 600) clipCache.clear();
    clipCache.set(key, found);
  }
  return found;
}

const diffCache = new Map<string, Change[]>();
function stepChanges(index: number): Change[] {
  const steps = ed.history.steps;
  const a = steps[index - 1];
  const b = steps[index];
  if (!a || !b) return [];
  const key = `${ce.id}|${index}|${a.json.length}|${b.json.length}|${b.name}`;
  let changes = diffCache.get(key);
  if (!changes) {
    const was = clipIn(a.json, ce.id);
    const now = clipIn(b.json, ce.id);
    changes = was && now ? diffClip(was, now) : [];
    if (diffCache.size > 600) diffCache.clear();
    diffCache.set(key, changes);
  }
  return changes;
}

// ---- Mode notes: editor changes that are not steps of the project. ----

const notes: { after: number; at: number; what: string; to?: string }[] = [];
export function noteMode(what: string, to?: string): void {
  notes.push({ after: ed.history.at, at: Date.now(), what, to });
  if (notes.length > 100) notes.shift();
  lastKey = "";
}

// ---- The table. ----

let lastKey = "";
export function paintHistory(host: HTMLElement): void {
  const key = `${ce.id}|${ed.history.steps.length}|${ed.history.at}|${ed.history.steps[ed.history.at]?.json.length}|${notes.length}`;
  if (key === lastKey && host.childElementCount) return;
  lastKey = key;
  const { h } = ed.host;
  const rows: HTMLElement[] = [];
  const steps = ed.history.steps;
  const noteRows = (index: number) => {
    for (const note of notes.filter((one) => one.after === index)) {
      rows.push(h("div", { className: "vch-row note" }, h("span", { className: "vch-ic", textContent: "•" }), h("span", { className: "vch-what", textContent: note.what }), h("span", { className: "vch-val", textContent: note.to ?? "" }), h("span", { className: "vch-where" })));
    }
  };
  noteRows(0);
  for (let index = 1; index < steps.length; index++) {
    const changes = stepChanges(index);
    if (changes.length) {
      const state = index === ed.history.at ? "now" : index > ed.history.at ? "undone" : "";
      const group = h("div", { className: `vch-step ${state}`, role: "button", tabIndex: 0, title: index === ed.history.at ? "The current state" : `Go to the state after “${steps[index]!.name}”` });
      group.append(h("div", { className: "vch-name" }, h("span", { className: "vch-ic", textContent: state === "now" ? "✓" : String(index) }), h("span", { textContent: steps[index]!.name })));
      for (const change of changes.slice(0, 12)) {
        const val = change.from !== undefined && change.to !== undefined ? `${change.from} → ${change.to}` : (change.to ?? change.from ?? "");
        group.append(h("div", { className: "vch-row" }, h("span"), h("span", { className: "vch-what", textContent: change.what }), h("span", { className: "vch-val", textContent: val }), h("span", { className: "vch-where", textContent: change.where ?? "" })));
      }
      if (changes.length > 12) group.append(h("div", { className: "vch-row" }, h("span"), h("span", { className: "vch-what", textContent: `and ${changes.length - 12} more` })));
      const go = () => jumpHistory(index);
      group.addEventListener("click", go);
      group.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          go();
        }
      });
      rows.push(group);
    }
    noteRows(index);
  }
  if (!rows.length) rows.push(h("p", { className: "vce-note", textContent: "Nothing changed on this clip yet. Every edit, keyframe and mode switch shows here." }));
  rows.reverse();
  const base = h("div", { className: "vch-step base", role: "button", tabIndex: 0, title: "Go back to before the first step" }, h("div", { className: "vch-name" }, h("span", { className: "vch-ic", textContent: "0" }), h("span", { textContent: "Start" })));
  base.addEventListener("click", () => jumpHistory(0));
  host.replaceChildren(...rows, base);
}

// The live effect chain of each track, and its automation lanes.
//
// A track has a chain of live effects (types.ts `TrackEffect`): each runs as
// the track plays, can be bypassed, has a dry/wet mix, and any number
// parameter (and the mix) can follow keyframes over the timeline. The chain
// panel sits in the bottom panel of the audio screen ("Effects"); the lanes
// sit under their track in the track area, on the same time scale as the
// waveform.
//
// While a control or a keyframe moves, the chain goes to the engine with
// `audioDocLiveEffects` (no undo step), so the sound follows at once. When
// it is let go, one `setEffects` edit commits it as one undo step, named
// after what changed ("Reverb: Room size").

import { cloneChain, demoLiveEffects, keyValue } from "./audio-editor";
import { paramControl, popMenu, type Control } from "./audio-dialogs";
import { defaults, effects as catalogue, groupsOf, type EffectInfo, type Param, type ParamValues } from "./audio-effects";
import type { MenuEntry } from "./menu";
import type { AudioTrackInfo, Bridge, Ease, Key, TrackEffect } from "./types";

/** What the chain needs from the workspace. */
export interface ChainHost {
  bridge: Bridge;
  toast(text: string, tone?: "" | "good" | "bad"): void;
  rate(): number;
  /** The audio tracks, in order. */
  tracks(): AudioTrackInfo[];
  focusTrack(): number | null;
  setFocus(track: number): void;
  playing(): boolean;
  /** The playhead in seconds: the engine's position when it reports one, else the clock of the page. */
  playSeconds(): number;
  /** One undo step. True when it worked. */
  commit(track: number, effects: TrackEffect[], name: string): Promise<boolean>;
  /** The processed waveform of a track is out of date. */
  invalidate(track: number): void;
  /** Lanes were opened, closed or folded: the rows change. */
  layout(): void;
  draw(): void;
  frameToX(frame: number): number;
  clientToFrame(clientX: number): number;
  snapFrame(frame: number): number;
  /** Opens the Effects page of the bottom panel. */
  openPanel(): void;
}

/** One open automation lane under a track. */
interface Lane {
  fx: string;
  param: string;
  collapsed: boolean;
}

/** The range and the look of one automatable value. */
interface Spec {
  key: string;
  label: string;
  min: number;
  max: number;
  log: boolean;
  unit: string;
  /** Shown value = stored value × scale (the mix is stored 0..1, shown in %). */
  scale: number;
  step: number;
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function btn(className: string, html: string, title: string, run: (event: MouseEvent) => void): HTMLButtonElement {
  const node = el("button", className);
  node.type = "button";
  node.innerHTML = html;
  if (title) {
    node.title = title;
    if (!node.textContent?.trim()) node.setAttribute("aria-label", title.split(" · ")[0]!);
  }
  node.addEventListener("click", run);
  return node;
}

function store<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw === null ? fallback : (JSON.parse(raw) as T);
  } catch {
    return fallback;
  }
}
function keep(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Lasts for this run only.
  }
}

const ICON = {
  grip: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4h.01M10 4h.01M6 8h.01M10 8h.01M6 12h.01M10 12h.01"/></svg>',
  caret: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>',
  close: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/></svg>',
  plus: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3v10M3 8h10"/></svg>',
  key: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3l5 5-5 5-5-5z"/></svg>',
  // Processed: the waveform after the chain (a shaped wave), or the raw one (a flat wave).
  wave: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8h1.5l1.5-4 2 8 2-6 1.5 4 1.5-2h3"/></svg>',
  waveRaw: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8h2l1-2 1 4 1-3 1 2 1-1h6"/></svg>',
  // Write: a filled record dot while it writes, a ring while it does not.
  recOn: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="4.5" fill="currentColor" stroke="none"/></svg>',
  recOff: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="4"/></svg>',
};

const MIX: Param = { key: "mix", label: "Mix", kind: "number", min: 0, max: 100, step: 1, unit: "%", default: 100, hint: "Dry and wet: 0 % is the track as it is, 100 % is all effect" };

// ---------------------------------------------------------------- state

let host: ChainHost;
let panel: HTMLElement | null = null;
let countNode: HTMLElement | null = null;
/** The chain being dragged, before its commit; else the chain of the document. */
const drafts = new Map<number, TrackEffect[]>();
const expanded = new Set<string>(store<string[]>("record.aw.fxOpen", []));
const lanes = new Map<number, Lane[]>();
/** Where each track's processed sound waits for the engine: from this second on. */
const pending = new Map<number, number>();
let showProcessed = store("record.aw.processed", true);
let writeMode = false;
let shownTrack: number | null = null;
let held = false;
let commitTimer = 0;
let commitName = "";
let liveTimer = 0;
let invalidateTimer = 0;
let nextFx = 1;
/** The controls of the panel by "fx:param", to animate them with the playhead. */
const controls = new Map<string, { control: Control; spec: Spec }>();
/** The lane canvases by "track:fx:param". */
const laneViews = new Map<string, { canvas: HTMLCanvasElement; value: HTMLElement; track: number; lane: Lane }>();

/** Effects that run live in a chain: the catalogue's live ones that can run here. */
export function liveCatalogue(): EffectInfo[] {
  return catalogue.filter((info) => info.mode !== "render" && !info.unavailable);
}

const infoOf = (id: string) => catalogue.find((one) => one.id === id);

function trackOf(id: number | null): AudioTrackInfo | undefined {
  return id === null ? undefined : host.tracks().find((t) => t.id === id);
}

/** The chain of a track as it is now: the draft of a drag, or the document's. */
export function chainOf(track: number): TrackEffect[] {
  return drafts.get(track) ?? trackOf(track)?.effects ?? [];
}

function specOf(fx: TrackEffect, key: string): Spec | null {
  if (key === "mix") return { key, label: "Mix", min: 0, max: 1, log: false, unit: "%", scale: 100, step: 0.01 };
  const param = infoOf(fx.effect)?.params.find((p) => p.key === key);
  if (!param || param.kind !== "number") return null;
  const min = param.min ?? 0;
  const max = param.max ?? 1;
  return { key, label: param.label, min, max, log: Boolean(param.log) && max > 0, unit: param.unit ?? "", scale: 1, step: param.step ?? 0.01 };
}

const staticValue = (fx: TrackEffect, key: string, spec: Spec) => (key === "mix" ? fx.mix : Number(fx.params[key] ?? infoOf(fx.effect)?.params.find((p) => p.key === key)?.default ?? spec.min));

/** The value of a parameter at a time: its keyframes, or its plain value. */
export function valueAt(fx: TrackEffect, key: string, seconds: number): number {
  const spec = specOf(fx, key);
  if (!spec) return 0;
  return keyValue(fx.automation?.[key], seconds, staticValue(fx, key, spec));
}

function format(spec: Spec, value: number): string {
  const shown = value * spec.scale;
  if (spec.unit === "Hz") return shown >= 1000 ? `${Number((shown / 1000).toFixed(shown >= 10000 ? 1 : 2))} kHz` : `${Math.round(shown)} Hz`;
  const digits = spec.step >= 1 || spec.scale !== 1 ? 0 : spec.step >= 0.1 ? 1 : 2;
  return `${shown.toFixed(digits)}${spec.unit ? ` ${spec.unit}` : ""}`;
}

// ---------------------------------------------------------------- live and commit

/** Sends a chain to the engine while it changes, at most every 60 ms. */
function sendLive(track: number, fromSeconds: number): void {
  markPending(track, fromSeconds);
  if (liveTimer) return;
  liveTimer = window.setTimeout(() => {
    liveTimer = 0;
    const chain = drafts.get(track);
    if (chain) void host.bridge.audioDocLiveEffects(track, cloneChain(chain)).catch((error) => host.toast(String(error), "bad"));
    // The processed waveform follows, a little less often.
    window.clearTimeout(invalidateTimer);
    invalidateTimer = window.setTimeout(() => host.invalidate(track), 220);
  }, 60);
}

function markPending(track: number, fromSeconds: number): void {
  const now = pending.get(track);
  pending.set(track, now === undefined ? Math.max(0, fromSeconds) : Math.min(now, Math.max(0, fromSeconds)));
  host.draw();
}

/** Where the processed sound of a track still renders, in seconds, or null. */
export function pendingFrom(track: number): number | null {
  return pending.get(track) ?? null;
}

/** The engine rendered a part of a track: the shimmer moves on, or goes. */
export function rendered(track: number, toSeconds = Infinity): void {
  if (!pending.has(track)) return;
  const frames = trackOf(track)?.frames ?? 0;
  if (toSeconds >= frames / host.rate() - 0.01) pending.delete(track);
  else pending.set(track, toSeconds);
  host.draw();
}

/** Starts editing a track's chain: a draft that the engine hears at once. */
function draft(track: number): TrackEffect[] {
  let chain = drafts.get(track);
  if (!chain) {
    chain = cloneChain(trackOf(track)?.effects);
    drafts.set(track, chain);
  }
  return chain;
}

/** Commits the draft as one undo step, after the pointer lets go. */
function scheduleCommit(track: number, name: string): void {
  commitName = name;
  window.clearTimeout(commitTimer);
  const run = () => {
    if (held) {
      commitTimer = window.setTimeout(run, 120);
      return;
    }
    void commitNow(track);
  };
  commitTimer = window.setTimeout(run, 280);
}

async function commitNow(track: number, name = commitName): Promise<void> {
  window.clearTimeout(commitTimer);
  const chain = drafts.get(track);
  if (!chain) return;
  const ok = await host.commit(track, cloneChain(chain), name || "Effects");
  drafts.delete(track);
  if (!ok) host.toast("The effect change did not apply", "bad");
  host.invalidate(track);
  renderPanel();
}

/** Changes a chain at once and commits it: add, remove, reorder, bypass. */
async function change(track: number, name: string, edit: (chain: TrackEffect[]) => void, fromSeconds = 0): Promise<void> {
  const chain = draft(track);
  edit(chain);
  markPending(track, fromSeconds);
  void host.bridge.audioDocLiveEffects(track, cloneChain(chain)).catch(() => {});
  await commitNow(track, name);
}

// ---------------------------------------------------------------- adding

/** Adds a live effect to the end of a track's chain. */
export function addEffect(track: number, effect: string, params?: ParamValues): void {
  const info = infoOf(effect);
  if (!info) return;
  if (info.mode === "render") return host.toast(`${info.name} only applies once, from the Effect menu`, "bad");
  const fx: TrackEffect = { id: `fx${Date.now().toString(36)}${nextFx++}`, effect, enabled: true, params: { ...defaults(info), ...(params ?? {}) }, mix: 1 };
  expanded.add(fx.id);
  keep("record.aw.fxOpen", [...expanded]);
  shownTrack = track;
  host.setFocus(track);
  void change(track, `Add ${info.name}`, (chain) => chain.push(fx));
  if (host.bridge.demo && !demoLiveEffects.has(effect)) host.toast(`${info.name} runs in the desktop app; in the preview it passes the sound through`);
  host.openPanel();
}

function addMenu(track: number): MenuEntry[] {
  // One list: each group under its heading. In the preview, the effects that only run in the desktop app say so.
  return groupsOf(liveCatalogue()).flatMap(({ group, items }, index) => [
    ...(index ? (["separator"] as MenuEntry[]) : []),
    { label: group, enabled: false } as MenuEntry,
    ...items.map((info): MenuEntry => ({ label: info.name, key: host.bridge.demo && !demoLiveEffects.has(info.id) ? "desktop" : "", title: info.about, run: () => addEffect(track, info.id) })),
  ]);
}

// ---------------------------------------------------------------- lanes

export function lanesOf(track: number): Lane[] {
  const chain = chainOf(track);
  // A lane of an effect that left the chain goes too.
  const list = (lanes.get(track) ?? []).filter((lane) => chain.some((fx) => fx.id === lane.fx));
  lanes.set(track, list);
  return list;
}

/** Opens or closes the lane of one parameter. */
function toggleLane(track: number, fx: string, param: string): void {
  const list = lanes.get(track) ?? [];
  const at = list.findIndex((lane) => lane.fx === fx && lane.param === param);
  if (at >= 0) list.splice(at, 1);
  else list.push({ fx, param, collapsed: false });
  lanes.set(track, list);
  host.layout();
  renderPanel();
}

export const LANE_H = 58;
export const LANE_FOLDED_H = 24;

/** The row of one lane: a header in the column of the track headers, and a canvas over the lanes. */
export function makeLaneRow(track: number, lane: Lane): HTMLElement {
  const row = el("div", `aw-row aw-auto${lane.collapsed ? " folded" : ""}`);
  row.style.height = `${lane.collapsed ? LANE_FOLDED_H : LANE_H}px`;
  const head = el("div", "aw-auto-head");
  const fx = chainOf(track).find((one) => one.id === lane.fx);
  const spec = fx ? specOf(fx, lane.param) : null;
  const fold = btn("aw-auto-fold", ICON.caret, lane.collapsed ? "Open the lane" : "Fold the lane", () => {
    lane.collapsed = !lane.collapsed;
    host.layout();
  });
  const name = el("span", "aw-auto-name");
  name.append(el("b", "", infoOf(fx?.effect ?? "")?.name ?? "Effect"), ` · ${spec?.label ?? lane.param}`);
  const value = el("span", "aw-auto-value");
  const close = btn("aw-auto-close", ICON.close, "Close the lane · the keyframes stay", () => toggleLane(track, lane.fx, lane.param));
  head.append(fold, name, value, close);
  const body = el("div", "aw-lane aw-auto-lane");
  const canvas = el("canvas");
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", `Automation of ${spec?.label ?? lane.param}`);
  body.append(canvas);
  row.append(head, body);
  laneViews.set(`${track}:${lane.fx}:${lane.param}`, { canvas, value, track, lane });
  if (fx && spec) attachLane(canvas, track, lane, spec);
  return row;
}

/** Where a value sits in a lane, from 0 (bottom) to 1 (top). */
const norm = (spec: Spec, value: number) => {
  if (spec.log) {
    const lo = Math.max(spec.min, spec.step >= 1 ? 1 : 0.01);
    return clamp(Math.log(Math.max(lo, value) / lo) / Math.log(spec.max / lo), 0, 1);
  }
  return clamp((value - spec.min) / (spec.max - spec.min || 1), 0, 1);
};
const denorm = (spec: Spec, n: number) => {
  n = clamp(n, 0, 1);
  if (spec.log) {
    const lo = Math.max(spec.min, spec.step >= 1 ? 1 : 0.01);
    return lo * Math.pow(spec.max / lo, n);
  }
  return spec.min + n * (spec.max - spec.min);
};
const PAD = 6;

function laneY(spec: Spec, value: number, h: number): number {
  return PAD + (1 - norm(spec, value)) * (h - 2 * PAD);
}

function attachLane(canvas: HTMLCanvasElement, track: number, lane: Lane, spec: Spec): void {
  let drag: { index: number; pointer: number } | null = null;
  const fxNow = () => chainOf(track).find((one) => one.id === lane.fx);
  const keysOf = (fx: TrackEffect) => {
    fx.automation ??= {};
    return (fx.automation[lane.param] ??= []);
  };
  const toPoint = (event: PointerEvent | MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    let frame = host.snapFrame(host.clientToFrame(event.clientX));
    // The playhead pulls too, within a few pixels.
    const head = Math.round(host.playSeconds() * host.rate());
    if (Math.abs(host.frameToX(head) - host.frameToX(frame)) < 6) frame = head;
    const value = denorm(spec, 1 - (event.clientY - rect.top - PAD) / (rect.height - 2 * PAD));
    return { seconds: Math.max(0, frame / host.rate()), value: Math.round(value / spec.step) * spec.step };
  };
  const hit = (event: PointerEvent | MouseEvent, fx: TrackEffect) => {
    const rect = canvas.getBoundingClientRect();
    const keys = fx.automation?.[lane.param] ?? [];
    for (let i = 0; i < keys.length; i++) {
      const [t, v] = keys[i]!;
      const x = host.frameToX(t * host.rate());
      const y = laneY(spec, v, rect.height);
      if (Math.abs(x - (event.clientX - rect.left)) < 7 && Math.abs(y - (event.clientY - rect.top)) < 7) return i;
    }
    return -1;
  };
  const name = () => `${infoOf(fxNow()?.effect ?? "")?.name ?? "Effect"}: ${spec.label} automation`;
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0 || lane.collapsed) return;
    event.preventDefault();
    event.stopPropagation();
    canvas.focus({ preventScroll: true });
    if (!fxNow()) return;
    const known = fxNow()!;
    const touched = hit(event, known);
    // Shift or Ctrl on a point adds it to the selection, or takes it out.
    if (touched >= 0 && (event.shiftKey || event.ctrlKey || event.metaKey)) {
      const t = known.automation![lane.param]![touched]![0];
      const list = selection(lane);
      if (list.has(t)) list.delete(t);
      else list.add(t);
      drawLanes();
      return;
    }
    const fx = draft(track).find((one) => one.id === lane.fx)!;
    const keys = keysOf(fx);
    let index = hit(event, fx);
    const point = toPoint(event);
    if (index < 0) {
      // A click on the line adds a keyframe there.
      keys.push([point.seconds, point.value]);
      keys.sort((a, b) => a[0] - b[0]);
      index = keys.findIndex((k) => k[0] === point.seconds);
    }
    if (!selection(lane).has(keys[index]![0])) selection(lane).clear();
    selection(lane).add(keys[index]![0]);
    drag = { index, pointer: event.pointerId };
    held = true;
    canvas.setPointerCapture(event.pointerId);
    sendLive(track, point.seconds);
    drawLanes();
  });
  canvas.addEventListener("pointermove", (event) => {
    if (!drag) {
      // The point under the pointer lights, and the cursor says what a press does.
      const fx = fxNow();
      const index = fx ? hit(event, fx) : -1;
      canvas.style.cursor = index >= 0 ? "grab" : "copy";
      if (hover?.canvas !== canvas || hover.index !== index) {
        hover = index >= 0 ? { canvas, index } : hover?.canvas === canvas ? null : hover;
        drawLanes();
      }
      return;
    }
    if (event.pointerId !== drag.pointer) return;
    canvas.style.cursor = "grabbing";
    const fx = drafts.get(track)?.find((one) => one.id === lane.fx);
    const keys = fx?.automation?.[lane.param];
    const key = keys?.[drag.index];
    if (!keys || !key) return;
    const point = toPoint(event);
    const before = keys[drag.index - 1]?.[0] ?? 0;
    const after = keys[drag.index + 1]?.[0] ?? Infinity;
    const from = Math.min(key[0], point.seconds);
    const list = selection(lane);
    list.delete(key[0]);
    key[0] = clamp(point.seconds, before, after);
    key[1] = clamp(point.value, spec.min, spec.max);
    list.add(key[0]);
    sendLive(track, Math.max(0, Math.min(from, before)));
    drawLanes();
    syncControls();
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    held = false;
    scheduleCommit(track, name());
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => {
    if (hover?.canvas !== canvas) return;
    hover = null;
    drawLanes();
  });
  /** Changes the selected keys at once, live, then as one undo step. */
  const editSelected = (label: string, edit: (keys: Key[], picked: number[]) => void) => {
    const fx = draft(track).find((one) => one.id === lane.fx);
    const keys = fx?.automation?.[lane.param];
    if (!fx || !keys) return;
    const picked = keys.map((k, i) => (selection(lane).has(k[0]) ? i : -1)).filter((i) => i >= 0);
    if (!picked.length) return;
    const from = keys[picked[0]!]![0];
    edit(keys, picked);
    keys.sort((a, b) => a[0] - b[0]);
    if (!keys.length && fx.automation) delete fx.automation[lane.param];
    markPending(track, from);
    void host.bridge.audioDocLiveEffects(track, cloneChain(drafts.get(track)!)).catch(() => {});
    drawLanes();
    void commitNow(track, label);
  };
  const removeSelected = () =>
    editSelected(`${name()}: delete`, (keys, picked) => {
      for (const i of [...picked].reverse()) keys.splice(i, 1);
      selection(lane).clear();
    });
  canvas.addEventListener("dblclick", (event) => {
    const fx = fxNow();
    if (!fx) return;
    const index = hit(event, fx);
    if (index < 0) return;
    selection(lane).clear();
    selection(lane).add(fx.automation![lane.param]![index]![0]);
    removeSelected();
  });
  canvas.addEventListener("keydown", (event) => {
    if ((event.key === "Delete" || event.key === "Backspace") && selection(lane).size) {
      event.preventDefault();
      event.stopPropagation();
      removeSelected();
    }
  });
  canvas.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    event.stopPropagation();
    const fx = fxNow();
    const index = fx ? hit(event, fx) : -1;
    const lanePart: MenuEntry[] = [
      {
        label: "Clear automation",
        enabled: Boolean(fx?.automation?.[lane.param]?.length),
        run: () =>
          void change(track, `${name()}: clear`, (chain) => {
            const one = chain.find((f) => f.id === lane.fx);
            if (one?.automation) delete one.automation[lane.param];
          }),
      },
      { label: lane.collapsed ? "Open the lane" : "Fold the lane", run: () => ((lane.collapsed = !lane.collapsed), host.layout()) },
      { label: "Close the lane", run: () => toggleLane(track, lane.fx, lane.param) },
    ];
    if (index < 0 || !fx) return popMenu({ x: event.clientX, y: event.clientY }, lanePart);
    // A right-click on a point acts on the selection, or on that point alone.
    const t = fx.automation![lane.param]![index]![0];
    if (!selection(lane).has(t)) {
      selection(lane).clear();
      selection(lane).add(t);
    }
    drawLanes();
    const current = fx.automation![lane.param]![index]![2] ?? "linear";
    popMenu({ x: event.clientX, y: event.clientY }, [
      ...easeEntries(current, (ease, label) =>
        editSelected(`Ease: ${label}`, (keys, picked) => {
          for (const i of picked) {
            const [kt, kv] = keys[i]!;
            keys[i] = ease === "linear" ? [kt, kv] : [kt, kv, ease];
          }
        }),
      ),
      {
        label: "Hold until next point",
        title: "Adds a point at the playhead with this point's value: the value holds until there",
        run: () => {
          const at = host.playSeconds();
          editSelected(`${name()}: hold until next point`, (keys, picked) => {
            const [kt, kv] = keys[picked[picked.length - 1]!]!;
            if (at > kt + 0.001) keys.push([at, kv]);
            else host.toast("Put the playhead after the point first", "bad");
          });
        },
      },
      "separator",
      { label: "Delete", key: "Delete", run: removeSelected },
      "separator",
      ...lanePart,
    ]);
  });
}

/** The keyframe under the pointer, lit. */
let hover: { canvas: HTMLCanvasElement; index: number } | null = null;

/** The selected keyframes of a lane, by their time. */
const selections = new WeakMap<Lane, Set<number>>();
function selection(lane: Lane): Set<number> {
  let list = selections.get(lane);
  if (!list) selections.set(lane, (list = new Set()));
  return list;
}

const EASES: [Ease, string][] = [
  ["linear", "Linear"],
  ["easeIn", "Ease in"],
  ["easeOut", "Ease out"],
  ["easeInOut", "Ease in-out"],
  ["hold", "Hold"],
];

/** The ease choices of a point menu, with the current one ticked. */
export function easeEntries(current: Ease, apply: (ease: Ease, label: string) => void): MenuEntry[] {
  return EASES.map(([ease, label]): MenuEntry => ({ label, checked: ease === current, run: () => apply(ease, label) }));
}

/** Draws one point by the shape of its ease: a diamond for linear, a square for hold, a dot or half dot for the eases. */
export function drawKeyShape(c: CanvasRenderingContext2D, x: number, y: number, ease: Ease | undefined, size = 5): void {
  c.beginPath();
  switch (ease) {
    case "hold":
      c.rect(x - size + 1, y - size + 1, 2 * size - 2, 2 * size - 2);
      break;
    case "easeIn":
      c.arc(x, y, size, Math.PI / 2, (Math.PI * 3) / 2);
      c.lineTo(x + size, y);
      break;
    case "easeOut":
      c.arc(x, y, size, -Math.PI / 2, Math.PI / 2);
      c.lineTo(x - size, y);
      break;
    case "easeInOut":
      c.arc(x, y, size, 0, Math.PI * 2);
      break;
    default:
      c.moveTo(x, y - size);
      c.lineTo(x + size, y);
      c.lineTo(x, y + size);
      c.lineTo(x - size, y);
  }
  c.closePath();
  c.fill();
}

/** Draws every open lane: the curve, its keyframes, the plain value when there are none, and the playhead value. */
export function drawLanes(): void {
  const seconds = host.playSeconds();
  for (const [, view] of laneViews) {
    if (!view.canvas.isConnected) continue;
    const fx = chainOf(view.track).find((one) => one.id === view.lane.fx);
    const spec = fx ? specOf(fx, view.lane.param) : null;
    if (!fx || !spec) continue;
    const value = valueAt(fx, view.lane.param, seconds);
    const text = format(spec, value);
    if (view.value.textContent !== text) view.value.textContent = text;
    if (view.lane.collapsed) continue;
    const rect = view.canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * ratio));
    const h = Math.max(1, Math.round(rect.height * ratio));
    if (view.canvas.width !== w || view.canvas.height !== h) {
      view.canvas.width = w;
      view.canvas.height = h;
    }
    const c = view.canvas.getContext("2d")!;
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    const W = rect.width;
    const H = rect.height;
    c.fillStyle = "#0d1016";
    c.fillRect(0, 0, W, H);
    // Faint lines at the quarters of the range.
    c.fillStyle = "rgb(55 65 82 / 0.35)";
    for (const q of [0.25, 0.5, 0.75]) c.fillRect(0, Math.round(PAD + q * (H - 2 * PAD)) + 0.5, W, 1);
    const keys = fx.automation?.[view.lane.param] ?? [];
    const rate = host.rate();
    const tone = fx.enabled ? "#f4b749" : "#7e8b9e";
    // The value curve over the view, with the area under it.
    c.beginPath();
    for (let x = 0; x <= W; x += 2) {
      const t = (host.clientToFrame(view.canvas.getBoundingClientRect().left + x) || 0) / rate;
      const y = laneY(spec, keyValue(keys, t, staticValue(fx, view.lane.param, spec)), H);
      if (x === 0) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.strokeStyle = tone;
    c.lineWidth = 1.6;
    if (!keys.length) c.setLineDash([5, 4]);
    c.stroke();
    c.setLineDash([]);
    c.lineTo(W, H);
    c.lineTo(0, H);
    c.closePath();
    c.fillStyle = keys.length ? "rgb(244 183 73 / 0.10)" : "rgb(244 183 73 / 0.04)";
    c.fill();
    // The keyframes, each by the shape of its ease; selected ones ringed, the hovered one larger.
    const picked = selection(view.lane);
    for (const [index, [t, v, ease]] of keys.entries()) {
      const x = host.frameToX(t * rate);
      if (x < -6 || x > W + 6) continue;
      const y = laneY(spec, v, H);
      const lit = hover?.canvas === view.canvas && hover.index === index;
      if (picked.has(t)) {
        c.fillStyle = "rgb(226 232 240 / 0.25)";
        c.beginPath();
        c.arc(x, y, 8, 0, Math.PI * 2);
        c.fill();
      }
      c.fillStyle = lit ? "#ffd27d" : picked.has(t) ? "#ffe2a8" : tone;
      drawKeyShape(c, x, y, ease, lit ? 6 : 5);
    }
    // The range at the left edge.
    c.font = "10px monospace";
    c.fillStyle = "rgb(126 139 158 / 0.8)";
    c.textBaseline = "top";
    c.fillText(format(spec, spec.max), 4, 2);
    c.textBaseline = "bottom";
    c.fillText(format(spec, spec.min), 4, H - 1);
  }
}

// ---------------------------------------------------------------- the panel

/** The controls follow the automation while the playhead moves. */
export function syncControls(): void {
  const seconds = host.playSeconds();
  const chain = chainOf(shownTrack ?? -1);
  for (const [key, { control, spec }] of controls) {
    const [fxId, param] = key.split(":") as [string, string];
    const fx = chain.find((one) => one.id === fxId);
    if (!fx?.automation?.[param]?.length) continue;
    if (control.root.contains(document.activeElement) && held) continue;
    control.set(valueAt(fx, param, seconds) * spec.scale);
  }
}

/** Every frame of playback: lanes and controls follow the playhead. */
export function tick(): void {
  drawLanes();
  syncControls();
}

function chainCount(track: AudioTrackInfo): number {
  return (track.effects ?? []).length;
}

/** Builds the panel for the focused audio track. Not while a control is held. */
export function renderPanel(): void {
  if (!panel || held) return;
  const tracks = host.tracks();
  const focus = trackOf(host.focusTrack());
  if (shownTrack === null || !tracks.some((t) => t.id === shownTrack) || (focus && focus.id !== shownTrack)) shownTrack = focus?.id ?? tracks[0]?.id ?? null;
  const track = trackOf(shownTrack);
  if (countNode) countNode.textContent = track && chainCount(track) ? String(chainCount(track)) : "";
  controls.clear();
  panel.replaceChildren();

  const head = el("div", "aw-chain-head");
  const pick = el("select", "aw-select");
  pick.setAttribute("aria-label", "Track");
  for (const t of tracks) {
    const option = el("option", "", `${t.name}${chainCount(t) ? ` · ${chainCount(t)} fx` : ""}`);
    option.value = String(t.id);
    pick.append(option);
  }
  if (track) pick.value = String(track.id);
  pick.disabled = !tracks.length;
  pick.addEventListener("change", () => {
    shownTrack = Number(pick.value);
    host.setFocus(shownTrack);
    renderPanel();
  });
  const add = btn("aw-chain-add", `${ICON.plus}<span>Add effect</span>`, "Add a live effect to this track's chain", (event) => {
    if (!track) return host.toast("Record, import or generate a track first", "bad");
    popMenu(event.currentTarget as HTMLElement, addMenu(track.id));
  });
  add.disabled = !track;
  const processed = btn(`aw-fxtoggle processed${showProcessed ? " on dither" : ""}`, `${showProcessed ? ICON.wave : ICON.waveRaw}<span>Processed</span>`, "Show the waveform after the effect chain, or the raw audio", () => {
    showProcessed = !showProcessed;
    keep("record.aw.processed", showProcessed);
    for (const t of tracks) host.invalidate(t.id);
    renderPanel();
  });
  processed.setAttribute("aria-pressed", String(showProcessed));
  const write = btn(`aw-fxtoggle write${writeMode ? " on dither" : ""}`, `${writeMode ? ICON.recOn : ICON.recOff}<span>Write</span>`, "Write (latch): moving a control while it plays records keyframes", () => {
    writeMode = !writeMode;
    renderPanel();
  });
  write.setAttribute("aria-pressed", String(writeMode));
  head.append(pick, add, el("span", "aw-spacer"), processed, write);
  panel.append(head);

  const list = el("div", "aw-chain-list");
  panel.append(list);
  if (!track) {
    list.append(el("p", "aw-chain-empty", "No audio track yet. Record, import or generate one, then add effects to it here."));
    return;
  }
  const chain = chainOf(track.id);
  if (!chain.length) {
    const empty = el("div", "aw-chain-empty");
    empty.append(
      el("strong", "", `No effects on ${track.name}`),
      el("span", "", "Effects here run live as it plays and leave the audio as it is. Every number can be keyframed with its ◆ button."),
    );
    list.append(empty);
    return;
  }
  chain.forEach((fx, index) => list.append(card(track.id, fx, index)));
}

function card(track: number, fx: TrackEffect, index: number): HTMLElement {
  const info = infoOf(fx.effect);
  const open = expanded.has(fx.id);
  const node = el("div", `aw-fx-card${fx.enabled ? "" : " off"}${open ? " open" : ""}`);
  node.dataset.fx = fx.id;
  const row = el("div", "aw-fx-row");
  const grip = el("span", "aw-fx-grip");
  grip.innerHTML = ICON.grip;
  grip.title = "Drag to reorder";
  const power = btn(`aw-switch small${fx.enabled ? " on" : ""}`, "", fx.enabled ? "Bypass this effect" : "Turn this effect on", () =>
    void change(track, `${fx.enabled ? "Bypass" : "Enable"} ${info?.name ?? fx.effect}`, (chain) => {
      const one = chain.find((f) => f.id === fx.id);
      if (one) one.enabled = !one.enabled;
    }),
  );
  power.setAttribute("role", "switch");
  power.setAttribute("aria-checked", String(fx.enabled));
  const title = btn("aw-fx-title", `${ICON.caret}<span></span>`, open ? "Fold the settings" : "Show the settings", () => {
    if (expanded.has(fx.id)) expanded.delete(fx.id);
    else expanded.add(fx.id);
    keep("record.aw.fxOpen", [...expanded]);
    renderPanel();
  });
  title.querySelector("span")!.textContent = `${index + 1}. ${info?.name ?? fx.effect}`;
  const automatedCount = Object.values(fx.automation ?? {}).filter((keys) => keys.length).length;
  const badges = el("span", "aw-fx-badges");
  if (automatedCount) badges.append(el("span", "aw-fx-badge", `◆ ${automatedCount}`));
  if (host.bridge.demo && !demoLiveEffects.has(fx.effect)) badges.append(el("span", "aw-fx-badge muted", "desktop"));
  const remove = btn("aw-icon small", ICON.close, "Remove from the chain", () =>
    void change(track, `Remove ${info?.name ?? fx.effect}`, (chain) => {
      const at = chain.findIndex((f) => f.id === fx.id);
      if (at >= 0) chain.splice(at, 1);
    }),
  );
  // The mix sits in the row, as a small slider with its own keyframes.
  const mixValues: ParamValues = { mix: Math.round(fx.mix * 100) };
  const mix = paramControl(MIX, mixValues, () => onControl(track, fx.id, "mix", Number(mixValues.mix) / 100, "Mix"));
  mix.root.classList.add("aw-fx-mix");
  controls.set(`${fx.id}:mix`, { control: mix, spec: specOf(fx, "mix")! });
  row.append(grip, power, title, badges, mix.root, laneButton(track, fx, "mix"), remove);
  node.append(row);

  // Reorder by dragging the grip.
  grip.addEventListener("pointerdown", () => (node.draggable = true));
  node.addEventListener("dragstart", (event) => {
    event.dataTransfer?.setData("text/plain", fx.id);
    node.classList.add("dragging");
  });
  node.addEventListener("dragend", () => {
    node.draggable = false;
    node.classList.remove("dragging");
  });
  node.addEventListener("dragover", (event) => {
    event.preventDefault();
    node.classList.add("drop");
  });
  node.addEventListener("dragleave", () => node.classList.remove("drop"));
  node.addEventListener("drop", (event) => {
    event.preventDefault();
    node.classList.remove("drop");
    const id = event.dataTransfer?.getData("text/plain");
    if (!id || id === fx.id) return;
    void change(track, "Reorder effects", (chain) => {
      const from = chain.findIndex((f) => f.id === id);
      if (from < 0) return;
      const [moved] = chain.splice(from, 1);
      const to = chain.findIndex((f) => f.id === fx.id);
      chain.splice(to < 0 ? chain.length : to, 0, moved!);
    });
  });

  if (open && info) {
    const params = el("div", "aw-fx-params");
    const values: ParamValues = { ...defaults(info), ...fx.params };
    for (const param of info.params) {
      const key = param.key;
      const control = paramControl(param, values, () => onControl(track, fx.id, key, values[key]!, param.label));
      if (param.kind === "number") {
        control.root.append(laneButton(track, fx, key));
        controls.set(`${fx.id}:${key}`, { control, spec: specOf(fx, key)! });
      }
      params.append(control.root);
    }
    if (!info.params.length) params.append(el("p", "aw-chain-note", "No settings."));
    node.append(params);
  }
  return node;
}

/** The ◆ button of a parameter: opens its lane; lit when it has keyframes. */
function laneButton(track: number, fx: TrackEffect, key: string): HTMLButtonElement {
  const has = Boolean(fx.automation?.[key]?.length);
  const open = (lanes.get(track) ?? []).some((lane) => lane.fx === fx.id && lane.param === key);
  const node = btn(`aw-key${has ? " on" : ""}${open ? " open" : ""}`, ICON.key, `${open ? "Close" : "Show"} the automation lane of ${key === "mix" ? "the mix" : (specOf(fx, key)?.label ?? key)}`, () => toggleLane(track, fx.id, key));
  node.setAttribute("aria-pressed", String(open));
  return node;
}

/** A control moved: the engine hears it now; a keyframe is written in Write mode while playing. */
function onControl(track: number, fxId: string, key: string, raw: ParamValues[string], label: string): void {
  const chain = draft(track);
  const fx = chain.find((one) => one.id === fxId);
  if (!fx) return;
  const seconds = host.playSeconds();
  if (key === "mix") fx.mix = clamp(Number(raw), 0, 1);
  else fx.params[key] = raw;
  const keys = fx.automation?.[key];
  if (typeof raw === "number" || key === "mix") {
    const value = Number(raw);
    if (writeMode && host.playing()) {
      // Latch: the value of now becomes a keyframe at the playhead.
      fx.automation ??= {};
      const list = (fx.automation[key] ??= []);
      const near = list.findIndex(([t]) => Math.abs(t - seconds) < 0.05);
      if (near >= 0) list[near] = [seconds, value];
      else list.push([seconds, value]);
      list.sort((a, b) => a[0] - b[0]);
    } else if (keys?.length && !host.playing()) {
      // A parameter that follows keyframes: moving its control moves the keyframe under the playhead, or adds one there.
      const near = keys.findIndex(([t]) => Math.abs(t - seconds) < 0.05);
      if (near >= 0) keys[near] = [keys[near]![0], value];
      else {
        keys.push([seconds, value]);
        keys.sort((a, b) => a[0] - b[0]);
      }
    }
  }
  sendLive(track, keys?.length || writeMode ? Math.max(0, seconds - 0.05) : 0);
  drawLanes();
  scheduleCommit(track, `${infoOf(fx.effect)?.name ?? "Effect"}: ${label}`);
}

// ---------------------------------------------------------------- setup

/** Builds the chain panel into its page of the bottom panel. */
export function setupChain(chainHost: ChainHost, element: HTMLElement, count: HTMLElement | null): void {
  host = chainHost;
  panel = element;
  countNode = count;
  // A pointer held anywhere in the panel holds the commit back until it lets go.
  element.addEventListener("pointerdown", () => (held = true), true);
  window.addEventListener("pointerup", () => {
    if (held && !document.querySelector(".aw-auto-lane canvas:active")) held = false;
  });
  window.addEventListener("pointercancel", () => (held = false));
  renderPanel();
}

/** True when a track shows its processed waveform. */
export function processedOn(track: AudioTrackInfo): boolean {
  return showProcessed && (track.effects ?? []).some((fx) => fx.enabled);
}

/** The document changed: drafts of tracks that are gone are dropped, and the panel shows what is now. */
export function chainChanged(): void {
  const ids = new Set(host.tracks().map((t) => t.id));
  for (const id of [...drafts.keys()]) if (!ids.has(id)) drafts.delete(id);
  for (const id of [...lanes.keys()]) if (!ids.has(id)) lanes.delete(id);
  for (const key of [...laneViews.keys()]) if (!laneViews.get(key)!.canvas.isConnected) laneViews.delete(key);
  renderPanel();
}

/** Shows a track's chain in the panel. */
export function showChain(track: number): void {
  shownTrack = track;
  renderPanel();
  host.openPanel();
}

/** The number of open lanes and their heights, for the rows of the track area. */
export function laneKey(track: number): string {
  return lanesOf(track)
    .map((lane) => `${lane.fx}.${lane.param}.${lane.collapsed ? 1 : 0}`)
    .join(",");
}

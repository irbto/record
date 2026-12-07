// The audio mixer: the sources of the next recordings (devices, programs,
// everything but one program), each on a channel strip with a fader, a
// stereo meter, mute, solo, pan, and an own-track switch. Audio and video
// recordings take the same mix; faders move live while recording.
//
// Two views share one state: the full console (the Mixer tab under the
// audio tracks) and a compact list (the Audio box of the video Source tab).

import { defaults, effects, groupsOf, type EffectInfo, type ParamValues } from "./audio-effects";
import { paramControl } from "./audio-dialogs";
import type { AudioApp, AudioDevice, AudioMix, AudioSource, AudioSourceKind, Bridge, MixerTrack, MixerUpdate, TrackEffect } from "./types";

const MIN_DB = -60;
const MAX_DB = 12;
/** Fader travel against dB, as on a console: most travel near 0 dB. */
const TAPER: [number, number][] = [
  [-60, 0],
  [-40, 0.1],
  [-30, 0.2],
  [-20, 0.36],
  [-10, 0.56],
  [-5, 0.67],
  [0, 0.78],
  [6, 0.89],
  [12, 1],
];
const SCALE = [12, 6, 0, -5, -10, -20, -30, -40, -60];
/** Meters show -60 to 0 dBFS. */
const METER_FLOOR = -60;
const HOLD_MS = 1500;
const FALL_DB_PER_S = 26;
const CLIP = 0.999;

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const reason = (error: unknown) => (typeof error === "string" ? error : error instanceof Error ? error.message : String(error));

export function dbToPos(db: number): number {
  if (db <= MIN_DB) return 0;
  if (db >= MAX_DB) return 1;
  for (let i = 1; i < TAPER.length; i++) {
    const [d1, p1] = TAPER[i]!;
    const [d0, p0] = TAPER[i - 1]!;
    if (db <= d1) return p0 + ((db - d0) / (d1 - d0)) * (p1 - p0);
  }
  return 1;
}

export function posToDb(pos: number): number {
  if (pos <= 0) return MIN_DB;
  if (pos >= 1) return MAX_DB;
  for (let i = 1; i < TAPER.length; i++) {
    const [d1, p1] = TAPER[i]!;
    const [d0, p0] = TAPER[i - 1]!;
    if (pos <= p1) return d0 + ((pos - p0) / (p1 - p0)) * (d1 - d0);
  }
  return MAX_DB;
}

const dbText = (db: number) => (db <= MIN_DB ? "-∞" : `${db > 0 ? "+" : ""}${db.toFixed(1)}`);
const panText = (pan: number) => (Math.abs(pan) < 0.005 ? "C" : `${pan < 0 ? "L" : "R"}${Math.round(Math.abs(pan) * 100)}`);
const meterPos = (amp: number) => (amp <= 0 ? 0 : clamp((20 * Math.log10(amp) - METER_FLOOR) / -METER_FLOOR, 0, 1));

// ---------------------------------------------------------------- state

interface Meter {
  /** What the meter shows now: it falls on its own between events. */
  peak: [number, number];
  rms: [number, number];
  hold: [number, number];
  holdAt: [number, number];
  clip: boolean;
}

let bridge: Bridge | null = null;
let say: (text: string, tone?: "" | "good" | "bad") => void = () => undefined;
let mix: AudioMix = { sources: [] };
let loaded = false;
const meters = new Map<string, Meter>();
const views: View[] = [];
const trackListeners = new Set<(mode: "audio" | "video", tracks: MixerTrack[]) => void>();
const changeListeners = new Set<() => void>();
let monitorOn = false;
let lastFrame = performance.now();
let lastVisibility = 0;
let apps: AudioApp[] | null = null;
let devices: AudioDevice[] | null = null;

const kindNames: Record<AudioSourceKind, string> = { output: "Output", input: "Input", app: "Application", exceptApp: "All but" };
const svg = (d: string) => `<svg class="mx-ic" viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;
const kindIcons: Record<AudioSourceKind, string> = {
  output: svg("M2.5 6h2.5l3.5-3v10L5 10H2.5zM11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.5a6 6 0 0 1 0 9"),
  input: svg("M8 1.5a2 2 0 0 1 2 2v4a2 2 0 0 1-4 0v-4a2 2 0 0 1 2-2zM4 7.5a4 4 0 0 0 8 0M8 11.5v3M5.5 14.5h5"),
  app: svg("M2 3h12v10H2zM2 5.5h12M4 4.2h.01M5.8 4.2h.01"),
  exceptApp: svg("M2 3h12v10H2zM2 5.5h12M5.5 7.5l5 4M10.5 7.5l-5 4"),
};
const icons = {
  add: svg("M8 3v10M3 8h10"),
  remove: svg("M4 4l8 8M12 4l-8 8"),
  track: svg("M1.5 5h13M1.5 11h13M4 3v4M10 9v4"),
  more: svg("M3.5 8h.01M8 8h.01M12.5 8h.01"),
  refresh: svg("M13 8a5 5 0 1 1-1.5-3.6M13 2.5v2.5h-2.5"),
  playing: svg("M5 3.5l7 4.5-7 4.5z"),
  power: svg("M8 2.5v5M4.8 4.6a4.5 4.5 0 1 0 6.4 0"),
  speaker: svg("M2.5 6h2.5l3.5-3v10L5 10H2.5zM11 5.5a3.5 3.5 0 0 1 0 5"),
  speakerOff: svg("M2.5 6h2.5l3.5-3v10L5 10H2.5zM10.5 6l4 4M14.5 6l-4 4"),
  solo: svg("M3 9.5V8a5 5 0 0 1 10 0v1.5M3 9.5h2v4H3zM11 9.5h2v4h-2z"),
  soloOn: svg("M3 9.5V8a5 5 0 0 1 10 0v1.5M3 9.5h2v4H3zM11 9.5h2v4h-2zM6.5 6.5l1.2 1.2 2.3-2.4"),
  trackOn: svg("M1.5 5h13M1.5 11h13M4 3v4M10 9v4M11.5 2.5l1.3 1.3 2.2-2.3"),
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function button(className: string, html: string, title: string, run: (event: MouseEvent) => void): HTMLButtonElement {
  const node = el("button", className);
  node.type = "button";
  node.innerHTML = html;
  node.title = title;
  node.setAttribute("aria-label", title.split(" · ")[0] ?? title);
  node.addEventListener("click", (event) => {
    event.stopPropagation();
    run(event);
  });
  return node;
}

function meterOf(id: string): Meter {
  let meter = meters.get(id);
  if (!meter) {
    meter = { peak: [0, 0], rms: [0, 0], hold: [0, 0], holdAt: [0, 0], clip: false };
    meters.set(id, meter);
  }
  return meter;
}

function onUpdate(update: MixerUpdate): void {
  if (update.kind === "tracks") {
    for (const listener of trackListeners) listener(update.mode, update.tracks);
    return;
  }
  const now = performance.now();
  for (const level of update.levels) {
    const meter = meterOf(level.id);
    for (const side of [0, 1] as const) {
      const peak = level.peak[side] ?? 0;
      meter.peak[side] = Math.max(meter.peak[side], peak);
      meter.rms[side] = Math.max(meter.rms[side], level.rms[side] ?? 0);
      if (peak >= meter.hold[side]) {
        meter.hold[side] = peak;
        meter.holdAt[side] = now;
      }
      if (peak >= CLIP) meter.clip = true;
    }
  }
}

/** Meters fall at a steady rate in dB; held peaks wait, then fall. */
function decay(now: number): void {
  const seconds = Math.min(0.1, (now - lastFrame) / 1000);
  const factor = 10 ** (-(FALL_DB_PER_S * seconds) / 20);
  for (const meter of meters.values()) {
    for (const side of [0, 1] as const) {
      meter.peak[side] *= factor;
      meter.rms[side] *= factor;
      if (now - meter.holdAt[side] > HOLD_MS) meter.hold[side] *= factor;
    }
  }
}

function frame(now: number): void {
  requestAnimationFrame(frame);
  if (document.hidden) return;
  decay(now);
  lastFrame = now;
  for (const view of views) if (view.root.offsetParent !== null) view.paint();
  // Meters run without a recording while a mixer is on screen.
  if (now - lastVisibility > 400) {
    lastVisibility = now;
    const visible = views.some((view) => view.root.offsetParent !== null);
    // The settings of an insert close with the mixer that opened them.
    if (!visible && closeInsert) closeInsert();
    if (visible !== monitorOn && bridge) {
      monitorOn = visible;
      void bridge.setAudioMonitor(visible).catch((error) => {
        monitorOn = false;
        if (visible) say(`The mixer meters could not start: ${reason(error)}`, "bad");
      });
    }
  }
}

// ---------------------------------------------------------------- changes

let pending = new Set<string>();
let flushTimer = 0;

/** Sends live level changes, at most about 30 times each second. */
function sendLevel(source: AudioSource): void {
  pending.add(source.id);
  if (flushTimer) return;
  flushTimer = window.setTimeout(() => {
    flushTimer = 0;
    const ids = pending;
    pending = new Set();
    for (const id of ids) {
      const one = mix.sources.find((s) => s.id === id);
      if (one && bridge) void bridge.setAudioSourceLevel(one.id, one.gainDb, one.muted, one.pan, one.solo).catch((error) => say(reason(error), "bad"));
    }
  }, 33);
}

async function saveMix(next: AudioSource[]): Promise<boolean> {
  if (!bridge) return false;
  const before = mix.sources;
  mix = { ...mix, sources: next };
  renderAll();
  try {
    await bridge.setAudioMix({ sources: next });
    return true;
  } catch (error) {
    mix = { ...mix, sources: before };
    renderAll();
    say(`The mix did not change: ${reason(error)}`, "bad");
    return false;
  }
}

function renderAll(): void {
  for (const view of views) view.render();
  for (const listener of changeListeners) listener();
}

async function load(): Promise<void> {
  if (!bridge) return;
  try {
    mix = await bridge.getAudioMix();
    loaded = true;
  } catch (error) {
    say(`The mixer could not load: ${reason(error)}`, "bad");
  }
  renderAll();
}

const newId = () => `s${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;

async function addSource(kind: AudioSourceKind, target: string | null, name: string): Promise<void> {
  if (mix.sources.some((s) => s.kind === kind && (s.target ?? "").toLowerCase() === (target ?? "").toLowerCase())) {
    say(`${name} is in the mix already`, "bad");
    return;
  }
  const source: AudioSource = { id: newId(), kind, target, name, gainDb: 0, muted: false, solo: false, pan: 0, ownTrack: false };
  if (await saveMix([...mix.sources, source])) say(`${name} added to the mix`, "good");
}

function removeSource(source: AudioSource): void {
  void saveMix(mix.sources.filter((s) => s.id !== source.id));
}

function toggleOwnTrack(source: AudioSource): void {
  void saveMix(mix.sources.map((s) => (s.id === source.id ? { ...s, ownTrack: !s.ownTrack } : s)));
}

function setLevel(source: AudioSource, change: Partial<Pick<AudioSource, "gainDb" | "muted" | "solo" | "pan">>): void {
  Object.assign(source, change);
  source.gainDb = clamp(source.gainDb, MIN_DB, MAX_DB);
  source.pan = clamp(source.pan, -1, 1);
  sendLevel(source);
  for (const view of views) view.sync(source);
}

// ---------------------------------------------------------------- menu

let closeMenu: (() => void) | null = null;

interface Item {
  label: string;
  hint?: string;
  icon?: string;
  disabled?: boolean;
  run?: () => void;
}
type Entry = Item | "-" | { heading: string; note?: string };

function popMenu(anchor: HTMLElement, entries: () => Entry[]): void {
  if (closeMenu) {
    const mine = anchor.getAttribute("aria-expanded") === "true";
    closeMenu();
    if (mine) return;
  }
  const menu = el("div", "mx-menu");
  menu.setAttribute("role", "menu");
  const build = () => {
    menu.replaceChildren();
    for (const entry of entries()) {
      if (entry === "-") menu.append(el("div", "mx-menu-sep"));
      else if ("heading" in entry) {
        menu.append(el("div", "mx-menu-head", entry.heading));
        if (entry.note) menu.append(el("div", "mx-menu-note", entry.note));
      } else {
        const item = button("mx-menu-item", entry.icon ?? "", entry.hint ? `${entry.label} · ${entry.hint}` : entry.label, () => {
          entry.run?.();
          close();
        });
        item.setAttribute("role", "menuitem");
        item.disabled = Boolean(entry.disabled);
        item.append(el("span", "mx-menu-label", entry.label));
        if (entry.hint) item.append(el("span", "mx-menu-hint", entry.hint));
        menu.append(item);
      }
    }
  };
  build();
  document.body.append(menu);
  const place = () => {
    const at = anchor.getBoundingClientRect();
    const box = menu.getBoundingClientRect();
    const left = clamp(at.left, 8, window.innerWidth - box.width - 8);
    const below = at.bottom + 4 + box.height <= window.innerHeight - 8;
    menu.style.left = `${left}px`;
    menu.style.top = `${below ? at.bottom + 4 : Math.max(8, at.top - box.height - 4)}px`;
  };
  place();
  anchor.setAttribute("aria-expanded", "true");
  const onDown = (event: PointerEvent) => {
    if (!menu.contains(event.target as Node) && !anchor.contains(event.target as Node)) close();
  };
  const onKey = (event: KeyboardEvent) => {
    const items = [...menu.querySelectorAll<HTMLButtonElement>(".mx-menu-item:enabled")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") close();
    else if (event.key === "ArrowDown") items[(at + 1) % items.length]?.focus();
    else if (event.key === "ArrowUp") items[(at - 1 + items.length) % items.length]?.focus();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const close = () => {
    menu.remove();
    anchor.setAttribute("aria-expanded", "false");
    window.removeEventListener("pointerdown", onDown, true);
    window.removeEventListener("keydown", onKey, true);
    if (closeMenu === close) closeMenu = null;
  };
  window.addEventListener("pointerdown", onDown, true);
  window.addEventListener("keydown", onKey, true);
  closeMenu = close;
  menu.querySelector<HTMLButtonElement>(".mx-menu-item:enabled")?.focus();
  (menu as HTMLElement & { rebuild?: () => void }).rebuild = () => {
    build();
    place();
  };
}

/** The Add source menu: output devices, microphones, programs, everything but a program. */
function addMenu(anchor: HTMLElement): void {
  let except = false;
  const entries = (): Entry[] => {
    const list: Entry[] = [];
    if (except) {
      list.push({ heading: "Everything except…", note: "All that plays, without one program" });
      for (const app of apps ?? []) list.push({ label: app.name, hint: app.exe, icon: kindIcons.exceptApp, run: () => void addSource("exceptApp", app.exe, `All but ${app.name}`) });
      if (!apps?.length) list.push({ label: apps ? "No program plays sound" : "Looking for programs…", disabled: true });
      list.push("-", { label: "Back", run: () => setTimeout(() => addMenu(anchor), 0) });
      return list;
    }
    list.push({ heading: "Output devices", note: "What a device plays" });
    list.push({ label: "Default output", hint: "follows Windows", icon: kindIcons.output, run: () => void addSource("output", null, "Desktop audio") });
    for (const device of devices?.filter((d) => d.kind === "output") ?? []) list.push({ label: device.name, icon: kindIcons.output, run: () => void addSource("output", device.id, device.name) });
    list.push({ heading: "Microphones" });
    list.push({ label: "Default microphone", hint: "follows Windows", icon: kindIcons.input, run: () => void addSource("input", null, "Microphone") });
    for (const device of devices?.filter((d) => d.kind === "input") ?? []) list.push({ label: device.name, icon: kindIcons.input, run: () => void addSource("input", device.id, device.name) });
    const supported = mix.appCapture !== false;
    list.push({ heading: "Applications", note: supported ? "One program and its child processes" : `Needs Windows 10 version 2004 or later${mix.osBuild ? ` (this is build ${mix.osBuild})` : ""}` });
    if (supported) {
      for (const app of apps ?? []) list.push({ label: app.name, hint: app.playing ? "playing" : app.title ?? app.exe, icon: app.playing ? icons.playing : kindIcons.app, run: () => void addSource("app", app.exe, app.name) });
      if (!apps) list.push({ label: "Looking for programs…", disabled: true });
      else if (!apps.length) list.push({ label: "No program has opened sound yet", disabled: true });
      list.push({ label: "Refresh", icon: icons.refresh, run: () => setTimeout(() => void refreshAndOpen(anchor), 0) });
      list.push("-", { label: "Everything except…", icon: kindIcons.exceptApp, run: () => setTimeout(() => ((except = true), popMenu(anchor, entries)), 0) });
    }
    return list;
  };
  popMenu(anchor, entries);
  void refreshLists().then(() => {
    const menu = document.querySelector<HTMLElement & { rebuild?: () => void }>(".mx-menu");
    menu?.rebuild?.();
  });
}

async function refreshLists(): Promise<void> {
  if (!bridge) return;
  const [found, programs] = await Promise.allSettled([bridge.audioDevices(), bridge.audioApps()]);
  if (found.status === "fulfilled") devices = found.value;
  if (programs.status === "fulfilled") apps = programs.value;
  else if (mix.appCapture !== false) say(`Programs could not be listed: ${reason(programs.reason)}`, "bad");
}

async function refreshAndOpen(anchor: HTMLElement): Promise<void> {
  apps = null;
  addMenu(anchor);
}

// ---------------------------------------------------------------- controls

/** A fader in dB. The visible track is the whole hit area. */
function fader(source: AudioSource, vertical: boolean): HTMLElement {
  const node = el("div", `mx-fader ${vertical ? "v" : "h"}`);
  node.tabIndex = 0;
  node.setAttribute("role", "slider");
  node.setAttribute("aria-label", `${source.name} level`);
  node.setAttribute("aria-valuemin", String(MIN_DB));
  node.setAttribute("aria-valuemax", String(MAX_DB));
  node.title = `${source.name} · drag, wheel or arrows · double-click for 0 dB`;
  const fill = el("div", "mx-fader-fill");
  const zero = el("div", "mx-fader-zero");
  const thumb = el("div", "mx-thumb");
  node.append(zero, fill, thumb);
  const posAt = (event: PointerEvent) => {
    const box = node.getBoundingClientRect();
    return vertical ? 1 - (event.clientY - box.top - 6) / Math.max(1, box.height - 12) : (event.clientX - box.left - 6) / Math.max(1, box.width - 12);
  };
  let grab: { offset: number } | null = null;
  node.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    node.focus();
    node.setPointerCapture(event.pointerId);
    const onThumb = event.target === thumb;
    const at = posAt(event);
    const current = dbToPos(source.gainDb);
    grab = { offset: onThumb ? current - at : 0 };
    if (!onThumb) setLevel(source, { gainDb: Math.round(posToDb(clamp(at, 0, 1)) * 10) / 10 });
  });
  node.addEventListener("pointermove", (event) => {
    if (!grab) return;
    const fine = event.shiftKey ? 0.25 : 1;
    const target = clamp(posAt(event) + grab.offset, 0, 1);
    const current = dbToPos(source.gainDb);
    setLevel(source, { gainDb: Math.round(posToDb(current + (target - current) * fine) * 10) / 10 });
  });
  const end = () => (grab = null);
  node.addEventListener("pointerup", end);
  node.addEventListener("pointercancel", end);
  node.addEventListener("dblclick", () => setLevel(source, { gainDb: 0 }));
  node.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      const step = event.shiftKey ? 0.1 : 1;
      setLevel(source, { gainDb: Math.round((source.gainDb + (event.deltaY < 0 ? step : -step)) * 10) / 10 });
    },
    { passive: false },
  );
  node.addEventListener("keydown", (event) => {
    const steps: Record<string, number> = { ArrowUp: 0.5, ArrowRight: 0.5, ArrowDown: -0.5, ArrowLeft: -0.5, PageUp: 3, PageDown: -3 };
    if (event.key in steps) setLevel(source, { gainDb: source.gainDb + steps[event.key]! });
    else if (event.key === "Home") setLevel(source, { gainDb: 0 });
    else if (event.key === "End") setLevel(source, { gainDb: MIN_DB });
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  const sync = () => {
    const pos = dbToPos(source.gainDb);
    const travel = `calc(${(pos * 100).toFixed(2)}% - ${(pos * 12).toFixed(2)}px)`;
    const zeroAt = `calc(${(dbToPos(0) * 100).toFixed(2)}% - ${(dbToPos(0) * 12).toFixed(2)}px + 6px)`;
    if (vertical) {
      thumb.style.bottom = travel;
      fill.style.height = `calc(${travel} + 6px)`;
      zero.style.bottom = zeroAt;
    } else {
      thumb.style.left = travel;
      fill.style.width = `calc(${travel} + 6px)`;
      zero.style.left = zeroAt;
    }
    node.setAttribute("aria-valuenow", source.gainDb.toFixed(1));
    node.setAttribute("aria-valuetext", `${dbText(source.gainDb)} dB`);
    node.classList.toggle("muted", source.muted);
  };
  sync();
  (node as HTMLElement & { sync?: () => void }).sync = sync;
  return node;
}

/** The dB scale beside a vertical fader. It takes no clicks. */
function scale(): HTMLElement {
  const node = el("div", "mx-scale");
  node.setAttribute("aria-hidden", "true");
  for (const db of SCALE) {
    const mark = el("span", db === 0 ? "zero" : "", db === MIN_DB ? "∞" : String(Math.abs(db)));
    mark.style.bottom = `calc(${(dbToPos(db) * 100).toFixed(2)}% - ${(dbToPos(db) * 12).toFixed(2)}px + 6px)`;
    node.append(mark);
  }
  return node;
}

/** A pan knob: drag up or down, wheel, arrows; double-click centers. */
function knob(source: AudioSource, size: number): HTMLElement {
  const node = el("div", "mx-knob dither");
  node.style.width = node.style.height = `${size}px`;
  node.tabIndex = 0;
  node.setAttribute("role", "slider");
  node.setAttribute("aria-label", `${source.name} pan`);
  node.setAttribute("aria-valuemin", "-100");
  node.setAttribute("aria-valuemax", "100");
  node.title = "Pan · drag up or down, wheel or arrows · double-click centers";
  const r = 6.2;
  const arc = (from: number, to: number) => {
    const a = (deg: number) => [8 + r * Math.sin((deg * Math.PI) / 180), 8 - r * Math.cos((deg * Math.PI) / 180)];
    const [x0, y0] = a(from);
    const [x1, y1] = a(to);
    return `M${x0!.toFixed(2)} ${y0!.toFixed(2)}A${r} ${r} 0 ${Math.abs(to - from) > 180 ? 1 : 0} ${to > from ? 1 : 0} ${x1!.toFixed(2)} ${y1!.toFixed(2)}`;
  };
  node.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true"><path class="mx-knob-track" d="${arc(-135, 135)}"/><path class="mx-knob-value" d=""/><line class="mx-knob-hand" x1="8" y1="8" x2="8" y2="2.6"/></svg>`;
  const value = node.querySelector<SVGPathElement>(".mx-knob-value")!;
  const hand = node.querySelector<SVGLineElement>(".mx-knob-hand")!;
  let drag: { y: number; pan: number } | null = null;
  node.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    node.focus();
    node.setPointerCapture(event.pointerId);
    drag = { y: event.clientY, pan: source.pan };
  });
  node.addEventListener("pointermove", (event) => {
    if (!drag) return;
    const range = event.shiftKey ? 600 : 120;
    let pan = drag.pan + (drag.y - event.clientY) / (range / 2);
    if (Math.abs(pan) < 0.04 && !event.shiftKey) pan = 0;
    setLevel(source, { pan: Math.round(pan * 100) / 100 });
  });
  const end = () => (drag = null);
  node.addEventListener("pointerup", end);
  node.addEventListener("pointercancel", end);
  node.addEventListener("dblclick", () => setLevel(source, { pan: 0 }));
  // Right-click types an exact value: "L 30", "R 45", "C", or a number from -100 to 100.
  node.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    const field = document.createElement("input");
    field.className = "mx-pan-entry";
    field.value = panText(source.pan);
    field.title = "Type L 30, R 45, C, or -100 to 100 · Enter sets, Esc cancels";
    const box = node.getBoundingClientRect();
    Object.assign(field.style, { position: "fixed", left: `${box.left - 14}px`, top: `${box.bottom + 4}px`, width: "56px", zIndex: "70" });
    document.body.append(field);
    field.focus();
    field.select();
    const close = () => field.remove();
    field.addEventListener("keydown", (key) => {
      key.stopPropagation();
      if (key.key === "Escape") return close();
      if (key.key !== "Enter") return;
      const text = field.value.trim().toUpperCase();
      const match = /^([LR])?\s*(-?\d+(?:\.\d+)?)?\s*%?$/.exec(text);
      if (text === "C" || text === "0") setLevel(source, { pan: 0 });
      else if (match && match[2]) {
        let n = Math.min(100, Math.abs(Number(match[2])));
        if (match[1] === "L" || (!match[1] && Number(match[2]) < 0)) n = -n;
        setLevel(source, { pan: n / 100 });
      }
      close();
    });
    field.addEventListener("blur", close);
  });
  node.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      setLevel(source, { pan: Math.round((source.pan + (event.deltaY < 0 ? 0.05 : -0.05)) * 100) / 100 });
    },
    { passive: false },
  );
  node.addEventListener("keydown", (event) => {
    if (event.key === "ArrowRight" || event.key === "ArrowUp") setLevel(source, { pan: source.pan + 0.05 });
    else if (event.key === "ArrowLeft" || event.key === "ArrowDown") setLevel(source, { pan: source.pan - 0.05 });
    else if (event.key === "Home") setLevel(source, { pan: 0 });
    else return;
    event.preventDefault();
    event.stopPropagation();
  });
  const sync = () => {
    const deg = source.pan * 135;
    value.setAttribute("d", Math.abs(deg) < 1 ? "" : arc(Math.min(0, deg), Math.max(0, deg)));
    hand.setAttribute("transform", `rotate(${deg.toFixed(1)} 8 8)`);
    node.setAttribute("aria-valuenow", String(Math.round(source.pan * 100)));
    node.setAttribute("aria-valuetext", panText(source.pan));
  };
  sync();
  (node as HTMLElement & { sync?: () => void }).sync = sync;
  return node;
}

/** The dB number under a fader: type a value and press Enter. */
function dbField(source: AudioSource): HTMLInputElement {
  const input = el("input", "mx-db");
  input.spellcheck = false;
  input.setAttribute("aria-label", `${source.name} level in dB`);
  input.title = "Level in dB · type and press Enter";
  const sync = () => {
    if (document.activeElement !== input) input.value = dbText(source.gainDb);
  };
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") input.blur();
    if (event.key === "Escape") {
      input.value = dbText(source.gainDb);
      input.blur();
    }
  });
  input.addEventListener("change", () => {
    const text = input.value.trim().replace(/db$/i, "").trim();
    const value = /^-?(inf|∞)$/i.test(text) ? MIN_DB : Number.parseFloat(text);
    if (Number.isFinite(value)) setLevel(source, { gainDb: Math.round(value * 10) / 10 });
    input.value = dbText(source.gainDb);
  });
  input.addEventListener("focus", () => input.select());
  sync();
  (input as HTMLInputElement & { sync?: () => void }).sync = sync;
  return input;
}

/** A switch: its icon changes and it takes the Dot Glow when on. */
function toggle(className: string, icon: [string, string], label: string, title: string, on: boolean, run: () => void): HTMLButtonElement {
  const html = `<span class="mx-ic-off">${icon[0]}</span><span class="mx-ic-on">${icon[1]}</span>${label ? `<span class="mx-tog-label">${label}</span>` : ""}`;
  const node = button(`mx-tog ${className}${label ? " labelled" : ""}`, html, title, run);
  setPressed(node, on);
  return node;
}

function setPressed(node: HTMLElement, on: boolean): void {
  node.setAttribute("aria-pressed", String(on));
  node.classList.toggle("dither", on);
}

/** The icon of a source kind, plain, in the strip's colour. */
function kindTile(kind: AudioSourceKind): HTMLElement {
  const tile = el("span", "mx-kind");
  tile.innerHTML = kindIcons[kind];
  return tile;
}

// ---------------------------------------------------------------- meters

let tones: { green: string; amber: string; red: string; dim: string; text: string; muted: string } | null = null;
function colors(): NonNullable<typeof tones> {
  if (!tones) {
    const css = getComputedStyle(document.documentElement);
    const get = (name: string, fallback: string) => css.getPropertyValue(name).trim() || fallback;
    tones = { green: get("--green", "#48d693"), amber: get("--amber", "#f4b749"), red: get("--red", "#f74b67"), dim: get("--dim", "#2a313d"), text: get("--text", "#e2e8f0"), muted: get("--muted", "#7e8b9e") };
  }
  return tones;
}

/** Draws a stereo peak and RMS meter with held peaks: bars up, or bars right. */
function drawMeter(canvas: HTMLCanvasElement, meter: Meter | undefined, vertical: boolean, faded: boolean): void {
  const ratio = window.devicePixelRatio || 1;
  const width = canvas.clientWidth;
  const height = canvas.clientHeight;
  if (!width || !height) return;
  const w = Math.round(width * ratio);
  const h = Math.round(height * ratio);
  if (canvas.width !== w || canvas.height !== h) {
    canvas.width = w;
    canvas.height = h;
  }
  const c = canvas.getContext("2d")!;
  c.setTransform(ratio, 0, 0, ratio, 0, 0);
  c.clearRect(0, 0, width, height);
  const tone = colors();
  const length = vertical ? height : width;
  const across = vertical ? width : height;
  const gap = 1;
  const bar = (across - gap) / 2;
  const at = (db: number) => ((db - METER_FLOOR) / -METER_FLOOR) * length;
  const amberAt = at(-18);
  const redAt = at(-6);
  // One gradient along the meter, green to amber to red, as the scale reads.
  const ramp = vertical ? c.createLinearGradient(0, height, 0, 0) : c.createLinearGradient(0, 0, width, 0);
  ramp.addColorStop(0, tone.green);
  ramp.addColorStop(Math.max(0, amberAt / length - 0.04), tone.green);
  ramp.addColorStop(amberAt / length, tone.amber);
  ramp.addColorStop(Math.max(amberAt / length, redAt / length - 0.03), tone.amber);
  ramp.addColorStop(redAt / length, tone.red);
  ramp.addColorStop(1, tone.red);
  const rect = (side: number, from: number, to: number) => {
    if (to <= from) return;
    const offset = side * (bar + gap);
    if (vertical) c.fillRect(offset, height - to, bar, to - from);
    else c.fillRect(from, offset, to - from, bar);
  };
  // The Dot Glow of the Home cards: a dot every 3 px, a breath brighter
  // than what lies under it.
  const STEP = 3;
  const dots = (side: number, from: number, to: number, style: string) => {
    if (to <= from) return;
    c.fillStyle = style;
    const offset = side * (bar + gap);
    for (let along = Math.ceil(from / STEP) * STEP + 1; along < to; along += STEP) {
      for (let a = 1; a < bar; a += STEP) {
        if (vertical) c.fillRect(offset + a, height - along - 1, 1, 1);
        else c.fillRect(along, offset + a, 1, 1);
      }
    }
  };
  const dim = faded ? 0.45 : 1;
  for (const side of [0, 1]) {
    c.globalAlpha = dim;
    c.fillStyle = tone.dim;
    rect(side, 0, length);
    dots(side, 0, length, "rgb(255 255 255 / 0.05)");
    if (!meter) continue;
    const peak = meterPos(meter.peak[side]!) * length;
    const rms = meterPos(meter.rms[side]!) * length;
    // The peak in a lighter shade, the RMS solid over it with a soft glow.
    c.fillStyle = ramp;
    c.globalAlpha = dim * 0.42;
    rect(side, 0, peak);
    c.globalAlpha = dim;
    c.save();
    c.shadowColor = rms >= redAt ? tone.red : rms >= amberAt ? tone.amber : tone.green;
    c.shadowBlur = 6;
    rect(side, 0, rms);
    c.restore();
    dots(side, 0, peak, "rgb(255 255 255 / 0.3)");
    const hold = meterPos(meter.hold[side]!) * length;
    if (hold > 1) {
      c.fillStyle = hold >= redAt ? tone.red : hold >= amberAt ? tone.amber : tone.text;
      rect(side, Math.max(0, hold - 2), hold);
    }
  }
  c.globalAlpha = 1;
}

// ---------------------------------------------------------------- inserts

/** Effects that can run on a live source: the live ones of the catalogue,
 * without those that need a selection or a learned noise profile. */
const insertable = () => effects.filter((info) => info.mode !== "render" && !info.unavailable && !["noiseReduction", "spectralDelete", "silence"].includes(info.id));
const effectInfo = (id: string) => effects.find((info) => info.id === id);
const insertsKey = (source: AudioSource) => (source.effects ?? []).map((fx) => `${fx.id}:${fx.effect}:${fx.enabled ? 1 : 0}`).join(",");

const pendingEffects = new Map<string, number>();

/** Sends the inserts of one source; knob moves go at most about 20 times a second. */
function sendEffects(source: AudioSource, now = false): void {
  const send = () => {
    pendingEffects.delete(source.id);
    const one = mix.sources.find((s) => s.id === source.id);
    if (one && bridge) void bridge.setAudioSourceEffects(one.id, one.effects ?? []).catch((error) => say(`The effect did not change: ${reason(error)}`, "bad"));
  };
  const waiting = pendingEffects.get(source.id);
  if (now) {
    if (waiting) window.clearTimeout(waiting);
    send();
  } else if (!waiting) pendingEffects.set(source.id, window.setTimeout(send, 50));
}

/** Changes the list of inserts (add, remove, bypass): sent at once, strips rebuilt. */
function setInserts(source: AudioSource, list: TrackEffect[]): void {
  source.effects = list;
  sendEffects(source, true);
  renderAll();
}

function addInsert(source: AudioSource, info: EffectInfo): TrackEffect {
  const effect: TrackEffect = { id: `fx${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`, effect: info.id, enabled: true, params: defaults(info), mix: 1 };
  setInserts(source, [...(source.effects ?? []), effect]);
  return effect;
}

/** The menu of effects that "+" opens. */
function insertMenu(anchor: HTMLElement, source: AudioSource): void {
  popMenu(anchor, () => {
    const list: Entry[] = [];
    for (const { group, items } of groupsOf(insertable())) {
      list.push({ heading: group });
      for (const info of items)
        list.push({
          label: info.name,
          run: () => {
            const effect = addInsert(source, info);
            // Its settings open once the strip shows the new row.
            requestAnimationFrame(() => {
              const row = document.querySelector<HTMLElement>(`.mx-insert[data-fx="${effect.id}"] .mx-insert-name`);
              if (row && row.offsetParent !== null) openInsert(row, source, effect.id);
            });
          },
        });
    }
    return list;
  });
}

let closeInsert: (() => void) | null = null;

/** The settings of one insert in a small popover: bypass, remove, the
 * parameters with the controls of the effect dialogs, and the mix. */
function openInsert(anchor: HTMLElement, source: AudioSource, id: string): void {
  if (closeInsert) {
    const mine = anchor.getAttribute("aria-expanded") === "true";
    closeInsert();
    if (mine) return;
  }
  const effect = source.effects?.find((fx) => fx.id === id);
  const info = effect && effectInfo(effect.effect);
  if (!effect || !info) return;
  const pop = el("div", "mx-insert-pop");
  pop.setAttribute("role", "dialog");
  pop.setAttribute("aria-label", `${info.name} on ${source.name}`);
  const head = el("div", "mx-insert-pop-head");
  const title = el("div", "mx-insert-pop-title");
  title.append(el("strong", "", info.name), el("span", "", source.name));
  const live = () => source.effects?.find((fx) => fx.id === id);
  const bypassTitle = (on: boolean) => (on ? "On · click to bypass it" : "Bypassed · click to turn it on");
  const power = toggle("power", [icons.power, icons.power], "", bypassTitle(effect.enabled), effect.enabled, () => {
    const list = (source.effects ?? []).map((fx) => (fx.id === id ? { ...fx, enabled: !fx.enabled } : fx));
    setInserts(source, list);
    const on = Boolean(live()?.enabled);
    setPressed(power, on);
    power.title = bypassTitle(on);
  });
  power.setAttribute("aria-label", "On");
  const remove = button("mx-tog remove", icons.remove, `Remove ${info.name}`, () => {
    close();
    setInserts(source, (source.effects ?? []).filter((fx) => fx.id !== id));
  });
  head.append(title, power, remove);
  const body = el("div", "mx-insert-params");
  const values: ParamValues = { ...effect.params };
  for (const param of info.params) {
    const control = paramControl(param, values, () => {
      const now = live();
      if (!now) return;
      now.params = { ...values };
      sendEffects(source);
    });
    body.append(control.root);
  }
  const mixValues: ParamValues = { mix: Math.round(effect.mix * 100) };
  const mixControl = paramControl({ key: "mix", label: "Mix", kind: "number", min: 0, max: 100, step: 1, unit: "%", default: 100 }, mixValues, () => {
    const now = live();
    if (!now) return;
    now.mix = Number(mixValues.mix) / 100;
    sendEffects(source);
  });
  body.append(mixControl.root);
  if (!info.params.length) body.prepend(el("p", "mx-insert-none", info.about));
  pop.append(head, body);
  document.body.append(pop);
  const place = () => {
    const at = anchor.getBoundingClientRect();
    const box = pop.getBoundingClientRect();
    pop.style.left = `${clamp(at.right + 6, 8, window.innerWidth - box.width - 8)}px`;
    pop.style.top = `${clamp(at.top - 8, 8, window.innerHeight - box.height - 8)}px`;
  };
  place();
  anchor.setAttribute("aria-expanded", "true");
  const onDown = (event: PointerEvent) => {
    const target = event.target as Element;
    // The menus of a choice control float outside the popover.
    if (!pop.contains(target) && !anchor.contains(target) && !target.closest?.(".aw-menu, .aw-pop, .aw-popmenu, .mx-menu, .pop-menu")) close();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    close();
    anchor.focus();
  };
  const close = () => {
    pop.remove();
    anchor.setAttribute("aria-expanded", "false");
    window.removeEventListener("pointerdown", onDown, true);
    window.removeEventListener("keydown", onKey, true);
    if (closeInsert === close) closeInsert = null;
    if (pendingEffects.has(source.id)) sendEffects(source, true);
  };
  window.addEventListener("pointerdown", onDown, true);
  window.addEventListener("keydown", onKey, true);
  closeInsert = close;
}

/** The inserts of a strip: one small row per effect, and "+" for another. */
function insertList(source: AudioSource): HTMLElement {
  const box = el("div", "mx-inserts");
  box.setAttribute("role", "list");
  box.setAttribute("aria-label", `${source.name} effects`);
  for (const effect of source.effects ?? []) {
    const info = effectInfo(effect.effect);
    const label = info?.name ?? effect.effect;
    const row = el("div", `mx-insert${effect.enabled ? "" : " off"}`);
    row.dataset.fx = effect.id;
    row.setAttribute("role", "listitem");
    const power = toggle("power", [icons.power, icons.power], "", effect.enabled ? `${label} is on · click to bypass it` : `${label} is bypassed · click to turn it on`, effect.enabled, () =>
      setInserts(source, (source.effects ?? []).map((fx) => (fx.id === effect.id ? { ...fx, enabled: !fx.enabled } : fx))),
    );
    power.setAttribute("aria-label", `${label} on`);
    const name = button("mx-insert-name", "", `${label} · its settings`, () => openInsert(name, source, effect.id));
    name.setAttribute("aria-haspopup", "dialog");
    name.textContent = label;
    row.append(power, name);
    box.append(row);
  }
  const add = button("mx-insert-add", `${icons.add}<span>Insert</span>`, `Add an effect to ${source.name}`, () => insertMenu(add, source));
  add.setAttribute("aria-haspopup", "menu");
  box.append(add);
  return box;
}

// ---------------------------------------------------------------- views

interface StripParts {
  meter: HTMLCanvasElement;
  clip: HTMLButtonElement;
  syncs: (() => void)[];
  root: HTMLElement;
  id: string;
  source: AudioSource | null;
}

class View {
  readonly root: HTMLElement;
  private body: HTMLElement;
  private note: HTMLElement;
  private strips: StripParts[] = [];
  private key = "";

  /** `only` makes a view of one source: its strip alone, without the head. */
  constructor(
    readonly compact: boolean,
    readonly only: string | null = null,
  ) {
    this.root = el(compact ? "section" : "div", only !== null ? "mx mx-single" : compact ? "mx mx-compact" : "mx mx-full");
    const head = el("div", "mx-head");
    const add = button("mx-add", `${icons.add}<span>Add source</span>`, "Add a device, a program, or everything but a program", () => addMenu(add));
    add.setAttribute("aria-haspopup", "menu");
    this.note = el("span", "mx-note");
    if (compact) head.append(el("span", "dock-label", "Audio"), this.note, add);
    else head.append(add, this.note);
    this.body = el("div", compact ? "mx-list" : "mx-strips");
    if (only !== null) this.root.append(this.body);
    else this.root.append(head, this.body);
  }

  render(): void {
    if (this.only !== null) return this.renderOne(this.only);
    const key = JSON.stringify(mix.sources.map((s) => [s.id, s.kind, s.name, s.ownTrack, s.target, insertsKey(s)])) + loaded;
    const count = mix.sources.length;
    this.note.textContent = !loaded ? "Loading…" : count ? `${count} source${count === 1 ? "" : "s"} · recordings take this mix` : "";
    if (key === this.key) {
      for (const source of mix.sources) this.sync(source);
      return;
    }
    this.key = key;
    this.strips = [];
    this.body.replaceChildren();
    if (loaded && !count) {
      this.body.append(el("p", "mx-empty", "No sources: recordings would be silent. Add one."));
      return;
    }
    for (const source of mix.sources) this.body.append(this.compact ? this.row(source) : this.strip(source));
    if (!this.compact && count) this.body.append(this.master());
  }

  /** The strip of one source, built again only when it changes shape. */
  private renderOne(id: string): void {
    const source = mix.sources.find((s) => s.id === id);
    const key = JSON.stringify(source ? [source.kind, source.name, source.ownTrack, source.target, insertsKey(source)] : null) + loaded;
    if (key === this.key) {
      if (source) this.sync(source);
      return;
    }
    this.key = key;
    this.strips = [];
    this.body.replaceChildren();
    if (source) this.body.append(this.strip(source));
    else if (loaded) this.body.append(el("p", "mx-empty", "This source is not in the mix any more."));
  }

  sync(source: AudioSource): void {
    const strip = this.strips.find((s) => s.id === source.id);
    if (!strip) return;
    strip.source = source;
    for (const sync of strip.syncs) sync();
  }

  paint(): void {
    const soloed = mix.sources.some((s) => s.solo && !s.muted);
    for (const strip of this.strips) {
      const meter = meters.get(strip.id);
      const out = strip.source ? strip.source.muted || (soloed && !strip.source.solo) : false;
      drawMeter(strip.meter, meter, !this.compact, out);
      const clip = Boolean(meter?.clip);
      if (strip.clip.classList.contains("on") !== clip) strip.clip.classList.toggle("on", clip);
    }
  }

  private clipLight(id: string): HTMLButtonElement {
    const node = button("mx-clip", "", "Clip light: lit when the level reached full scale · click to reset", () => {
      const meter = meters.get(id);
      if (meter) {
        meter.clip = false;
        meter.hold = [0, 0];
      }
    });
    return node;
  }

  private parts(source: AudioSource | null, id: string, root: HTMLElement, meter: HTMLCanvasElement, clip: HTMLButtonElement): StripParts {
    const parts: StripParts = { meter, clip, syncs: [], root, id, source };
    this.strips.push(parts);
    return parts;
  }

  private detail(source: AudioSource): string {
    if (source.kind === "app") return `${source.name} · ${source.target} and its child processes`;
    if (source.kind === "exceptApp") return `Everything that plays, except ${source.target}`;
    return `${kindNames[source.kind]} · ${source.target ? source.name : `the default ${source.kind === "output" ? "output, what it plays" : "microphone"}`}`;
  }

  /** A full channel strip: name, pan, meter beside the fader, dB, buttons. */
  private strip(source: AudioSource): HTMLElement {
    const root = el("div", `mx-strip dither k-${source.kind}`);
    root.setAttribute("role", "group");
    root.setAttribute("aria-label", source.name);
    // Head: the kind on a lit tile and the name, on up to two lines.
    const head = el("div", "mx-strip-head");
    const name = el("div", "mx-name");
    name.title = this.detail(source);
    name.append(kindTile(source.kind), el("span", "mx-name-text", source.name));
    // Remove sits in the top right corner of the strip.
    const remove = button("mx-tog remove mx-strip-x", icons.remove, `Remove ${source.name} from the mix`, () => removeSource(source));
    head.append(name, remove);
    // Pan and its value.
    const panRow = el("div", "mx-pan");
    const pan = knob(source, 26);
    const panValue = el("span", "mx-pan-value");
    const own = toggle("own", [icons.track, icons.trackOn], "", "", source.ownTrack, () => toggleOwnTrack(source));
    panRow.append(pan, panValue);
    const meter = el("canvas", "mx-meter");
    meter.setAttribute("aria-hidden", "true");
    const clip = this.clipLight(source.id);
    const level = fader(source, true);
    const travel = el("div", "mx-travel");
    const meterCol = el("div", "mx-meter-col");
    meterCol.append(clip, meter);
    travel.append(meterCol, scale(), level);
    const db = dbField(source);
    // The level in dB beside the own-track switch.
    const dbRow = el("div", "mx-db-row");
    dbRow.append(db, own);
    const mute = toggle("mute", [icons.speaker, icons.speakerOff], "Mute", "Mute: silence this source in the mix and its own track", source.muted, () => setLevel(source, { muted: !source.muted }));
    const solo = toggle("solo", [icons.solo, icons.soloOn], "Solo", "Solo: only soloed sources reach the mix", source.solo, () => setLevel(source, { solo: !source.solo }));
    const buttons = el("div", "mx-buttons");
    buttons.append(mute, solo);
    root.append(head, insertList(source), panRow, travel, dbRow, buttons);
    const parts = this.parts(source, source.id, root, meter, clip);
    parts.syncs.push(
      (level as HTMLElement & { sync: () => void }).sync,
      (pan as HTMLElement & { sync: () => void }).sync,
      (db as HTMLInputElement & { sync: () => void }).sync,
      () => {
        const s = parts.source ?? source;
        panValue.textContent = panText(s.pan);
        setPressed(mute, s.muted);
        setPressed(solo, s.solo);
        setPressed(own, s.ownTrack);
        own.title = s.ownTrack
          ? "Separate track: on · when you record, this source also gets its own new track, split from the mix"
          : "Separate track: off · turn on to give this source its own new track when you record, split from the mix";
        own.setAttribute("aria-label", "Own track");
        root.classList.toggle("is-muted", s.muted);
      },
    );
    for (const sync of parts.syncs) sync();
    return root;
  }

  /** The master strip: the sum, after the clipping guard. */
  private master(): HTMLElement {
    const root = el("div", "mx-strip mx-master dither");
    const head = el("div", "mx-strip-head");
    const name = el("div", "mx-name");
    name.title = "The whole mix, as it is written";
    name.append(el("span", "mx-name-text", "Master"));
    head.append(name);
    const meter = el("canvas", "mx-meter wide");
    const clip = this.clipLight("master");
    const travel = el("div", "mx-travel");
    const meterCol = el("div", "mx-meter-col wide");
    meterCol.append(clip, meter);
    const meterScale = el("div", "mx-scale meter");
    meterScale.setAttribute("aria-hidden", "true");
    for (const db of [0, -6, -12, -18, -30, -45, -60]) {
      const mark = el("span", db === 0 ? "zero" : "", String(Math.abs(db)));
      mark.style.bottom = `calc(${(((db - METER_FLOOR) / -METER_FLOOR) * 100).toFixed(2)}% - 6px)`;
      meterScale.append(mark);
    }
    travel.append(meterCol, meterScale);
    root.append(head, el("div", "mx-inserts-spacer"), el("div", "mx-pan-spacer"), travel, el("div", "mx-master-foot", "dBFS"), el("div", "mx-buttons-spacer"));
    this.parts(null, "master", root, meter, clip);
    return root;
  }

  /** A compact row: name and buttons, the stereo meter, the fader. */
  private row(source: AudioSource): HTMLElement {
    const root = el("div", `mx-row k-${source.kind}`);
    root.setAttribute("role", "group");
    root.setAttribute("aria-label", source.name);
    const top = el("div", "mx-row-top");
    const name = el("div", "mx-name");
    name.title = this.detail(source);
    name.append(kindTile(source.kind), el("span", "mx-name-text", source.name));
    const db = dbField(source);
    const pan = knob(source, 20);
    const mute = toggle("mute", [icons.speaker, icons.speakerOff], "Mute", "Mute: silence this source in the mix and its own track", source.muted, () => setLevel(source, { muted: !source.muted }));
    const solo = toggle("solo", [icons.solo, icons.soloOn], "Solo", "Solo: only soloed sources reach the mix", source.solo, () => setLevel(source, { solo: !source.solo }));
    const more = button("mx-tog more", icons.more, `More for ${source.name}`, () =>
      popMenu(more, () => [
        { label: source.ownTrack ? "Own track: on" : "Own track: off", hint: "save alone too", icon: icons.track, run: () => toggleOwnTrack(source) },
        { label: "Pan center", run: () => setLevel(source, { pan: 0 }) },
        { label: "Level 0 dB", run: () => setLevel(source, { gainDb: 0 }) },
        "-",
        { label: `Remove ${source.name}`, icon: icons.remove, run: () => removeSource(source) },
      ]),
    );
    more.setAttribute("aria-haspopup", "menu");
    top.append(name, db, pan, mute, solo, more);
    const meterLine = el("div", "mx-meter-line");
    const meter = el("canvas", "mx-meter h");
    meter.setAttribute("aria-hidden", "true");
    const clip = this.clipLight(source.id);
    meterLine.append(meter, clip);
    const level = fader(source, false);
    root.append(top, meterLine, level);
    if (source.ownTrack) name.append(el("span", "mx-badge", "track"));
    const parts = this.parts(source, source.id, root, meter, clip);
    parts.syncs.push(
      (level as HTMLElement & { sync: () => void }).sync,
      (pan as HTMLElement & { sync: () => void }).sync,
      (db as HTMLInputElement & { sync: () => void }).sync,
      () => {
        const s = parts.source ?? source;
        setPressed(mute, s.muted);
        setPressed(solo, s.solo);
        root.classList.toggle("is-muted", s.muted);
      },
    );
    for (const sync of parts.syncs) sync();
    return root;
  }
}

// ---------------------------------------------------------------- the API

/** Starts the mixer: loads the mix and listens for meters and own tracks. */
export function setupMixer(programBridge: Bridge, programSay: (text: string, tone?: "" | "good" | "bad") => void): void {
  if (bridge) return;
  bridge = programBridge;
  say = programSay;
  bridge.on("mixer", onUpdate);
  void load();
  requestAnimationFrame(frame);
}

function view(compact: boolean): HTMLElement {
  let found = views.find((one) => one.compact === compact && one.only === null);
  if (!found) {
    found = new View(compact);
    views.push(found);
    found.render();
  }
  return found.root;
}

/** The live strip of one source, as the Mixer shows it: meters, fader, pan,
 * Mute and Solo, on its Dot Glow. The same element for the same id; it keeps
 * updating while it is on screen, and turns the meters on like the console. */
export function sourceStrip(id: string): HTMLElement {
  let found = views.find((one) => one.only === id);
  if (!found) {
    found = new View(false, id);
    views.push(found);
    found.render();
  }
  return found.root;
}

/** The full console, for the Mixer tab of the audio screen. Always the same element. */
export function mixerPanel(): HTMLElement {
  return view(false);
}

/** The compact list, for the Audio box of the video Source tab. Always the same element. */
export function compactMixer(): HTMLElement {
  return view(true);
}

/** Own-track files of a recording that just ended. */
export function onMixerTracks(listener: (mode: "audio" | "video", tracks: MixerTrack[]) => void): void {
  trackListeners.add(listener);
}

/** Called after the mix changes. */
export function onMixChange(listener: () => void): void {
  changeListeners.add(listener);
}

/**
 * Changes the gain or the mute of one source from elsewhere (the video
 * editor's Source viewer): the mixer's state and its views follow, and the
 * change goes live as a fader move does. Answers the source as it is now.
 */
export function setSourceLevel(id: string, gainDb: number, muted: boolean, pan?: number): AudioSource | null {
  const source = mix.sources.find((one) => one.id === id);
  if (!source) return null;
  setLevel(source, pan === undefined ? { gainDb, muted } : { gainDb, muted, pan });
  return source;
}

/** The sources of the mix as the mixer holds them; empty until it has loaded. */
export function mixSources(): readonly AudioSource[] {
  return mix.sources;
}

/** A short name of the mix, for a button: one source by name, or a count. */
export function mixSummary(): string {
  const sources = mix.sources;
  if (!loaded) return "Mixer";
  if (!sources.length) return "No sources";
  if (sources.length === 1) return sources[0]!.name;
  return `${sources[0]!.name} +${sources.length - 1}`;
}

/** How many sources the mix has, or null before it loads. */
export function mixSourceCount(): number | null {
  return loaded ? mix.sources.length : null;
}

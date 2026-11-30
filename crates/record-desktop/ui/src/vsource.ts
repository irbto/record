// What the Source viewer shows: a file of the media pool, or a capture
// source on its own (a display, the region, or a camera, video file or web
// page of the live scene, without the other layers), or an audio source of
// the mixer as big meters and its recent sound. A dropdown at the foot of the
// viewer picks one, with live level bars beside the audio sources so the one
// that makes sound shows at a glance. The pick is remembered.

import { mixSources as mixerSources, sourceStrip } from "./audio-mixer";
import { StereoHistory, drawStereoWave } from "./audio-viz";
import { importPaths } from "./vpool";
import type { Monitor, Region } from "./types";
import { frameOf } from "./media";
import { drawLayerAt, drawNow, placeOf, profile, type Layer } from "./scene";
import { baseName, dirty, ed } from "./vstate";

export type SourcePick = { kind: "media" } | { kind: "display"; index: number } | { kind: "region" } | { kind: "layer"; id: string } | { kind: "audio"; id: string };

const storeKey = "record.video.sourcePick";
const recentKey = "record.video.recentSources";

function read<T>(key: string, fallback: T): T {
  try {
    const text = localStorage.getItem(key);
    return text ? (JSON.parse(text) as T) : fallback;
  } catch {
    return fallback;
  }
}
function keep(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Kept for this run only.
  }
}

export const sources = {
  pick: read<SourcePick>(storeKey, { kind: "media" }),
  /** Draw a scene source with its filters, as the recording has it. */
  filters: false,
  recent: read<string[]>(recentKey, []),
};

/** A file opened in the source viewer joins the recent ones, and becomes the pick. */
export function noteMedia(path: string): void {
  sources.recent = [path, ...sources.recent.filter((one) => one !== path)].slice(0, 8);
  keep(recentKey, sources.recent);
  setPick({ kind: "media" });
}

export function setPick(pick: SourcePick): void {
  sources.pick = pick;
  keep(storeKey, pick);
  picture = null;
  pictureKey = "";
  if (pick.kind === "audio") history.clear();
  dirty("viewer", "chrome");
  ensureLoop();
}

export const capturePick = () => sources.pick.kind !== "media";

// ---- Capture sources. ----

const monitorsOf = (): Monitor[] => ed.host.monitors?.() ?? [];
const regionOf = (): Region | null => ed.host.region?.() ?? null;
const sceneLayers = (): Layer[] => {
  try {
    return profile().layers.filter((layer) => layer.kind === "camera" || layer.kind === "video" || layer.kind === "browser");
  } catch {
    return [];
  }
};

/** The part of the desktop a display or the region pick shows. */
function captureBox(): Region | null {
  const pick = sources.pick;
  if (pick.kind === "display") return monitorsOf().find((one) => one.index === pick.index) ?? null;
  if (pick.kind === "region") return regionOf();
  return null;
}

let picture: ImageBitmap | null = null;
let pictureKey = "";
let polling = false;

/** Takes a clean picture of the display or the region: no layers, no shading, no handles. */
async function pollCapture(): Promise<void> {
  const box = captureBox();
  if (polling || !box || ed.viewer !== "source" || !ed.host.shown() || document.hidden) return;
  polling = true;
  const key = `${box.left},${box.top},${box.width},${box.height}`;
  try {
    const next = await createImageBitmap(await ed.host.bridge.monitorPreview({ left: box.left, top: box.top, width: box.width, height: box.height }));
    if (captureBox() && key === `${captureBox()!.left},${captureBox()!.top},${captureBox()!.width},${captureBox()!.height}`) {
      picture?.close();
      picture = next;
      pictureKey = key;
      dirty("viewer");
    } else next.close();
  } catch {
    // The next poll tries again.
  }
  polling = false;
}

// ---- Audio sources. ----

interface Meter {
  peak: [number, number];
  hold: [number, number];
  holdAt: [number, number];
}
const meters = new Map<string, Meter>();
/** The recent sound of the picked audio source, drawn as the audio screen draws a track. */
const history = new StereoHistory(8);
let mixSources: import("./types").AudioSource[] = [];
let mixLoaded = false;
let monitoring = false;

async function loadMix(): Promise<void> {
  // The mixer's own state when it has one, so a change here and there agree.
  const held = mixerSources();
  if (held.length) {
    mixSources = [...held];
    mixLoaded = true;
    return;
  }
  try {
    mixSources = (await ed.host.bridge.getAudioMix()).sources;
    mixLoaded = true;
  } catch {
    mixSources = [];
  }
}

function meterOf(id: string): Meter {
  let meter = meters.get(id);
  if (!meter) meters.set(id, (meter = { peak: [0, 0], hold: [0, 0], holdAt: [0, 0] }));
  return meter;
}

function onMixer(update: import("./types").MixerUpdate): void {
  if (update.kind !== "levels") return;
  const now = performance.now();
  for (const level of update.levels) {
    const meter = meterOf(level.id);
    for (const side of [0, 1] as const) {
      const peak = level.peak[side] ?? 0;
      meter.peak[side] = Math.max(meter.peak[side], peak);
      if (peak >= meter.hold[side]) {
        meter.hold[side] = peak;
        meter.holdAt[side] = now;
      }
    }
    if (sources.pick.kind === "audio" && level.id === sources.pick.id) {
      const side = (index: 0 | 1) => ({ lo: -(level.peak[index] ?? 0), hi: level.peak[index] ?? 0, rms: level.rms[index] ?? 0 });
      history.push(now / 1000, side(0), side(1));
    }
  }
}

let lastFall = performance.now();
function fall(now: number): void {
  const factor = 10 ** (-(24 * Math.min(0.1, (now - lastFall) / 1000)) / 20);
  lastFall = now;
  for (const meter of meters.values()) {
    for (const side of [0, 1] as const) {
      meter.peak[side] *= factor;
      if (now - meter.holdAt[side] > 1500) meter.hold[side] *= factor;
    }
  }
}

/** Meters run while an audio source shows here or the dropdown is open. */
function setMonitor(on: boolean): void {
  if (on === monitoring) return;
  monitoring = on;
  void ed.host.bridge.setAudioMonitor(on).catch(() => (monitoring = false));
}

const meterPos = (level: number) => {
  if (level <= 0) return 0;
  const db = 20 * Math.log10(level);
  return Math.max(0, Math.min(1, (db + 60) / 60));
};

function drawMeterBars(g: CanvasRenderingContext2D, meter: Meter | undefined, x: number, y: number, w: number, h: number, upright: boolean): void {
  const styles = getComputedStyle(document.documentElement);
  const green = styles.getPropertyValue("--green").trim() || "#48d693";
  const amber = styles.getPropertyValue("--amber").trim() || "#f4b749";
  const red = styles.getPropertyValue("--red").trim() || "#f74b67";
  for (const side of [0, 1] as const) {
    const level = meterPos(meter?.peak[side] ?? 0);
    const hold = meterPos(meter?.hold[side] ?? 0);
    const color = level > 0.95 ? red : level > 0.8 ? amber : green;
    g.fillStyle = "rgb(255 255 255 / 0.06)";
    if (upright) {
      const bw = (w - 4) / 2;
      const bx = x + side * (bw + 4);
      g.fillRect(bx, y, bw, h);
      g.fillStyle = color;
      g.fillRect(bx, y + h * (1 - level), bw, h * level);
      g.fillStyle = "#fff";
      if (hold > 0.01) g.fillRect(bx, y + h * (1 - hold), bw, 2);
    } else {
      const bh = (h - 2) / 2;
      const by = y + side * (bh + 2);
      g.fillRect(x, by, w, bh);
      g.fillStyle = color;
      g.fillRect(x, by, w * level, bh);
      g.fillStyle = "#fff";
      if (hold > 0.01) g.fillRect(x + w * hold - 1, by, 2, bh);
    }
  }
}

// ---- Painting the viewer. ----

function contain(g: CanvasRenderingContext2D, image: CanvasImageSource, iw: number, ih: number, width: number, height: number): void {
  const k = Math.min(width / iw, height / ih);
  g.imageSmoothingQuality = "high";
  g.drawImage(image, (width - iw * k) / 2, (height - ih * k) / 2, iw * k, ih * k);
}

let filtered: HTMLCanvasElement | null = null;

/** Draws the picked capture or audio source. Answers false for a media pick. */
export function paintPicked(g: CanvasRenderingContext2D, width: number, height: number): boolean {
  const pick = sources.pick;
  if (pick.kind === "media") return false;
  g.fillStyle = "#07090c";
  g.fillRect(0, 0, width, height);
  const note = (text: string) => {
    g.fillStyle = "#7e8b9e";
    g.font = "12px Segoe UI, system-ui, sans-serif";
    g.textAlign = "center";
    g.fillText(text, width / 2, height / 2);
    g.textAlign = "start";
  };
  if (pick.kind === "display" || pick.kind === "region") {
    const box = captureBox();
    if (!box) note(pick.kind === "region" ? "No region is picked yet" : "This display is not connected");
    else if (picture && pictureKey === `${box.left},${box.top},${box.width},${box.height}`) contain(g, picture, picture.width, picture.height, width, height);
    else note("Loading the picture…");
    return true;
  }
  if (pick.kind === "layer") {
    const layer = sceneLayers().find((one) => one.id === pick.id);
    if (!layer) {
      note("This source is not in the scene any more");
      return true;
    }
    const frame = frameOf(layer, performance.now());
    if (!frame) {
      note(layer.visible ? "Waiting for the source…" : "Turn the layer on in Live to see it");
      return true;
    }
    if (!sources.filters) contain(g, frame.source, frame.width, frame.height, width, height);
    else {
      // With filters: the layer drawn alone as the recording draws it, then its own rectangle.
      const box = { x: 0, y: 0, width: 1920, height: 1080 };
      filtered ??= document.createElement("canvas");
      filtered.width = box.width;
      filtered.height = box.height;
      const f = filtered.getContext("2d")!;
      f.clearRect(0, 0, box.width, box.height);
      drawLayerAt(f, { ...layer, visible: true }, box, drawNow());
      const place = placeOf(layer, box);
      const k = Math.min(width / Math.max(1, place.width), height / Math.max(1, place.height));
      g.drawImage(filtered, place.x, place.y, place.width, place.height, (width - place.width * k) / 2, (height - place.height * k) / 2, place.width * k, place.height * k);
    }
    return true;
  }
  // An audio source: its own view over the canvas, drawn in the loop.
  return true;
}

// ---- The audio view: the audio screen's wave and meters, and a recorder. ----

let audioView: { root: HTMLElement; name: HTMLElement; state: HTMLElement; wave: HTMLCanvasElement; strip: HTMLElement } | null = null;
/** True while a recording that this view started runs; then the paths it saved. */
let ours = false;
let savedHere: string[] = [];
/** The newest file this view recorded, for its Edit action. */
let lastSaved: string | null = null;

function ensureAudioView(): NonNullable<typeof audioView> {
  if (audioView) return audioView;
  const { h } = ed.host;
  const name = h("b", { className: "vsa-name" });
  const state = h("span", { className: "vsa-state" });
  const wave = h("canvas", { className: "vsa-wave" });
  // The level, gain, pan, Mute and Solo: the Mixer's own strip of this source.
  const strip = h("div", { className: "vsa-strip" });
  const root = h("div", { className: "vsa", hidden: true }, h("div", { className: "vsa-head" }, name, state), h("div", { className: "vsa-body" }, wave, strip));
  document.querySelector("#video .stage")?.append(root);
  audioView = { root, name, state, wave, strip };
  return audioView;
}

const recorder = () => ed.host.audio;
const recording = () => (recorder()?.phase() ?? "idle") !== "idle";
const two = (value: number) => String(Math.floor(value)).padStart(2, "0");
const clock = (seconds: number) => `${two(seconds / 3600)}:${two((seconds / 60) % 60)}:${two(seconds % 60)}`;

/** Draws the audio view, or hides it when another source shows. */
function paintAudioView(now: number): void {
  const showing = ed.viewer === "source" && ed.host.shown() && sources.pick.kind === "audio";
  if (!showing) {
    if (audioView) audioView.root.hidden = true;
    return;
  }
  const view = ensureAudioView();
  view.root.hidden = false;
  const pick = sources.pick as { kind: "audio"; id: string };
  const source = mixSources.find((one) => one.id === pick.id);
  const strip = sourceStrip(pick.id);
  if (strip.parentElement !== view.strip) view.strip.replaceChildren(strip);
  const text = source ? `${source.name}${source.muted ? " · muted" : ""}` : mixLoaded ? "This audio source is not in the mix" : "Loading the mixer…";
  if (view.name.textContent !== text) view.name.textContent = text;
  const phase = recorder()?.phase() ?? "idle";
  const status = !recording() ? (history.size ? "" : "No sound yet") : ours ? `${phase === "paused" ? "Paused" : "Recording"} · ${clock(recorder()!.seconds())}` : `An audio recording runs · ${clock(recorder()!.seconds())}`;
  if (view.state.textContent !== status) view.state.textContent = status;
  view.state.classList.toggle("rec", recording() && phase === "rec");
  drawStereoWave(view.wave, history, { now: now / 1000, muted: source?.muted, recording: ours && recording() });
  const timer = document.getElementById("vsa-clock");
  if (timer && recording()) timer.textContent = clock(recorder()!.seconds());
}

/** What the recorder does now, for the foot of the viewer to rebuild when it changes. */
export function recordKey(): string {
  return `${recorder()?.phase() ?? "none"}|${ours}|${lastSaved ?? ""}`;
}

/** Records only the picked source; the file lands in the media pool. */
function recordPicked(): void {
  const pick = sources.pick;
  const audio = recorder();
  if (pick.kind !== "audio" || !audio || recording()) return;
  ours = true;
  savedHere = [];
  history.clear();
  audio.start([pick.id]);
  dirty("chrome");
}

function onSound(update: import("./types").SoundUpdate): void {
  if (!ours) return;
  if (update.kind === "saved") savedHere.push(update.path);
  else if (update.kind === "stopped") {
    ours = false;
    const paths = update.discarded || update.error ? [] : savedHere;
    savedHere = [];
    if (paths.length) {
      lastSaved = paths[paths.length - 1]!;
      void importPaths(paths).then(() => ed.host.say(`Recorded ${baseName(lastSaved!)} · it is in the media pool`, "good"));
    }
    dirty("chrome");
  }
}
/** The name of the pick, for the head of the viewer. */
export function pickName(): string {
  const pick = sources.pick;
  if (pick.kind === "display") {
    const one = monitorsOf().find((monitor) => monitor.index === pick.index);
    return one ? `Display ${pick.index + 1} · ${one.width} × ${one.height}${one.primary ? " · primary" : ""}` : `Display ${pick.index + 1}`;
  }
  if (pick.kind === "region") {
    const region = regionOf();
    return region ? `Region · ${region.width} × ${region.height}` : "Region";
  }
  if (pick.kind === "layer") {
    const layer = sceneLayers().find((one) => one.id === pick.id);
    return layer ? `${layer.name} · ${layer.kind === "camera" ? "camera" : layer.kind === "video" ? "video file" : "web page"}${sources.filters ? " · with filters" : ""}` : "Scene source";
  }
  if (pick.kind === "audio") return mixSources.find((one) => one.id === pick.id)?.name ?? "Audio source";
  return "";
}

// ---- The loop that keeps live sources moving. ----

let looping = 0;
let pollTimer = 0;

function ensureLoop(): void {
  if (!looping) looping = requestAnimationFrame(loop);
  if (!pollTimer) pollTimer = window.setInterval(() => void pollCapture(), 200);
}

function loop(now: number): void {
  looping = 0;
  fall(now);
  paintAudioView(now);
  const showing = ed.viewer === "source" && ed.host.shown() && capturePick();
  const wantsMeters = (showing && sources.pick.kind === "audio") || popOpen();
  setMonitor(wantsMeters);
  if (showing && (sources.pick.kind === "layer" || sources.pick.kind === "audio")) dirty("viewer");
  if (popOpen()) paintRowMeters();
  if (showing || popOpen()) looping = requestAnimationFrame(loop);
  else {
    window.clearInterval(pollTimer);
    pollTimer = 0;
  }
}

// ---- The dropdown. ----

interface Row {
  pick: SourcePick;
  group: string;
  name: string;
  sub: string;
  icon: string;
  audio?: string;
}

const icons: Record<string, string> = {
  file: "M3.5 1.5h6l3 3v10h-9z M9.5 1.5v3h3",
  display: "M1.5 2.5h13v9h-13z M5.5 14h5 M8 11.5V14",
  region: "M2 5V2h3 M11 2h3v3 M14 11v3h-3 M5 14H2v-3",
  camera: "M1.5 4.5h9v7h-9z M10.5 7l4-2v6l-4-2",
  video: "M2 3h12v10H2z M6.5 5.5v5l4-2.5z",
  browser: "M8 1.5a6.5 6.5 0 1 1 0 13 6.5 6.5 0 0 1 0-13z M1.5 8h13 M8 1.5c2.2 2 2.2 11 0 13 M8 1.5c-2.2 2-2.2 11 0 13",
  audio: "M2 9v-2 M5 11V5 M8 13V3 M11 11V5 M14 9V7",
};
const svgOf = (name: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${icons[name] ?? icons.file}"/></svg>`;

function rows(): Row[] {
  const out: Row[] = [];
  const media = [ed.source.path, ...sources.recent].filter((one, index, all): one is string => Boolean(one) && all.indexOf(one) === index).slice(0, 8);
  for (const path of media) {
    const item = ed.media.get(path);
    out.push({ pick: { kind: "media" }, group: "Media pool", name: item?.name ?? baseName(path), sub: item ? (item.kind === "audio" ? "sound" : `${item.width}×${item.height}`) : "", icon: "file", audio: undefined });
    (out[out.length - 1] as Row & { path?: string }).path = path;
  }
  for (const monitor of monitorsOf()) out.push({ pick: { kind: "display", index: monitor.index }, group: "Capture", name: `Display ${monitor.index + 1}`, sub: `${monitor.width}×${monitor.height}${monitor.primary ? " · primary" : ""}`, icon: "display" });
  const region = regionOf();
  if (region) out.push({ pick: { kind: "region" }, group: "Capture", name: "Region", sub: `${region.width}×${region.height}`, icon: "region" });
  for (const layer of sceneLayers()) out.push({ pick: { kind: "layer", id: layer.id }, group: "Capture", name: layer.name, sub: layer.kind === "camera" ? "camera" : layer.kind === "video" ? "video file" : "web page", icon: layer.kind === "browser" ? "browser" : layer.kind });
  for (const source of mixSources) out.push({ pick: { kind: "audio", id: source.id }, group: "Audio", name: source.name, sub: source.muted ? "muted" : `${source.gainDb >= 0 ? "+" : ""}${source.gainDb.toFixed(1)} dB`, icon: "audio", audio: source.id });
  return out;
}

const samePick = (a: SourcePick, b: SourcePick, path?: string): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === "media") return path === undefined || path === ed.source.path;
  if (a.kind === "display" && b.kind === "display") return a.index === b.index;
  if (a.kind === "layer" && b.kind === "layer") return a.id === b.id;
  if (a.kind === "audio" && b.kind === "audio") return a.id === b.id;
  return a.kind === "region";
};

let pop: HTMLElement | null = null;
let rowMeters: { canvas: HTMLCanvasElement; id: string }[] = [];
const popOpen = () => pop !== null;

function closePicker(): void {
  pop?.remove();
  pop = null;
  rowMeters = [];
  document.removeEventListener("pointerdown", outside, true);
}

function outside(event: PointerEvent): void {
  if (pop && !pop.contains(event.target as Node) && !(event.target as Element).closest?.(".vsrc-button")) closePicker();
}

function paintRowMeters(): void {
  for (const one of rowMeters) {
    const canvas = one.canvas;
    const ratio = window.devicePixelRatio || 1;
    if (canvas.width !== 48 * ratio) {
      canvas.width = 48 * ratio;
      canvas.height = 10 * ratio;
    }
    const g = canvas.getContext("2d")!;
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    g.clearRect(0, 0, 48, 10);
    drawMeterBars(g, meters.get(one.id), 0, 0, 48, 10, false);
  }
}

function choose(row: Row & { path?: string }): void {
  closePicker();
  if (row.pick.kind === "media" && row.path) {
    // The media pool's file: the source viewer opens it.
    document.dispatchEvent(new CustomEvent("record:openSource", { detail: row.path }));
    setPick({ kind: "media" });
    return;
  }
  setPick(row.pick);
  ed.host.render();
}

function openPicker(anchor: HTMLElement): void {
  if (pop) {
    closePicker();
    return;
  }
  const { h } = ed.host;
  void loadMix().then(() => pop && fill());
  const filter = h("input", { type: "search", className: "vsrc-filter", placeholder: "Find a source", spellcheck: false });
  filter.setAttribute("aria-label", "Find a source");
  const list = h("div", { className: "vsrc-list", role: "listbox" });
  const withFilters = h("label", { className: "vsrc-opt" }, h("input", { type: "checkbox", checked: sources.filters }), h("span", { textContent: "Scene sources with their filters" }));
  withFilters.querySelector("input")!.addEventListener("change", (event) => {
    sources.filters = (event.target as HTMLInputElement).checked;
    dirty("viewer");
  });
  pop = h("div", { className: "vsrc-pop", role: "dialog" }, filter, list, withFilters);
  pop.setAttribute("aria-label", "Sources");
  let active = 0;
  let shown: (Row & { path?: string })[] = [];
  const fill = () => {
    const query = filter.value.trim().toLowerCase();
    shown = rows().filter((row) => !query || `${row.name} ${row.sub} ${row.group}`.toLowerCase().includes(query));
    active = Math.min(active, Math.max(0, shown.length - 1));
    const current = shown.findIndex((row) => samePick(row.pick, sources.pick, row.path));
    if (!query && current >= 0) active = current;
    rowMeters = [];
    list.replaceChildren();
    let group = "";
    shown.forEach((row, index) => {
      if (row.group !== group) {
        group = row.group;
        list.append(h("div", { className: "vsrc-head", textContent: group }));
      }
      const icon = h("span", { className: "vsrc-ic" });
      icon.innerHTML = svgOf(row.icon);
      const item = h("button", { type: "button", className: `vsrc-row${index === active ? " active" : ""}${samePick(row.pick, sources.pick, row.path) ? " on" : ""}`, role: "option" }, icon, h("span", { className: "vsrc-name", textContent: row.name }), h("span", { className: "vsrc-sub", textContent: row.sub }));
      if (row.audio) {
        const meter = h("canvas", { className: "vsrc-meter" });
        item.append(meter);
        rowMeters.push({ canvas: meter, id: row.audio });
      }
      item.addEventListener("click", () => choose(row));
      item.addEventListener("pointerenter", () => {
        active = index;
        for (const [at, one] of [...list.querySelectorAll(".vsrc-row")].entries()) one.classList.toggle("active", at === active);
      });
      list.append(item);
    });
    if (!shown.length) list.append(h("div", { className: "vsrc-empty", textContent: "No source matches" }));
    list.querySelector(".vsrc-row.active")?.scrollIntoView({ block: "nearest" });
  };
  filter.addEventListener("input", () => {
    active = 0;
    fill();
  });
  filter.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      active = (active + (event.key === "ArrowDown" ? 1 : shown.length - 1)) % Math.max(1, shown.length);
      for (const [at, one] of [...list.querySelectorAll(".vsrc-row")].entries()) one.classList.toggle("active", at === active);
      list.querySelector(".vsrc-row.active")?.scrollIntoView({ block: "nearest" });
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = shown[active];
      if (row) choose(row);
    } else if (event.key === "Escape") {
      event.preventDefault();
      closePicker();
      anchor.focus();
    }
  });
  document.body.append(pop);
  fill();
  const box = anchor.getBoundingClientRect();
  const height = pop.offsetHeight;
  pop.style.left = `${Math.round(Math.max(4, Math.min(box.left, window.innerWidth - pop.offsetWidth - 4)))}px`;
  pop.style.top = `${Math.round(box.top - height - 6 > 4 ? box.top - height - 6 : box.bottom + 6)}px`;
  document.addEventListener("pointerdown", outside, true);
  filter.focus();
  ensureLoop();
}

/** The button that opens the dropdown, for the foot of the viewer. */
export function pickerButton(): HTMLElement {
  const { h } = ed.host;
  const pick = sources.pick;
  const icon = pick.kind === "media" ? "file" : pick.kind === "layer" ? (sceneLayers().find((one) => one.id === pick.id)?.kind ?? "camera") : pick.kind;
  const name = pick.kind === "media" ? (ed.source.path ? (ed.media.get(ed.source.path)?.name ?? baseName(ed.source.path)) : "Pick a source") : pickName();
  const button = h("button", { type: "button", className: "vsrc-button", title: "Pick what the Source viewer shows: a file, a display, a scene source or an audio source" });
  button.innerHTML = `${svgOf(icon === "browser" ? "browser" : icon)}<span></span><svg class="caret" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.5l3 3 3-3"/></svg>`;
  button.querySelector("span")!.textContent = name;
  button.setAttribute("aria-haspopup", "listbox");
  button.addEventListener("click", () => openPicker(button));
  return button;
}

/** The recorder of the picked audio source, for the foot of the viewer. Its
 * levels are on the Mixer strip in the view itself. */
export function audioControls(): HTMLElement | null {
  const pick = sources.pick;
  if (pick.kind !== "audio") return null;
  if (!mixSources.some((one) => one.id === pick.id)) return null;
  const { h } = ed.host;
  return h("div", { className: "group vsrc-audio" }, ...recordControls());
}

/**
 * The recorder of the audio view, as the audio screen's transport has it: the
 * round record button; while this view records, pause and stop with the
 * clock. Another audio recording that runs shows its clock instead, so no
 * second one starts. After a take, Edit opens it in the audio workspace.
 */
function recordControls(): HTMLElement[] {
  const { h } = ed.host;
  const audio = recorder();
  if (!audio) return [];
  const round = (className: string, title: string, inner: string, run: () => void, enabled = true) => {
    const button = h("button", { type: "button", className: `round ${className}`, title, disabled: !enabled });
    button.setAttribute("aria-label", title.split(" · ")[0]!);
    button.innerHTML = inner;
    button.addEventListener("click", run);
    return button;
  };
  const core = '<span class="core" aria-hidden="true"></span>';
  const phase = audio.phase();
  if (phase === "idle") {
    const parts: HTMLElement[] = [round("big record", "Record this source on its own · the take goes to the media pool", core, recordPicked)];
    if (lastSaved) {
      const path = lastSaved;
      const edit = h("button", { type: "button", className: "lbutton", textContent: "Edit take", title: `Open ${baseName(path)} in the audio editor` });
      edit.addEventListener("click", () => ed.host.editAudio?.(path));
      parts.push(edit);
    }
    return [h("div", { className: "group vsrc-rec" }, ...parts)];
  }
  const time = h("span", { className: `vsa-clock${phase === "rec" ? " rec" : ""}`, id: "vsa-clock", textContent: clock(audio.seconds()) });
  if (!ours) return [h("div", { className: "group vsrc-rec" }, h("span", { className: "vsa-other", textContent: "System audio records" }), time)];
  const paused = phase === "paused";
  const pause = '<svg class="deck-ic solid" viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 3h2.5v10H4.5zM9 3h2.5v10H9z"/></svg>';
  const resume = '<svg class="deck-ic solid" viewBox="0 0 16 16" aria-hidden="true"><path d="M5 2.5l8.5 5.5L5 13.5z"/></svg>';
  return [
    h(
      "div",
      { className: "group vsrc-rec" },
      round(paused ? "pause resume" : "pause", paused ? "Resume" : "Pause", paused ? resume : pause, () => audio.pause(), phase === "rec" || paused),
      round(`big stop ${phase}`, "Stop and save · the take goes to the media pool", phase === "countdown" ? `<span class="count" aria-hidden="true">…</span>` : core, () => audio.stop(), phase !== "saving"),
      time,
    ),
  ];
}

export function setupSources(): void {
  ed.host.bridge.on("mixer", onMixer);
  ed.host.bridge.on("sound", onSound);
  void loadMix();
  ensureLoop();
}

// The dialogs of the audio workspace: one generic, compact dialog that shows
// any effect, generator or analyser of the catalogue from its parameters;
// the EQ curve editor; the graphic EQ sliders; the presets; the analysis
// results with a spectrum plot; the audio setup popover; a small menu for
// the track headers; and a confirm box. They sit in the page under the
// title bar, which stays usable.

import { confirmDialog } from "./confirm";
import { biquad, chainDb, type Biquad, type BiquadType } from "./audio-dsp";
import { defaults, type CurvePoint, type EffectInfo, type Param, type ParamValues } from "./audio-effects";
import type { MenuEntry } from "./menu";
import type { AudioAnalysis, AudioDevice, AudioEdit, AudioSpan, Bridge } from "./types";

export interface DialogHost {
  bridge: Bridge;
  say(text: string, tone?: "" | "good" | "bad"): void;
  rate: number;
  /** The selected range of the audio tracks, or null without a range. */
  span(): AudioSpan | null;
  spectral(): { low: number; high: number } | null;
  selectionSeconds(): number;
  /** Where a generator writes: a track (or null for a new one), a frame, and the frames it replaces. */
  generateTarget(): { track: number | null; at: number; frames?: number };
  /** Applies an edit through the workspace. True when it worked. */
  apply(edit: AudioEdit): Promise<true | string>;
  addMarks(marks: number[], title: string): Promise<void>;
  deviceChosen?(name: string): void;
  /** Puts a live effect into the chain of the focused track, instead of applying it once. */
  addToChain?(info: EffectInfo, values: ParamValues): void;
}

const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const reason = (error: unknown) => (typeof error === "string" ? error : error instanceof Error ? error.message : String(error));

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function btn(className: string, text: string, title: string, run: () => void): HTMLButtonElement {
  const node = el("button", className, text);
  node.type = "button";
  if (title) node.title = title;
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

const hzText = (hz: number) => (hz >= 1000 ? `${Number((hz / 1000).toFixed(hz >= 10000 ? 1 : 2))}k` : `${Math.round(hz)}`);

// ---------------------------------------------------------------- modal frame

/** A modal panel under the title bar. Esc closes it; the caller gets the parts. */
function modal(title: string, tone: string, wide = false): { shade: HTMLElement; panel: HTMLElement; body: HTMLElement; foot: HTMLElement; close: () => void; onClose: (fn: () => void) => void } {
  const top = Math.max(0, document.querySelector(".titlebar")?.getBoundingClientRect().bottom ?? 0);
  const shade = el("div", "aw-modal");
  shade.style.top = `${top}px`;
  const panel = el("div", `panel ${tone} aw-dialog${wide ? " wide" : ""}`);
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.setAttribute("aria-label", title);
  const head = el("span", "title", title);
  const body = el("div", "aw-dialog-body");
  const foot = el("div", "aw-dialog-foot");
  panel.append(head, body, foot);
  shade.append(panel);
  document.body.append(shade);
  const closers: (() => void)[] = [];
  const returnFocus = document.activeElement as HTMLElement | null;
  const close = () => {
    if (!shade.isConnected) return;
    shade.remove();
    window.removeEventListener("keydown", onKey, true);
    for (const fn of closers) fn();
    if (returnFocus?.isConnected) returnFocus.focus();
  };
  // Keys inside the dialog reach its fields first; none reaches the program.
  // A key outside it (the focus on the page) is held back here.
  const onKey = (event: KeyboardEvent) => {
    if (!shade.isConnected || shade.contains(event.target as Node)) return;
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      close();
    }
  };
  window.addEventListener("keydown", onKey, true);
  shade.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Escape" && !event.defaultPrevented) {
      event.preventDefault();
      close();
    }
  });
  shade.addEventListener("pointerdown", (event) => {
    if (event.target === shade) close();
  });
  return { shade, panel, body, foot, close, onClose: (fn) => closers.push(fn) };
}

/** Asks one question. Answers the id of the chosen button, or null when closed. */
export function confirmBox(text: string, choices: { id: string; label: string; tone?: string }[], title = "Audio"): Promise<string | null> {
  const [body, ...rest] = text.split("\n");
  return confirmDialog({ title, body, detail: rest.join("\n") || undefined, choices });
}

/**
 * Asks one question over a list of what it touches, with an optional checkbox
 * (checked at first). Answers the chosen button and the state of the box, or
 * null when closed.
 */
export async function confirmWithCheck(
  text: string,
  items: string[],
  check: string | null,
  choices: { id: string; label: string; tone?: string }[],
  title = "Audio",
): Promise<{ id: string; checked: boolean } | null> {
  const extra = el("div", "cf-extra");
  if (items.length) {
    const list = el("ul", "cf-list");
    for (const item of items) list.append(el("li", "", item));
    extra.append(list);
  }
  let input: HTMLInputElement | null = null;
  if (check) {
    const label = el("label", "cf-check");
    input = el("input");
    input.type = "checkbox";
    input.checked = true;
    label.append(input, el("span", "", check));
    extra.append(label);
  }
  const [body, ...rest] = text.split("\n");
  const id = await confirmDialog({ title, body, detail: rest.join("\n") || undefined, choices, extra: extra.childElementCount ? extra : undefined });
  return id === null ? null : { id, checked: input?.checked ?? false };
}

// ---------------------------------------------------------------- presets

const factory: Record<string, Record<string, ParamValues>> = {
  eqCurve: {
    "Bass boost": { points: [{ hz: 20, db: 6 }, { hz: 120, db: 5 }, { hz: 400, db: 0 }, { hz: 20000, db: 0 }], linearPhase: true },
    "Treble boost": { points: [{ hz: 20, db: 0 }, { hz: 3000, db: 0 }, { hz: 10000, db: 5 }, { hz: 20000, db: 6 }], linearPhase: true },
    Telephone: { points: [{ hz: 20, db: -24 }, { hz: 300, db: -3 }, { hz: 1000, db: 2 }, { hz: 3400, db: -3 }, { hz: 8000, db: -24 }, { hz: 20000, db: -24 }], linearPhase: true },
    "Voice clarity": { points: [{ hz: 20, db: -12 }, { hz: 90, db: -2 }, { hz: 250, db: -2 }, { hz: 3000, db: 3 }, { hz: 12000, db: 1 }, { hz: 20000, db: 0 }], linearPhase: true },
  },
  compressor: {
    "Gentle voice": { threshold: -20, ratio: 2.5, attack: 15, release: 150, makeup: 3 },
    "Podcast": { threshold: -24, ratio: 4, attack: 5, release: 100, makeup: 6 },
    "Hard": { threshold: -30, ratio: 10, attack: 1, release: 60, makeup: 10 },
  },
  reverb: {
    "Small room": { roomSize: 30, preDelay: 5, damping: 60, wet: 20, dry: 100, width: 80 },
    Hall: { roomSize: 85, preDelay: 25, damping: 40, wet: 35, dry: 90, width: 100 },
    Plate: { roomSize: 60, preDelay: 0, damping: 20, wet: 30, dry: 100, width: 100 },
  },
  highPass: { "Rumble 80 Hz": { freq: 80, slope: "24" }, "Voice 120 Hz": { freq: 120, slope: "12" } },
  drums: { "Rock 100": { bpm: 100, bars: 4, style: "rock", kit: "acoustic" }, "House 124": { bpm: 124, bars: 8, style: "fourOnFloor", kit: "electro" }, "Trap 140": { bpm: 140, bars: 4, style: "trap", kit: "analog" } },
};

const presetKey = "record.aw.presets";
const userPresets = (id: string): Record<string, ParamValues> => store<Record<string, Record<string, ParamValues>>>(presetKey, {})[id] ?? {};
function saveUserPreset(id: string, name: string, values: ParamValues | null): void {
  const all = store<Record<string, Record<string, ParamValues>>>(presetKey, {});
  const mine = { ...(all[id] ?? {}) };
  if (values) mine[name] = values;
  else delete mine[name];
  all[id] = mine;
  keep(presetKey, all);
}

// ---------------------------------------------------------------- param controls

export interface Control {
  param: Param;
  root: HTMLElement;
  set(value: ParamValues[string]): void;
}

function numberControl(param: Param, values: ParamValues, changed: () => void): Control {
  const min = param.min ?? 0;
  const max = param.max ?? 100;
  const step = param.step ?? 0.01;
  const log = Boolean(param.log);
  const lo = log ? Math.max(min, step >= 1 ? 1 : 0.1) : min;
  const toSlider = (v: number) => (log ? (Math.log(Math.max(lo, v) / lo) / Math.log(max / lo)) * 1000 : ((v - min) / (max - min)) * 1000);
  const fromSlider = (s: number) => (log ? lo * Math.pow(max / lo, s / 1000) : min + (s / 1000) * (max - min));
  const round = (v: number) => {
    const decimals = Math.max(0, -Math.floor(Math.log10(step)));
    return Number(clamp(Math.round(v / step) * step, min, max).toFixed(decimals));
  };
  const row = el("div", "aw-param kind-number");
  const label = el("label", "aw-param-label", param.label);
  const slider = el("input", "aw-slider");
  slider.type = "range";
  slider.min = "0";
  slider.max = "1000";
  slider.step = "1";
  const field = el("input", "aw-field");
  field.type = "number";
  field.step = String(step);
  field.min = String(min);
  field.max = String(max);
  field.id = `aw-p-${param.key}`;
  label.htmlFor = field.id;
  const unit = el("span", "aw-unit", param.unit ?? "");
  const set = (value: ParamValues[string]) => {
    const v = round(Number(value));
    values[param.key] = v;
    slider.value = String(Math.round(toSlider(v)));
    if (document.activeElement !== field) field.value = String(v);
    slider.style.setProperty("--fill", `${clamp(toSlider(v) / 10, 0, 100)}%`);
  };
  slider.addEventListener("input", () => {
    set(fromSlider(Number(slider.value)));
    field.value = String(values[param.key]);
    changed();
  });
  slider.addEventListener("dblclick", () => {
    set(param.default as number);
    field.value = String(values[param.key]);
    changed();
  });
  field.addEventListener("change", () => {
    if (field.value.trim() === "" || !Number.isFinite(Number(field.value))) return set(values[param.key] ?? 0);
    set(Number(field.value));
    field.value = String(values[param.key]);
    changed();
  });
  if (param.hint) row.title = param.hint;
  row.append(label, slider, field, unit);
  set(values[param.key] ?? param.default);
  return { param, root: row, set };
}

function choiceControl(param: Param, values: ParamValues, changed: () => void): Control {
  const choices = param.choices ?? [];
  const row = el("div", "aw-param kind-choice");
  const label = el("span", "aw-param-label", param.label);
  const segmented = choices.length <= 4 && choices.reduce((n, c) => n + c.label.length, 0) <= 30;
  let set: (value: ParamValues[string]) => void;
  if (segmented) {
    const group = el("div", "aw-seg");
    group.setAttribute("role", "radiogroup");
    group.setAttribute("aria-label", param.label);
    const items = choices.map((c) => {
      const b = btn("aw-seg-item", c.label, "", () => {
        set(c.value);
        changed();
      });
      b.setAttribute("role", "radio");
      group.append(b);
      return b;
    });
    set = (value) => {
      values[param.key] = String(value);
      items.forEach((b, i) => {
        const on = choices[i]!.value === String(value);
        b.classList.toggle("on", on);
        b.setAttribute("aria-checked", String(on));
      });
    };
    row.append(label, group);
  } else {
    const select = el("select", "aw-select");
    select.setAttribute("aria-label", param.label);
    for (const c of choices) {
      const option = el("option", "", c.label);
      option.value = c.value;
      select.append(option);
    }
    select.addEventListener("change", () => {
      set(select.value);
      changed();
    });
    set = (value) => {
      values[param.key] = String(value);
      select.value = String(value);
    };
    row.append(label, select);
  }
  set(values[param.key] ?? param.default);
  return { param, root: row, set };
}

function booleanControl(param: Param, values: ParamValues, changed: () => void): Control {
  const row = el("div", "aw-param kind-boolean");
  const toggle = btn("aw-switch", "", "", () => {
    set(!values[param.key]);
    changed();
  });
  toggle.setAttribute("role", "switch");
  const label = el("span", "aw-param-label", param.label);
  const set = (value: ParamValues[string]) => {
    values[param.key] = Boolean(value);
    toggle.setAttribute("aria-checked", String(Boolean(value)));
    toggle.classList.toggle("on", Boolean(value));
  };
  toggle.setAttribute("aria-label", param.label);
  row.append(label, toggle);
  set(values[param.key] ?? param.default);
  return { param, root: row, set };
}

function textControl(param: Param, values: ParamValues, changed: () => void): Control {
  const row = el("div", "aw-param kind-text");
  const label = el("label", "aw-param-label", param.label);
  const multi = param.key === "pattern";
  const input = multi ? el("textarea", "aw-text") : el("input", "aw-text");
  input.id = `aw-p-${param.key}`;
  label.htmlFor = input.id;
  input.spellcheck = false;
  if (multi) (input as HTMLTextAreaElement).rows = 5;
  if (param.hint) input.placeholder = param.hint;
  input.addEventListener("input", () => {
    values[param.key] = input.value;
    changed();
  });
  input.addEventListener("keydown", (event) => event.stopPropagation());
  const set = (value: ParamValues[string]) => {
    values[param.key] = String(value);
    input.value = String(value);
  };
  row.append(label, input);
  set(values[param.key] ?? param.default);
  return { param, root: row, set };
}

// ---------------------------------------------------------------- EQ curve

const EQ_MIN = 20;
const EQ_MAX = 20000;

/** Draws an EQ curve on a log-frequency axis. Drag points, double-click to add, right-click to remove. */
function curveControl(param: Param, values: ParamValues, changed: () => void): Control {
  const row = el("div", "aw-param kind-curve");
  const head = el("div", "aw-curve-head");
  const readout = el("span", "aw-curve-readout", "Drag the points · double-click adds · right-click removes");
  const range = el("select", "aw-select small");
  for (const r of [12, 24, 36]) {
    const o = el("option", "", `±${r} dB`);
    o.value = String(r);
    range.append(o);
  }
  range.value = "24";
  head.append(el("span", "aw-param-label", param.label), readout, range);
  const canvas = el("canvas", "aw-curve");
  canvas.tabIndex = 0;
  canvas.setAttribute("aria-label", "EQ curve");
  row.append(head, canvas);
  let points: CurvePoint[] = [];
  let hover = -1;
  let dragging = -1;
  const span = () => Number(range.value);
  const xOf = (hz: number, w: number) => (Math.log(hz / EQ_MIN) / Math.log(EQ_MAX / EQ_MIN)) * w;
  const hzOf = (x: number, w: number) => EQ_MIN * Math.pow(EQ_MAX / EQ_MIN, clamp(x / w, 0, 1));
  const yOf = (db: number, h: number) => h / 2 - (db / span()) * (h / 2 - 8);
  const dbOf = (y: number, h: number) => clamp(((h / 2 - y) / (h / 2 - 8)) * span(), -span(), span());
  const draw = () => {
    const rect = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * ratio));
    canvas.height = Math.max(1, Math.round(rect.height * ratio));
    const c = canvas.getContext("2d")!;
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    const w = rect.width;
    const h = rect.height;
    c.fillStyle = "#0a0c10";
    c.fillRect(0, 0, w, h);
    c.font = "10px monospace";
    c.textBaseline = "bottom";
    for (const hz of [20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
      const x = Math.round(xOf(hz, w)) + 0.5;
      c.fillStyle = "rgb(55 65 82 / 0.6)";
      c.fillRect(x, 0, 1, h);
      c.fillStyle = "#7e8b9e";
      if (hz > 20 && hz < 20000) c.fillText(hzText(hz), x + 3, h - 2);
    }
    c.textBaseline = "middle";
    for (let db = -span(); db <= span(); db += span() / 4) {
      const y = Math.round(yOf(db, h)) + 0.5;
      c.fillStyle = db === 0 ? "rgb(126 139 158 / 0.7)" : "rgb(55 65 82 / 0.5)";
      c.fillRect(0, y, w, 1);
      c.fillStyle = "#7e8b9e";
      if (db !== -span() && db !== span()) c.fillText(`${db > 0 ? "+" : ""}${db}`, 3, y - 6);
    }
    // The curve: straight lines between the points on this axis, flat past the ends.
    const sorted = [...points].sort((a, b) => a.hz - b.hz);
    c.beginPath();
    c.moveTo(0, yOf(sorted[0]?.db ?? 0, h));
    for (const p of sorted) c.lineTo(xOf(p.hz, w), yOf(p.db, h));
    c.lineTo(w, yOf(sorted.at(-1)?.db ?? 0, h));
    const fill = c.createLinearGradient(0, 0, 0, h);
    fill.addColorStop(0, "rgb(65 214 224 / 0.25)");
    fill.addColorStop(0.5, "rgb(65 214 224 / 0.04)");
    fill.addColorStop(1, "rgb(65 214 224 / 0.25)");
    c.strokeStyle = "#41d6e0";
    c.lineWidth = 2;
    c.stroke();
    c.lineTo(w, h / 2);
    c.lineTo(0, h / 2);
    c.closePath();
    c.fillStyle = fill;
    c.fill();
    points.forEach((p, i) => {
      c.beginPath();
      c.arc(xOf(p.hz, w), yOf(p.db, h), i === hover || i === dragging ? 6 : 4.5, 0, Math.PI * 2);
      c.fillStyle = i === dragging ? "#f4b749" : "#e2e8f0";
      c.fill();
      c.strokeStyle = "#0a0c10";
      c.lineWidth = 1.5;
      c.stroke();
    });
  };
  const hit = (event: PointerEvent | MouseEvent) => {
    const rect = canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    let best = -1;
    let dist = 10;
    points.forEach((p, i) => {
      const d = Math.hypot(xOf(p.hz, rect.width) - x, yOf(p.db, rect.height) - y);
      if (d < dist) {
        dist = d;
        best = i;
      }
    });
    return { best, x, y, w: rect.width, h: rect.height };
  };
  const commit = () => {
    values[param.key] = points.map((p) => ({ hz: Math.round(p.hz * 10) / 10, db: Math.round(p.db * 10) / 10 })).sort((a, b) => a.hz - b.hz);
    changed();
  };
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const { best } = hit(event);
    if (best < 0) return;
    dragging = best;
    canvas.setPointerCapture(event.pointerId);
    draw();
  });
  canvas.addEventListener("pointermove", (event) => {
    const { best, x, y, w, h } = hit(event);
    if (dragging >= 0) {
      const p = points[dragging]!;
      p.hz = hzOf(x, w);
      p.db = dbOf(y, h);
      readout.textContent = `${hzText(p.hz)} Hz · ${p.db > 0 ? "+" : ""}${p.db.toFixed(1)} dB`;
      draw();
      return;
    }
    const was = hover;
    hover = best;
    readout.textContent = `${hzText(hzOf(x, w))} Hz · ${dbOf(y, h) > 0 ? "+" : ""}${dbOf(y, h).toFixed(1)} dB`;
    if (was !== hover) draw();
  });
  const end = () => {
    if (dragging < 0) return;
    dragging = -1;
    commit();
    draw();
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => {
    if (hover >= 0 && dragging < 0) {
      hover = -1;
      draw();
    }
  });
  canvas.addEventListener("dblclick", (event) => {
    const { best, x, y, w, h } = hit(event);
    if (best >= 0) return;
    points.push({ hz: hzOf(x, w), db: dbOf(y, h) });
    commit();
    draw();
  });
  canvas.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    const { best } = hit(event);
    if (best < 0 || points.length <= 1) return;
    points.splice(best, 1);
    hover = -1;
    commit();
    draw();
  });
  range.addEventListener("change", draw);
  const set = (value: ParamValues[string]) => {
    points = (Array.isArray(value) ? value : []).map((p) => ({ ...p }));
    values[param.key] = points.map((p) => ({ ...p }));
    draw();
  };
  set(values[param.key] ?? param.default);
  new ResizeObserver(draw).observe(canvas);
  return { param, root: row, set };
}

/** Ten vertical sliders, one per band. */
function graphicEq(params: Param[], values: ParamValues, changed: () => void): { root: HTMLElement; controls: Control[] } {
  const root = el("div", "aw-geq");
  const controls = params.map((param) => {
    const col = el("div", "aw-geq-band");
    const value = el("span", "aw-geq-value");
    const input = el("input", "aw-geq-slider");
    input.type = "range";
    input.min = String(param.min ?? -20);
    input.max = String(param.max ?? 20);
    input.step = "0.5";
    input.setAttribute("aria-label", `${param.label} Hz`);
    const set = (v: ParamValues[string]) => {
      values[param.key] = Number(v);
      input.value = String(v);
      value.textContent = `${Number(v) > 0 ? "+" : ""}${Number(v).toFixed(1)}`;
    };
    input.addEventListener("input", () => {
      set(Number(input.value));
      changed();
    });
    input.addEventListener("dblclick", () => {
      set(0);
      changed();
    });
    col.append(value, input, el("span", "aw-geq-label", param.label));
    root.append(col);
    set(values[param.key] ?? param.default);
    return { param, root: col, set };
  });
  return { root, controls };
}

/** The response of the filter effects, drawn from the same filters as the demo engine. */
function responseChain(id: string, values: ParamValues, rate: number): Biquad[] | null {
  const n = (key: string, d: number) => (Number.isFinite(Number(values[key])) ? Number(values[key]) : d);
  switch (id) {
    case "highPass":
    case "lowPass": {
      const type: BiquadType = id === "highPass" ? "highpass" : "lowpass";
      const order = Math.max(1, Math.round(Number(values.slope ?? 24) / 12));
      return Array.from({ length: order }, () => biquad(type, n("freq", 1000), Number(values.slope) === 6 ? 0.5 : Math.SQRT1_2, 0, rate));
    }
    case "notch":
      return [biquad("notch", n("freq", 60), n("q", 10), 0, rate)];
    case "shelf":
      return [biquad("lowshelf", 250, Math.SQRT1_2, n("bass", 0), rate), biquad("highshelf", 4000, Math.SQRT1_2, n("treble", 0), rate), biquad("peaking", 1000, 1, 0, rate)];
    case "graphicEq":
      return [31, 62, 125, 250, 500, 1000, 2000, 4000, 8000, 16000].map((hz, i) => biquad("peaking", hz, 1.4, n(`b${["31", "62", "125", "250", "500", "1k", "2k", "4k", "8k", "16k"][i]}`, 0), rate));
    case "parametricEq":
      return [1, 2, 3, 4].filter((k) => values[`on${k}`] === true).map((k) => biquad(String(values[`type${k}`] ?? "peaking") as BiquadType, n(`freq${k}`, 1000), n(`q${k}`, 0.71), n(`gain${k}`, 0), rate));
  }
  return null;
}

function responsePlot(id: string, values: ParamValues, rate: number): { root: HTMLElement; draw: () => void } | null {
  if (!responseChain(id, values, rate)) return null;
  const canvas = el("canvas", "aw-response");
  canvas.setAttribute("aria-label", "Frequency response");
  const draw = () => {
    const chain = responseChain(id, values, rate) ?? [];
    const rect = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * ratio));
    canvas.height = Math.max(1, Math.round(rect.height * ratio));
    const c = canvas.getContext("2d")!;
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    const w = rect.width;
    const h = rect.height;
    c.fillStyle = "#0a0c10";
    c.fillRect(0, 0, w, h);
    const yOf = (db: number) => h / 2 - (clamp(db, -30, 30) / 30) * (h / 2 - 4);
    c.font = "10px monospace";
    c.textBaseline = "bottom";
    for (const hz of [50, 100, 500, 1000, 5000, 10000]) {
      const x = Math.round((Math.log(hz / EQ_MIN) / Math.log(EQ_MAX / EQ_MIN)) * w) + 0.5;
      c.fillStyle = "rgb(55 65 82 / 0.6)";
      c.fillRect(x, 0, 1, h);
      c.fillStyle = "#7e8b9e";
      c.fillText(hzText(hz), x + 3, h - 2);
    }
    c.fillStyle = "rgb(126 139 158 / 0.6)";
    c.fillRect(0, Math.round(yOf(0)) + 0.5, w, 1);
    c.beginPath();
    for (let x = 0; x <= w; x += 2) {
      const hz = EQ_MIN * Math.pow(EQ_MAX / EQ_MIN, x / w);
      const y = yOf(chainDb(chain, hz, rate));
      if (x === 0) c.moveTo(x, y);
      else c.lineTo(x, y);
    }
    c.strokeStyle = "#41d6e0";
    c.lineWidth = 2;
    c.stroke();
  };
  new ResizeObserver(draw).observe(canvas);
  return { root: canvas, draw };
}

// ---------------------------------------------------------------- effect dialog

/** Opens the dialog of one effect, generator or analyser. */
export function openEffectDialog(info: EffectInfo, kind: "effect" | "generate" | "analyze", host: DialogHost): void {
  const verb = kind === "effect" ? "Apply" : kind === "generate" ? "Generate" : "Analyze";
  const box = modal(`${kind === "effect" ? "Effect" : kind === "generate" ? "Generate" : "Analyze"} · ${info.name}`, kind === "analyze" ? "purple" : kind === "generate" ? "green" : "cyan", info.id === "eqCurve" || info.id === "graphicEq" || info.id === "parametricEq");
  const lastKey = `record.aw.last.${info.id}`;
  const values: ParamValues = { ...defaults(info), ...store<ParamValues>(lastKey, {}) };
  // A spectral selection fills the band of the spectral tools.
  const band = host.spectral();
  if (band && info.group === "Spectral Tools") {
    values.low = band.low;
    values.high = band.high;
  }
  // A generator over a range takes the length of the range.
  const target = kind === "generate" ? host.generateTarget() : null;
  if (target?.frames && "seconds" in values) values.seconds = Number((target.frames / host.rate).toFixed(3));

  box.body.append(el("p", "aw-about", info.about));
  const controls: Control[] = [];
  let response: { root: HTMLElement; draw: () => void } | null = null;
  const changed = () => {
    response?.draw();
    presetSelect.value = "";
  };

  // Presets.
  const presets = el("div", "aw-presets");
  const presetSelect = el("select", "aw-select");
  presetSelect.setAttribute("aria-label", "Preset");
  const fillPresets = () => {
    presetSelect.replaceChildren();
    const first = el("option", "", "Preset…");
    first.value = "";
    presetSelect.append(first);
    const add = (group: string, names: Record<string, ParamValues>, prefix: string) => {
      const keys = Object.keys(names);
      if (!keys.length) return;
      const g = el("optgroup");
      g.label = group;
      for (const name of keys) {
        const o = el("option", "", name);
        o.value = `${prefix}:${name}`;
        g.append(o);
      }
      presetSelect.append(g);
    };
    add("Factory", factory[info.id] ?? {}, "f");
    add("Yours", userPresets(info.id), "u");
  };
  fillPresets();
  const setAll = (next: ParamValues) => {
    for (const control of controls) if (control.param.key in next) control.set(next[control.param.key]!);
    response?.draw();
  };
  presetSelect.addEventListener("change", () => {
    const [source, ...rest] = presetSelect.value.split(":");
    const name = rest.join(":");
    const preset = source === "f" ? factory[info.id]?.[name] : source === "u" ? userPresets(info.id)[name] : null;
    if (preset) setAll({ ...defaults(info), ...preset });
    deleteButton.disabled = source !== "u";
  });
  const saveButton = btn("aw-btn small", "Save…", "Save these settings as a preset", () => {
    // The name is typed in place of the list; Enter saves, Esc cancels.
    const input = el("input", "aw-text small");
    input.placeholder = "Preset name";
    input.spellcheck = false;
    presetSelect.replaceWith(input);
    input.focus();
    let done = false;
    const finish = (keepIt: boolean) => {
      if (done) return;
      done = true;
      input.replaceWith(presetSelect);
      const name = input.value.trim();
      if (!keepIt || !name) return;
      saveUserPreset(info.id, name, JSON.parse(JSON.stringify(values)) as ParamValues);
      fillPresets();
      presetSelect.value = `u:${name}`;
      deleteButton.disabled = false;
      host.say(`Saved preset ${name}`, "good");
    };
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        event.preventDefault();
        finish(true);
      } else if (event.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
  });
  const deleteButton = btn("aw-btn small", "Delete", "Delete this preset of yours", () => {
    const name = presetSelect.value.slice(2);
    if (!presetSelect.value.startsWith("u:")) return;
    saveUserPreset(info.id, name, null);
    fillPresets();
    deleteButton.disabled = true;
  });
  deleteButton.disabled = true;
  if (info.params.length) {
    presets.append(presetSelect, saveButton, deleteButton);
    box.body.append(presets);
  }

  // The parameters.
  const params = el("div", "aw-params");
  response = responsePlot(info.id, values, host.rate);
  if (response) box.body.append(response.root);
  if (info.id === "graphicEq") {
    const g = graphicEq(info.params, values, changed);
    controls.push(...g.controls);
    params.append(g.root);
  } else {
    let bandBox: HTMLElement | null = null;
    for (const param of info.params) {
      // Numbered parameters (on1, type1, freq1…) sit together as one band.
      const banded = /^\D+\d$/.test(param.key) && info.id === "parametricEq";
      if (banded && param.kind === "boolean") {
        bandBox = el("div", "aw-band");
        params.append(bandBox);
      }
      const make = param.kind === "number" ? numberControl : param.kind === "choice" ? choiceControl : param.kind === "boolean" ? booleanControl : param.kind === "curve" ? curveControl : textControl;
      const control = make(param, values, changed);
      controls.push(control);
      (banded && bandBox ? bandBox : params).append(control.root);
    }
  }
  if (!info.params.length) params.append(el("p", "aw-dialog-text muted", kind === "analyze" ? "No settings: it runs on the selection." : "No settings: it acts on the selection."));
  box.body.append(params);

  // Where it acts.
  const where = el("p", "aw-where");
  const s = host.span();
  if (kind === "generate") where.textContent = target?.track === null ? "Into a new track at the cursor" : target?.frames ? `Over the selection of the focused track (${(target.frames / host.rate).toFixed(2)} s)` : "Into the focused track at the cursor";
  else if (s) where.textContent = `${s.tracks.length} track${s.tracks.length === 1 ? "" : "s"} · ${((s.end - s.start) / host.rate).toFixed(2)} s${band && info.group === "Spectral Tools" ? ` · ${band.low}–${band.high} Hz` : ""}`;
  box.body.append(where);

  // The results of an analysis.
  const results = el("div", "aw-results");
  if (kind === "analyze") box.body.append(results);

  // Footer: reset, preview, progress, cancel, apply.
  const progress = el("div", "aw-progress");
  progress.hidden = true;
  const progressText = el("span", "aw-progress-text");
  progress.append(el("i"), progressText);
  const reset = btn("aw-btn", "Reset", "Back to the defaults", () => setAll(defaults(info)));
  let previewing = 0;
  const preview = btn("aw-btn", "▶ Preview", "Hear five seconds with these settings", () => void runPreview());
  const cancel = btn("aw-btn", "Close", "Close · Esc", () => box.close());
  const apply = btn("aw-btn primary", verb, `${verb} · Enter`, () => void runApply());
  if (kind === "analyze" || info.unavailable) preview.hidden = true;
  if (!info.params.length) reset.hidden = true;
  box.foot.append(reset, preview, progress, el("span", "aw-spacer"), cancel, apply);
  // A live effect goes into the track's chain by default; Apply once writes it into the audio.
  if (kind === "effect" && info.mode !== "render" && !info.unavailable && host.addToChain) {
    const addToChain = host.addToChain;
    apply.textContent = "Apply once";
    apply.title = "Write the effect into the selected audio, once";
    apply.classList.remove("primary");
    const chain = btn("aw-btn primary", "Add to track chain", "Run it live on the focused track, keyframeable, without changing the audio · Enter", () => {
      keep(lastKey, values);
      addToChain(info, JSON.parse(JSON.stringify(values)) as ParamValues);
      box.close();
    });
    box.foot.append(chain);
    box.panel.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Enter" || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLButtonElement || event.target instanceof HTMLSelectElement) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        chain.click();
      },
      true,
    );
  }

  const editOf = (): AudioEdit | null => {
    const snapshot = JSON.parse(JSON.stringify(values)) as ParamValues;
    if (kind === "generate") {
      const t = host.generateTarget();
      return { kind: "generate", generator: info.id, params: snapshot, track: t.track, at: t.at, ...(t.frames ? { frames: t.frames } : {}) };
    }
    const span = host.span();
    if (!span) {
      host.say("Select a range first", "bad");
      return null;
    }
    const spectral = info.group === "Spectral Tools" ? { low: Number(snapshot.low), high: Number(snapshot.high) } : undefined;
    return { kind: "effect", effect: info.id, params: snapshot, ...span, ...(spectral ? { spectral } : {}) };
  };

  async function runPreview(): Promise<void> {
    if (previewing) {
      window.clearTimeout(previewing);
      previewing = 0;
      preview.textContent = "▶ Preview";
      await host.bridge.audioDocStop().catch(() => {});
      return;
    }
    const edit = editOf();
    if (!edit) return;
    try {
      preview.textContent = "■ Stop";
      const seconds = await host.bridge.audioDocPreview(edit, 5);
      previewing = window.setTimeout(() => {
        previewing = 0;
        preview.textContent = "▶ Preview";
      }, seconds * 1000);
    } catch (error) {
      preview.textContent = "▶ Preview";
      host.say(reason(error), "bad");
      problem(reason(error));
    }
  }

  const problemNode = el("p", "aw-problem");
  problemNode.hidden = true;
  box.body.append(problemNode);
  const problem = (text: string) => {
    problemNode.textContent = text;
    problemNode.hidden = !text;
  };

  async function runApply(): Promise<void> {
    if (apply.disabled) return;
    problem("");
    keep(lastKey, values);
    if (kind === "analyze") return void runAnalysis();
    const edit = editOf();
    if (!edit) return;
    if (previewing) await runPreview();
    const started = performance.now();
    progress.hidden = false;
    progressText.textContent = `${kind === "generate" ? "Generating" : "Applying"} ${info.name}…`;
    const timer = window.setInterval(() => (progressText.textContent = `${kind === "generate" ? "Generating" : "Applying"} ${info.name}… ${((performance.now() - started) / 1000).toFixed(1)} s`), 200);
    for (const b of [apply, reset, preview]) b.disabled = true;
    box.panel.classList.add("working");
    const result = await host.apply(edit);
    const ok = result === true;
    window.clearInterval(timer);
    box.panel.classList.remove("working");
    progress.hidden = true;
    for (const b of [apply, reset, preview]) b.disabled = false;
    if (ok) box.close();
    else problem(String(result));
  }

  async function runAnalysis(): Promise<void> {
    const span = host.span();
    if (!span) return host.say("Select a range first", "bad");
    progress.hidden = false;
    progressText.textContent = `Analyzing…`;
    apply.disabled = true;
    try {
      const result = await host.bridge.audioDocAnalyze(info.id, JSON.parse(JSON.stringify(values)) as ParamValues, span);
      showResult(result);
      if (result.marks?.length) {
        await host.addMarks(result.marks, result.title);
        results.append(el("p", "aw-dialog-text muted", `Marked ${result.marks.length} place${result.marks.length === 1 ? "" : "s"} on the label track “${result.title}”.`));
      }
    } catch (error) {
      problem(reason(error));
      host.say(reason(error), "bad");
    } finally {
      progress.hidden = true;
      apply.disabled = false;
      apply.textContent = "Analyze again";
    }
  }

  function showResult(result: AudioAnalysis): void {
    results.replaceChildren();
    const table = el("dl", "aw-lines");
    for (const line of result.lines) table.append(el("dt", "", line.label), el("dd", "", line.value));
    results.append(table);
    if (result.plot?.length) results.append(spectrumPlot(result.plot));
  }

  box.panel.addEventListener("keydown", (event) => {
    if (event.key === "Enter" && !(event.target instanceof HTMLTextAreaElement) && !(event.target instanceof HTMLButtonElement) && !(event.target instanceof HTMLSelectElement)) {
      event.preventDefault();
      void runApply();
    }
  });
  box.onClose(() => {
    if (previewing) void host.bridge.audioDocStop().catch(() => {});
    window.clearTimeout(previewing);
  });
  if (info.unavailable) {
    apply.disabled = true;
    problem(info.unavailable);
  }
  // Analysers without settings run at once.
  if (kind === "analyze" && !info.params.length) void runApply();
  (params.querySelector<HTMLElement>("input, select, textarea, canvas, button") ?? apply).focus();
}

/** A spectrum as a chart: log frequency across, dB up, with a readout under the pointer. */
function spectrumPlot(plot: { x: number; y: number }[]): HTMLElement {
  const wrap = el("div", "aw-plot");
  const canvas = el("canvas");
  const readout = el("span", "aw-plot-readout", "");
  wrap.append(canvas, readout);
  const fmin = Math.max(10, plot[0]?.x ?? 10);
  const fmax = plot.at(-1)?.x ?? 20000;
  const top = Math.ceil(Math.max(...plot.map((p) => p.y)) / 10) * 10;
  const bottom = Math.max(top - 100, Math.floor(Math.min(...plot.map((p) => p.y)) / 10) * 10);
  const pad = { l: 34, b: 16 };
  const draw = () => {
    const rect = canvas.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    canvas.width = Math.max(1, Math.round(rect.width * ratio));
    canvas.height = Math.max(1, Math.round(rect.height * ratio));
    const c = canvas.getContext("2d")!;
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    const w = rect.width - pad.l;
    const h = rect.height - pad.b;
    c.fillStyle = "#0a0c10";
    c.fillRect(0, 0, rect.width, rect.height);
    const xOf = (hz: number) => pad.l + (Math.log(hz / fmin) / Math.log(fmax / fmin)) * w;
    const yOf = (db: number) => ((top - db) / (top - bottom)) * h;
    c.font = "10px monospace";
    c.fillStyle = "#7e8b9e";
    c.textBaseline = "middle";
    for (let db = top; db >= bottom; db -= 20) {
      c.fillStyle = "rgb(55 65 82 / 0.6)";
      c.fillRect(pad.l, Math.round(yOf(db)) + 0.5, w, 1);
      c.fillStyle = "#7e8b9e";
      c.fillText(String(db), 2, yOf(db));
    }
    c.textBaseline = "top";
    for (const hz of [50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000]) {
      if (hz < fmin || hz > fmax) continue;
      const x = Math.round(xOf(hz)) + 0.5;
      c.fillStyle = "rgb(55 65 82 / 0.6)";
      c.fillRect(x, 0, 1, h);
      c.fillStyle = "#7e8b9e";
      c.fillText(hzText(hz), x + 2, h + 3);
    }
    c.beginPath();
    plot.forEach((p, i) => (i ? c.lineTo(xOf(p.x), yOf(p.y)) : c.moveTo(xOf(p.x), yOf(p.y))));
    c.lineTo(xOf(fmax), h);
    c.lineTo(xOf(fmin), h);
    c.closePath();
    c.fillStyle = "rgb(172 122 255 / 0.25)";
    c.fill();
    c.beginPath();
    plot.forEach((p, i) => (i ? c.lineTo(xOf(p.x), yOf(p.y)) : c.moveTo(xOf(p.x), yOf(p.y))));
    c.strokeStyle = "#ac7aff";
    c.lineWidth = 1.5;
    c.stroke();
  };
  canvas.addEventListener("pointermove", (event) => {
    const rect = canvas.getBoundingClientRect();
    const hz = fmin * Math.pow(fmax / fmin, clamp((event.clientX - rect.left - pad.l) / (rect.width - pad.l), 0, 1));
    let near = plot[0]!;
    for (const p of plot) if (Math.abs(Math.log(p.x / hz)) < Math.abs(Math.log(near.x / hz))) near = p;
    readout.textContent = `${hzText(near.x)} Hz · ${near.y.toFixed(1)} dB`;
  });
  new ResizeObserver(draw).observe(canvas);
  return wrap;
}

// ---------------------------------------------------------------- popovers

let openPop: { node: HTMLElement; close: () => void } | null = null;

function closePop(): void {
  openPop?.close();
  openPop = null;
}

/** A floating box at an element or a point, kept inside the window. Closes on an outside click or Esc. */
function pop(anchor: HTMLElement | { x: number; y: number }, node: HTMLElement): () => void {
  closePop();
  node.classList.add("aw-pop");
  document.body.append(node);
  const box = anchor instanceof HTMLElement ? anchor.getBoundingClientRect() : { left: anchor.x, right: anchor.x, top: anchor.y, bottom: anchor.y };
  const w = node.offsetWidth;
  const h = node.offsetHeight;
  let left = anchor instanceof HTMLElement ? box.right - w : box.left;
  let top = box.bottom + 4;
  left = clamp(left, 4, window.innerWidth - w - 4);
  if (top + h > window.innerHeight - 4) top = Math.max(4, box.top - h - 4);
  node.style.left = `${Math.round(left)}px`;
  node.style.top = `${Math.round(top)}px`;
  const outside = (event: PointerEvent) => {
    if (!node.contains(event.target as Node) && !(anchor instanceof HTMLElement && anchor.contains(event.target as Node))) close();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  };
  const close = () => {
    node.remove();
    document.removeEventListener("pointerdown", outside, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", close);
    if (openPop?.node === node) openPop = null;
  };
  document.addEventListener("pointerdown", outside, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("resize", close);
  openPop = { node, close };
  return close;
}

/** A small menu, for the track headers. */
export function popMenu(anchor: HTMLElement | { x: number; y: number }, entries: MenuEntry[]): void {
  const list = el("div", "aw-menu");
  list.setAttribute("role", "menu");
  let close = () => {};
  for (const entry of entries) {
    if (entry === "separator") {
      if (list.lastElementChild && list.lastElementChild.tagName !== "HR") list.append(el("hr"));
      continue;
    }
    // A disabled entry without an action is a heading of the list.
    const heading = entry.enabled === false && !entry.run && !entry.submenu;
    const item = btn(heading ? "item head" : "item", "", entry.title ?? "", () => {
      if (entry.enabled === false) return;
      close();
      entry.run?.();
    });
    item.setAttribute("role", entry.checked === undefined ? "menuitem" : "menuitemradio");
    if (entry.enabled === false) item.setAttribute("aria-disabled", "true");
    item.append(el("span", "tick", entry.checked ? "●" : ""), el("span", "label", entry.label), el("kbd", "", entry.key ?? ""));
    item.addEventListener("pointerenter", () => item.focus({ preventScroll: true }));
    list.append(item);
  }
  if (list.lastElementChild?.tagName === "HR") list.lastElementChild.remove();
  list.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    event.preventDefault();
    event.stopPropagation();
    const items = [...list.querySelectorAll<HTMLButtonElement>(".item:not([aria-disabled=true])")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
  });
  close = pop(anchor, list);
  list.querySelector<HTMLButtonElement>(".item:not([aria-disabled=true])")?.focus();
}

// ---------------------------------------------------------------- audio setup

/** The audio setup: where the recording takes its sound from, the rate and the channels. */
export function openSetupPopover(anchor: HTMLElement, host: DialogHost): void {
  if (openPop && anchor.dataset.open === "1") {
    closePop();
    return;
  }
  const node = el("div", "aw-setup-pop");
  node.setAttribute("role", "dialog");
  node.setAttribute("aria-label", "Audio setup");
  const head = el("div", "aw-setup-head");
  const rescan = btn("aw-btn small", "Rescan", "Look for audio devices again", () => void load());
  head.append(el("strong", "", "Record from"), rescan);
  const list = el("div", "aw-devices");
  const facts = el("div", "aw-setup-facts");
  node.append(head, list, facts);
  anchor.dataset.open = "1";
  const close = pop(anchor, node);
  const observer = new MutationObserver(() => {
    if (!node.isConnected) {
      anchor.dataset.open = "";
      observer.disconnect();
    }
  });
  observer.observe(document.body, { childList: true });
  const chosen = () => store<string | null>("record.aw.device", null);

  const render = (devices: AudioDevice[]) => {
    list.replaceChildren();
    const current = chosen() ?? devices.find((d) => d.kind === "output" && d.isDefault)?.id ?? null;
    const group = (title: string, hint: string, kind: "output" | "input") => {
      const items = devices.filter((d) => d.kind === kind);
      list.append(el("div", "aw-dev-head", title), el("div", "aw-dev-hint", hint));
      if (!items.length) list.append(el("div", "aw-dev-none", "None found"));
      for (const device of items) {
        const on = device.id === current;
        const row = btn(`aw-dev${on ? " on" : ""}`, "", device.name, () => void choose(device));
        row.setAttribute("role", "radio");
        row.setAttribute("aria-checked", String(on));
        row.append(el("i", "aw-dev-dot"), el("span", "aw-dev-name", device.name), el("span", "aw-dev-meta", `${device.channels === 1 ? "Mono" : device.channels === 2 ? "Stereo" : `${device.channels} ch`} · ${device.sampleRate / 1000} kHz${device.isDefault ? " · default" : ""}`));
        list.append(row);
      }
    };
    group("What plays", "Loopback: everything a device plays", "output");
    group("Microphones", "Inputs: a microphone or line in", "input");
    const device = devices.find((d) => d.id === current);
    facts.replaceChildren();
    const fact = (label: string, value: string) => {
      const row = el("div", "aw-fact");
      row.append(el("span", "", label), el("b", "", value));
      facts.append(row);
    };
    fact("Project rate", `${host.rate} Hz`);
    fact("Device rate", device ? `${device.sampleRate} Hz` : "—");
    fact("Channels", device ? (device.channels === 1 ? "Mono" : device.channels === 2 ? "Stereo" : `${device.channels}`) : "—");
    facts.append(el("p", "aw-dev-hint", "Recordings are MP3 320 kbps; they come into the project at its rate."));
  };

  const choose = async (device: AudioDevice) => {
    try {
      await host.bridge.setAudioDevice(device.id);
      keep("record.aw.device", device.id);
      host.deviceChosen?.(device.kind === "output" ? (device.isDefault ? "What plays" : device.name) : device.name);
      host.say(`Recording from ${device.name}`, "good");
      close();
    } catch (error) {
      host.say(reason(error), "bad");
    }
  };

  const load = async () => {
    list.replaceChildren(el("div", "aw-dev-none", "Looking for devices…"));
    try {
      render(await host.bridge.audioDevices());
    } catch (error) {
      list.replaceChildren(el("div", "aw-dev-none", reason(error)));
    }
  };
  void load();
}

/** One parameter control of the effect dialog, for other panels (the track effect chain). */
export function paramControl(param: Param, values: ParamValues, changed: () => void): Control {
  const make = param.kind === "number" ? numberControl : param.kind === "choice" ? choiceControl : param.kind === "boolean" ? booleanControl : param.kind === "curve" ? curveControl : textControl;
  return make(param, values, changed);
}

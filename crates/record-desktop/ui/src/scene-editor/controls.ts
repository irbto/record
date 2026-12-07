// Controls of the panel, and files.

import { presets, readPicture } from "../scene";
import type { Layer } from "../scene";
import { mediaStatus, putMedia } from "../media";
import { area, btn, clamp, ed, h, ic, locked, store } from "./state";
import type { Child } from "./state";
import { edit } from "./history";

// ---- Controls of the panel. ----

/** Splits #rrggbbaa into its colour and its opacity. */
function splitColor(value: string): [string, number] {
  const match = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(value);
  if (!match) return ["#ffffff", 1];
  return [`#${match[1]}`, match[2] ? parseInt(match[2], 16) / 255 : 1];
}
const joinColor = (color: string, alpha: number) => (alpha >= 1 ? color : `${color}${Math.round(Math.max(0, alpha) * 255).toString(16).padStart(2, "0")}`);

export function section(id: string, title: string, children: Child[], summary = ""): HTMLElement {
  const open = !ed.closed.has(id);
  const fold = h("button", { type: "button", className: "se-fold", title: `${open ? "Close" : "Open"} ${title}` }, h("span", { className: "se-caret" }, ic("caret-right")), h("span", { className: "se-sec-title", textContent: title }), h("span", { className: "se-sum", textContent: summary }));
  fold.setAttribute("aria-expanded", String(open));
  const body = h("div", { className: "se-sec-body" }, ...children);
  body.hidden = !open;
  const element = h("section", { className: `se-sec${open ? " open" : ""}`, dataset: { section: id } }, fold, body);
  fold.addEventListener("click", () => {
    const now = ed.closed.has(id);
    if (now) ed.closed.delete(id);
    else ed.closed.add(id);
    store("record.scene-editor.closed", [...ed.closed]);
    element.classList.toggle("open", now);
    body.hidden = !now;
    fold.setAttribute("aria-expanded", String(now));
    fold.title = `${now ? "Close" : "Open"} ${title}`;
  });
  return element;
}

export function row(label: string, ...controls: Child[]): HTMLElement {
  return h("div", { className: "se-row" }, h("span", { className: "se-label", textContent: label }), h("div", { className: "se-val" }, ...controls));
}

export const hint = (text: string) => h("p", { className: "se-hint", textContent: text });

interface NumOptions {
  min?: number;
  max?: number;
  step?: number;
  unit?: string;
  prefix?: string;
  digits?: number;
  disabled?: boolean;
  /** Reads the value again as the canvas changes it. */
  live?: () => number;
}

export function num(id: string, value: number, set: (value: number) => void, options: NumOptions = {}): HTMLElement {
  const digits = options.digits ?? 0;
  const show = (v: number) => (digits ? v.toFixed(digits) : String(Math.round(v)));
  const input = h("input", { type: "number", className: "se-num-in", value: show(value), disabled: locked() || Boolean(options.disabled), spellcheck: false, dataset: { id } });
  if (options.min !== undefined) input.min = String(options.min);
  if (options.max !== undefined) input.max = String(options.max);
  input.step = String(options.step ?? 1);
  input.setAttribute("aria-label", options.prefix ?? id);
  input.addEventListener("input", () => {
    const v = Number(input.value);
    if (input.value === "" || !Number.isFinite(v)) return;
    set(clamp(v, options.min ?? -Infinity, options.max ?? Infinity));
  });
  if (options.live) {
    const read = options.live;
    ed.live.push({ input, get: () => show(read()) });
    input.addEventListener("change", () => (input.value = show(read())));
  }
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") input.blur();
  });
  return h("label", { className: "se-num" }, options.prefix ? h("span", { className: "se-num-key", textContent: options.prefix }) : null, input, options.unit ? h("i", { textContent: options.unit }) : null);
}

/** A slider with its number beside it. */
export function range(id: string, value: number, min: number, max: number, unit: string, set: (value: number) => void, live?: () => number): Child[] {
  const slider = h("input", { type: "range", className: "se-slider", min: String(min), max: String(max), step: "1", value: String(Math.round(value)), disabled: locked(), dataset: { id } });
  slider.setAttribute("aria-label", id);
  const box = num(`${id}-value`, value, (v) => {
    slider.value = String(v);
    set(v);
  }, { min, max, unit, live });
  const field = box.querySelector("input")!;
  slider.addEventListener("input", () => {
    field.value = slider.value;
    set(Number(slider.value));
  });
  if (live) ed.live.push({ input: slider, get: () => String(Math.round(live())) });
  return [slider, box];
}

export function seg<T extends string | number>(id: string, options: { value: T; text: string; title?: string }[], current: T, set: (value: T) => void): HTMLElement {
  const group = h("span", { className: "se-seg", role: "group" });
  for (const option of options) {
    const node = h("button", { type: "button", textContent: option.text, title: option.title ?? option.text, disabled: locked(), dataset: { id: `${id}-${option.value}` } });
    node.setAttribute("aria-pressed", String(option.value === current));
    node.addEventListener("click", () => set(option.value));
    group.append(node);
  }
  return group;
}

export function toggle(id: string, label: string, on: boolean, set: (on: boolean) => void): HTMLButtonElement {
  const node = h("button", { type: "button", className: `se-toggle${on ? " on" : ""}`, title: label, disabled: locked(), dataset: { id } }, h("i"));
  node.setAttribute("aria-pressed", String(on));
  node.setAttribute("aria-label", label);
  node.addEventListener("click", () => set(!on));
  return node;
}

export function textField(id: string, label: string, value: string, placeholder: string, commitValue: (value: string) => void, live = false): HTMLInputElement {
  const input = h("input", { type: "text", className: "se-text", value, placeholder, disabled: locked(), spellcheck: false, dataset: { id } });
  input.setAttribute("aria-label", label);
  input.addEventListener(live ? "input" : "change", () => commitValue(input.value));
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") input.blur();
  });
  return input;
}

export function colorRow(id: string, label: string, value: string, optional: boolean, set: (value: string) => void): HTMLElement {
  const [color, alpha] = splitColor(value || "#ffffff");
  const on = Boolean(value);
  let now = { color, alpha };
  const well = h("input", { type: "color", value: color, disabled: locked() || !on, dataset: { id } });
  well.setAttribute("aria-label", label);
  const swatch = h("label", { className: `se-swatch${on ? "" : " none"}`, title: on ? `${label}: ${value}` : `No ${label.toLowerCase()}` }, well);
  swatch.style.setProperty("--swatch", on ? value : "transparent");
  const hex = h("span", { className: "se-hex", textContent: on ? color : "None" });
  const push = () => {
    const next = joinColor(now.color, now.alpha);
    swatch.style.setProperty("--swatch", next);
    hex.textContent = now.color;
    set(next);
  };
  well.addEventListener("input", () => {
    now = { ...now, color: well.value };
    push();
  });
  const alphaBox = num(`${id}-alpha`, alpha * 100, (v) => {
    now = { ...now, alpha: v / 100 };
    push();
  }, { min: 0, max: 100, unit: "%", disabled: !on });
  const parts: Child[] = [];
  if (optional) parts.push(toggle(`${id}-on`, on ? `Remove the ${label.toLowerCase()}` : `Add a ${label.toLowerCase()}`, on, (next) => set(next ? joinColor(now.color, now.alpha) : "")));
  parts.push(swatch, hex, alphaBox);
  return row(label, ...parts);
}

export function smallButton(id: string, text: string, iconName: string, action: () => void, disabled = false): HTMLButtonElement {
  return btn("se-btn", [ic(iconName), h("span", { textContent: text })], text, action, { id, disabled });
}

export function chips(id: string, choices: { value: string; text: string }[], current: string, set: (value: string) => void): HTMLElement {
  const group = h("div", { className: "se-chips" });
  for (const choice of choices) {
    const node = h("button", { type: "button", className: "se-chip", textContent: choice.text, disabled: locked(), dataset: { id: `${id}-${choice.value}` } });
    node.setAttribute("aria-pressed", String(current === choice.value));
    node.addEventListener("click", () => set(choice.value));
    group.append(node);
  }
  return group;
}

// ---- Files. ----

const presetNames = new Set(presets.map((one) => one.make().name));

/** Keeps a picked file in the media store and points the layer at it. */
export async function takeFile(layer: Layer, file: File): Promise<void> {
  const a = area();
  let blob: Blob = file;
  let size: { width: number; height: number } | null = null;
  if (layer.kind === "image") {
    if (/svg/i.test(file.type) || /\.svg$/i.test(file.name)) {
      // SVG has no frames to keep; it becomes a PNG.
      const url = URL.createObjectURL(file);
      try {
        const image = new Image();
        image.src = url;
        await image.decode();
        const canvas = document.createElement("canvas");
        const scale = Math.min(4, 1600 / Math.max(image.naturalWidth || 300, image.naturalHeight || 150));
        canvas.width = Math.max(1, Math.round((image.naturalWidth || 300) * scale));
        canvas.height = Math.max(1, Math.round((image.naturalHeight || 150) * scale));
        canvas.getContext("2d")!.drawImage(image, 0, 0, canvas.width, canvas.height);
        blob = await new Promise<Blob>((done, fail) => canvas.toBlob((made) => (made ? done(made) : fail("encode")), "image/png"));
        size = { width: canvas.width, height: canvas.height };
      } finally {
        URL.revokeObjectURL(url);
      }
    } else if (/jpe?g|bmp/i.test(file.type)) {
      const picture = await readPicture(file);
      blob = picture.blob;
      size = picture;
    } else {
      // GIF, PNG (APNG) and WebP keep their frames.
      const bitmap = await createImageBitmap(file);
      size = { width: bitmap.width, height: bitmap.height };
      bitmap.close();
    }
  }
  const media = await putMedia(blob);
  edit(`Choose ${file.name}`, "", () => {
    layer.media = media;
    layer.mediaName = file.name;
    delete layer.src;
    if (size) {
      // The box takes the shape of the picture, kept at its width.
      layer.h = Math.min(1, (layer.w * a.width * (size.height / size.width)) / a.height);
      if (layer.y + layer.h > 1) layer.y = Math.max(0, 1 - layer.h);
    }
    if (presetNames.has(layer.name)) layer.name = file.name.replace(/\.[^.]+$/, "").slice(0, 40) || layer.name;
  }, true);
}

export function fileButton(id: string, text: string, accept: string, chosen: (file: File) => void): HTMLElement {
  const file = h("input", { type: "file", accept, hidden: true });
  file.addEventListener("change", () => {
    const one = file.files?.[0];
    file.value = "";
    if (one) chosen(one);
  });
  const node = smallButton(id, text, "open", () => file.click(), locked());
  return h("span", { className: "se-file" }, node, file);
}

export function statusLine(layer: Layer): HTMLElement | null {
  const status = mediaStatus(layer);
  if (status.state === "none" || (!status.note && status.state !== "loading")) return null;
  const text = status.state === "loading" ? "Loading…" : status.note;
  return h("p", { className: `se-status ${status.state}`, textContent: text, title: text });
}

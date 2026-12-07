// The inspector of the video editor: the settings of the selected clip, on
// three pages as a finishing suite has them. Video holds the composite (the
// opacity), the transform for picture in picture, the crop and the fades;
// Audio holds the volume and the fades of the sound; Clip holds the speed,
// the transition and the facts. Every property that animates has the
// keyframe controls: the diamond keys the playhead, the arrows go to the
// keyframes, and [ ] and Shift+K act on the property last touched. With no
// clip selected it shows the settings of the timeline.

import { keysOf as bindKeys } from "./keys";
import type { TimelineClip, TimelineTrack } from "./types";
import { animated, channelNames, clearKeys, inside, keyFrames, keyHere, keysOf, setValue, toggleKeyAt, valueAt, type Channel } from "./vkeys";
import { openClipEditor } from "./vclipeditor";
import { openKeyMenu } from "./vkeymenu";
import { clipBefore, clipFrames, findClip, timelineEnd } from "./vmodel";
import { clipName, focused, partner, seek, setSpeed, tc } from "./vops";
import { commit, dirty, ed, onPaint } from "./vstate";

type Page = "video" | "audio" | "clip";

function stored<T>(key: string, fallback: T): T {
  try {
    const text = localStorage.getItem(key);
    return text === null ? fallback : (JSON.parse(text) as T);
  } catch {
    return fallback;
  }
}
function store(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The inspector works the same without storage.
  }
}

const pages: { id: Page; label: string; tone: string }[] = [
  { id: "video", label: "Video", tone: "green" },
  { id: "audio", label: "Audio", tone: "amber" },
  { id: "clip", label: "Clip", tone: "cyan" },
];
let page: Page = stored<Page>("record.vinspector.page", "video");
if (!pages.some((one) => one.id === page)) page = "video";
const openSections = new Set<string>(stored<string[]>("record.vinspector.open", ["v-composite", "v-transform", "v-crop", "a-volume", "c-speed", "c-transition", "t-timeline"]));
let builtFor = "";
let bound: { input: HTMLInputElement; slider: HTMLInputElement | null; get: () => number; digits: number }[] = [];
let summaries: { element: HTMLElement; get: () => string }[] = [];
let diamonds: { channel: Channel; clip: () => TimelineClip | null; row: HTMLElement }[] = [];

const lineIcon = (path: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
const icons = {
  diamond: `<svg class="diamond" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2L12.8 8 8 12.8 3.2 8z"/></svg>`,
  previous: lineIcon("M10 3L5 8l5 5"),
  next: lineIcon("M6 3l5 5-5 5"),
  reset: lineIcon("M3 8a5 5 0 1 0 1.5-3.5M3 2.5v3h3"),
};

// ---- What the pages edit. ----

/** The clip of one kind that the inspector edits: the focused clip or its linked partner. */
function clipOfKind(kind: "video" | "audio"): { track: TimelineTrack; clip: TimelineClip } | null {
  const found = focused();
  if (!found) return null;
  if (found.track.kind === kind) return found;
  return partner(found.clip, kind);
}

const kindOf = (channel: Channel) => (channel === "volume" ? "audio" : "video");

/** Changes a clip of the project by id and keeps it as a step; a drag merges into one step. */
export function change(id: string, name: string, edit: (clip: TimelineClip) => void, merge = true): void {
  commit(
    name,
    (project) => {
      for (const track of project.tracks) {
        const clip = track.clips.find((one) => one.id === id);
        if (clip && !track.locked) {
          edit(clip);
          return true;
        }
      }
      return false;
    },
    merge ? `${id}:${name}` : "",
  );
}

/** Makes a property the one that the keyframe keys act on and the timeline shows. */
export function touch(channel: Channel): void {
  if (ed.keyed === channel) return;
  ed.keyed = channel;
  dirty("timeline", "inspector");
}

/** Adds a keyframe of a property at the playhead, or removes the one there. */
export function toggleKey(channel: Channel = ed.keyed): void {
  const found = clipOfKind(kindOf(channel));
  if (!found) {
    ed.host.say(`Select a ${channel === "volume" ? "sound" : "video"} clip to key its ${channelNames[channel].toLowerCase()}`);
    return;
  }
  const { clip } = found;
  if (!inside(clip)) {
    ed.host.say("Put the playhead on the clip to add a keyframe");
    return;
  }
  touch(channel);
  let added = true;
  change(clip.id, "Keyframe", (one) => (added = toggleKeyAt(one, channel)), false);
  ed.host.say(`${channelNames[channel]} keyframe ${added ? "added" : "removed"} at ${tc(ed.playhead)}`);
}

/** Moves the playhead to the next keyframe of the property; of any property when it has none. */
export function jumpKey(direction: 1 | -1): void {
  const found = clipOfKind(kindOf(ed.keyed)) ?? focused();
  if (!found) return;
  const { clip } = found;
  let frames = keyFrames(clip, ed.keyed);
  if (!frames.length) frames = (Object.keys(channelNames) as Channel[]).flatMap((channel) => keyFrames(clip, channel)).sort((a, b) => a - b);
  const target = direction === 1 ? frames.find((one) => one > ed.playhead) : [...frames].reverse().find((one) => one < ed.playhead);
  if (target !== undefined) seek(target);
}

// ---- Fields. ----

interface FieldOptions {
  label: string;
  unit: string;
  min: number;
  max: () => number;
  step: number;
  digits: number;
  get: () => number;
  set: (value: number) => void;
  drag: number;
  keys?: HTMLElement;
  title?: string;
  disabled?: boolean;
}

/** One value: a label to drag, a slider, a number to type, and the keyframe controls. */
function numberField(options: FieldOptions): HTMLElement {
  const { h } = ed.host;
  const id = `vi-${options.label.toLowerCase().replace(/[^a-z]+/g, "-")}-${bound.length}`;
  const limit = (value: number) => Math.min(options.max(), Math.max(options.min, Math.round(value / options.step) * options.step));
  const apply = (value: number) => options.set(limit(value));
  const label = h("label", { htmlFor: id, className: "ip-label scrub", textContent: options.label, title: options.title ?? `${options.label} · drag to change, Shift for fine steps` });
  const input = h("input", { type: "text", id, className: "ip-input", spellcheck: false, disabled: Boolean(options.disabled), value: String(Number(options.get().toFixed(options.digits))) });
  input.inputMode = "decimal";
  const slider = h("input", { type: "range", className: "ip-slider", min: String(options.min), max: String(options.max()), step: String(options.step), value: String(options.get()), disabled: Boolean(options.disabled), tabIndex: -1 });
  slider.setAttribute("aria-label", options.label);
  input.addEventListener("change", () => {
    const typed = Number(input.value);
    apply(Number.isFinite(typed) ? typed : options.get());
    input.value = String(Number(options.get().toFixed(options.digits)));
  });
  input.addEventListener("focus", () => input.select());
  input.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    apply(options.get() + (event.key === "ArrowUp" ? 1 : -1) * options.step * (event.shiftKey ? 10 : 1));
    input.value = String(Number(options.get().toFixed(options.digits)));
  });
  slider.addEventListener("pointerdown", () => (slider.max = String(options.max())));
  slider.addEventListener("input", () => apply(Number(slider.value)));
  label.addEventListener("pointerdown", (event) => {
    if (options.disabled || event.button !== 0) return;
    event.preventDefault();
    const [from, origin] = [options.get(), event.clientX];
    label.setPointerCapture(event.pointerId);
    label.classList.add("held");
    const move = (moved: PointerEvent) => apply(from + (moved.clientX - origin) * options.drag * (moved.shiftKey ? 0.1 : 1));
    const up = () => {
      label.classList.remove("held");
      label.removeEventListener("pointermove", move);
      label.removeEventListener("pointerup", up);
      label.removeEventListener("pointercancel", up);
    };
    label.addEventListener("pointermove", move);
    label.addEventListener("pointerup", up);
    label.addEventListener("pointercancel", up);
  });
  bound.push({ input, slider, get: options.get, digits: options.digits });
  return h("div", { className: "ip-row" }, label, slider, h("span", { className: "ip-num" }, input, h("span", { className: "ip-unit", textContent: options.unit })), options.keys ?? h("span", { className: "ip-keys" }));
}

function iconButton(label: string, keys: string, icon: string, action: () => void, className: string, id = ""): HTMLButtonElement {
  const button = ed.host.h("button", { type: "button", className, title: keys ? `${label} · ${keys}` : label });
  if (id) button.id = id;
  button.setAttribute("aria-label", label);
  button.innerHTML = icon;
  button.addEventListener("click", action);
  return button;
}

/**
 * A property with its keyframe controls. `factor` turns the stored value
 * into the shown one: a fraction into percent, for one.
 */
function keyField(channel: Channel, clip: () => TimelineClip | null, options: { label: string; unit: string; min: number; max: () => number; step: number; digits: number; drag: number; factor?: number; title?: string }): HTMLElement {
  const { h } = ed.host;
  const factor = options.factor ?? 1;
  const name = channelNames[channel];
  const keys = h(
    "span",
    { className: "ip-keys" },
    iconButton(`Previous ${name.toLowerCase()} keyframe`, bindKeys("previousKeyframe"), icons.previous, () => (touch(channel), jumpKey(-1)), "ic ip-nav", `prev-${channel}`),
    iconButton(`Add or remove a ${name.toLowerCase()} keyframe`, bindKeys("keyframe"), icons.diamond, () => toggleKey(channel), "ic ip-kf", `key-${channel}`),
    iconButton(`Next ${name.toLowerCase()} keyframe`, bindKeys("nextKeyframe"), icons.next, () => (touch(channel), jumpKey(1)), "ic ip-nav", `next-${channel}`),
  );
  const row = numberField({
    ...options,
    keys,
    title: options.title ?? `${name} · with keyframes, a change keys the playhead · drag to change`,
    get: () => {
      const now = clip();
      return now ? valueAt(now, channel) * factor : 0;
    },
    set: (value) => {
      const now = clip();
      if (!now) return;
      touch(channel);
      change(now.id, name, (one) => setValue(one, channel, value / factor));
    },
  });
  row.dataset.channel = channel;
  // A right-click on the diamond opens the menu of the key at the playhead: its ease, a hold, its value.
  row.querySelector<HTMLElement>(".ip-kf")?.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    const now = clip();
    if (!now) return;
    const t = Math.round(ed.playhead - now.start) / ed.project.fps;
    const index = keysOf(now, channel).findIndex((key) => Math.abs(key[0] - t) < 0.5 / ed.project.fps);
    if (index < 0 || !animated(now, channel)) {
      ed.host.say("No keyframe at the playhead · the diamond adds one");
      return;
    }
    touch(channel);
    openKeyMenu(event.clientX, event.clientY, [{ clipId: now.id, channel, index }]);
  });
  row.addEventListener("pointerdown", () => touch(channel));
  row.addEventListener("focusin", () => touch(channel));
  diamonds.push({ channel, clip, row });
  return row;
}

function section(id: string, title: string, tone: string, children: Node[], options: { reset?: () => void; summary?: () => string } = {}): HTMLElement {
  const { h } = ed.host;
  const caret = h("span", { className: "ip-caret" });
  caret.innerHTML = lineIcon("M6 4l4 4-4 4");
  const summary = h("span", { className: "ip-sum" });
  if (options.summary) summaries.push({ element: summary, get: options.summary });
  const toggle = h("button", { type: "button", className: "ip-fold" }, caret, h("span", { className: "ip-title", textContent: title }), summary);
  const content = h("div", { className: "ip-content", id: `vi-${id}` }, ...children);
  toggle.setAttribute("aria-controls", content.id);
  const head = h("div", { className: "ip-head" }, toggle);
  if (options.reset) head.append(iconButton(`Reset ${title.toLowerCase()}`, "", icons.reset, options.reset, "ic ip-reset"));
  const element = h("section", { className: `ip-sec ${tone}`, dataset: { section: id } }, head, content);
  const show = (now: boolean) => {
    element.classList.toggle("open", now);
    content.hidden = !now;
    toggle.setAttribute("aria-expanded", String(now));
    toggle.title = `${now ? "Close" : "Open"} ${title}`;
  };
  show(openSections.has(id));
  toggle.addEventListener("click", () => {
    const now = !openSections.has(id);
    if (now) openSections.add(id);
    else openSections.delete(id);
    store("record.vinspector.open", [...openSections]);
    show(now);
  });
  return element;
}

function readout(label: string, value: () => string): HTMLElement {
  const { h } = ed.host;
  const element = h("span", { className: "ip-value" });
  summaries.push({ element, get: value });
  return h("div", { className: "ip-row ip-read" }, h("span", { className: "ip-label", textContent: label }), element);
}

const note = (text: string) => ed.host.h("p", { className: "ip-note", textContent: text });

/** A summary of the keyframes of some properties, or of their values. */
function keySummary(clip: () => TimelineClip | null, channels: Channel[], plain: () => string): () => string {
  return () => {
    const now = clip();
    if (!now) return "";
    const count = channels.reduce((sum, channel) => sum + (animated(now, channel) ? keysOf(now, channel).length : 0), 0);
    return count ? `${count} key${count === 1 ? "" : "s"}` : plain();
  };
}

// ---- Pages. ----

function videoPage(): HTMLElement[] {
  const found = clipOfKind("video");
  if (!found) return [note("This clip has no picture. Its sound is on the Audio page.")];
  const id = found.clip.id;
  const clip = () => clipOfKind("video")?.clip ?? null;
  const item = () => ed.media.get(found.clip.source);
  const srcW = () => item()?.width || ed.project.width;
  const srcH = () => item()?.height || ed.project.height;
  const length = () => (clip() ? clipFrames(clip()!, ed.project.fps) / ed.project.fps : 0);
  const percent = (value: number) => `${Math.round(value * 100)}%`;
  const crop = (channel: "cropLeft" | "cropRight" | "cropTop" | "cropBottom", label: string, other: "cropLeft" | "cropRight" | "cropTop" | "cropBottom", extent: () => number) =>
    keyField(channel, clip, { label, unit: "px", min: 0, max: () => extent() - (clip() ? valueAt(clip()!, other) : 0) - 16, step: 2, digits: 0, drag: 2 });
  const resetAll = (name: string, channels: Channel[], plain: (one: TimelineClip) => void) => () =>
    change(id, name, (one) => {
      for (const channel of channels) clearKeys(one, channel);
      plain(one);
    }, false);
  const fade = (label: string, which: "fadeIn" | "fadeOut", other: "fadeIn" | "fadeOut") =>
    numberField({ label, unit: "s", min: 0, max: () => Math.max(0, length() - (clip()?.[other] ?? 0)), step: 1 / ed.project.fps, digits: 2, drag: 0.02, get: () => clip()?.[which] ?? 0, set: (value) => change(id, `Fade ${label.toLowerCase()}`, (one) => (one[which] = value)) });
  return [
    section("v-composite", "Composite", "green", [keyField("opacity", clip, { label: "Opacity", unit: "%", min: 0, max: () => 100, step: 1, digits: 0, drag: 0.5, factor: 100 }), note("◆ keys the playhead · [ and ] go to the keyframes")], {
      reset: resetAll("Reset opacity", ["opacity"], () => undefined),
      summary: keySummary(clip, ["opacity"], () => {
        const now = clip();
        return now?.opacity.length ? percent(now.opacity[0]![1]) : "";
      }),
    }),
    section(
      "v-transform",
      "Transform",
      "cyan",
      [
        keyField("x", clip, { label: "Pos X", unit: "%", min: -100, max: () => 100, step: 0.1, digits: 1, drag: 0.2, factor: 100 }),
        keyField("y", clip, { label: "Pos Y", unit: "%", min: -100, max: () => 100, step: 0.1, digits: 1, drag: 0.2, factor: 100 }),
        keyField("scale", clip, { label: "Zoom", unit: "%", min: 2, max: () => 800, step: 1, digits: 0, drag: 0.5, factor: 100 }),
        keyField("rotation", clip, { label: "Rotate", unit: "°", min: -360, max: () => 360, step: 0.5, digits: 1, drag: 0.5 }),
        keyField("rotateX", clip, { label: "Tilt", unit: "°", min: -Infinity, max: () => Infinity, step: 0.5, digits: 1, drag: 0.5, title: "3D tilt · positive leans the top away" }),
        keyField("rotateY", clip, { label: "Turn", unit: "°", min: -Infinity, max: () => Infinity, step: 0.5, digits: 1, drag: 0.5, title: "3D turn · positive turns the right side away" }),
        keyField("perspective", clip, { label: "Depth", unit: "×", min: 0.2, max: () => 20, step: 0.05, digits: 2, drag: 0.02, title: "The camera's distance in frame widths · larger is flatter" }),
        placeChips(id),
        panCropRow(id),
      ],
      {
        reset: resetAll("Reset transform", ["x", "y", "scale", "rotation", "rotateX", "rotateY", "perspective"], (one) => (one.transform = { x: 0, y: 0, scale: 1, rotation: 0 })),
        summary: keySummary(clip, ["x", "y", "scale", "rotation", "rotateX", "rotateY", "perspective"], () => {
          const now = clip();
          if (!now) return "";
          const { x, y, scale, rotation } = now.transform;
          return x || y || scale !== 1 || rotation ? `${percent(scale)}${rotation ? ` · ${rotation}°` : ""}` : "";
        }),
      },
    ),
    section(
      "v-crop",
      "Crop",
      "purple",
      [crop("cropLeft", "Left", "cropRight", srcW), crop("cropRight", "Right", "cropLeft", srcW), crop("cropTop", "Top", "cropBottom", srcH), crop("cropBottom", "Bottom", "cropTop", srcH), note("On the viewer, pick Crop and drag the edges.")],
      {
        reset: resetAll("Reset crop", ["cropLeft", "cropRight", "cropTop", "cropBottom"], (one) => Object.assign(one, { cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 })),
        summary: keySummary(clip, ["cropLeft", "cropRight", "cropTop", "cropBottom"], () => {
          const now = clip();
          if (!now || !(now.cropLeft + now.cropRight + now.cropTop + now.cropBottom)) return "";
          return `${srcW() - now.cropLeft - now.cropRight}×${srcH() - now.cropTop - now.cropBottom}`;
        }),
      },
    ),
    section("v-fade", "Fade", "green", [fade("In", "fadeIn", "fadeOut"), fade("Out", "fadeOut", "fadeIn")], {
      reset: () => change(id, "Reset fades", (one) => Object.assign(one, { fadeIn: 0, fadeOut: 0 }), false),
      summary: () => {
        const now = clip();
        return now && (now.fadeIn || now.fadeOut) ? `${Number(now.fadeIn.toFixed(2))}s · ${Number(now.fadeOut.toFixed(2))}s` : "";
      },
    }),
  ];
}

/** The buttons that open the Pan/Crop editor on this clip, with the count of its masks. */
function panCropRow(id: string): HTMLElement {
  const { h } = ed.host;
  const masks = findClip(ed.project, id)?.clip.masks?.length ?? 0;
  const open = (tab: "transform" | "mask", label: string, title: string) => {
    const button = h("button", { type: "button", className: "ip-chip", textContent: label, title });
    button.addEventListener("click", () => openClipEditor(id, tab));
    return button;
  };
  return h(
    "div",
    { className: "ip-row ip-wide" },
    h("span", { className: "ip-label", textContent: "Editor" }),
    h("div", { className: "ip-chips" }, open("transform", "Pan/Crop…", "Open the full Pan/Crop editor: crop, frame, 3D and keyframes"), open("mask", masks ? `Masks (${masks})…` : "Masks…", "Draw masks on the clip")),
  );
}

/** Quick places for picture in picture. They set the plain values; keyframes stay. */
function placeChips(id: string): HTMLElement {
  const { h } = ed.host;
  const chips = h("div", { className: "ip-chips" });
  const choices: [string, string, { x: number; y: number; scale: number }][] = [
    ["Full", "Fill the frame", { x: 0, y: 0, scale: 1 }],
    ["◰", "A third of the frame, top left", { x: -0.33, y: -0.31, scale: 0.3 }],
    ["◳", "A third of the frame, top right", { x: 0.33, y: -0.31, scale: 0.3 }],
    ["◱", "A third of the frame, bottom left", { x: -0.33, y: 0.31, scale: 0.3 }],
    ["◲", "A third of the frame, bottom right", { x: 0.33, y: 0.31, scale: 0.3 }],
  ];
  for (const [label, title, value] of choices) {
    const chip = h("button", { type: "button", className: "ip-chip", textContent: label, title });
    chip.addEventListener("click", () =>
      change(id, "Picture in picture", (one) => {
        for (const channel of ["x", "y", "scale"] as const) setValue(one, channel, value[channel]);
      }, false),
    );
    chips.append(chip);
  }
  return h("div", { className: "ip-row ip-wide" }, h("span", { className: "ip-label", textContent: "Place" }), chips);
}

function audioPage(): HTMLElement[] {
  const found = clipOfKind("audio");
  if (!found) return [note("This clip has no sound. Link it to a sound clip with Clip ▸ Link.")];
  const id = found.clip.id;
  const clip = () => clipOfKind("audio")?.clip ?? null;
  const length = () => (clip() ? clipFrames(clip()!, ed.project.fps) / ed.project.fps : 0);
  const fade = (label: string, which: "fadeIn" | "fadeOut", other: "fadeIn" | "fadeOut") =>
    numberField({ label, unit: "s", min: 0, max: () => Math.max(0, length() - (clip()?.[other] ?? 0)), step: 1 / ed.project.fps, digits: 2, drag: 0.02, get: () => clip()?.[which] ?? 0, set: (value) => change(id, `Sound ${label.toLowerCase()}`, (one) => (one[which] = value)) });
  return [
    section("a-volume", "Volume", "amber", [keyField("volume", clip, { label: "Volume", unit: "%", min: 0, max: () => 100, step: 1, digits: 0, drag: 0.5, factor: 100 }), note("100% is the recorded level. ◆ keys the playhead.")], {
      reset: () => change(id, "Reset volume", (one) => (one.volume = []), false),
      summary: keySummary(clip, ["volume"], () => {
        const now = clip();
        return now?.volume.length ? `${Math.round(now.volume[0]![1] * 100)}%` : "";
      }),
    }),
    section("a-fade", "Fade", "amber", [fade("In", "fadeIn", "fadeOut"), fade("Out", "fadeOut", "fadeIn")], {
      reset: () => change(id, "Reset sound fades", (one) => Object.assign(one, { fadeIn: 0, fadeOut: 0 }), false),
      summary: () => {
        const now = clip();
        return now && (now.fadeIn || now.fadeOut) ? `${Number(now.fadeIn.toFixed(2))}s · ${Number(now.fadeOut.toFixed(2))}s` : "";
      },
    }),
  ];
}

function clipPage(): HTMLElement[] {
  const found = focused();
  if (!found) return [];
  const { h } = ed.host;
  const id = found.clip.id;
  const clip = () => focused()?.clip ?? null;
  const fps = ed.project.fps;
  const transitionChips = h("div", { className: "ip-chips" });
  const kinds: [string, "none" | "crossfade" | "dipToBlack"][] = [["None", "none"], ["Cross dissolve", "crossfade"], ["Dip to black", "dipToBlack"]];
  const now = found.clip.transitionIn?.kind ?? "none";
  const before = clipBefore(found.track, found.clip, fps);
  for (const [label, kind] of kinds) {
    const chip = h("button", { type: "button", className: "ip-chip", textContent: label, disabled: kind === "crossfade" && !before, title: kind === "crossfade" && !before ? "A cross dissolve needs a clip right before this one" : label });
    chip.setAttribute("aria-pressed", String(now === kind));
    chip.addEventListener("click", () =>
      change(id, kind === "none" ? "Remove transition" : label, (one) => {
        if (kind === "none") delete one.transitionIn;
        else one.transitionIn = { kind, seconds: one.transitionIn?.seconds ?? Math.min(0.5, clipFrames(one, fps) / fps) };
      }, false),
    );
    transitionChips.append(chip);
  }
  const item = ed.media.get(found.clip.source);
  return [
    section(
      "c-speed",
      "Speed",
      "cyan",
      [
        numberField({ label: "Speed", unit: "%", min: 5, max: () => 1600, step: 1, digits: 0, drag: 1, get: () => (clip()?.speed ?? 1) * 100, set: (value) => setSpeed(new Set([id]), value / 100) }),
        readout("Length", () => (clip() ? tc(clipFrames(clip()!, fps)) : "")),
      ],
      { reset: () => setSpeed(new Set([id]), 1), summary: () => (clip() && clip()!.speed !== 1 ? `${Math.round(clip()!.speed * 100)}%` : "") },
    ),
    section(
      "c-transition",
      "Transition",
      "purple",
      [
        h("div", { className: "ip-row ip-wide" }, h("span", { className: "ip-label", textContent: "Kind" }), transitionChips),
        numberField({
          label: "Length",
          unit: "s",
          min: 0,
          max: () => (clip() ? clipFrames(clip()!, fps) / fps : 0),
          step: 1 / fps,
          digits: 2,
          drag: 0.02,
          disabled: !found.clip.transitionIn,
          get: () => clip()?.transitionIn?.seconds ?? 0,
          set: (value) => change(id, "Transition length", (one) => one.transitionIn && (one.transitionIn.seconds = value)),
        }),
        note("Runs over the start of this clip, from the clip before. Pull the tab at the top of a cut on the timeline."),
      ],
      { summary: () => (clip()?.transitionIn ? `${clip()!.transitionIn!.kind === "crossfade" ? "Dissolve" : "Dip"} ${Number(clip()!.transitionIn!.seconds.toFixed(2))}s` : "") },
    ),
    section("c-facts", "File", "cyan", [
      readout("Name", () => (clip() ? clipName(clip()!) : "")),
      readout("Track", () => focused()?.track.name ?? ""),
      readout("Start", () => (clip() ? tc(clip()!.start) : "")),
      readout("Source", () => (clip() ? `${tc(clip()!.inSeconds * fps)} – ${tc(clip()!.outSeconds * fps)}` : "")),
      readout("Format", () => (item ? (item.kind === "audio" ? "Sound" : `${item.width} × ${item.height}${item.kind === "video" ? ` · ${Number(item.fps.toFixed(2))} fps` : ""}`) : "…")),
      readout("Linked", () => (clip()?.link ? "Yes" : "No")),
    ], { summary: () => focused()?.track.name ?? "" }),
  ];
}

const resolutions: [string, number, number][] = [
  ["1080p", 1920, 1080],
  ["720p", 1280, 720],
  ["4K", 3840, 2160],
  ["1440p", 2560, 1440],
  ["Vertical", 1080, 1920],
  ["Square", 1080, 1080],
];
const rates = [24, 25, 30, 50, 60];

/** The settings of the timeline, when no clip is selected. */
function timelinePage(): HTMLElement[] {
  const { h } = ed.host;
  const { project } = ed;
  const name = h("input", { type: "text", className: "vi-text", value: project.name, spellcheck: false });
  name.setAttribute("aria-label", "Project name");
  name.addEventListener("change", () => {
    const text = name.value.trim();
    if (text && text !== ed.project.name) commit("Rename project", (one) => void (one.name = text));
  });
  const chips = <T,>(choices: [string, T][], on: (value: T) => boolean, pick: (value: T) => void) => {
    const holder = h("div", { className: "ip-chips" });
    for (const [label, value] of choices) {
      const chip = h("button", { type: "button", className: "ip-chip", textContent: label });
      chip.setAttribute("aria-pressed", String(on(value)));
      chip.addEventListener("click", () => pick(value));
      holder.append(chip);
    }
    return holder;
  };
  const clips = project.tracks.reduce((sum, track) => sum + track.clips.length, 0);
  return [
    section("t-timeline", "Timeline", "cyan", [
      h("div", { className: "ip-row ip-wide" }, h("label", { className: "ip-label", textContent: "Name" }), name),
      h(
        "div",
        { className: "ip-row ip-wide" },
        h("span", { className: "ip-label", textContent: "Size" }),
        chips(resolutions.map(([label, w, hh]): [string, [number, number]] => [label, [w, hh]]), ([w, hh]) => project.width === w && project.height === hh, ([w, hh]) => commit(`Size ${w}×${hh}`, (one) => void Object.assign(one, { width: w, height: hh }))),
      ),
      h("div", { className: "ip-row ip-wide" }, h("span", { className: "ip-label", textContent: "Rate" }), chips(rates.map((rate): [string, number] => [`${rate}`, rate]), (rate) => Math.round(project.fps) === rate, (rate) => changeRate(rate))),
      readout("Frame", () => `${ed.project.width} × ${ed.project.height} · ${Number(ed.project.fps.toFixed(2))} fps`),
      readout("Length", () => tc(timelineEnd(ed.project))),
      readout("Clips", () => `${clips} on ${ed.project.tracks.length} tracks`),
      readout("Markers", () => String(ed.project.markers.length)),
      readout("File", () => (ed.path ? `${ed.path}${ed.dirty ? " ●" : ""}` : "Not saved yet")),
    ]),
    note("Select a clip to see its settings. Ctrl+A selects every clip."),
  ];
}

/** A new rate keeps every clip at its time: the frames are counted again. */
function changeRate(rate: number): void {
  const from = ed.project.fps;
  if (rate === Math.round(from)) return;
  commit(`Rate ${rate} fps`, (project) => {
    const factor = rate / from;
    project.fps = rate;
    for (const track of project.tracks) for (const clip of track.clips) clip.start = Math.round(clip.start * factor);
    for (const marker of project.markers) marker.frame = Math.round(marker.frame * factor);
  });
  ed.playhead = Math.round(ed.playhead * (rate / from));
}

// ---- Building and keeping the values current. ----

function showPage(next: Page): void {
  page = next;
  store("record.vinspector.page", next);
  if (next === "audio") touch("volume");
  else if (ed.keyed === "volume") touch("opacity");
  builtFor = "";
  dirty("inspector");
}

function build(): void {
  const { h } = ed.host;
  const holder = document.getElementById("editor-fields")!;
  bound = [];
  summaries = [];
  diamonds = [];
  const found = focused();
  if (!found) {
    holder.replaceChildren(h("div", { className: "ip-page vi-timeline" }, ...timelinePage()));
  } else {
    const tabs = h("div", { className: "ip-tabs", role: "tablist" });
    tabs.setAttribute("aria-label", "Inspector pages");
    for (const one of pages) {
      const tab = h("button", { type: "button", className: `ip-tab ${one.tone}`, role: "tab", textContent: one.label, dataset: { page: one.id } });
      tab.setAttribute("aria-selected", String(page === one.id));
      tab.tabIndex = page === one.id ? 0 : -1;
      tab.addEventListener("click", () => showPage(one.id));
      tabs.append(tab);
    }
    const content = page === "video" ? videoPage() : page === "audio" ? audioPage() : clipPage();
    const count = ed.selection.size;
    const head = h("div", { className: "vi-head" }, h("b", { textContent: clipName(found.clip) }), h("span", { textContent: `${found.track.name}${count > 1 ? ` · ${count} selected` : ""}${found.track.locked ? " · locked" : ""}` }));
    holder.replaceChildren(tabs, head, h("div", { className: "ip-page", role: "tabpanel" }, ...content));
  }
  // Save and Export sit in the top bar beside the record button, and in File.
  const actions = document.getElementById("editor-actions");
  if (actions) {
    actions.replaceChildren();
    actions.hidden = true;
  }
}

function sync(): void {
  for (const field of bound) {
    const value = field.get();
    const text = String(Number(value.toFixed(field.digits)));
    if (document.activeElement !== field.input && field.input.value !== text) field.input.value = text;
    if (field.slider && document.activeElement !== field.slider) field.slider.value = String(value);
  }
  for (const summary of summaries) {
    const text = summary.get();
    if (summary.element.textContent !== text) summary.element.textContent = text;
  }
  for (const { channel, clip, row } of diamonds) {
    const now = clip();
    const here = Boolean(now && keyHere(now, channel));
    const some = Boolean(now && animated(now, channel));
    const diamond = document.getElementById(`key-${channel}`) as HTMLButtonElement | null;
    if (diamond) {
      diamond.classList.toggle("on", here);
      diamond.classList.toggle("some", some);
      diamond.setAttribute("aria-pressed", String(here));
      diamond.disabled = !now || !inside(now);
    }
    const frames = now ? keyFrames(now, channel) : [];
    const previous = document.getElementById(`prev-${channel}`) as HTMLButtonElement | null;
    const next = document.getElementById(`next-${channel}`) as HTMLButtonElement | null;
    if (previous) previous.disabled = !frames.some((frame) => frame < ed.playhead);
    if (next) next.disabled = !frames.some((frame) => frame > ed.playhead);
    row.classList.toggle("sel", ed.keyed === channel);
  }
}

function paintInspector(): void {
  const found = focused();
  const key = JSON.stringify([found?.clip.id ?? null, found?.track.id, page, found ? Boolean(partner(found.clip, "video")) : 0, found ? Boolean(partner(found.clip, "audio")) : 0, found?.clip.transitionIn?.kind ?? "", found ? (clipBefore(found.track, found.clip, ed.project.fps)?.id ?? "") : "", ed.selection.size, found ? "" : [ed.project.width, ed.project.height, ed.project.fps, ed.project.name, ed.project.tracks.length]]);
  if (key !== builtFor) {
    builtFor = key;
    // The page follows the kind of a newly selected clip.
    if (found && page !== "clip") {
      const want: Page = found.track.kind === "audio" ? "audio" : "video";
      if (page !== want && !partner(found.clip, page === "audio" ? "audio" : "video")) page = want;
      if (page === "audio" && ed.keyed !== "volume") ed.keyed = "volume";
      if (page === "video" && ed.keyed === "volume") ed.keyed = "opacity";
    }
    build();
  }
  sync();
}

export function setupInspector(): void {
  onPaint("inspector", paintInspector);
  // A tool that asks for a section (the 3D transform of the viewer): bring the inspector forward on
  // the Video page, open the section and scroll the field into view.
  document.addEventListener("record:revealInspector", (event) => {
    const { section: id, channel } = (event as CustomEvent<{ section: string; channel?: string }>).detail;
    ed.host.openDock("inspector");
    if (!openSections.has(id)) {
      openSections.add(id);
      store("record.vinspector.open", [...openSections]);
    }
    if (page !== "video") page = "video";
    builtFor = "";
    paintInspector();
    const element = document.querySelector<HTMLElement>(`.ip-sec[data-section="${id}"]`);
    const field = (channel && element?.querySelector<HTMLElement>(`.ip-row[data-channel="${channel}"]`)) || element;
    field?.scrollIntoView({ block: "center", behavior: "smooth" });
    field?.classList.add("flash");
    window.setTimeout(() => field?.classList.remove("flash"), 900);
  });
}

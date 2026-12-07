// The panel of numbers of the Pan/Crop editor: a row for every property with
// its keyframe diamond, and the list and the settings of the masks.

import type { ClipMask, KeyedProperty } from "../types";
import { animated, channelNames, keyHere, setValue, toggleKeyAt, valueAt } from "../vkeys";
import { openKeyMenu } from "../vkeymenu";
import { geometryOf } from "../vrender";
import { paintHistory } from "./history";
import { dirty, ed } from "../vstate";
import { setHotRow } from "./strip";
import { addMask, changeMask, deleteMask } from "./tools";
import { ce, root, side, preview, tilt, found, fps, timeIn, edit } from "./view";
import { reset3D } from "./layout";

// ---- The panel of numbers. ----

let fields: { input: HTMLInputElement; get: () => number; digits: number; diamond: HTMLElement | null; property: KeyedProperty | null; log: boolean }[] = [];

interface RowOptions {
  step: number;
  digits: number;
  /** Value units per pixel of drag. */
  drag: number;
  property?: KeyedProperty;
  row?: string;
  /** Scrub in log space: each pixel multiplies (for zoom: tiny and huge both easy). */
  log?: boolean;
}

/** Formats a value: fixed digits, or significant ones for a log value. */
function show(value: number, digits: number, log: boolean): string {
  if (log && Math.abs(value) > 0 && Math.abs(value) < 1) return String(Number(value.toPrecision(4)));
  return String(Number(value.toFixed(digits)));
}

/**
 * A number in the manner of Resolve: drag left or right on the label or the
 * value to change it (Shift fine, Ctrl coarse), click to type, Esc cancels,
 * arrows step.
 */
function numberRow(label: string, unit: string, get: () => number, set: (value: number) => void, options: RowOptions): HTMLElement {
  const { h } = ed.host;
  const log = options.log ?? false;
  const input = h("input", { type: "text", className: "vce-input", spellcheck: false });
  input.inputMode = "decimal";
  input.setAttribute("aria-label", label);
  const name = h("span", { className: "vce-label", textContent: label });
  const num = h("span", { className: "vce-num", title: `${label} · drag to change (Shift fine, Ctrl coarse) · click to type · Esc cancels` }, input, h("span", { className: "vce-unit", textContent: unit }));
  let typedFrom: number | null = null;
  input.addEventListener("focus", () => {
    typedFrom = get();
    num.classList.add("typing");
    input.select();
  });
  input.addEventListener("blur", () => {
    num.classList.remove("typing");
    typedFrom = null;
    syncSide();
  });
  input.addEventListener("change", () => {
    const value = Number(input.value.replace(/[^0-9eE.+-]/g, ""));
    if (input.value.trim() && Number.isFinite(value)) set(value);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (typedFrom !== null) input.value = show(typedFrom, options.digits, log);
      input.blur();
      return;
    }
    if (event.key === "Enter") {
      input.blur();
      return;
    }
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const sign = event.key === "ArrowUp" ? 1 : -1;
    const amount = event.shiftKey ? 0.1 : event.ctrlKey ? 10 : 1;
    set(log ? get() * Math.pow(1.05, sign * amount) : get() + sign * options.step * amount);
  });
  const scrub = (event: PointerEvent, zone: HTMLElement) => {
    if (event.button !== 0 || document.activeElement === input) return;
    event.preventDefault();
    const from = get();
    const origin = event.clientX;
    let moved = false;
    let last = origin;
    let value = from;
    zone.setPointerCapture(event.pointerId);
    zone.classList.add("held");
    const cancel = (key: KeyboardEvent) => {
      if (key.key !== "Escape") return;
      key.preventDefault();
      key.stopPropagation();
      set(from);
      done();
    };
    const move = (next: PointerEvent) => {
      if (!moved && Math.abs(next.clientX - origin) < 3) return;
      if (!moved) {
        moved = true;
        last = next.clientX;
        document.body.classList.add("vce-scrubbing");
      }
      const dx = next.clientX - last;
      last = next.clientX;
      const rate = next.shiftKey ? 0.1 : next.ctrlKey ? 10 : 1;
      value = log ? Math.max(1e-9, value * Math.pow(1.01, dx * rate)) : value + dx * options.drag * rate;
      set(value);
    };
    const done = () => {
      zone.classList.remove("held");
      document.body.classList.remove("vce-scrubbing");
      zone.removeEventListener("pointermove", move);
      zone.removeEventListener("pointerup", up);
      zone.removeEventListener("pointercancel", done);
      window.removeEventListener("keydown", cancel, true);
    };
    const up = () => {
      done();
      // A click without a drag types.
      if (!moved) input.focus();
    };
    zone.addEventListener("pointermove", move);
    zone.addEventListener("pointerup", up);
    zone.addEventListener("pointercancel", done);
    window.addEventListener("keydown", cancel, true);
  };
  name.addEventListener("pointerdown", (event) => scrub(event, name));
  num.addEventListener("pointerdown", (event) => scrub(event, num));
  let diamond: HTMLButtonElement | null = null;
  if (options.property) {
    const property = options.property;
    diamond = h("button", { type: "button", className: "vce-kf", title: `Add or remove a ${channelNames[property].toLowerCase()} keyframe at the playhead` });
    diamond.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2L12.8 8 8 12.8 3.2 8z"/></svg>';
    diamond.addEventListener("click", () => edit("Keyframe", (clip) => void toggleKeyAt(clip, property)));
  }
  fields.push({ input, get, digits: options.digits, diamond, property: options.property ?? null, log });
  const row = h("div", { className: "vce-row" }, name, num, diamond ?? h("span"));
  const linked = options.property ?? options.row;
  if (linked) {
    // The row lights its keyframe row in the strip and its handle on the canvas.
    row.dataset.row = linked;
    row.addEventListener("pointerenter", () => setHotRow(linked));
    row.addEventListener("pointerleave", () => setHotRow(null));
  }
  if (diamond && options.property) {
    const property = options.property;
    // A right-click on the diamond opens the menu of the key at the playhead.
    diamond.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      const clip = found()?.clip;
      if (!clip) return;
      const t = timeIn(clip);
      const index = (clip.keys?.[property] ?? []).findIndex((key) => Math.abs(key[0] - t) < 0.5 / fps());
      if (index < 0) {
        ed.host.say("No keyframe at the playhead · the diamond adds one");
        return;
      }
      openKeyMenu(event.clientX, event.clientY, [{ clipId: ce.id, channel: property, index }]);
    });
  }
  return row;
}

function propertyRow(property: KeyedProperty, label: string, unit: string, factor: number, step: number, digits: number, drag: number, log = false): HTMLElement {
  return numberRow(
    label,
    unit,
    () => {
      const clip = found()?.clip;
      return clip ? valueAt(clip, property, timeIn(clip)) * factor : 0;
    },
    (value) => edit(channelNames[property], (clip) => setValue(clip, property, value / factor), `${ce.id}:${property}`),
    { step, digits, drag, property, log },
  );
}

function group(title: string, ...rows: Node[]): HTMLElement {
  const { h } = ed.host;
  return h("section", { className: "vce-group" }, h("h3", { textContent: title }), ...rows);
}

let historyHost: HTMLElement | null = null;

export function buildSide(): void {
  if (!root) return;
  const { h } = ed.host;
  fields = [];
  const clip = found()?.clip;
  if (!clip) return;
  const parts: Node[] = [];
  const button = (label: string, title: string, action: () => void) => {
    const one = h("button", { type: "button", className: "lbutton", textContent: label, title });
    one.addEventListener("click", action);
    return one;
  };
  if (ce.tab === "transform") {
    const geo = () => {
      const now = found()?.clip;
      return now ? geometryOf(ed.media.get(now.source), ed.project) : { srcW: 1, srcH: 1, fit: 1 };
    };
    const setScale = (scale: number, name: string) => edit(name, (one) => setValue(one, "scale", Math.max(1e-9, scale)), `${ce.id}:scale`);
    const scaleNow = () => {
      const now = found()?.clip;
      return now ? valueAt(now, "scale", timeIn(now)) : 1;
    };
    parts.push(
      group("Position", propertyRow("x", "X", "%", 100, 0.1, 1, 0.2), propertyRow("y", "Y", "%", 100, 0.1, 1, 0.2)),
      group(
        "Size and rotation",
        propertyRow("scale", "Zoom", "%", 100, 1, 1, 0.5, true),
        numberRow("Width", "px", () => geo().srcW * geo().fit * scaleNow(), (value) => setScale(value / (geo().srcW * geo().fit), "Width"), { step: 1, digits: 0, drag: 1, row: "scale", log: true }),
        numberRow("Source", "%", () => geo().fit * scaleNow() * 100, (value) => setScale(value / 100 / geo().fit, "Size of source"), { step: 1, digits: 1, drag: 0.5, row: "scale", log: true }),
        h(
          "div",
          { className: "vce-actions" },
          button("1:1", "One source pixel to one frame pixel", () => setScale(1 / geo().fit, "1:1 size")),
          button("Fit", "Fit the picture in the frame (100%)", () => setScale(1, "Fit size")),
          button("½", "Half the size", () => setScale(scaleNow() / 2, "Half size")),
          button("2×", "Double the size", () => setScale(scaleNow() * 2, "Double size")),
        ),
        propertyRow("rotation", "Roll", "°", 1, 0.5, 1, 0.5),
      ),
      group(
        "3D",
        h("div", { className: "vce-gizmo-wrap" }, tilt, h("div", { className: "vce-gizmo-legend" }, h("span", { className: "x", textContent: "X tilt" }), h("span", { className: "y", textContent: "Y turn" }), h("span", { className: "z", textContent: "Z roll" }))),
        propertyRow("rotateX", "Tilt X", "°", 1, 0.5, 1, 0.5),
        propertyRow("rotateY", "Turn Y", "°", 1, 0.5, 1, 0.5),
        propertyRow("perspective", "Depth", "×", 1, 0.1, 2, 0.02),
        h("div", { className: "vce-actions" }, button("Reset 3D", "Clear the tilt, turn and roll at the playhead", reset3D)),
      ),
    );
    parts.push(
      h(
        "div",
        { className: "vce-actions" },
        button("Reset transform", "Clear position, zoom, rotation and 3D, with their keyframes", () =>
          edit("Reset transform", (one) => {
            one.transform = { x: 0, y: 0, scale: 1, rotation: 0 };
            for (const key of ["x", "y", "scale", "rotation", "rotateX", "rotateY", "perspective"] as const) delete one.keys?.[key];
          }),
        ),
      ),
    );
  } else if (ce.tab === "crop") {
    parts.push(
      group("Crop", propertyRow("cropLeft", "Left", "px", 1, 2, 0, 2), propertyRow("cropRight", "Right", "px", 1, 2, 0, 2), propertyRow("cropTop", "Top", "px", 1, 2, 0, 2), propertyRow("cropBottom", "Bottom", "px", 1, 2, 0, 2)),
      h(
        "div",
        { className: "vce-actions" },
        button("Reset crop", "Clear the crop, with its keyframes", () =>
          edit("Reset crop", (one) => {
            Object.assign(one, { cropLeft: 0, cropRight: 0, cropTop: 0, cropBottom: 0 });
            for (const key of ["cropLeft", "cropRight", "cropTop", "cropBottom"] as const) delete one.keys?.[key];
          }),
        ),
      ),
      h("p", { className: "vce-note", textContent: "Drag the purple edges on the picture to cut." }),
    );
  } else {
    const add = (shape: ClipMask["shape"], label: string) => {
      const button = h("button", { type: "button", className: "vce-shapebtn", title: shape === "path" ? "Add a path mask: click points on the picture; click the first to close" : `Add a ${label.toLowerCase()} mask` });
      const icons: Record<ClipMask["shape"], string> = {
        rectangle: '<rect x="2.5" y="3.5" width="11" height="9" rx="1"/>',
        ellipse: '<ellipse cx="8" cy="8" rx="5.75" ry="4.75"/>',
        path: '<path d="M3 11.5L5 3.5l6 1.5 2 6-6.5 1.5z"/><circle cx="3" cy="11.5" r="1.1" fill="currentColor"/><circle cx="5" cy="3.5" r="1.1" fill="currentColor"/><circle cx="11" cy="5" r="1.1" fill="currentColor"/><circle cx="13" cy="11" r="1.1" fill="currentColor"/>',
      };
      button.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${icons[shape]}</svg><span>${label}</span>`;
      button.addEventListener("click", () => addMask(shape));
      return button;
    };
    parts.push(h("div", { className: "vce-shapes" }, add("rectangle", "Rectangle"), add("ellipse", "Ellipse"), add("path", "Path")));
    const list = h("div", { className: "vce-masks", role: "listbox" });
    for (const mask of clip.masks ?? []) {
      const on = mask.id === ce.mask;
      const enable = h("input", { type: "checkbox", checked: mask.enabled, title: mask.enabled ? "Turn the mask off" : "Turn the mask on" });
      enable.addEventListener("change", () => {
        ce.mask = mask.id;
        changeMask(enable.checked ? "Enable mask" : "Disable mask", (one) => (one.enabled = enable.checked));
      });
      const name = h("input", { type: "text", className: "vce-name", value: mask.name, spellcheck: false });
      name.setAttribute("aria-label", "Mask name");
      name.addEventListener("change", () => {
        ce.mask = mask.id;
        const text = name.value.trim();
        if (text) changeMask("Rename mask", (one) => (one.name = text));
      });
      const remove = h("button", { type: "button", className: "vce-x", title: `Delete ${mask.name}` });
      remove.innerHTML = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2L2 8"/></svg>';
      remove.addEventListener("click", () => deleteMask(mask.id));
      const row = h("div", { className: `vce-mask${on ? " on" : ""}`, role: "option" }, enable, h("span", { className: "vce-shape", textContent: mask.shape === "rectangle" ? "▭" : mask.shape === "ellipse" ? "◯" : "⬠" }), name, remove);
      row.setAttribute("aria-selected", String(on));
      row.dataset.row = `mask:${mask.id}`;
      row.addEventListener("pointerenter", () => setHotRow(`mask:${mask.id}`));
      row.addEventListener("pointerleave", () => setHotRow(null));
      row.addEventListener("pointerdown", (event) => {
        if (event.target instanceof HTMLInputElement || event.target instanceof HTMLButtonElement) return;
        ce.mask = mask.id;
        buildSide();
        dirty("clip");
      });
      list.append(row);
    }
    parts.push(list);
    const mask = clip.masks?.find((one) => one.id === ce.mask);
    if (mask) {
      const mode = h("select", { className: "vce-select" });
      mode.setAttribute("aria-label", "Mode");
      for (const [value, label] of [["add", "Add"], ["subtract", "Subtract"], ["intersect", "Intersect"]] as const) mode.append(h("option", { value, textContent: label, selected: mask.mode === value }));
      mode.addEventListener("change", () => changeMask("Mask mode", (one) => (one.mode = mode.value as ClipMask["mode"])));
      const invert = h("input", { type: "checkbox", checked: mask.invert });
      invert.addEventListener("change", () => changeMask(invert.checked ? "Invert mask" : "Uninvert mask", (one) => (one.invert = invert.checked)));
      const current = () => found()?.clip.masks?.find((one) => one.id === ce.mask);
      parts.push(
        group(
          mask.name,
          h("label", { className: "vce-row" }, h("span", { className: "vce-label", textContent: "Mode" }), mode, h("span")),
          h("label", { className: "vce-row" }, h("span", { className: "vce-label", textContent: "Invert" }), invert, h("span")),
          numberRow("Feather", "px", () => current()?.feather ?? 0, (value) => changeMask("Mask feather", (one) => (one.feather = Math.max(0, Math.min(400, value))), `${ce.mask}:feather`), { step: 1, digits: 0, drag: 0.5, row: `mask:${mask.id}` }),
          numberRow("Opacity", "%", () => (current()?.opacity ?? 1) * 100, (value) => changeMask("Mask opacity", (one) => (one.opacity = Math.max(0, Math.min(100, value)) / 100), `${ce.mask}:opacity`), { step: 1, digits: 0, drag: 0.5, row: `mask:${mask.id}` }),
        ),
        h("p", { className: "vce-note", textContent: mask.shape === "path" ? "Drag a point to move it; drag inside to move the mask." : "Drag a corner to size it; drag inside to move it." }),
      );
    } else if (!(clip.masks ?? []).length) parts.push(h("p", { className: "vce-note", textContent: "Masks keep part of the picture. The first adds; later ones add, subtract or intersect." }));
  }
  const sideTabs = h("div", { className: "vce-sidetabs", role: "tablist" });
  for (const [value, text] of [["props", "Properties"], ["history", "History"]] as const) {
    const one = h("button", { type: "button", role: "tab", className: "vce-sidetab", textContent: text });
    one.setAttribute("aria-selected", String(ce.sideTab === value));
    one.addEventListener("click", () => {
      ce.sideTab = value;
      buildSide();
    });
    sideTabs.append(one);
  }
  if (ce.sideTab === "history") {
    historyHost = h("div", { className: "vch" });
    side.replaceChildren(sideTabs, historyHost);
    paintHistory(historyHost);
    return;
  }
  historyHost = null;
  side.replaceChildren(sideTabs, h("div", { className: "vce-preview-wrap" }, preview, h("span", { textContent: "Result" })), ...parts);
  syncSide();
}

export function syncSide(): void {
  const clip = found()?.clip;
  if (!clip) return;
  if (historyHost) paintHistory(historyHost);
  for (const field of fields) {
    const text = show(field.get(), field.digits, field.log);
    if (document.activeElement !== field.input && field.input.value !== text) field.input.value = text;
    if (field.diamond && field.property) {
      field.diamond.classList.toggle("on", keyHere(clip, field.property));
      field.diamond.classList.toggle("some", animated(clip, field.property));
    }
  }
  root?.querySelector<HTMLButtonElement>('[data-vce="undo"]')?.toggleAttribute("disabled", !ed.history.undoName());
  root?.querySelector<HTMLButtonElement>('[data-vce="redo"]')?.toggleAttribute("disabled", !ed.history.redoName());

}

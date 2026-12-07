// The 3D transform control of the program viewer: the orbit gizmo at the top
// right of the viewer (drag inside to tilt and turn, the ring to roll, Shift
// fine, Ctrl snaps the roll, double-click resets) and a slim bar of scrub
// fields at the bottom right (Tilt, Turn, Roll, Depth). Both write through
// the project's history like the 2D control; with Auto key they key the
// playhead.

import { drawGizmo, dragGizmo, gizmoPart, grabGizmo, type GizmoGrab, type GizmoPart } from "../gizmo3d";
import type { TimelineClip, VideoProject } from "../types";
import { channelNames, setValue, valueAt, type Channel } from "../vkeys";
import { findClip } from "../vmodel";
import { commit, dirty, ed, restore } from "../vstate";
import { canvas, stateAt } from "./program";

const R = 46;
const MARGIN = 12;

/** The centre of the gizmo on the canvas, in CSS pixels. */
function centre(): { x: number; y: number } {
  return { x: canvas.clientWidth - R - MARGIN, y: R + MARGIN };
}

let hover: GizmoPart | null = null;
let held: (GizmoGrab & { id: string; base: VideoProject }) | null = null;

export const threeHeld = () => held !== null;

/** The part of the gizmo under a canvas point. */
export function hitGizmo(x: number, y: number): GizmoPart | null {
  const c = centre();
  return gizmoPart(x - c.x, y - c.y, R);
}

export function paintThree(g: CanvasRenderingContext2D, clip: TimelineClip | null): void {
  syncBar(clip);
  if (!clip) return;
  const c = centre();
  // A soft well under the gizmo so it reads over any picture.
  g.fillStyle = "rgb(0 0 0 / 0.45)";
  g.beginPath();
  g.arc(c.x, c.y, R + 5, 0, Math.PI * 2);
  g.fill();
  drawGizmo(g, c.x, c.y, R, stateAt(clip, ed.playhead), held?.part ?? hover);
}

export function hoverThree(part: GizmoPart | null): void {
  if (part === hover) return;
  hover = part;
  dirty("viewer");
}

export function cursorThree(part: GizmoPart | null): string {
  if (held) return held.part === "ring" ? "alias" : "grabbing";
  return part === "ring" ? "alias" : part === "orbit" ? "grab" : "";
}

function local(x: number, y: number): { x: number; y: number } {
  const c = centre();
  return { x: x - c.x, y: y - c.y };
}

export function pressThree(clip: TimelineClip, part: GizmoPart, x: number, y: number, page: { x: number; y: number }): void {
  held = { ...grabGizmo(part, page.x, page.y, local(x, y), stateAt(clip, ed.playhead)), id: clip.id, base: ed.history.current() };
  dirty("viewer");
}

export function dragThree(event: PointerEvent, x: number, y: number): void {
  if (!held) return;
  ed.project = structuredClone(held.base);
  const clip = findClip(ed.project, held.id)?.clip;
  if (!clip) return;
  const values = dragGizmo(held, event.clientX, event.clientY, local(x, y), event);
  for (const [channel, value] of Object.entries(values) as [Channel, number][]) {
    if (Math.abs(value - (held.from as unknown as Record<string, number>)[channel]!) > 1e-6) setValue(clip, channel, value);
  }
  dirty("viewer", "inspector", "timeline");
}

export function releaseThree(keep: boolean): void {
  if (!held) return;
  const ring = held.part === "ring";
  held = null;
  if (keep) commit(ring ? "Roll" : "Orbit", () => undefined);
  else restore();
  dirty("viewer");
}

/** Clears the tilt, turn and roll at the playhead. */
export function resetThree(clip: TimelineClip): void {
  commit("Reset 3D", (project) => {
    const one = findClip(project, clip.id)?.clip;
    if (!one) return false;
    for (const channel of ["rotateX", "rotateY", "rotation"] as const) if (Math.abs(valueAt(one, channel)) > 1e-6) setValue(one, channel, 0);
    return true;
  });
}

// ---- The bar of scrub fields. ----

interface Field {
  channel: Channel;
  label: string;
  unit: string;
  digits: number;
  drag: number;
  min: number;
  max: number;
  input: HTMLInputElement;
}

let bar: HTMLElement | null = null;
let fields: Field[] = [];
let target: string | null = null;

function buildBar(): HTMLElement {
  const { h } = ed.host;
  const specs: Omit<Field, "input">[] = [
    { channel: "rotateX", label: "Tilt", unit: "°", digits: 1, drag: 0.5, min: -Infinity, max: Infinity },
    { channel: "rotateY", label: "Turn", unit: "°", digits: 1, drag: 0.5, min: -Infinity, max: Infinity },
    { channel: "rotation", label: "Roll", unit: "°", digits: 1, drag: 0.5, min: -360, max: 360 },
    { channel: "perspective", label: "Depth", unit: "×", digits: 2, drag: 0.02, min: 0.2, max: 20 },
  ];
  const element = h("div", { className: "v3d-bar edit-only", role: "group" });
  element.setAttribute("aria-label", "3D transform");
  fields = specs.map((spec) => {
    const id = `v3d-${spec.channel}`;
    const label = h("label", { htmlFor: id, className: "v3d-label", textContent: spec.label, title: `${spec.label} · drag to change, Shift for fine steps` });
    const input = h("input", { type: "text", id, className: "v3d-input", spellcheck: false });
    input.inputMode = "decimal";
    const field: Field = { ...spec, input };
    const fit = (value: number) => Math.min(spec.max, Math.max(spec.min, Number(value.toFixed(spec.digits))));
    label.addEventListener("pointerdown", (event) => {
      const clip = target ? findClip(ed.project, target)?.clip : null;
      if (!clip || event.button !== 0) return;
      event.preventDefault();
      label.setPointerCapture(event.pointerId);
      label.classList.add("held");
      const base = ed.history.current();
      const id = clip.id;
      const from = valueAt(clip, spec.channel);
      const origin = event.clientX;
      let moved = false;
      const move = (next: PointerEvent) => {
        moved = true;
        ed.project = structuredClone(base);
        const one = findClip(ed.project, id)?.clip;
        if (!one) return;
        setValue(one, spec.channel, fit(from + (next.clientX - origin) * spec.drag * (next.shiftKey ? 0.1 : 1)));
        dirty("viewer", "inspector", "timeline");
      };
      const up = (keep: boolean) => {
        label.classList.remove("held");
        label.removeEventListener("pointermove", move);
        label.removeEventListener("pointerup", done);
        label.removeEventListener("pointercancel", cancel);
        if (!moved) return;
        if (keep) commit(channelNames[spec.channel], () => undefined);
        else restore();
      };
      const done = () => up(true);
      const cancel = () => up(false);
      label.addEventListener("pointermove", move);
      label.addEventListener("pointerup", done);
      label.addEventListener("pointercancel", cancel);
    });
    input.addEventListener("focus", () => input.select());
    const put = (value: number) => {
      if (!target || !Number.isFinite(value)) return;
      const id = target;
      commit(channelNames[spec.channel], (project) => {
        const one = findClip(project, id)?.clip;
        if (!one) return false;
        setValue(one, spec.channel, fit(value));
        return true;
      });
    };
    input.addEventListener("change", () => put(Number(input.value)));
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter") input.blur();
      if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
      event.preventDefault();
      const clip = target ? findClip(ed.project, target)?.clip : null;
      if (!clip) return;
      const step = spec.digits > 1 ? 0.05 : 1;
      put(valueAt(clip, spec.channel) + (event.key === "ArrowUp" ? 1 : -1) * step * (event.shiftKey ? 10 : 1));
    });
    element.append(h("span", { className: "v3d-field" }, label, h("span", { className: "v3d-num" }, input, h("span", { className: "v3d-unit", textContent: spec.unit }))));
    return field;
  });
  const reset = h("button", { type: "button", className: "v3d-reset", title: "Reset 3D: clear the tilt, turn and roll at the playhead", textContent: "Reset" });
  reset.addEventListener("click", () => {
    const clip = target ? findClip(ed.project, target)?.clip : null;
    if (clip) resetThree(clip);
  });
  element.append(reset);
  canvas.parentElement?.append(element);
  return element;
}

function syncBar(clip: TimelineClip | null): void {
  const show = ed.overlay === "3d" && ed.viewer === "timeline" && clip !== null;
  if (!show) {
    if (bar) bar.hidden = true;
    target = null;
    return;
  }
  bar ??= buildBar();
  bar.hidden = false;
  target = clip.id;
  for (const field of fields) {
    if (document.activeElement === field.input) continue;
    const text = String(Number(valueAt(clip, field.channel).toFixed(field.digits)));
    if (field.input.value !== text) field.input.value = text;
  }
}

// The overview under the timeline: the whole project in miniature, one thin
// lane per track, and a box over the part the tracks show. The box's grips
// set the zoom, its body pans the view, and a click beside it centres the
// view there; the tracks follow as it moves. The zoom controls sit at both
// ends of the strip.

import { token } from "./draw";
import { keysOf } from "./keys";
import { clipEnd, timelineEnd } from "./vmodel";
import { MAX_SCALE, fitScale, zoomBy, zoomFit, zoomSelection, zoomToggle } from "./vops";
import { dirty, ed, onPaint } from "./vstate";
import { rows } from "./vtimeline";

let canvas: HTMLCanvasElement;
let slider: HTMLInputElement;

/** How far the grips glow: eased towards 1 under the pointer, 0 away from it. */
const glow = { left: 0, right: 0, body: 0 };
const target = { left: 0, right: 0, body: 0 };
let easing = 0;

const MIN_PX = 14;

function fit(): [CanvasRenderingContext2D, number, number] {
  const ratio = window.devicePixelRatio || 1;
  const width = Math.max(1, canvas.clientWidth);
  const height = Math.max(1, canvas.clientHeight);
  if (canvas.width !== Math.round(width * ratio) || canvas.height !== Math.round(height * ratio)) {
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
  }
  const g = canvas.getContext("2d")!;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  return [g, width, height];
}

/** The frames the strip spans: the project, the view, and at least ten seconds. */
function total(): number {
  const span = ed.view.width / ed.view.scale;
  return Math.max(timelineEnd(ed.project) * 1.03, ed.view.first + span, ed.project.fps * 10);
}

/** The box of the visible window on the strip. */
function windowBox(width: number): { x: number; w: number } {
  const all = total();
  const span = ed.view.width / ed.view.scale;
  const x = (ed.view.first / all) * width;
  const w = Math.max(MIN_PX, (span / all) * width);
  return { x: Math.min(width - w, x), w };
}

function paint(): void {
  if (!canvas) return;
  const [g, width, height] = fit();
  const all = total();
  const c = { video: "#33416a", audio: "#1f4d43", selV: token("--cyan"), selA: token("--green") };
  g.fillStyle = "#0b0e13";
  g.fillRect(0, 0, width, height);
  // One lane per track, in the order the tracks show.
  const list = rows();
  const lane = Math.max(2, Math.min(6, (height - 6) / Math.max(1, list.length)));
  list.forEach((row, index) => {
    const y = 3 + index * lane;
    for (const clip of row.track.clips) {
      const x0 = (clip.start / all) * width;
      const x1 = (clipEnd(clip, ed.project.fps) / all) * width;
      const selected = ed.selection.has(clip.id);
      g.fillStyle = selected ? (row.track.kind === "video" ? c.selV : c.selA) : row.track.kind === "video" ? c.video : c.audio;
      g.globalAlpha = clip.enabled ? 1 : 0.4;
      g.fillRect(x0, y, Math.max(1, x1 - x0 - 0.5), lane - 1);
    }
  });
  g.globalAlpha = 1;
  // The markers and the playhead.
  for (const marker of ed.project.markers) {
    g.fillStyle = token(`--${marker.color}`) || c.selV;
    g.fillRect((marker.frame / all) * width - 1, 0, 2, 3);
  }
  // The window: a lifted box with a grip at each side, no outline.
  const box = windowBox(width);
  g.fillStyle = `rgb(255 255 255 / ${0.08 + glow.body * 0.05})`;
  g.beginPath();
  g.roundRect(box.x, 0, box.w, height, 3);
  g.fill();
  for (const [side, x] of [["left", box.x], ["right", box.x + box.w - 6]] as const) {
    g.fillStyle = `rgb(226 232 240 / ${0.28 + glow[side] * 0.5})`;
    g.beginPath();
    g.roundRect(x, 2, 6, height - 4, 2);
    g.fill();
  }
  const playhead = (ed.playhead / all) * width;
  g.fillStyle = token("--red");
  g.fillRect(Math.round(playhead) - 0.5, 0, 1.5, height);
  // The slider follows the zoom unless it is in use.
  if (slider && document.activeElement !== slider) slider.value = String(zoomLevel());
}

function ease(): void {
  easing = 0;
  let moving = false;
  for (const key of ["left", "right", "body"] as const) {
    const next = glow[key] + (target[key] - glow[key]) * 0.25;
    glow[key] = Math.abs(next - target[key]) < 0.01 ? target[key] : next;
    if (glow[key] !== target[key]) moving = true;
  }
  paint();
  if (moving && !window.matchMedia("(prefers-reduced-motion: reduce)").matches) easing = requestAnimationFrame(ease);
  else {
    Object.assign(glow, target);
    paint();
  }
}

function setTarget(zone: "left" | "right" | "body" | null): void {
  target.left = zone === "left" ? 1 : 0;
  target.right = zone === "right" ? 1 : 0;
  target.body = zone === "body" ? 1 : 0;
  if (!easing) easing = requestAnimationFrame(ease);
}

function zoneAt(x: number): "left" | "right" | "body" | null {
  const box = windowBox(canvas.clientWidth);
  const nearLeft = Math.abs(x - (box.x + 3)) <= 6;
  const nearRight = Math.abs(x - (box.x + box.w - 3)) <= 6;
  if (nearLeft && nearRight) return x < box.x + box.w / 2 ? "left" : "right";
  if (nearLeft) return "left";
  if (nearRight) return "right";
  return x >= box.x && x <= box.x + box.w ? "body" : null;
}

/** The zoom slider runs from 0, the whole project, to 100, a few frames. */
function zoomLevel(): number {
  const least = fitScale();
  return Math.round((Math.log(ed.view.scale / least) / Math.log(MAX_SCALE / least)) * 1000) / 10;
}

let held: null | { zone: "left" | "right" | "body"; grab: number; right: number; left: number } = null;

function framesAt(x: number): number {
  return (x / Math.max(1, canvas.clientWidth)) * total();
}

function apply(x: number): void {
  if (!held) return;
  const all = total();
  const width = canvas.clientWidth;
  const least = Math.max(ed.view.width / MAX_SCALE, (MIN_PX / width) * all);
  if (held.zone === "body") ed.view.first = Math.max(0, framesAt(x - held.grab));
  else if (held.zone === "left") {
    const first = Math.max(0, Math.min(held.right - least, framesAt(x)));
    ed.view.first = first;
    ed.view.scale = ed.view.width / (held.right - first);
  } else {
    const end = Math.max(held.left + least, framesAt(x));
    ed.view.first = held.left;
    ed.view.scale = ed.view.width / (end - held.left);
  }
  dirty("timeline", "over", "overview", "chrome");
}

function point(event: PointerEvent): number {
  return event.clientX - canvas.getBoundingClientRect().left;
}

function setupPointer(): void {
  canvas.addEventListener("pointermove", (event) => {
    const x = point(event);
    if (held) {
      apply(x);
      return;
    }
    const zone = zoneAt(x);
    canvas.style.cursor = zone === "left" || zone === "right" ? "ew-resize" : zone === "body" ? "grab" : "pointer";
    setTarget(zone);
  });
  canvas.addEventListener("pointerleave", () => {
    if (!held) setTarget(null);
  });
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const x = point(event);
    canvas.setPointerCapture(event.pointerId);
    const box = windowBox(canvas.clientWidth);
    const span = ed.view.width / ed.view.scale;
    let zone = zoneAt(x);
    // A press beside the box centres the view there, and goes on as a pan.
    if (!zone) {
      ed.view.first = Math.max(0, framesAt(x) - span / 2);
      dirty("timeline", "over", "overview", "chrome");
      zone = "body";
      held = { zone, grab: windowBox(canvas.clientWidth).w / 2, right: ed.view.first + span, left: ed.view.first };
    } else held = { zone, grab: x - box.x, right: ed.view.first + span, left: ed.view.first };
    if (zone === "body") canvas.style.cursor = "grabbing";
    setTarget(zone);
  });
  const end = () => {
    held = null;
    canvas.style.cursor = "";
    setTarget(null);
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("wheel", (event) => {
    event.preventDefault();
    if (event.ctrlKey || event.altKey) zoomBy(event.deltaY > 0 ? 1.25 : 0.8, framesAt(point(event as unknown as PointerEvent)));
    else {
      ed.view.first = Math.max(0, ed.view.first + ((event.deltaY || event.deltaX) / Math.max(1, canvas.clientWidth)) * total());
      dirty("timeline", "over", "overview");
    }
  }, { passive: false });
}

const lineIcon = (path: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
const icons = {
  out: lineIcon("M3 8h10"),
  in: lineIcon("M3 8h10M8 3v10"),
  fit: lineIcon("M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5"),
  selection: lineIcon("M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5M5.5 6h5v4h-5z"),
  toggle: lineIcon("M6.5 2.5a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM9.5 9.5L14 14M4.5 6.5h4"),
};

function button(label: string, keys: string, icon: string, run: () => void): HTMLButtonElement {
  const element = ed.host.h("button", { type: "button", className: "ic", title: keys ? `${label} · ${keys}` : label });
  element.setAttribute("aria-label", label);
  element.innerHTML = icon;
  element.addEventListener("click", run);
  return element;
}

export function setupOverview(): void {
  const holder = document.getElementById("vt-ov");
  if (!holder) return;
  const { h } = ed.host;
  canvas = h("canvas", { className: "vt-ov-canvas" });
  canvas.setAttribute("aria-label", "Overview: drag the box to pan, its edges to zoom");
  slider = h("input", { type: "range", min: "0", max: "100", step: "0.1", title: "Zoom" });
  slider.setAttribute("aria-label", "Zoom");
  slider.addEventListener("input", () => {
    const least = fitScale();
    const scale = least * (MAX_SCALE / least) ** (Number(slider.value) / 100);
    zoomBy(ed.view.scale / scale);
  });
  holder.replaceChildren(
    h(
      "div",
      { className: "group vt-ov-fit" },
      button("Fit the project", keysOf("zoomFit"), icons.fit, zoomFit),
      button("Fit the selection", keysOf("zoomSelection"), icons.selection, () => void zoomSelection()),
      button("Zoom toggle: the whole project, and back", keysOf("zoomToggle"), icons.toggle, zoomToggle),
    ),
    canvas,
    h("div", { className: "group vt-ov-zoom" }, button("Zoom out", keysOf("zoomOut"), icons.out, () => zoomBy(2)), slider, button("Zoom in", keysOf("zoomIn"), icons.in, () => zoomBy(0.5))),
  );
  setupPointer();
  onPaint("overview", paint);
  if ("ResizeObserver" in window) new ResizeObserver(() => dirty("overview")).observe(canvas);
}

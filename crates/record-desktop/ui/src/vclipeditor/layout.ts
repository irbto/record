// The layout of the Pan/Crop editor: the head with its tabs, the stage with
// the view bar and the tilt pad, the foot with the transport; the keys; and
// opening and closing.

import { clipEnd, clipFrames, findClip } from "../vmodel";
import { seek, tc } from "../vops";
import { clipStateAt, type ClipState } from "../vrender";
import { commit, dirty, ed, onPaint, redo, restore, undo } from "../vstate";
import { playForward, playReverse, setShuttle, step, togglePlay } from "../vviewer";
import { noteMode } from "./history";
import { paintStage, paintPreview, paintGizmo, gizmo } from "./paint";
import { GIZMO_RING, dragGizmo, grabGizmo, type GizmoGrab } from "../gizmo3d";
import { buildSide, syncSide } from "./panel";
import { keyRows, stripScale, paintKeys, seekIn, deleteKey, setupStrip, stripFit, setupStripHint } from "./strip";
import { held, setHeld, writeProps, onDown, onMove, onUp, canvasPoint, finishPath, deleteMask } from "./tools";
import { type Tab, ce, root, stage, keysCanvas, side, tilt, setRoot, setStage, setKeysCanvas, setSide, setPreview, setTilt, found, fps, timeIn, withAuto, edit, fitView, zoomAt, actualSize, viewZoom } from "./view";

// ---- Building and opening. ----

function paintAll(): void {
  if (!ce.open || !root) return;
  const now = found();
  if (!now) {
    closeClipEditor();
    return;
  }
  // Playback stays inside the clip.
  const end = clipEnd(now.clip, fps());
  if (ed.shuttle !== 0 && (ed.playhead >= end || ed.playhead < now.clip.start)) {
    setShuttle(0);
    seek(Math.min(end - 1, Math.max(now.clip.start, ed.playhead)), false);
  }
  paintStage();
  paintPreview();
  paintGizmo();
  paintKeys();
  syncSide();
  const head = root.querySelector(".vce-time");
  const pct = root.querySelector(".vce-zoom-pct");
  if (pct) pct.textContent = `${Math.round(viewZoom() * 100)}%`;
  if (head) head.textContent = `${tc(timeIn(now.clip) * fps())} / ${tc(clipFrames(now.clip, fps()))}`;
}

/** Shows the source or the result, and presses its button. */
function setShow(value: "source" | "result"): void {
  ce.show = value;
  for (const one of root?.querySelectorAll<HTMLElement>(".vce-show button") ?? []) one.setAttribute("aria-pressed", String(one.dataset.show === value));
}

function iconButton(label: string, svg: string, action: () => void, extra = ""): HTMLButtonElement {
  const button = ed.host.h("button", { type: "button", className: `vce-ic ${extra}`, title: label });
  button.setAttribute("aria-label", label.split(" · ")[0]!);
  button.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${svg}</svg>`;
  button.addEventListener("click", action);
  return button;
}

export const TAB_NAMES: Record<Tab, string> = { transform: "Transform", crop: "Crop", mask: "Mask" };

function setTab(tab: Tab): void {
  if (ce.open && ce.tab !== tab) noteMode("Mode switched", `${TAB_NAMES[ce.tab]} → ${TAB_NAMES[tab]}`);
  ce.tab = tab;
  setShow(ce.showBy[tab]);
  ce.placing = null;
  ce.key = null;
  ce.strip.scrollY = 0;
  for (const button of root?.querySelectorAll<HTMLElement>(".vce-tab") ?? []) button.setAttribute("aria-selected", String(button.dataset.tab === tab));
  root?.setAttribute("data-mode", tab);
  buildSide();
  dirty("clip");
}

function build(): void {
  const { h } = ed.host;
  const tabIcons: Record<Tab, string> = {
    transform: '<path d="M8 1.5v13M1.5 8h13M8 1.5l-2 2M8 1.5l2 2M8 14.5l-2-2M8 14.5l2-2M1.5 8l2-2M1.5 8l2 2M14.5 8l-2-2M14.5 8l-2 2"/>',
    crop: '<path d="M4 1.5V12h10.5M1.5 4H12v10.5"/>',
    mask: '<rect x="2" y="2" width="12" height="12" rx="2"/><circle cx="8" cy="8" r="3.4"/>',
  };
  const tabTitles: Record<Tab, string> = {
    transform: "Transform: the camera on the picture · position, zoom, rotation, 3D · 1",
    crop: "Crop: cut the edges of the picture · 2",
    mask: "Mask: draw shapes that keep part of the picture · 3",
  };
  const tabs = (["transform", "crop", "mask"] as const).map((tab) => {
    const button = h("button", { type: "button", className: `vce-tab ${tab}`, role: "tab", dataset: { tab }, title: tabTitles[tab] });
    button.innerHTML = `<svg viewBox="0 0 16 16" aria-hidden="true">${tabIcons[tab]}</svg><span>${TAB_NAMES[tab]}</span><kbd>${tab === "transform" ? 1 : tab === "crop" ? 2 : 3}</kbd>`;
    button.addEventListener("click", () => setTab(tab));
    return button;
  });
  const auto = h("button", { type: "button", className: "vce-auto", title: "Auto key: a change at the playhead writes a keyframe for each property it changes", textContent: "Auto key" });
  auto.setAttribute("aria-pressed", String(ce.autoKey));
  auto.addEventListener("click", () => {
    ce.autoKey = !ce.autoKey;
    noteMode(ce.autoKey ? "Auto key turned on" : "Auto key turned off");
    auto.setAttribute("aria-pressed", String(ce.autoKey));
  });
  const undoButton = iconButton("Undo · Ctrl+Z", '<path d="M3 8a5 5 0 1 0 1.5-3.5M3 2.5v3h3"/>', undo);
  undoButton.dataset.vce = "undo";
  const redoButton = iconButton("Redo · Ctrl+Y", '<path d="M13 8a5 5 0 1 1-1.5-3.5M13 2.5v3h-3"/>', redo);
  redoButton.dataset.vce = "redo";
  const done = h("button", { type: "button", className: "button save vce-done", textContent: "Done", title: "Close the editor · Esc" });
  done.addEventListener("click", closeClipEditor);
  const head = h("header", { className: "vce-head" }, h("div", { className: "vce-tabs", role: "tablist" }, ...tabs), h("span", { className: "vce-time" }), h("span", { className: "vce-gap" }), auto, undoButton, redoButton, done);
  setStage(h("canvas", { className: "vce-canvas" }));
  stage.setAttribute("aria-label", "The clip's picture");
  const showSeg = h("div", { className: "seg vce-show" });
  for (const [value, label] of [["source", "Source"], ["result", "Result"]] as const) {
    const button = h("button", { type: "button", textContent: label, dataset: { show: value }, title: value === "source" ? "The source picture: crop and masks work here; in Transform the dashed frame is the camera (the inverse of the move)" : "The clip as the program shows it: Transform works here" });
    button.setAttribute("aria-pressed", String(ce.show === value));
    button.addEventListener("click", () => {
      if (ce.show !== value) noteMode("View switched", value === "source" ? "Source" : "Result");
      ce.showBy[ce.tab] = value;
      setShow(value);
      dirty("clip");
    });
    showSeg.append(button);
  }
  const viewBar = h("div", { className: "vce-viewbar left" }, showSeg);
  const zoomBar = h(
    "div",
    { className: "vce-viewbar right vce-zoom" },
    iconButton("Zoom out · wheel", '<path d="M3 8h10"/>', () => zoomAt(0.8, { x: stage.clientWidth / 2, y: stage.clientHeight / 2 })),
    h("span", { className: "vce-zoom-pct", textContent: "100%" }),
    iconButton("Zoom in · wheel", '<path d="M3 8h10M8 3v10"/>', () => zoomAt(1.25, { x: stage.clientWidth / 2, y: stage.clientHeight / 2 })),
    iconButton("Fit", '<path d="M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5"/>', fitView),
    iconButton("100%", '<path d="M4 5l2-1.5V12M9 4.5h3v3.5H9zM9 12h3V8"/>', actualSize),
  );
  setTilt(h("canvas", { className: "vce-gizmo", title: "3D: drag inside to orbit (tilt and turn), drag the ring to roll · Shift fine, Ctrl snaps the roll · double-click resets" }));
  setupGizmo();
  const stageWrap = h("div", { className: "vce-stage" }, stage, viewBar, zoomBar);
  setSide(h("aside", { className: "vce-side" }));
  setPreview(h("canvas", { className: "vce-preview" }));
  setKeysCanvas(h("canvas", { className: "vce-keys" }));
  keysCanvas.setAttribute("aria-label", "Keyframes of the clip");
  const play = iconButton("Play · Space", '<path d="M4 3v10l9-5z" fill="currentColor" stroke="none"/>', togglePlay);
  const foot = h(
    "div",
    { className: "vce-footbar" },
    iconButton("Play reverse · J", '<path d="M12 3v10L3 8z" fill="currentColor" stroke="none"/>', playReverse),
    iconButton("Stop · K", '<path d="M4 4h8v8H4z" fill="currentColor" stroke="none"/>', () => setShuttle(0)),
    play,
    iconButton("Play forward faster · L", '<path d="M3 3v10l5-5zM8 3v10l5-5z" fill="currentColor" stroke="none"/>', playForward),
    h("span", { className: "vce-gap" }),
    iconButton("Zoom out the keyframes", '<path d="M3 8h10"/>', () => {
      const clip = found()?.clip;
      if (clip) ce.strip.scale = Math.max(4, stripScale(clip) * 0.7);
      dirty("clip");
    }),
    iconButton("Zoom in the keyframes", '<path d="M3 8h10M8 3v10"/>', () => {
      const clip = found()?.clip;
      if (clip) ce.strip.scale = Math.min(4000, stripScale(clip) * 1.4);
      dirty("clip");
    }),
    iconButton("Fit the keyframes", '<path d="M2 5.5V2h3.5M10.5 2H14v3.5M14 10.5V14h-3.5M5.5 14H2v-3.5"/>', stripFit),
  );
  const hint = h("span", { className: "vce-rest-hint", textContent: "Double-click a row to add a keyframe, a diamond to delete it · drag diamonds to move them · Ctrl+wheel zooms" });
  hint.setAttribute("aria-hidden", "true");
  const split = h("div", { className: "vce-split", title: "Drag to size the keyframes · double-click resets" });
  split.setAttribute("role", "separator");
  split.setAttribute("aria-orientation", "horizontal");
  setRoot(h("div", { className: "vce", role: "dialog" }, head, h("div", { className: "vce-main" }, stageWrap, side), split, h("div", { className: "vce-foot" }, foot, keysCanvas, hint)));
  setupSplit(split);
  setupStripHint(hint);
  root!.setAttribute("aria-label", "Pan/Crop editor");
  document.body.append(root!);
  stage.addEventListener("pointerdown", onDown);
  stage.addEventListener("pointermove", onMove);
  stage.addEventListener("pointerup", onUp);
  stage.addEventListener("pointercancel", () => {
    if (held && held.handle.kind !== "view") restore();
    setHeld(null);
  });
  stage.addEventListener("dblclick", () => {
    if (ce.placing && ce.placing.length >= 3) finishPath();
  });
  stage.addEventListener("wheel", (event) => {
    event.preventDefault();
    // A steady rate: one notch (100 units) is about 15%, whatever the zoom.
    const delta = event.deltaMode === 1 ? event.deltaY * 33 : event.deltaY;
    zoomAt(Math.pow(1.0014, -delta), canvasPoint(event));
  }, { passive: false });
  stage.addEventListener("auxclick", (event) => event.preventDefault());
  setupStrip();
  if ("ResizeObserver" in window) new ResizeObserver(() => dirty("clip")).observe(root!);
}

const FOOT_KEY = "record.vce.footHeight";

/** The splitter between the canvas and the keyframes: drag to size, double-click resets; the height is kept. */
function setupSplit(split: HTMLElement): void {
  const apply = (height: number | null) => {
    if (height === null) root!.style.removeProperty("--vce-foot");
    else root!.style.setProperty("--vce-foot", `${Math.round(height)}px`);
  };
  const saved = Number(localStorage.getItem(FOOT_KEY));
  if (saved > 0) apply(saved);
  const limit = (height: number) => Math.max(120, Math.min(root!.clientHeight - 260, height));
  let from: { y: number; height: number } | null = null;
  split.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    split.setPointerCapture(event.pointerId);
    from = { y: event.clientY, height: root!.querySelector<HTMLElement>(".vce-foot")!.getBoundingClientRect().height };
    split.classList.add("held");
  });
  split.addEventListener("pointermove", (event) => {
    if (!from) return;
    apply(limit(from.height - (event.clientY - from.y)));
    dirty("clip");
  });
  const end = () => {
    if (!from) return;
    from = null;
    split.classList.remove("held");
    const value = root!.style.getPropertyValue("--vce-foot");
    if (value) localStorage.setItem(FOOT_KEY, String(parseFloat(value)));
  };
  split.addEventListener("pointerup", end);
  split.addEventListener("pointercancel", end);
  split.addEventListener("dblclick", () => {
    apply(null);
    localStorage.removeItem(FOOT_KEY);
    dirty("clip");
  });
}

function setupGizmo(): void {
  let from: (GizmoGrab & { base: import("../types").VideoProject; state: ClipState }) | null = null;
  const local = (event: PointerEvent) => {
    const box = tilt.getBoundingClientRect();
    return { x: event.clientX - box.left - box.width / 2, y: event.clientY - box.top - box.height / 2, r: box.width / 2 };
  };
  tilt.addEventListener("pointerdown", (event) => {
    const clip = found()?.clip;
    if (!clip || event.button !== 0) return;
    event.preventDefault();
    tilt.setPointerCapture(event.pointerId);
    const state = clipStateAt(clip, timeIn(clip));
    const p = local(event);
    const ring = Math.hypot(p.x, p.y) > p.r * GIZMO_RING;
    from = { ...grabGizmo(ring ? "ring" : "orbit", event.clientX, event.clientY, p, state), base: ed.history.current(), state };
    gizmo.dragging = ring ? "ring" : "orbit";
    dirty("clip");
  });
  tilt.addEventListener("pointermove", (event) => {
    if (!from) {
      const p = local(event);
      const next = Math.hypot(p.x, p.y) > p.r * GIZMO_RING ? "ring" : "orbit";
      tilt.style.cursor = next === "ring" ? "alias" : "grab";
      if (gizmo.hover !== next) {
        gizmo.hover = next;
        dirty("clip");
      }
      return;
    }
    tilt.style.cursor = from.part === "ring" ? "alias" : "grabbing";
    const base = from;
    ed.project = structuredClone(base.base);
    const clip = found()?.clip;
    if (!clip) return;
    const values = dragGizmo(base, event.clientX, event.clientY, local(event), event);
    withAuto(() => writeProps(clip, values, base.state));
    dirty("clip", "viewer", "inspector", "timeline");
  });
  const release = (keep: boolean) => {
    if (!from) return;
    const ring = from.part === "ring";
    from = null;
    gizmo.dragging = null;
    tilt.style.cursor = "";
    if (keep) commit(ring ? "Roll" : "Orbit", () => undefined);
    else restore();
    dirty("clip");
  };
  tilt.addEventListener("pointerup", () => release(true));
  tilt.addEventListener("pointercancel", () => release(false));
  tilt.addEventListener("pointerleave", () => {
    if (gizmo.hover) {
      gizmo.hover = null;
      dirty("clip");
    }
  });
  tilt.addEventListener("dblclick", reset3D);
}

export function reset3D(): void {
  edit("Reset 3D", (clip) => writeProps(clip, { rotateX: 0, rotateY: 0, rotation: 0 }, clipStateAt(clip, timeIn(clip))));
}

function onKey(event: KeyboardEvent): void {
  if (!ce.open) return;
  const target = event.target as HTMLElement | null;
  if (document.querySelector("dialog[open]")) return;
  const typing = target instanceof HTMLInputElement && target.type !== "checkbox";
  if (typing || target instanceof HTMLSelectElement) {
    if (event.key === "Escape") target.blur();
    return;
  }
  const handled = () => {
    event.preventDefault();
    event.stopPropagation();
  };
  const key = event.key;
  const ctrl = event.ctrlKey || event.metaKey;
  if (key === "Escape") {
    handled();
    if (ce.placing) {
      ce.placing = null;
      dirty("clip");
    } else closeClipEditor();
  } else if (key === "Enter" && ce.placing) {
    handled();
    finishPath();
  } else if (ctrl && key.toLowerCase() === "z") {
    handled();
    if (event.shiftKey) redo();
    else undo();
  } else if (ctrl && key.toLowerCase() === "y") {
    handled();
    redo();
  } else if (key === " ") {
    handled();
    togglePlay();
  } else if (!ctrl && key.toLowerCase() === "j") {
    handled();
    playReverse();
  } else if (!ctrl && key.toLowerCase() === "k") {
    handled();
    setShuttle(0);
  } else if (!ctrl && key.toLowerCase() === "l") {
    handled();
    playForward();
  } else if (key === "ArrowLeft" || key === "ArrowRight") {
    handled();
    step((key === "ArrowLeft" ? -1 : 1) * (event.shiftKey ? Math.round(fps()) : 1));
  } else if ((key === "Delete" || key === "Backspace") && ce.key) {
    handled();
    deleteKey(ce.key.row, ce.key.index);
  } else if ((key === "Delete" || key === "Backspace") && ce.tab === "mask" && ce.mask) {
    handled();
    deleteMask(ce.mask);
  } else if (!ctrl && (key === "[" || key === "]")) {
    handled();
    const clip = found()?.clip;
    if (!clip) return;
    const times = [...new Set(keyRows(clip).flatMap((row) => row.times))].sort((a, b) => a - b);
    const now = timeIn(clip);
    const target = key === "]" ? times.find((t) => t > now + 1e-6) : [...times].reverse().find((t) => t < now - 1e-6);
    if (target !== undefined) seekIn(clip, target);
  } else if (!ctrl && !event.altKey && (key === "1" || key === "2" || key === "3")) {
    handled();
    setTab(key === "1" ? "transform" : key === "2" ? "crop" : "mask");
  } else if (!ctrl && key === "F") {
    handled();
    fitView();
  }
}

/** Opens the editor for one video clip, on a tab. */
export function openClipEditor(id: string, tab: Tab = "transform"): void {
  const now = findClip(ed.project, id);
  if (!now || now.track.kind !== "video") return;
  if (!root) build();
  ce.open = true;
  ce.id = id;
  ce.placing = null;
  ce.key = null;
  ce.strip = { first: 0, scale: 0, scrollY: 0 };
  if (!now.clip.masks?.some((mask) => mask.id === ce.mask)) ce.mask = now.clip.masks?.[0]?.id ?? null;
  if (ed.viewer !== "timeline") ed.viewer = "timeline";
  // The playhead goes onto the clip.
  if (ed.playhead < now.clip.start || ed.playhead >= clipEnd(now.clip, fps())) seek(now.clip.start, false);
  const titlebar = document.querySelector(".titlebar")?.getBoundingClientRect();
  root!.style.top = `${Math.round(titlebar?.bottom ?? 0)}px`;
  root!.hidden = false;
  ce.fitted = true;
  setTab(tab);
  ed.host.render();
  requestAnimationFrame(() => fitView());
}

export function closeClipEditor(): void {
  if (!ce.open) return;
  ce.open = false;
  ce.placing = null;
  setShuttle(0);
  if (root) root.hidden = true;
  dirty("timeline", "viewer", "inspector");
}

export const clipEditorOpen = () => ce.open;

export function setupClipEditor(): void {
  onPaint("clip", paintAll);
  document.addEventListener("keydown", onKey, true);
}

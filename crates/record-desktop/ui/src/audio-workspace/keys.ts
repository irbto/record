// The audio workspace: the keyboard.

import { clamp, ZOOM_STEP } from "./core";
import { collapsed, ws } from "./state";
import { audioTracks, ensureVisible, fitTrackHeights, moveCursor, setSelection, targetTracks, toast, totalFrames, trackById, zoomBy, zoomFit, zoomNormal, zoomToggle, zoomToSelection } from "./view";
import { addTrack, importFile, openProject, paste, rangeEdit, run, save, setTrack, sourceFormat } from "./document";
import { buildRows } from "./rows";
import { dirtyAll } from "./lanes";
import { addLabelAt } from "./labels";
import { record, togglePlay } from "./transport";
import { openCatalogue } from "./panels";
import { focusStep, playBefore, selectAll, setTool, splitNew, toggleFocused } from "./menus";
import { refreshControls } from "./toolbar";

// ---------------------------------------------------------------- keys

export function onKeyDown(event: KeyboardEvent): void {
  if (!ws.ready || ws.root.offsetParent === null || event.defaultPrevented) return;
  if (document.querySelector("dialog[open], .aw-modal, .aw-pop, .aw-controls, #menubar .menu.open")) return;
  // A key sent to the window has no element as its target.
  const target = event.target instanceof HTMLElement ? event.target : null;
  if (target?.closest("input:not([type=range]), textarea, select, [contenteditable], .popover")) return;
  if (event.altKey && !event.ctrlKey) return;
  const ctrl = event.ctrlKey || event.metaKey;
  const key = event.key;
  const lower = key.length === 1 ? key.toLowerCase() : key;
  const phase = ws.host.phase();
  const handled = () => {
    event.preventDefault();
    event.stopPropagation();
  };
  if (ctrl) {
    // The program keeps Ctrl+digits (screens), Ctrl+J, Ctrl+K, and Ctrl+S, Ctrl+R and Ctrl+P while recording.
    if (/^\d$/.test(lower) && !event.shiftKey) return;
    if (phase !== "idle" && ["s", "r", "p", "k", "delete"].includes(lower)) return;
    const map: Record<string, () => void> = {
      z: () => void run({ kind: event.shiftKey ? "redo" : "undo" }),
      y: () => void run({ kind: "redo" }),
      x: () => void rangeEdit("cut"),
      c: () => void rangeEdit("copy"),
      v: () => void paste(),
      a: () => (event.shiftKey ? setSelection(ws.selStart, ws.selStart, []) : selectAll()),
      d: () => void rangeEdit("duplicate"),
      l: () => void rangeEdit("silence"),
      t: () => void rangeEdit("trim"),
      b: () => void addLabelAt(Math.round(ws.selStart), Math.round(ws.selEnd)),
      m: () => (event.shiftKey ? void run({ kind: "mixDown", tracks: targetTracks(), to: "stereo", replace: false }) : void addLabelAt(Math.round(ws.playing ? ws.playFrame : ws.selStart), Math.round(ws.playing ? ws.playFrame : ws.selStart))),
      s: () => void save(event.shiftKey ? "mp3" : (sourceFormat() ?? "mp3"), event.shiftKey),
      e: zoomToSelection,
      f: () => (event.shiftKey ? fitTrackHeights() : zoomFit()),
      n: () => (event.shiftKey ? void addTrack("mono") : void openProject("")),
      o: () => ws.host.openDock("recordings"),
      u: () => audioTracks().forEach((t) => setTrack(t.id, { mute: !event.shiftKey })),
      "=": () => zoomBy(1 / ZOOM_STEP),
      "+": () => zoomBy(1 / ZOOM_STEP),
      "-": () => zoomBy(ZOOM_STEP),
    };
    if (event.shiftKey && lower === "r") return handled(), void (ws.lastEffect && openCatalogue(ws.lastEffect.info, ws.lastEffect.kind));
    if (event.shiftKey && lower === "i") {
      handled();
      const picked = ws.host.pickedFile();
      return picked ? void importFile(picked) : ws.host.openDock("recordings");
    }
    if (event.shiftKey && lower === "c") return handled(), ws.doc?.tracks.forEach((t) => collapsed.add(t.id)), buildRows(), dirtyAll();
    if (event.shiftKey && lower === "x") return handled(), collapsed.clear(), buildRows(), dirtyAll();
    if (event.shiftKey && lower === "k") return handled(), setSelection(ws.selStart, ws.selEnd, ws.doc?.tracks.map((t) => t.id) ?? []);
    if (event.shiftKey && (lower === ")" || lower === "0")) return handled(), zoomNormal();
    if (event.altKey && lower === "i") return handled(), splitNew();
    const action = map[lower];
    if (!action) return;
    handled();
    action();
    return;
  }
  switch (key) {
    case " ":
      handled();
      if (!event.repeat) void togglePlay(event.shiftKey);
      return;
    case "F1":
      return handled(), setTool("select");
    case "F2":
      return handled(), setTool("envelope");
    case "F3":
      return handled(), setTool("draw");
    case "F6":
      return handled(), setTool("multi");
    case "Delete":
    case "Backspace":
      return handled(), void rangeEdit("delete");
    case "Home":
      return handled(), moveCursor(0, event.shiftKey);
    case "End":
      return handled(), moveCursor(ws.doc?.frames ?? 0, event.shiftKey);
    case "ArrowUp":
    case "ArrowDown":
      return handled(), focusStep(key === "ArrowUp" ? -1 : 1);
    case "Enter":
      if (target?.closest("button")) return;
      return handled(), toggleFocused();
    case "ArrowLeft":
    case "ArrowRight": {
      handled();
      const step = Math.max(1, Math.round(ws.spp * 10));
      if (event.shiftKey) {
        const next = clamp(ws.selEnd + (key === "ArrowLeft" ? -step : step), ws.selStart, totalFrames());
        setSelection(ws.selStart, next);
        ensureVisible(next);
      } else moveCursor(clamp(ws.selStart + (key === "ArrowLeft" ? -step : step), 0, totalFrames()));
      return;
    }
    case "=":
    case "+":
      return handled(), zoomBy(1 / ZOOM_STEP);
    case "-":
    case "_":
      return handled(), zoomBy(ZOOM_STEP);
    case "[":
      return handled(), setSelection(Math.round(ws.playing ? ws.playFrame : ws.selStart), ws.selEnd);
    case "]":
      return handled(), setSelection(ws.selStart, Math.round(ws.playing ? ws.playFrame : ws.selEnd));
  }
  if (event.repeat) return;
  switch (lower) {
    case "r":
      return handled(), record(event.shiftKey);
    case "p":
      return handled(), ws.host.togglePause();
    case "j":
      return handled(), event.shiftKey ? setSelection(0, ws.selStart) : moveCursor(ws.selStart);
    case "k":
      return handled(), event.shiftKey ? setSelection(ws.selStart, trackById(ws.focusTrack)?.frames ?? ws.doc?.frames ?? 0) : moveCursor(ws.selEnd);
    case "z":
      if (event.shiftKey) return handled(), zoomToggle();
      return;
    case "l":
      return handled(), (ws.loopOn = !ws.loopOn), toast(ws.loopOn ? "Looping on" : "Looping off"), refreshControls();
  }
  if (key === "F5" && event.shiftKey) return handled(), playBefore();
}

// The audio workspace: the toolbar, the effects popover and the selection readout.

import { mixSummary, onMixChange } from "../audio-mixer";
import { button, el, fileName, hms, ICONS, parseTime, ZOOM_STEP } from "./core";
import { buttons, fields, history, options, rec, selTracks, ws } from "./state";
import { audioTracks, ensureVisible, hasRange, moveCursor, rate, setSelection, zoomBy, zoomFit, zoomToggle, zoomToSelection } from "./view";
import { run } from "./document";
import { record, stopPlay, togglePlay } from "./transport";
import { setTool, toggleSnap } from "./menus";
import { renderFileSlot } from "./clip";
import { setSetupName } from "./setup";

// ---------------------------------------------------------------- controls

/**
 * An empty project shows its empty lanes, as Audacity does: no landing page.
 * Record makes its own track. Only a file that is still decoding says so.
 */
export function refreshEmpty(): void {
  ws.emptyNode.hidden = !ws.loading;
}

export function refreshControls(): void {
  const d = ws.doc;
  const name = d ? (d.path ? fileName(d.path) : "Untitled") : "Project";
  // What is open goes to the program (window title, Activity); a dot by Save says it changed.
  const viewingKey = `${name}|${d?.path ?? ""}|${Boolean(d?.dirty)}`;
  if (viewingKey !== ws.lastViewing) {
    ws.lastViewing = viewingKey;
    ws.host.onViewing?.(name, d?.path ?? "", Boolean(d?.dirty));
  }
  if (ws.dirtyDot) {
    ws.dirtyDot.hidden = !d?.dirty;
    ws.dirtyDot.title = d?.path ? `${fileName(d.path)} has changes that are not saved` : "This project is not saved yet";
  }
  const phase = ws.host.phase();
  const recording = phase !== "idle";
  const has = audioTracks().length > 0;
  const set = (id: string, disabled: boolean, on?: boolean) => {
    const node = buttons[id];
    if (!node) return;
    node.disabled = disabled;
    if (on !== undefined) {
      node.classList.toggle("on", on);
      node.setAttribute("aria-pressed", String(on));
    }
  };
  set("play", recording || !has, Boolean(ws.playing));
  buttons.play!.innerHTML = ws.playing ? ICONS.stop : ICONS.play;
  set("loop", false, ws.loopOn);
  set("stop", !ws.playing && !recording);
  set("pause", !(phase === "rec" || phase === "paused"), phase === "paused");
  set("record", recording, phase === "rec" && rec.mode === "new");
  set("append", recording || !has, phase === "rec" && rec.mode === "append");
  buttons.clip!.hidden = !(phase === "rec" || phase === "paused");
  set("toStart", false);
  set("toEnd", false);
  for (const id of ["select", "envelope", "draw", "multi"]) set(id, false, ws.tool === id);
  set("undo", !d?.undo || (ws.clipSession !== null && history.at === 0));
  set("redo", !d?.redo);
  buttons.undo!.title = d?.undo ? `Undo ${d.undo} · Ctrl+Z` : "Undo · Ctrl+Z";
  buttons.redo!.title = d?.redo ? `Redo ${d.redo} · Ctrl+Y` : "Redo · Ctrl+Y";
  set("zoomSel", !hasRange());
  renderFileSlot();
  ws.root.classList.toggle("recording", recording);
  for (const group of ["transport", "tools", "edit", "zoom", "meter"]) ws.root.querySelector(`.aw-group[data-group="${group}"]`)?.toggleAttribute("hidden", options.hidden.includes(group));
  // The selection readout sits at the right end of the overview row: the row
  // stays while either is shown, and its overview strip hides alone.
  ws.selBar.hidden = options.hidden.includes("selection");
  ws.overviewRow.hidden = !options.overview && ws.selBar.hidden;
  ws.overviewRow.classList.toggle("no-overview", !options.overview);
  // The selection readout.
  const r = rate();
  ws.rateNode.textContent = `${r} Hz`;
  const write = (input: HTMLInputElement, value: number) => {
    if (document.activeElement !== input) input.value = hms(value / r);
  };
  write(fields.start, ws.selStart);
  write(fields.end, ws.selEnd);
  write(fields.length, ws.selEnd - ws.selStart);
  buttons.snap?.classList.toggle("on", ws.snap);
  buttons.snap?.setAttribute("aria-pressed", String(ws.snap));
  for (const row of ws.rows) {
    row.root.classList.toggle("selected", row.track !== null && selTracks.has(row.id));
    row.root.classList.toggle("focus", row.id === ws.focusTrack);
  }
}

export function refreshPosition(): void {
  const frame = ws.playing ? ws.playFrame : rec.phase === "live" ? rec.at + rec.frames : ws.selStart;
  const text = hms(frame / rate());
  // The position node is the ruler corner's clock.
  if (ws.positionNode.textContent !== text) ws.positionNode.textContent = text;
}

// ---------------------------------------------------------------- building

export function buildToolbar(): HTMLElement {
  const bar = el("div", "aw-bar");
  const group = (name: string, label: string, ...nodes: HTMLElement[]) => {
    const node = el("div", "aw-group");
    node.dataset.group = name;
    node.setAttribute("role", "group");
    node.setAttribute("aria-label", label);
    node.append(...nodes);
    return node;
  };
  const make = (id: string, cls: string, icon: string, title: string, run: () => void) => {
    const node = button(cls, icon, title, () => run());
    node.dataset.id = `aw-${id}`;
    buttons[id] = node;
    return node;
  };
  const t = (id: string, icon: keyof typeof ICONS, title: string, runIt: () => void) => make(id, "aw-tp", ICONS[icon], title, runIt);
  const transport = group(
    "transport",
    "Transport",
    t("toStart", "toStart", "Skip to start · Home", () => moveCursor(0)),
    t("play", "play", "Play · Space", () => void togglePlay(false)),
    t("loop", "loop", "Looping · L", () => ((ws.loopOn = !ws.loopOn), refreshControls())),
    t("stop", "stop", "Stop", () => (ws.host.phase() !== "idle" ? ws.host.stopRecording() : stopPlay(true))),
    t("pause", "pause", "Pause · P", () => ws.host.togglePause()),
    make("record", "aw-tp rec", ICONS.record, "Record a new track at the cursor · R", () => record(false)),
    make("append", "aw-tp rec", ICONS.append, "Record append: continue the selected track from its end · Shift+R", () => record(true)),
    t("toEnd", "toEnd", "Skip to end · End", () => moveCursor(ws.doc?.frames ?? 0)),
    make("clip", "aw-btn clip", `${ICONS.clip}<span>Clip</span>`, "Save the audio since the last file as a clip", () => ws.host.clip()),
  );
  const i = (id: string, icon: keyof typeof ICONS, title: string, runIt: () => void) => make(id, "aw-icon", ICONS[icon], title, runIt);
  const tools = group(
    "tools",
    "Tools",
    i("select", "select", "Selection tool · F1", () => setTool("select")),
    i("envelope", "envelope", "Envelope tool: drag the volume curve · F2", () => setTool("envelope")),
    i("draw", "draw", "Draw tool: pencil the samples at sample zoom · F3", () => setTool("draw")),
    i("multi", "multi", "Multi-tool: select, and drag the envelope where it is · F6", () => setTool("multi")),
  );
  const edit = group(
    "edit",
    "Edit",
    i("undo", "undo", "Undo · Ctrl+Z", () => void run({ kind: "undo" })),
    i("redo", "redo", "Redo · Ctrl+Y", () => void run({ kind: "redo" })),
  );
  const zoom = group(
    "zoom",
    "Zoom",
    i("zoomIn", "zoomIn", "Zoom in · =", () => zoomBy(1 / ZOOM_STEP)),
    i("zoomOut", "zoomOut", "Zoom out · -", () => zoomBy(ZOOM_STEP)),
    i("zoomSel", "zoomSel", "Fit selection · Ctrl+E", zoomToSelection),
    i("zoomFit", "zoomFit", "Fit project · Ctrl+F", zoomFit),
    i("zoomToggle", "zoomToggle", "Zoom toggle · Shift+Z", zoomToggle),
  );
  // What the recording takes sound from is the mixer, in the panel under the tracks.
  ws.setupButton = button("aw-setup", `${ICONS.mic}<span class="aw-setup-name">${mixSummary()}</span>`, "The mixer: the devices and programs a recording takes sound from", () => ws.host.openDock("mixer"));
  ws.setupButton.dataset.id = "aw-setup";
  onMixChange(() => setSetupName(mixSummary()));
  // A small level meter of the recording, between the tools and the file actions.
  const meter = el("canvas", "aw-meter");
  meter.id = "aw-meter";
  meter.title = "Levels: left and right";
  // The mixer is a tab of the panel below, so the bar needs no button for it.
  ws.cpuNode = el("span", "aw-cpu", "CPU");
  ws.cpuNode.title = "The engine could not keep up: the sound dropped out. Fewer live effects, or a larger buffer, help.";
  ws.cpuNode.hidden = true;
  // The zoom controls sit at the left end of the overview strip, under the tracks.
  ws.zoomGroup = zoom;
  // Effects at the far right; the dropout warning just before it.
  // The file actions (Save clip, or a timeline clip's Replace and Add) sit before Effects.
  ws.fileSlot = el("div", "aw-fileslot");
  ws.fileSlot.setAttribute("role", "group");
  ws.fileSlot.setAttribute("aria-label", "File");
  ws.dirtyDot = el("span", "aw-dirty-dot");
  ws.dirtyDot.hidden = true;
  ws.dirtyDot.setAttribute("aria-label", "Unsaved changes");
  // Effects and the edit actions (cut, copy, paste, trim, split) are in the right-click menu of the tracks.
  bar.append(transport, tools, edit, el("div", "aw-spacer"), group("meter", "Levels", meter), ws.cpuNode, ws.dirtyDot, ws.fileSlot);
  return bar;
}


/**
 * The selection readout: snap, start, end, length and the project rate, in
 * one compact group at the right end of the overview row. The audio position
 * is the clock in the ruler's corner, so it needs no field of its own here.
 */
export function buildSelectionBar(): HTMLElement {
  const bar = el("div", "aw-selbox");
  bar.setAttribute("role", "group");
  bar.setAttribute("aria-label", "Selection");
  const item = (label: string, input: HTMLInputElement) => {
    const node = el("label", "aw-sel-item");
    node.append(el("span", "aw-sel-label", label), input);
    return node;
  };
  ws.rateNode = el("span", "aw-sel-rate");
  ws.rateNode.title = "Project rate";
  const snapButton = button("aw-snap", `${ICONS.grid}<span>Snap</span>`, "Snap the selection to the ruler grid", toggleSnap);
  buttons.snap = snapButton;
  const field = (name: "start" | "end" | "length") => {
    const input = el("input", "aw-time");
    input.spellcheck = false;
    input.title = "hh:mm:ss.mmm · Enter applies, arrows step by 10 ms";
    const apply = () => {
      const seconds = parseTime(input.value);
      if (seconds === null) return refreshControls();
      const frame = Math.round(seconds * rate());
      if (name === "start") setSelection(frame, Math.max(frame, ws.selEnd));
      else if (name === "end") setSelection(Math.min(ws.selStart, frame), frame);
      else setSelection(ws.selStart, ws.selStart + frame);
      ensureVisible(name === "start" ? ws.selStart : ws.selEnd);
    };
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") {
        apply();
        input.blur();
      } else if (event.key === "Escape") {
        refreshControls();
        input.blur();
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        const now = parseTime(input.value) ?? 0;
        input.value = hms(Math.max(0, now + (event.key === "ArrowUp" ? 0.01 : -0.01)));
        apply();
      }
    });
    input.addEventListener("change", apply);
    fields[name] = input;
    return input;
  };
  // The audio position is the clock of the ruler's corner, built before this.
  ws.positionNode = ws.rulerCorner;
  bar.append(snapButton, item("Start", field("start")), item("End", field("end")), item("Length", field("length")), ws.rateNode);
  return bar;
}

// The video editor of the screen capture screen, in the manner of the edit
// page of a finishing suite: one project with a timeline of many clips, a
// media pool with bins, a viewer that shows the live screen, a file, or the
// program, an inspector, and a history. A recording that ends while the
// screen is open lands on the timeline at the playhead.
//
// This module joins the parts: the project's life (new, open, save, the
// autosave), the menus of the title bar, the keys, the takes of the
// recorder, and the export.

import { comboOf, commandFor, keysOf, type Command } from "./keys";
import type { MenuEntry } from "./menu";
import type { MediaItem, VideoProject } from "./types";
import type { StepScope } from "./vmodel";
import { onExportEdit, openExport } from "./vexport";
import { clipEnd, clipFrames, clipOf, clipsOfMedia, findClip, newProject, newTrack, place, timelineEnd } from "./vmodel";
import {
  addMarker,
  addTrack,
  addTransition,
  clearMarkers,
  copySelection,
  cutSelection,
  deleteSelection,
  deselect,
  editable,
  focused,
  jumpEdit,
  jumpMarker,
  keepInView,
  pasteAtPlayhead,
  placeMedia,
  seek,
  selectAll,
  selectionLinked,
  setSpeed,
  splitAtPlayhead,
  tc,
  toggleEnabled,
  toggleLink,
  zoomBy,
  zoomFit,
  zoomForTake,
  zoomSelection,
  zoomToggle,
} from "./vops";
import { closePop } from "./vpop";
import { setupOverview } from "./voverview";
import { editClipAudio } from "./audio-workspace";
import { clipEditorOpen, openClipEditor, setupClipEditor } from "./vclipeditor";
import { addFolder, importedCount, importFiles, importPaths, pickedItem, recordingsChanged, refreshPool, setQuery, setupPool, showBin } from "./vpool";
import { jumpKey, setupInspector, toggleKey } from "./vinspector";
import { canEdit, instance, onConflict, overrideStale } from "./vstate";
import { adopt, baseName, commit, dirty, dirtyAll, ed, jumpHistory, lastProject, onPaint, probe, redo, refreshRecent, save, undo, type VHost } from "./vstate";
import { barActions, buildBar, dragging, followTake, matchFrame, setTool, setupTimeline } from "./vtimeline";
import { buildModeSwitch, buildTransport, clearViewerMarks, goToEnd, goToStart, mark, openSource, playForward, playReverse, setShuttle, setViewer, setupViewer, step, stopShuttle, togglePlay } from "./vviewer";

export { setQuery as setMediaQuery, importPaths as importMedia };

// ---- The project. ----

/** A name for a new project that no listed project has. */
function freshName(): string {
  const taken = new Set(ed.recent.map((one) => one.name.toLowerCase()));
  for (let count = 1; ; count++) {
    const name = count === 1 ? "Untitled" : `Untitled ${count}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}

const projectPath = (name: string) => `${ed.host.videoFolder().replace(/[\\/]+$/, "")}\\${name}.recproj`;

export async function newVideoProject(): Promise<void> {
  if (ed.ready && ed.dirty) await save();
  await refreshRecent();
  const name = freshName();
  adopt(newProject(name, ed.host.recordingFps()), projectPath(name), "New project");
  refreshPool();
  ed.host.say(`New project ${name}`);
  ed.host.render();
}

export async function openVideoProject(path: string): Promise<void> {
  if (ed.ready && ed.dirty) await save();
  let project: VideoProject;
  try {
    project = await ed.host.bridge.openProject(path);
  } catch (error) {
    ed.host.fail(error);
    return;
  }
  adopt(project, path, "Open project");
  refreshPool();
  for (const track of ed.project.tracks) for (const clip of track.clips) void probe(clip.source);
  ed.host.say(`Opened ${ed.project.name}`);
  ed.host.render();
}

async function saveAs(): Promise<void> {
  if (await save(true)) ed.host.say(`Saved ${ed.project.name}`, "good", ed.path ?? undefined);
}

/** Opens the last project, or starts a new one. */
async function begin(): Promise<void> {
  await refreshRecent();
  const last = lastProject();
  if (last) {
    try {
      const project = await ed.host.bridge.openProject(last);
      adopt(project, last, "Open project");
      for (const track of ed.project.tracks) for (const clip of track.clips) void probe(clip.source);
      refreshPool();
      return;
    } catch {
      // A project that moved or broke: a new one takes its place.
    }
  }
  const name = freshName();
  adopt(newProject(name, ed.host.recordingFps()), projectPath(name), "New project");
  refreshPool();
}

// ---- Takes of the recorder. ----

/** A video recording starts: the timeline shows where it will land. */
export function takeStarting(): void {
  if (!ed.ready) return;
  stopShuttle();
  ed.take = { frame: ed.playhead, newTrack: ed.recordTo === "newTrack" };
  zoomForTake(ed.take.frame);
  ed.viewer = "live";
  dirtyAll();
}

export function takeCancelled(): void {
  ed.take = null;
  dirtyAll();
}

/** A video recording was saved: it goes to the Recordings bin and onto the timeline. */
export async function takeFinished(path: string): Promise<void> {
  const take = ed.take ?? { frame: ed.playhead, newTrack: ed.recordTo === "newTrack" };
  ed.take = null;
  await recordingsChanged();
  const item = ed.media.get(path) ?? (await probe(path));
  showBin(ed.host.videoFolder(), path);
  if (!item) {
    ed.host.say(`${baseName(path)} is saved, but it cannot be read yet`, "bad");
    return;
  }
  insertTake(item, take);
  ed.viewer = "timeline";
  ed.host.render();
}

function insertTake(item: MediaItem, take: { frame: number; newTrack: boolean }): void {
  if (!take.newTrack) {
    placeMedia(item, "insert", { frame: take.frame, name: `Record ${item.name}` });
    return;
  }
  let ids: string[] = [];
  commit(`Record ${item.name} on a new track`, (project) => {
    const video = newTrack("video", "");
    project.tracks.push(video);
    const audio = item.hasAudio ? newTrack("audio", "") : undefined;
    if (audio) project.tracks.push(audio);
    const made = clipsOfMedia(item, take.frame, 0, item.seconds || 1, video, audio);
    ids = made.map((one) => one.clip.id);
    place(project, made, "overwrite");
  });
  ed.selection = new Set(ids);
  ed.focus = ids[0] ?? null;
  seek(take.frame + Math.round((item.seconds || 1) * ed.project.fps));
  keepInView(ed.playhead);
}

export const liveViewer = () => ed.viewer === "live";

/** The open project, for the window title and the activity panel: its name, file, and imported media. */
export const projectFacts = () => ({ name: ed.project.name, path: ed.path ?? "", media: importedCount(), ready: ed.ready });

// ---- Export: the formats are in vexport. ----

export { openExport };

// ---- Dialogs. ----

function openSpeed(): void {
  const ids = editable();
  const found = focused();
  if (!ids.size || !found) {
    ed.host.say("Select a clip first", "bad");
    return;
  }
  const { h } = ed.host;
  const input = h("input", { type: "text", id: "speed-value", value: String(Math.round(found.clip.speed * 100)), spellcheck: false });
  input.inputMode = "decimal";
  const problem = h("p", { className: "problem" });
  const presets = h("div", { className: "chips" });
  for (const value of [25, 50, 100, 150, 200, 400]) {
    const chip = h("button", { type: "button", className: "chip", textContent: `${value}%` });
    chip.addEventListener("click", () => (input.value = String(value)));
    presets.append(chip);
  }
  ed.host.openDialog(
    "Clip speed",
    (body) => {
      body.append(
        h("div", { className: "field" }, h("label", { htmlFor: input.id, textContent: "Speed (%)" }), input),
        presets,
        h("p", { className: "hint", textContent: "The clip keeps its in point; its length changes. 100% is the recorded speed." }),
        problem,
        h("div", { className: "buttons" }, Object.assign(h("button", { className: "button", type: "button", textContent: "Cancel" }), { onclick: () => ed.host.closeDialog() }), h("button", { className: "button save", type: "submit", textContent: "Apply" })),
      );
    },
    () => {
      const value = Number(input.value.replace("%", ""));
      if (!(value >= 5 && value <= 1600)) {
        problem.textContent = "Enter a speed from 5 to 1600 percent";
        return;
      }
      ed.host.closeDialog();
      setSpeed(ids, value / 100);
    },
  );
  input.select();
}

// ---- Menus. ----

export const videoMenuNames = ["File", "Edit", "Clip", "Timeline", "View", "Playback", "Capture", "Help"];

function recentEntries(): MenuEntry[] {
  void refreshRecent();
  if (!ed.recent.length) return [{ label: "No saved projects yet", enabled: false }];
  return ed.recent.slice(0, 12).map((one) => ({ label: one.name, checked: one.path === ed.path, title: one.path, run: () => void openVideoProject(one.path) }));
}

function markerEntries(): MenuEntry[] {
  const list = ed.project.markers;
  return [
    { label: "Add marker", key: keysOf("addMarker"), run: addMarker },
    { label: "Next marker", key: "Shift+Down", enabled: list.some((one) => one.frame > ed.playhead), run: () => jumpMarker(1) },
    { label: "Previous marker", key: "Shift+Up", enabled: list.some((one) => one.frame < ed.playhead), run: () => jumpMarker(-1) },
    { label: "Clear markers", enabled: list.length > 0, run: clearMarkers },
    ...(list.length ? ["separator" as const] : []),
    ...list.slice(0, 20).map((one): MenuEntry => ({ label: `${one.name} · ${tc(one.frame)}`, checked: one.frame === ed.playhead, run: () => seek(one.frame) })),
  ];
}

/** The menus of the title bar on the screen capture screen. */
export function videoMenu(name: string): MenuEntry[] {
  const { host } = ed;
  const selected = ed.selection.size > 0;
  const recording = host.recording().phase !== "idle";
  const focusedClip = focused()?.clip;
  switch (name) {
    case "File":
      return [
        { label: "New project", run: () => void newVideoProject() },
        { label: "Open project", submenu: recentEntries },
        { label: ed.dirty ? "Save ●" : "Save", key: "Ctrl+S", run: () => void save().then((ok) => ok && host.say(`Saved ${ed.project.name}`, "good", ed.path ?? undefined)) },
        { label: "Save as…", key: "Ctrl+Shift+S", run: () => void saveAs() },
        "separator",
        { label: "Import media…", key: "Ctrl+I", run: () => void importFiles() },
        { label: "Add folder to project…", run: () => void addFolder() },
        "separator",
        { label: "Export…", key: "Ctrl+E", enabled: timelineEnd(ed.project) > 0 && !ed.exporting, run: openExport },
        "separator",
        { label: "Recording", submenu: () => host.appMenu("File").filter((entry) => entry === "separator" || /^(Record|Pause|Resume|Clip|Save and stop|Discard)$/.test(entry.label)) },
        ...host.appMenu("File").filter((entry) => entry === "separator" || !/^(Record|Pause|Resume|Clip|Save and stop|Discard)$/.test(entry.label)),
      ];
    case "Edit":
      return [
        { label: ed.history.undoName() ? `Undo ${ed.history.undoName()}` : "Undo", key: keysOf("undo"), enabled: Boolean(ed.history.undoName()), run: undo },
        { label: ed.history.redoName() ? `Redo ${ed.history.redoName()}` : "Redo", key: keysOf("redo"), enabled: Boolean(ed.history.redoName()), run: redo },
        "separator",
        { label: "Cut", key: keysOf("cut"), enabled: selected, run: cutSelection },
        { label: "Copy", key: keysOf("copy"), enabled: selected, run: () => void copySelection() },
        { label: "Paste", key: keysOf("paste"), enabled: ed.clipboard.length > 0, run: pasteAtPlayhead },
        "separator",
        { label: "Delete", key: keysOf("deleteClip"), enabled: selected, run: () => deleteSelection(false) },
        { label: "Ripple delete", key: keysOf("rippleDelete"), enabled: selected, run: () => deleteSelection(true) },
        { label: "Split at playhead", key: keysOf("split"), run: splitAtPlayhead },
        "separator",
        { label: "Select all", key: keysOf("selectAll"), run: selectAll },
        { label: "Deselect", key: "Esc", enabled: selected, run: deselect },
      ];
    case "Clip":
      return [
        { label: focusedClip && !focusedClip.enabled ? "Enable" : "Disable", key: "D", enabled: selected, run: toggleEnabled },
        { label: "Speed…", key: "R", enabled: selected, run: openSpeed },
        { label: selectionLinked() ? "Unlink" : "Link", key: "Ctrl+Alt+L", enabled: selected, run: toggleLink },
        "separator",
        {
          label: "Add transition",
          submenu: () => [
            { label: "Cross dissolve", key: "Ctrl+T", run: () => addTransition("crossfade") },
            { label: "Dip to black", run: () => addTransition("dipToBlack") },
          ],
        },
        "separator",
        { label: "Open in source viewer", key: "F", enabled: Boolean(focusedClip), run: () => focusedClip && matchFrame(focusedClip) },
        { label: "Insert from source", key: keysOf("insertEdit"), enabled: Boolean(sourceOrPicked()), run: () => edit("insert") },
        { label: "Overwrite from source", key: keysOf("overwriteEdit"), enabled: Boolean(sourceOrPicked()), run: () => edit("overwrite") },
        { label: "Append to the end", key: keysOf("appendEdit"), enabled: Boolean(sourceOrPicked()), run: () => edit("append") },
      ];
    case "Timeline":
      return [
        { label: "Add video track", run: () => addTrack("video") },
        { label: "Add audio track", run: () => addTrack("audio") },
        "separator",
        { label: "Snapping", key: keysOf("snapping"), checked: ed.snapping, run: toggleSnapping },
        { label: "Linked selection", checked: ed.linked, run: () => ((ed.linked = !ed.linked), dirty("chrome")) },
        "separator",
        { label: "Markers", submenu: markerEntries },
        {
          label: "Tool",
          submenu: () => [
            { label: "Selection", key: keysOf("toolSelect"), checked: ed.tool === "select", run: () => setTool("select") },
            { label: "Trim: ripple, roll, slip", key: keysOf("toolTrim"), checked: ed.tool === "trim", run: () => setTool("trim") },
            { label: "Blade", key: keysOf("toolBlade"), checked: ed.tool === "blade", run: () => setTool("blade") },
          ],
        },
        {
          label: "Record to",
          submenu: () => [
            { label: "Playhead: insert on V1 and A1", checked: ed.recordTo === "playhead", run: () => setRecordTo("playhead") },
            { label: "New track", checked: ed.recordTo === "newTrack", run: () => setRecordTo("newTrack") },
          ],
        },
      ];
    case "View":
      return [
        {
          label: "Viewer",
          submenu: () => [
            { label: "Live", checked: ed.viewer === "live", run: () => setViewer("live") },
            { label: "Source", checked: ed.viewer === "source", enabled: !recording, run: () => setViewer("source") },
            { label: "Timeline", checked: ed.viewer === "timeline", enabled: !recording, run: () => setViewer("timeline") },
          ],
        },
        {
          label: "Zoom",
          submenu: () => [
            { label: "Zoom in", key: keysOf("zoomIn"), run: () => zoomBy(0.5) },
            { label: "Zoom out", key: keysOf("zoomOut"), run: () => zoomBy(2) },
            { label: "Fit the timeline", key: keysOf("zoomFit"), run: zoomFit },
            { label: "Fit the selection", key: keysOf("zoomSelection"), enabled: ed.selection.size > 0, run: () => void zoomSelection() },
            { label: "Zoom toggle", key: keysOf("zoomToggle"), run: zoomToggle },
          ],
        },
        { label: "History", run: () => openPane("history") },
        { label: "Media pool", run: () => openPane("media") },
        { label: "Inspector", run: () => openPane("inspector") },
        "separator",
        ...host.appMenu("View"),
      ];
    case "Playback":
      return [
        { label: ed.shuttle ? "Stop" : "Play", key: "Space", enabled: ed.viewer !== "live", run: togglePlay },
        { label: "Play reverse", key: keysOf("playReverse"), enabled: ed.viewer !== "live", run: playReverse },
        { label: "Play forward", key: keysOf("playForward"), enabled: ed.viewer !== "live", run: playForward },
        "separator",
        { label: "Mark in", key: keysOf("markIn"), run: () => mark("in") },
        { label: "Mark out", key: keysOf("markOut"), run: () => mark("out") },
        { label: "Clear in and out", key: keysOf("clearMarks"), run: clearViewerMarks },
        "separator",
        {
          label: "Go to",
          submenu: () => [
            { label: "Start", key: keysOf("goToStart"), run: goToStart },
            { label: "End", key: keysOf("goToEnd"), run: goToEnd },
            { label: "In", key: keysOf("goToIn"), enabled: ed.marks.in !== null, run: () => ed.marks.in !== null && seek(ed.marks.in) },
            { label: "Out", key: keysOf("goToOut"), enabled: ed.marks.out !== null, run: () => ed.marks.out !== null && seek(ed.marks.out - 1) },
            "separator",
            { label: "Previous edit", key: keysOf("previousEdit"), run: () => jumpEdit(-1) },
            { label: "Next edit", key: keysOf("nextEdit"), run: () => jumpEdit(1) },
            { label: "Previous marker", key: "Shift+Up", run: () => jumpMarker(-1) },
            { label: "Next marker", key: "Shift+Down", run: () => jumpMarker(1) },
          ],
        },
      ];
    case "Capture":
      return host.appMenu("Capture");
    default:
      return host.appMenu("Help");
  }
}

function setRecordTo(where: "playhead" | "newTrack"): void {
  ed.recordTo = where;
  try {
    localStorage.setItem("record.video.recordTo", where);
  } catch {
    // The choice lasts for this run.
  }
  ed.host.say(where === "newTrack" ? "The next take goes on a new track" : "The next take is inserted at the playhead on V1 and A1");
  dirty("chrome", "over");
  ed.host.render();
}

function toggleSnapping(): void {
  ed.snapping = !ed.snapping;
  ed.host.say(ed.snapping ? "Snapping on" : "Snapping off");
  dirty("chrome");
}

/** The file an edit from the source takes: the source viewer's, or the one picked in the pool. */
function sourceOrPicked(): MediaItem | undefined {
  return (ed.source.path ? ed.media.get(ed.source.path) : undefined) ?? pickedItem();
}

function edit(mode: "insert" | "overwrite" | "append"): void {
  const item = sourceOrPicked();
  if (!item) {
    ed.host.say("Pick a file in the media pool first", "bad");
    return;
  }
  placeMedia(item, mode);
  if (ed.viewer === "source") setViewer("timeline");
}

// ---- Keys. ----

function actions(shift: boolean): Partial<Record<Command, () => void>> {
  const stepSize = shift ? Math.round(ed.project.fps) : 1;
  return {
    toolSelect: () => setTool("select"),
    toolTrim: () => setTool("trim"),
    // B picks the blade; B again cuts at the playhead.
    toolBlade: () => (ed.tool === "blade" ? splitAtPlayhead() : setTool("blade")),
    split: splitAtPlayhead,
    deleteClip: () => deleteSelection(false),
    rippleDelete: () => deleteSelection(true),
    undo,
    redo,
    cut: cutSelection,
    copy: () => void copySelection(),
    paste: pasteAtPlayhead,
    selectAll,
    insertEdit: () => edit("insert"),
    overwriteEdit: () => edit("overwrite"),
    appendEdit: () => edit("append"),
    addMarker,
    viewerToggle: () => setViewer(ed.viewer === "source" ? "timeline" : "source"),
    frameBack: () => step(-stepSize),
    frameForward: () => step(stepSize),
    playReverse,
    playStop: () => setShuttle(0),
    playForward,
    markIn: () => mark("in"),
    markOut: () => mark("out"),
    goToIn: () => (ed.viewer === "source" ? ((ed.source.seconds = ed.source.in ?? 0), dirty("viewer")) : ed.marks.in !== null && seek(ed.marks.in)),
    goToOut: () => (ed.viewer === "source" ? ((ed.source.seconds = ed.source.out ?? ed.source.seconds), dirty("viewer")) : ed.marks.out !== null && seek(ed.marks.out - 1)),
    clearMarks: clearViewerMarks,
    goToStart,
    goToEnd,
    previousEdit: () => (shift ? jumpMarker(-1) : jumpEdit(-1)),
    nextEdit: () => (shift ? jumpMarker(1) : jumpEdit(1)),
    snapping: toggleSnapping,
    keyframe: () => toggleKey(),
    previousKeyframe: () => jumpKey(-1),
    nextKeyframe: () => jumpKey(1),
    zoomIn: () => zoomBy(0.5),
    zoomOut: () => zoomBy(2),
    zoomFit,
    zoomSelection: () => void zoomSelection(),
    zoomToggle,
  };
}

/** Commands that move or play a viewer; in Live they turn the viewer to the timeline first. */
const transport = new Set<Command>(["frameBack", "frameForward", "playReverse", "playForward", "goToStart", "goToEnd"]);

function onKey(event: KeyboardEvent): void {
  if (event.defaultPrevented || !ed.ready || !ed.host.shown()) return;
  if (document.querySelector("dialog[open], .menu.open, .vpop") || dragging() || clipEditorOpen()) return;
  const target = event.target as HTMLElement | null;
  // A text field keeps its keys; a slider keeps the arrows; a button keeps Space and Enter.
  if (target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) return;
  if (target instanceof HTMLInputElement && (target.type !== "range" || /^(Arrow|Home|End|Page)/.test(event.key))) return;
  const combo = comboOf(event);
  if (!combo) return;
  const bare = !event.ctrlKey && !event.altKey && !event.metaKey;
  if (bare && (event.key === " " || event.key === "Enter") && target?.closest("button, a, [role='option']")) return;
  const recording = ed.host.recording().phase !== "idle";
  const done = () => {
    event.preventDefault();
    event.stopPropagation();
  };
  // Keys of the project that the window gives to the recorder while nothing records.
  if (combo === "Ctrl+S" && !recording) {
    done();
    void save().then((ok) => ok && ed.host.say(`Saved ${ed.project.name}`, "good", ed.path ?? undefined));
    return;
  }
  if (combo === "Ctrl+Shift+S") return done(), void saveAs();
  if (combo === "Ctrl+E") return done(), openExport();
  if (combo === "Ctrl+I") return done(), void importFiles();
  if (combo === "Ctrl+T") return done(), addTransition("crossfade");
  if (combo === "Ctrl+Alt+L") return done(), toggleLink();
  if (combo === "Ctrl+Shift+Z") return done(), redo();
  if (bare && !event.shiftKey && event.key.toLowerCase() === "d" && ed.selection.size) return done(), toggleEnabled();
  if (bare && !event.shiftKey && event.key.toLowerCase() === "r" && ed.selection.size) return done(), openSpeed();
  if (bare && !event.shiftKey && event.key.toLowerCase() === "f") {
    const clip = focused()?.clip;
    if (clip) return done(), matchFrame(clip);
  }
  if (combo === "Space" && !recording && ed.viewer !== "live") return done(), togglePlay();
  if (combo === "Esc") {
    if (ed.shuttle !== 0) return done(), setShuttle(0);
    if (ed.selection.size) return done(), deselect();
    return;
  }
  // As in Resolve: Backspace closes the gap, Delete leaves it. Shift+Delete also closes it.
  const command = combo === "Shift+Delete" ? "rippleDelete" : (commandFor(combo) ?? (event.shiftKey ? commandFor(comboOf(event, false)) : null));
  if (!command) return;
  const action = actions(event.shiftKey)[command];
  if (!action) return;
  if (transport.has(command) && ed.viewer === "live") {
    if (recording) return;
    setViewer("timeline");
  }
  done();
  closePop();
  action();
}

// ---- Drawing. ----

/** The folders of the History the user closed, and those opened by hand, by "kind:id". */
const historyFolds = { closed: new Set<string>(), opened: new Set<string>() };

/** The name of a folder: the clip or track as it is named now, or as it was when it went away. */
function folderLabel(scope: StepScope): string {
  if (scope.kind === "track") return ed.project.tracks.find((track) => track.id === scope.id)?.name ?? `${scope.label} (deleted)`;
  const found = findClip(ed.project, scope.id);
  if (!found) return `${scope.label} (deleted)`;
  return `${found.track.name} · ${ed.media.get(found.clip.source)?.name ?? baseName(found.clip.source)}`;
}

/**
 * The History, as an image editor files it: steps that changed one clip go in
 * that clip's folder, steps of one track in the track's folder, and the rest
 * stay at the top. A folder sits where its first step was taken. Undo stays
 * one line through all of them; a click on any step goes there.
 */
function paintHistory(): void {
  const holder = document.getElementById("v-history");
  if (!holder) return;
  const { h } = ed.host;
  const list = h("div", { className: "vh-list scroll", role: "list" });
  const at = ed.history.at;
  const step = (index: number, name: string, nested: boolean) => {
    const item = h(
      "button",
      { type: "button", className: `vh-step${nested ? " nested" : ""}${index === at ? " on" : ""}${index > at ? " future" : ""}`, title: index === at ? "The project is here" : index > at ? "Redo to this step" : "Go back to this step" },
      h("span", { className: "vh-n", textContent: String(index) }),
      h("span", { className: "vh-name", textContent: name }),
    );
    item.setAttribute("role", "listitem");
    if (index === at) item.setAttribute("aria-current", "step");
    item.addEventListener("click", () => jumpHistory(index));
    return item;
  };
  // Folders in the order of their first steps, each with its steps.
  const folders = new Map<string, { scope: StepScope; steps: number[]; element: HTMLElement | null }>();
  const order: ({ kind: "step"; index: number } | { kind: "folder"; key: string })[] = [];
  ed.history.steps.forEach((one, index) => {
    if (!one.scope) {
      order.push({ kind: "step", index });
      return;
    }
    const key = `${one.scope.kind}:${one.scope.id}`;
    let folder = folders.get(key);
    if (!folder) {
      folder = { scope: one.scope, steps: [], element: null };
      folders.set(key, folder);
      order.push({ kind: "folder", key });
    }
    folder.steps.push(index);
  });
  for (const entry of order) {
    if (entry.kind === "step") {
      list.append(step(entry.index, ed.history.steps[entry.index]!.name, false));
      continue;
    }
    const folder = folders.get(entry.key)!;
    const holds = folder.steps.includes(at);
    // A folder opens by itself while it holds the current step, unless closed by hand.
    const open = historyFolds.opened.has(entry.key) || (holds && !historyFolds.closed.has(entry.key));
    const caret = h("span", { className: "vh-caret" });
    caret.innerHTML = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6 4l4 4-4 4"/></svg>';
    const icon = h("span", { className: `vh-icon ${folder.scope.kind}` });
    icon.innerHTML = folder.scope.kind === "clip" ? '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h12v8H2zM5 4v8M11 4v8"/></svg>' : '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4.5h12M2 8h12M2 11.5h12"/></svg>';
    const last = folder.steps[folder.steps.length - 1]!;
    const head = h(
      "button",
      { type: "button", className: `vh-folder${holds ? " holds" : ""}${folder.steps.every((index) => index > at) ? " future" : ""}`, title: `${open ? "Close" : "Open"} · ${folder.steps.length} step${folder.steps.length === 1 ? "" : "s"} · the last one is ${ed.history.steps[last]!.name}` },
      caret,
      icon,
      h("span", { className: "vh-name", textContent: folderLabel(folder.scope) }),
      h("span", { className: "vh-count", textContent: String(folder.steps.length) }),
    );
    head.setAttribute("aria-expanded", String(open));
    head.addEventListener("click", () => {
      if (open) {
        historyFolds.closed.add(entry.key);
        historyFolds.opened.delete(entry.key);
      } else {
        historyFolds.opened.add(entry.key);
        historyFolds.closed.delete(entry.key);
      }
      paintHistory();
    });
    const group = h("div", { className: `vh-group${open ? " open" : ""}`, role: "group" }, head);
    if (open) for (const index of folder.steps) group.append(step(index, ed.history.steps[index]!.name, true));
    list.append(group);
  }
  const head = h(
    "div",
    { className: "dock-bar vh-bar" },
    h("span", { className: "dock-head", textContent: `History · ${ed.history.steps.length}` }),
    Object.assign(h("button", { type: "button", className: "lbutton", textContent: "Undo", title: `Undo · ${keysOf("undo")}`, disabled: !ed.history.undoName() }), { onclick: undo }),
    Object.assign(h("button", { type: "button", className: "lbutton", textContent: "Redo", title: `Redo · ${keysOf("redo")}`, disabled: !ed.history.redoName() }), { onclick: redo }),
  );
  holder.replaceChildren(head, list);
  (list.querySelector(".vh-step.on") ?? list.querySelector(".vh-folder.holds"))?.scrollIntoView({ block: "nearest" });
  const count = document.getElementById("v-history-count");
  if (count) count.textContent = String(Math.max(0, ed.history.at));
}
/** The name of the project, its state and length, in the top bar. */
export function projectLine(): HTMLElement {
  const { h } = ed.host;
  const line = h("span", { className: "vproject", id: "vproject" });
  fillProjectLine(line);
  return line;
}

const barIcon = (body: string) => `<svg viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;

/** Save and Export of the project, beside the record button of the top bar. */
export function projectActions(): HTMLElement {
  const { h } = ed.host;
  const holder = h("div", { className: "vactions", id: "vactions" });
  const saveButton = h("button", { type: "button", className: "vaction", dataset: { action: "save" } });
  saveButton.innerHTML = `<span class="vaction-ic">${barIcon('<path d="M3 3.5a1 1 0 0 1 1-1h6.6L13 4.9v7.6a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1z"/><path d="M5.5 2.5v3h4.5v-3M5 13.5V9.5h6v4"/>')}<i class="vaction-dot"></i></span><span>Save</span>`;
  saveButton.addEventListener("click", () => void save().then((ok) => ok && ed.host.say(`Saved ${ed.project.name}`, "good", ed.path ?? undefined)));
  const exportButton = h("button", { type: "button", className: "vaction go", dataset: { action: "export" } });
  exportButton.innerHTML = `<span class="vaction-ic">${barIcon('<path d="M8 2.5v7.5M5 7l3 3 3-3"/><path d="M2.5 10.5v2a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1v-2"/>')}</span><span>Export</span>`;
  exportButton.addEventListener("click", openExport);
  holder.append(saveButton, exportButton);
  fillProjectActions(holder);
  return holder;
}

function fillProjectActions(holder: HTMLElement): void {
  const saveButton = holder.querySelector<HTMLButtonElement>('[data-action="save"]');
  const exportButton = holder.querySelector<HTMLButtonElement>('[data-action="export"]');
  if (saveButton) {
    saveButton.classList.toggle("dirty", ed.dirty);
    saveButton.title = `${ed.dirty ? "Save the changes" : "Save the project"} · Ctrl+S`;
  }
  if (exportButton) {
    const empty = timelineEnd(ed.project) === 0;
    exportButton.disabled = empty || Boolean(ed.exporting);
    exportButton.title = empty ? "Export · add a clip to the timeline first" : ed.exporting ? `Exporting · ${ed.exporting}` : "Export for YouTube, TikTok, Discord and more · Ctrl+E";
  }
}

/** True while the name of the project is being typed in the top bar. */
let renamingProject = false;

function fillProjectLine(line: HTMLElement): void {
  if (renamingProject) return;
  const { h } = ed.host;
  const dot = h("i", { className: `vproject-dot${ed.dirty ? " dirty" : ""}`, title: ed.dirty ? "Changes not saved yet" : "Saved" });
  const text = `${ed.project.name}`;
  const key = [text, ed.dirty, timelineEnd(ed.project)].join("|");
  if (line.dataset.key === key) return;
  line.dataset.key = key;
  line.title = `The project · ${ed.path ?? "not saved yet"} · double-click the name to rename it`;
  const name = h("b", { textContent: text, className: "vproject-name" });
  name.addEventListener("dblclick", () => renameProject(line, name));
  line.replaceChildren(dot, name, h("span", { className: "vproject-sub", textContent: tc(timelineEnd(ed.project)) }));
}

/** Turns the name in the top bar into a field: Enter or leaving it keeps the name, Esc goes back. */
function renameProject(line: HTMLElement, name: HTMLElement): void {
  const { h } = ed.host;
  renamingProject = true;
  const input = h("input", { type: "text", className: "vproject-input", value: ed.project.name, maxLength: 80, spellcheck: false });
  input.setAttribute("aria-label", "Project name");
  input.style.width = `${Math.max(10, ed.project.name.length + 2)}ch`;
  let done = false;
  const finish = (keep: boolean) => {
    if (done) return;
    done = true;
    renamingProject = false;
    const text = input.value.trim();
    line.dataset.key = "";
    if (keep && text && text !== ed.project.name) commit("Rename project", (one) => void (one.name = text));
    fillProjectLine(line);
  };
  input.addEventListener("input", () => (input.style.width = `${Math.max(10, input.value.length + 2)}ch`));
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") finish(true);
    if (event.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
  name.replaceWith(input);
  input.focus();
  input.select();
}

function paintChrome(): void {
  const recording = ed.host.recording().phase !== "idle";
  buildModeSwitch(recording);
  buildTransport();
  buildBar();
  const line = document.getElementById("vproject");
  if (line) fillProjectLine(line);
  const actions = document.getElementById("vactions");
  if (actions) fillProjectActions(actions);
  const title = document.getElementById("editor-range");
  if (title) title.textContent = `Timeline · ${ed.project.name}${ed.dirty ? " ●" : ""}`;
}

/** Draws the editor; the screen calls this on every render. */
export function renderVideoEditor(): void {
  if (!ed.ready) return;
  const recording = ed.host.recording().phase !== "idle";
  if (recording && ed.viewer !== "live") ed.viewer = "live";
  paintChrome();
  dirtyAll();
}

/** Each frame while a take records: the take on the timeline grows. */
export function paintTake(): void {
  if (ed.take) followTake();
}

export function setupVideoEditor(host: VHost): void {
  ed.host = host;
  barActions.edit = edit;
  barActions.recordTo = setRecordTo;
  barActions.openClipEditor = openClipEditor;
  barActions.editClipAudio = (id) => void editAudioOfClip(id);
  setupClipEditor();
  // Another window saved the project: this one shows the same file again, or asks.
  onConflict(askConflict);
  host.bridge.on("projectSaved", (saved) => {
    if (saved.sender === instance || !ed.ready || saved.path !== ed.path) return;
    if (ed.dirty && canEdit()) askConflict();
    else void reloadProject();
  });
  // The simulation shows the state to the console, for checks by hand.
  if (host.bridge.demo) (window as unknown as { videoEditor: typeof ed }).videoEditor = ed;
  try {
    const where = localStorage.getItem("record.video.recordTo");
    if (where === "newTrack" || where === "playhead") ed.recordTo = where;
  } catch {
    // The default inserts at the playhead.
  }
  setupTimeline();
  setupViewer();
  setupPool();
  setupInspector();
  setupOverview();
  onPaint("history", paintHistory);
  onPaint("chrome", paintChrome);
  document.addEventListener("keydown", onKey);
  document.addEventListener("record:export", openExport);
  host.bridge.on("edit", onExportEdit);
  window.addEventListener("beforeunload", () => {
    if (ed.dirty) void save();
  });
}

/**
 * Edits the sound of a timeline clip in the audio workspace, then takes what
 * comes back: in place of the clip's sound, or as a new clip under it.
 */
async function editAudioOfClip(id: string): Promise<void> {
  const found = findClip(ed.project, id);
  if (!found || found.track.kind !== "audio") return;
  const { clip } = found;
  const name = `${ed.media.get(clip.source)?.name ?? baseName(clip.source)}`.replace(/\.[^.]+$/, "");
  stopShuttle();
  // The source seconds of the clip: speed is already in its in and out points.
  const result = await editClipAudio({ path: clip.source, inSeconds: clip.inSeconds, outSeconds: clip.outSeconds, name });
  if (result.action === "cancel" || !result.path) {
    ed.host.say(result.action === "cancel" ? "" : "The edited sound did not come back");
    return;
  }
  const path = result.path;
  const item = await probe(path);
  const seconds = result.seconds ?? item?.seconds ?? clip.outSeconds - clip.inSeconds;
  const fps = ed.project.fps;
  if (result.action === "replace") {
    commit("Replace clip audio", (project) => {
      const now = findClip(project, id);
      if (!now) return false;
      const before = clipEnd(now.clip, fps);
      now.clip.source = path;
      now.clip.inSeconds = 0;
      now.clip.outSeconds = Math.max(1 / fps, seconds);
      // A new length moves what follows on the track by as much.
      const shift = clipEnd(now.clip, fps) - before;
      if (shift) for (const other of now.track.clips) if (other !== now.clip && other.start >= before) other.start = Math.max(0, other.start + shift);
      // Fades and keys stay inside the new length.
      const length = clipFrames(now.clip, fps) / fps;
      now.clip.fadeIn = Math.min(now.clip.fadeIn, length);
      now.clip.fadeOut = Math.min(now.clip.fadeOut, length - now.clip.fadeIn);
      return true;
    });
    ed.host.say(`Replaced the sound of ${name}`, "good");
  } else {
    let made = "";
    let trackName = "";
    commit("Add edited audio", (project) => {
      const now = findClip(project, id);
      if (!now) return false;
      const added = clipOf(path, 0, Math.max(1 / fps, seconds), now.clip.start);
      const end = clipEnd(added, fps);
      const audios = project.tracks.filter((track) => track.kind === "audio");
      // The first unlocked sound track under the clip's with room for it, or a new one.
      let target = audios.slice(audios.indexOf(now.track) + 1).find((track) => !track.locked && !track.clips.some((other) => other.start < end && clipEnd(other, fps) > added.start));
      if (!target) {
        target = newTrack("audio", "");
        project.tracks.push(target);
      }
      target.clips.push(added);
      made = added.id;
      trackName = target.id;
      return true;
    });
    const track = ed.project.tracks.find((one) => one.id === trackName);
    ed.selection = new Set([made]);
    ed.focus = made;
    askMuteOriginal(id, track?.name ?? "a new track");
  }
  ed.viewer = ed.viewer === "live" ? "timeline" : ed.viewer;
  ed.host.render();
}

/** After an added edit: the original sound stays, unless the user mutes it here. */
function askMuteOriginal(id: string, where: string): void {
  const { h } = ed.host;
  const mute = h("input", { type: "checkbox", id: "mute-original" });
  ed.host.openDialog(
    "Edited audio added",
    (body) => {
      body.append(
        h("p", { textContent: `The edited sound is on ${where}, at the same time as the original.` }),
        h("label", { className: "check" }, mute, h("span", { textContent: " Mute the original clip" })),
        h("div", { className: "buttons" }, h("button", { className: "button save", type: "submit", textContent: "Done" })),
      );
    },
    () => {
      ed.host.closeDialog();
      if (!mute.checked) return;
      commit("Mute original audio", (project) => {
        const now = findClip(project, id);
        if (!now) return false;
        now.clip.volume = [[0, 0]];
        return true;
      });
    },
  );
}

/** Loads the project file again, keeping where the view and the playhead are. */
async function reloadProject(): Promise<void> {
  if (!ed.path) return;
  const path = ed.path;
  const keep = { view: { ...ed.view }, playhead: ed.playhead, selection: [...ed.selection], focus: ed.focus, viewer: ed.viewer };
  let project: VideoProject;
  try {
    project = await ed.host.bridge.openProject(path);
  } catch (error) {
    ed.host.fail(error);
    return;
  }
  adopt(project, path, "Loaded the newer file");
  ed.view = keep.view;
  ed.playhead = keep.playhead;
  const ids = new Set(ed.project.tracks.flatMap((track) => track.clips.map((clip) => clip.id)));
  ed.selection = new Set(keep.selection.filter((id) => ids.has(id)));
  ed.focus = keep.focus && ids.has(keep.focus) ? keep.focus : null;
  ed.viewer = keep.viewer;
  for (const track of ed.project.tracks) for (const clip of track.clips) void probe(clip.source);
  ed.host.render();
}

/** The file changed in another window while this one has changes too: the user picks. */
function askConflict(): void {
  const { h } = ed.host;
  const button = (label: string, className: string, run: () => void) => {
    const element = h("button", { type: "button", className: `button ${className}`, textContent: label });
    element.addEventListener("click", () => {
      ed.host.closeDialog();
      run();
    });
    return element;
  };
  ed.host.openDialog("The project changed elsewhere", (body) => {
    body.append(
      h("p", { textContent: `${ed.project.name} was saved by another window after this one opened it.` }),
      h("p", { className: "hint", textContent: "Load theirs drops the changes made here. Keep mine writes over theirs. Save a copy keeps both." }),
      h(
        "div",
        { className: "buttons" },
        button("Save mine as a copy", "", () => void save(true)),
        button("Keep mine", "", () => {
          overrideStale();
          void save();
        }),
        button("Load theirs", "save", () => void reloadProject()),
      ),
    );
  });
}

/** Opens the last project, or a new one: once the folders of the program are known. */
export async function startVideoEditor(): Promise<void> {
  await begin();
  ed.host.render();
}

/** Opens a page of the dock; the editor's pages turn the viewer from Live to the timeline. */
function openPane(pane: string): void {
  if ((pane === "inspector" || pane === "history") && ed.viewer === "live" && ed.host.recording().phase === "idle") setViewer("timeline");
  ed.host.openDock(pane);
}

/** A file was deleted: its pictures go, and the bins are read again. */
export function mediaRemoved(path: string): void {
  if (ed.source.path === path) ed.source = { path: null, seconds: 0, in: null, out: null };
  void recordingsChanged();
}

export { openSource };

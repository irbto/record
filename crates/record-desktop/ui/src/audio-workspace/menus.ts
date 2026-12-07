// The audio workspace: the menus and their actions.

import { askOverOn, setAskOver } from "./transport";
import type { MenuEntry } from "../menu";
import { analyzers, effects, generators, groupsOf } from "../audio-effects";
import type { AudioTrackInfo } from "../types";
import { confirmBox } from "../audio-dialogs";
import { clamp, fileName, keep, reason, store, type Tool, ZOOM_STEP } from "./core";
import { collapsed, options, selTracks, ws } from "./state";
import { audioTracks, ensureVisible, fitTrackHeights, hasRange, isLabel, measure, moveCursor, rate, setSelection, targetTracks, toast, trackById, zoomBy, zoomFit, zoomNormal, zoomToggle, zoomToSelection } from "./view";
import { addTrack, importFile, openProject, paste, rangeEdit, run, save, setTrack, sourceFormat } from "./document";
import { buildRows } from "./rows";
import { dirtyAll } from "./lanes";
import { addLabelAt } from "./labels";
import { record, togglePlay } from "./transport";
import { openCatalogue } from "./panels";
import { refreshControls } from "./toolbar";

// ---------------------------------------------------------------- menus

/** The title-bar menus of the audio screen; Controls opens the full-screen panel of every control. */
export const workspaceMenuNames = ["File", "Edit", "Select", "View", "Controls", "Help"];

function cursorTo(): MenuEntry[] {
  const focused = trackById(ws.focusTrack);
  return [
    { label: "Selection start", key: "J", run: () => moveCursor(ws.selStart) },
    { label: "Selection end", key: "K", run: () => moveCursor(ws.selEnd) },
    { label: "Track start", enabled: Boolean(focused), run: () => moveCursor(0) },
    { label: "Track end", enabled: Boolean(focused), run: () => moveCursor(focused?.frames ?? 0) },
    { label: "Project start", key: "Home", run: () => moveCursor(0) },
    { label: "Project end", key: "End", run: () => moveCursor(ws.doc?.frames ?? 0) },
  ];
}

function toggleOption(name: "clipping" | "rms" | "autoScroll" | "follow" | "overview" | "extra"): void {
  options[name] = !options[name];
  keep("record.aw.options", options);
  dirtyAll();
}

function toggleToolbar(name: string): void {
  options.hidden = options.hidden.includes(name) ? options.hidden.filter((n) => n !== name) : [...options.hidden, name];
  keep("record.aw.options", options);
  refreshControls();
  measure();
  dirtyAll();
}

/** The menus of the title bar while the audio workspace shows. */
export function workspaceMenu(name: string): MenuEntry[] {
  const d = ws.doc;
  const has = audioTracks().length > 0;
  const range = hasRange();
  const phase = ws.host.phase();
  const recording = phase !== "idle";
  const picked = ws.host.pickedFile();
  const sel = targetTracks();
  switch (name) {
    case "File":
      return [
        { label: "New project", key: "Ctrl+N", run: () => void openProject("") },
        { label: "Open…", key: "Ctrl+O", title: "Pick a recording in the Files panel", run: () => ws.host.openDock("recordings") },
        { label: "Open selected recording", enabled: Boolean(picked), title: picked ?? "Select a recording in the Files panel", run: () => picked && void openProject(picked) },
        { label: "Import audio…", key: "Ctrl+Shift+I", enabled: Boolean(picked), title: picked ? `Add ${fileName(picked)} as a track` : "Select a recording in the Files panel first", run: () => picked && void importFile(picked) },
        "separator",
        { label: "Save", key: "Ctrl+S", enabled: Boolean(d) && has && !recording, run: () => void save(sourceFormat() ?? "mp3", false) },
        { label: "Save as copy", key: "Ctrl+Shift+S", enabled: has, run: () => void save("mp3", true) },
        { label: "Export MP3", enabled: has, run: () => void save("mp3", true) },
        { label: "Export WAV", enabled: has, run: () => void save("wav", true) },
        "separator",
        { label: "Recent files", submenu: () => recentFiles() },
        { label: "Capture", submenu: () => ws.host.appMenu("Capture") },
        "separator",
        ...ws.host.appMenu("File"),
      ];
    case "Edit":
      return [
        { label: d?.undo ? `Undo ${d.undo}` : "Undo", key: "Ctrl+Z", enabled: Boolean(d?.undo), run: () => void run({ kind: "undo" }) },
        { label: d?.redo ? `Redo ${d.redo}` : "Redo", key: "Ctrl+Y", enabled: Boolean(d?.redo), run: () => void run({ kind: "redo" }) },
        "separator",
        { label: "Cut", key: "Ctrl+X", enabled: has && range, run: () => void rangeEdit("cut") },
        { label: "Copy", key: "Ctrl+C", enabled: has && range, run: () => void rangeEdit("copy") },
        { label: "Paste", key: "Ctrl+V", enabled: Boolean(d?.clipboard), run: () => void paste() },
        { label: "Delete", key: "Delete", enabled: has && range, run: () => void rangeEdit("delete") },
        { label: "Duplicate", key: "Ctrl+D", enabled: has && range, run: () => void rangeEdit("duplicate") },
        { label: "Split new", key: "Ctrl+Alt+I", enabled: has, title: "Move the part after the cursor to a new track", run: () => splitNew() },
        { label: "Silence audio", key: "Ctrl+L", enabled: has && range, run: () => void rangeEdit("silence") },
        { label: "Trim audio", key: "Ctrl+T", enabled: has && range, run: () => void rangeEdit("trim") },
        "separator",
        {
          label: "Labels",
          submenu: () => [
            { label: "Add label at selection", key: "Ctrl+B", run: () => void addLabelAt(Math.round(ws.selStart), Math.round(ws.selEnd)) },
            { label: "Add label at playback position", key: "Ctrl+M", run: () => void addLabelAt(Math.round(ws.playing ? ws.playFrame : ws.selStart), Math.round(ws.playing ? ws.playFrame : ws.selStart)) },
            { label: "New label track", run: () => void addTrack("label") },
          ],
        },
        "separator",
        { label: "Preferences", key: "Ctrl+,", run: () => ws.host.openSettings() },
      ];
    case "Select":
      return [
        { label: "All", key: "Ctrl+A", enabled: Boolean(d), run: () => selectAll() },
        { label: "None", key: "Ctrl+Shift+A", run: () => setSelection(ws.selStart, ws.selStart, []) },
        {
          label: "Region",
          submenu: () => [
            { label: "Left at playback position", key: "[", run: () => setSelection(Math.round(ws.playing ? ws.playFrame : ws.selStart), ws.selEnd) },
            { label: "Right at playback position", key: "]", run: () => setSelection(ws.selStart, Math.round(ws.playing ? ws.playFrame : ws.selEnd)) },
            { label: "Track start to cursor", key: "Shift+J", run: () => setSelection(0, ws.selStart) },
            { label: "Cursor to track end", key: "Shift+K", run: () => setSelection(ws.selStart, trackById(ws.focusTrack)?.frames ?? d?.frames ?? 0) },
            { label: "Track start to end", run: () => setSelection(0, trackById(ws.focusTrack)?.frames ?? d?.frames ?? 0) },
            "separator",
            { label: "Clear spectral selection", enabled: Boolean(ws.spectral), run: () => ((ws.spectral = null), dirtyAll()) },
          ],
        },
        { label: "Cursor to", submenu: cursorTo },
        "separator",
        { label: "All tracks", key: "Ctrl+Shift+K", run: () => setSelection(ws.selStart, ws.selEnd, ws.doc?.tracks.map((t) => t.id) ?? []) },
      ];
    case "View":
      return [
        {
          label: "Zoom",
          submenu: () => [
            { label: "Zoom in", key: "=", run: () => zoomBy(1 / ZOOM_STEP) },
            { label: "Zoom normal", key: "Ctrl+Shift+0", run: zoomNormal },
            { label: "Zoom out", key: "-", run: () => zoomBy(ZOOM_STEP) },
            { label: "Zoom to selection", key: "Ctrl+E", enabled: range, run: zoomToSelection },
            { label: "Fit to width", key: "Ctrl+F", run: zoomFit },
            { label: "Zoom toggle", key: "Shift+Z", run: zoomToggle },
          ],
        },
        {
          label: "Track size",
          submenu: () => [
            { label: "Fit to height", key: "Ctrl+Shift+F", run: fitTrackHeights },
            { label: "Collapse all tracks", key: "Ctrl+Shift+C", run: () => (ws.doc?.tracks.forEach((t) => collapsed.add(t.id)), buildRows(), dirtyAll()) },
            { label: "Expand collapsed tracks", key: "Ctrl+Shift+X", run: () => (collapsed.clear(), buildRows(), dirtyAll()) },
          ],
        },
        {
          label: "Skip to",
          submenu: () => [
            { label: "Selection start", run: () => ensureVisible(ws.selStart) },
            { label: "Selection end", run: () => ensureVisible(ws.selEnd) },
          ],
        },
        "separator",
        { label: "History", run: () => ws.host.openDock("history") },
        { label: "Effects panel", run: () => ws.host.openDock("effects") },
        {
          label: "Toolbars",
          submenu: () =>
            [
              ["transport", "Transport"],
              ["tools", "Tools"],
              ["edit", "Edit"],
              ["zoom", "Zoom"],
              ["meter", "Meter"],
              ["selection", "Selection"],
            ].map(([id, label]): MenuEntry => ({ label: label!, checked: !options.hidden.includes(id!), run: () => toggleToolbar(id!) })),
        },
        {
          label: "Timeline",
          submenu: () => [
            { label: "Overview (minimap)", checked: options.overview, run: () => toggleOption("overview") },
            { label: "Snap to the grid", checked: ws.snap, run: toggleSnap },
          ],
        },
        { label: "Extra menus", checked: options.extra, run: () => toggleOption("extra") },
        { label: "Show clipping", checked: options.clipping, run: () => toggleOption("clipping") },
        { label: "Show RMS", checked: options.rms, run: () => toggleOption("rms") },
        "separator",
        { label: "Screens", submenu: () => ws.host.appMenu("View") },
      ];
    case "Transport":
      return [
        { label: ws.playing ? "Stop" : "Play", key: "Space", enabled: has && !recording, run: () => void togglePlay(false) },
        { label: "Play once", enabled: has && !recording, run: () => void togglePlay(false) },
        { label: "Loop play", key: "Shift+Space", enabled: has && !recording, run: () => void togglePlay(true) },
        "separator",
        { label: "Record new track", key: "R", enabled: !recording, run: () => record(false) },
        { label: "Record append", key: "Shift+R", enabled: !recording && has, run: () => record(true) },
        { label: phase === "paused" ? "Resume" : "Pause", key: "P", enabled: phase === "rec" || phase === "paused", run: () => ws.host.togglePause() },
        { label: "Stop recording", enabled: recording, run: () => ws.host.stopRecording() },
        { label: "Clip", enabled: phase === "rec" || phase === "paused", title: "Save the audio since the last file as a clip", run: () => ws.host.clip() },
        "separator",
        { label: "Scrub", checked: ws.scrub, title: "Drag along the timeline to hear it", run: () => ((ws.scrub = !ws.scrub), toast(ws.scrub ? "Scrub: drag along the timeline" : "Scrub off")) },
        { label: "Cursor to", submenu: cursorTo },
        {
          label: "Looping",
          submenu: () => [
            { label: "Looping on", checked: ws.loopOn, key: "L", run: () => ((ws.loopOn = !ws.loopOn), refreshControls()) },
            { label: "Loop the selection", enabled: range, run: () => ((ws.loopOn = true), void togglePlay(true)) },
          ],
        },
        "separator",
        { label: "Mixer…", run: () => ws.host.openDock("mixer") },
        { label: "Rescan audio devices", run: () => void ws.bridge.audioDevices().then((list) => toast(`${list.length} audio devices`, "good"), (e) => toast(reason(e), "bad")) },
        {
          label: "Transport options",
          submenu: () => [
            { label: "Auto-scroll while recording", checked: options.autoScroll, run: () => toggleOption("autoScroll") },
            { label: "Ask before recording over audio", checked: askOverOn(), title: "When a take would land on audio of the track at the cursor: ask whether to record on a new track", run: () => setAskOver(!askOverOn()) },
            { label: "Follow the playhead", checked: options.follow, run: () => toggleOption("follow") },
          ],
        },
      ];
    case "Tracks":
      return [
        {
          label: "Add new",
          submenu: () => [
            { label: "Mono track", key: "Ctrl+Shift+N", run: () => void addTrack("mono") },
            { label: "Stereo track", run: () => void addTrack("stereo") },
            { label: "Label track", run: () => void addTrack("label") },
          ],
        },
        {
          label: "Mix",
          submenu: () => [
            { label: "Mix stereo down to mono", enabled: has, run: () => void run({ kind: "mixDown", tracks: sel, to: "mono", replace: true }) },
            { label: "Mix and render", enabled: has, run: () => void run({ kind: "mixDown", tracks: sel, to: "stereo", replace: true }) },
            { label: "Mix and render to new track", key: "Ctrl+Shift+M", enabled: has, run: () => void run({ kind: "mixDown", tracks: sel, to: "stereo", replace: false }) },
          ],
        },
        { label: "Resample…", enabled: false, title: `The project runs at ${rate()} Hz; resampling comes with the engine` },
        "separator",
        { label: "Remove tracks", enabled: selTracks.size > 0, run: () => void removeTracks() },
        "separator",
        { label: "Mute all tracks", key: "Ctrl+U", enabled: has, run: () => audioTracks().forEach((t) => setTrack(t.id, { mute: true })) },
        { label: "Unmute all tracks", key: "Ctrl+Shift+U", enabled: has, run: () => audioTracks().forEach((t) => setTrack(t.id, { mute: false })) },
        {
          label: "Pan",
          submenu: () => [
            { label: "Left", run: () => sel.forEach((id) => setTrack(id, { pan: -1 })) },
            { label: "Centre", run: () => sel.forEach((id) => setTrack(id, { pan: 0 })) },
            { label: "Right", run: () => sel.forEach((id) => setTrack(id, { pan: 1 })) },
          ],
        },
        {
          label: "Align",
          submenu: () => [
            { label: "Start to zero", enabled: has, run: () => void run({ kind: "alignTracks", tracks: sel, mode: "zero" }) },
            { label: "Start to cursor", enabled: has, run: () => void run({ kind: "alignTracks", tracks: sel, mode: "cursor", at: Math.round(ws.selStart) }) },
            { label: "End to cursor", enabled: has, run: () => void run({ kind: "alignTracks", tracks: sel, mode: "end", at: Math.round(ws.selStart) }) },
            { label: "Align together", enabled: sel.length > 1, run: () => void run({ kind: "alignTracks", tracks: sel, mode: "together" }) },
          ],
        },
        {
          label: "Sort",
          submenu: () => [
            { label: "By name", enabled: (d?.tracks.length ?? 0) > 1, run: () => void sortTracks((a, b) => a.name.localeCompare(b.name)) },
            { label: "By length", enabled: (d?.tracks.length ?? 0) > 1, run: () => void sortTracks((a, b) => b.frames - a.frames) },
          ],
        },
        {
          label: "Split stereo",
          submenu: () => {
            const focused = trackById(ws.focusTrack);
            const ok = focused?.channels === 2;
            return [
              { label: "Left / Right", enabled: ok, title: ok ? "" : "Focus a stereo track", run: () => focused && void run({ kind: "splitStereo", track: focused.id, mode: "leftRight" }) },
              { label: "Mid / Side", enabled: ok, title: ok ? "" : "Focus a stereo track", run: () => focused && void run({ kind: "splitStereo", track: focused.id, mode: "midSide" }) },
            ];
          },
        },
      ];
    case "Generate":
      return groupsOf(generators).flatMap(({ items }, index) => [
        ...(index ? (["separator"] as MenuEntry[]) : []),
        ...items.map((g): MenuEntry => ({ label: `${g.name}…`, title: g.about, enabled: !g.unavailable, run: () => openCatalogue(g, "generate") })),
      ]);
    case "Effect":
      return [
        { label: ws.lastEffect ? `Repeat ${ws.lastEffect.info.name}` : "Repeat last effect", key: "Ctrl+Shift+R", enabled: Boolean(ws.lastEffect), run: () => ws.lastEffect && openCatalogue(ws.lastEffect.info, ws.lastEffect.kind) },
        { label: "Effects panel", run: () => ws.host.openDock("effects") },
        "separator",
        ...groupsOf(effects).map(
          ({ group, items }): MenuEntry => ({
            label: group,
            submenu: () => items.map((e): MenuEntry => ({ label: `${e.name}…`, enabled: !e.unavailable, title: e.unavailable ?? e.about, run: () => openCatalogue(e, "effect") })),
          }),
        ),
      ];
    case "Analyze":
      return [
        ...analyzers.map((a): MenuEntry => ({ label: `${a.name}…`, title: a.about, enabled: !a.unavailable, run: () => openCatalogue(a, "analyze") })),
        "separator",
        { label: "Add label at selection", key: "Ctrl+B", run: () => void addLabelAt(Math.round(ws.selStart), Math.round(ws.selEnd)) },
      ];
    case "Extra":
      return [
        { label: "Focus previous track", key: "Up", run: () => focusStep(-1) },
        { label: "Focus next track", key: "Down", run: () => focusStep(1) },
        { label: "Toggle focused track", key: "Enter", run: toggleFocused },
        { label: "Mute focused track", key: "Shift+U", run: () => ws.focusTrack !== null && setTrack(ws.focusTrack, { mute: !trackById(ws.focusTrack)?.mute }) },
        { label: "Play one second before the selection", key: "Shift+F5", enabled: has, run: playBefore },
      ];
    default:
      return [
        { label: "Audio workspace keys", run: showKeys },
        "separator",
        ...ws.host.appMenu("Help"),
      ];
  }
}

/** The names of the menus now: Extra joins when turned on. */
export function workspaceMenuList(): string[] {
  return options.extra ? [...workspaceMenuNames.slice(0, -1), "Extra", "Help"] : workspaceMenuNames;
}

function recentFiles(): MenuEntry[] {
  const recent = store<string[]>("record.aw.recent", []);
  if (!recent.length) return [{ label: "No recent files", enabled: false }];
  return recent.map((path): MenuEntry => ({ label: fileName(path), title: path, run: () => void openProject(path) }));
}

export function rememberRecent(path: string): void {
  if (!path) return;
  const list = [path, ...store<string[]>("record.aw.recent", []).filter((p) => p !== path)].slice(0, 10);
  keep("record.aw.recent", list);
}

export function selectAll(): void {
  if (!ws.doc) return;
  setSelection(0, ws.doc.frames, ws.doc.tracks.map((t) => t.id));
}

export function splitNew(): void {
  const focused = trackById(ws.focusTrack);
  const track = focused && !isLabel(focused) ? focused : audioTracks().find((t) => selTracks.has(t.id));
  if (!track) return toast("Focus a track to split", "bad");
  void run({ kind: "splitNew", track: track.id, at: Math.round(ws.selStart) });
}

async function removeTracks(): Promise<void> {
  for (const id of [...selTracks]) if (!(await run({ kind: "deleteTrack", track: id }))) break;
}

async function sortTracks(compare: (a: AudioTrackInfo, b: AudioTrackInfo) => number): Promise<void> {
  const order = [...(ws.doc?.tracks ?? [])].sort(compare);
  for (const [to, track] of order.entries()) {
    const now = ws.doc?.tracks.findIndex((t) => t.id === track.id) ?? -1;
    if (now !== to && !(await run({ kind: "moveTrack", track: track.id, to }))) return;
  }
}

export function focusStep(direction: number): void {
  const ids = ws.rows.filter((r) => r.track).map((r) => r.id);
  if (!ids.length) return;
  const at = ws.focusTrack === null ? -1 : ids.indexOf(ws.focusTrack);
  ws.focusTrack = ids[clamp(at + direction, 0, ids.length - 1)]!;
  ws.rows.find((r) => r.id === ws.focusTrack)?.root.scrollIntoView({ block: "nearest" });
  dirtyAll();
}

export function toggleFocused(): void {
  if (ws.focusTrack === null) return;
  if (selTracks.has(ws.focusTrack)) selTracks.delete(ws.focusTrack);
  else selTracks.add(ws.focusTrack);
  dirtyAll();
}

export function playBefore(): void {
  const from = Math.max(0, ws.selStart - rate());
  void ws.bridge.audioDocPlay(from, ws.selStart).catch((e) => toast(reason(e), "bad"));
}

export function toggleSnap(): void {
  ws.snap = !ws.snap;
  keep("record.aw.snap", ws.snap);
  refreshControls();
}

export function setTool(next: Tool): void {
  ws.tool = next;
  ws.root.dataset.tool = next;
  dirtyAll();
}

function showKeys(): void {
  void confirmBox(
    [
      "Space play / stop · Shift+Space loop · R record a new track · Shift+R append · P pause",
      "F1 selection · F2 envelope · F3 draw · F6 multi-tool",
      "Ctrl+Z / Ctrl+Y undo, redo · Ctrl+X, C, V cut, copy, paste · Delete · Ctrl+D duplicate · Ctrl+L silence · Ctrl+T trim",
      "= / - zoom · Ctrl+E selection · Ctrl+F fit · Shift+Z toggle · Ctrl+wheel zoom · Shift+wheel scroll",
      "Ctrl+B label · Home / End · arrows move the cursor, Shift extends · Up / Down focus a track",
    ].join("\n"),
    [{ id: "ok", label: "OK", tone: "primary" }],
    "Audio workspace keys",
  );
}

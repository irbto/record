// The audio workspace: edits, history steps, opening, importing and saving the project.

import type { AudioDocInfo, AudioEdit, MixerTrack } from "../types";
import { chainChanged } from "../audio-chain";
import { confirmBox } from "../audio-dialogs";
import { button, el, fileName, hms, keep, reason } from "./core";
import { base, collapsed, heights, history, peaks, rec, selTracks, spectra, trackNames, ws } from "./state";
import { audioTracks, clampView, isLabel, measure, requireRange, requireTracks, setSelection, span, toast, zoomFit } from "./view";
import { buildRows } from "./rows";
import { dirtyAll } from "./lanes";
import { stopPlay } from "./transport";
import { renderHistory } from "./panels";
import { rememberRecent } from "./menus";
import { refreshControls, refreshEmpty } from "./toolbar";
import { clipChanged, endClip } from "./clip";

/** Adds a step after the current one; the redo steps go. `file` is the recorded take it brought in. */
export function pushStep(name: string, owner: number | null, file: string | null = null): void {
  history.steps = history.steps.slice(0, history.at + 1);
  history.owners = history.owners.slice(0, history.at + 1);
  history.files = history.files.slice(0, history.at + 1);
  history.steps.push(name);
  history.owners.push(owner);
  history.files.push(file);
  history.at = history.steps.length - 1;
}

/** The one track an edit acts on, or null for several tracks or the whole project. */
function stepOwner(edit: AudioEdit, next: AudioDocInfo): number | null {
  if ("track" in edit && typeof edit.track === "number") return edit.track;
  if ("tracks" in edit && edit.tracks.length === 1) return edit.tracks[0]!;
  const made = ["addTrack", "importFile", "generate", "mixDown", "duplicate", "paste"].includes(edit.kind) ? next.made : [];
  return made.length === 1 ? made[0]! : null;
}

/** Sends one edit to the engine and takes the new document. Answers it, or null after a failure. */
export async function run(edit: AudioEdit, label?: string): Promise<AudioDocInfo | null> {
  if (!ws.doc) return null;
  if (rec.phase !== "idle" && edit.kind !== "setTrack" && edit.kind !== "copy") {
    toast("Stop the recording first", "bad");
    return null;
  }
  // The trim that opened a timeline clip is where its history starts.
  if (edit.kind === "undo" && ws.clipSession && history.at === 0) {
    toast("This is the clip as it came from the timeline");
    return null;
  }
  if (edit.kind === "setTrack" && ws.clipSession) ws.clipSession.touched = true;
  ws.busy++;
  ws.root.classList.add("busy");
  try {
    const next = await ws.bridge.audioDocEdit(edit);
    const changes = edit.kind !== "copy" && edit.kind !== "setTrack";
    if (edit.kind === "undo") history.at = Math.max(0, history.at - 1);
    else if (edit.kind === "redo") history.at = Math.min(history.steps.length - 1, history.at + 1);
    else if (changes) {
      pushStep(label ?? next.undo ?? edit.kind, stepOwner(edit, next));
    }
    applyInfo(next, changes);
    if (edit.kind === "undo") toast(next.redo ? `Undid ${next.redo}` : "Nothing to undo");
    if (edit.kind === "redo") toast(next.undo ? `Redid ${next.undo}` : "Nothing to redo");
    return next;
  } catch (error) {
    ws.lastError = reason(error);
    toast(ws.lastError, "bad");
    return null;
  } finally {
    ws.busy--;
    if (!ws.busy) ws.root.classList.remove("busy");
  }
}

type RangeKind = "cut" | "copy" | "delete" | "silence" | "trim" | "duplicate";

export async function rangeEdit(kind: RangeKind): Promise<void> {
  if (!requireTracks() || !requireRange()) return;
  const s = span();
  const next = await run({ kind, ...s });
  if (!next) return;
  if (kind === "cut" || kind === "delete") setSelection(s.start, s.start);
  else if (kind === "copy") toast(`Copied ${hms(next.clipboard / next.sampleRate)}`);
  else if (kind === "trim") setSelection(0, s.end - s.start);
  else if (kind === "duplicate") setSelection(s.start, s.end, next.made);
}

export async function paste(): Promise<void> {
  if (!ws.doc?.clipboard) return toast("The clipboard is empty", "bad");
  if (!requireTracks()) return;
  const s = span();
  const next = await run({ kind: "paste", ...s });
  if (next) setSelection(s.start, s.start + next.clipboard);
}

export function setTrack(track: number, change: Omit<Extract<AudioEdit, { kind: "setTrack" }>, "kind" | "track">): void {
  // Gain, pan, mute and solo change the mix that a clip saves, though they are not undo steps.
  if (ws.clipSession && (change.gainDb !== undefined || change.pan !== undefined || change.mute !== undefined || change.solo !== undefined)) ws.clipSession.touched = true;
  void ws.bridge
    .audioDocEdit({ kind: "setTrack", track, ...change })
    .then((next) => applyInfo(next, false))
    .catch((error) => toast(reason(error), "bad"));
}

export async function addTrack(type: "mono" | "stereo" | "label", name?: string): Promise<number | null> {
  const count = (ws.doc?.tracks.filter((t) => (type === "label" ? isLabel(t) : !isLabel(t))).length ?? 0) + 1;
  const next = await run({ kind: "addTrack", type, name: name ?? (type === "label" ? `Labels ${count}` : `Audio ${count}`) });
  const made = next?.made[0] ?? null;
  if (made !== null) {
    selTracks.clear();
    selTracks.add(made);
    ws.focusTrack = made;
    dirtyAll();
  }
  return made;
}

export async function jumpHistory(index: number): Promise<void> {
  if (!ws.doc || ws.busy || index === history.at) return;
  const kind = index < history.at ? "undo" : "redo";
  ws.busy++;
  try {
    let next: AudioDocInfo | null = null;
    for (let i = Math.abs(index - history.at); i > 0; i--) next = await ws.bridge.audioDocEdit({ kind });
    history.at = index;
    if (next) applyInfo(next, true);
    toast(`Back to ${history.steps[index]}`);
  } catch (error) {
    toast(reason(error), "bad");
  } finally {
    ws.busy--;
  }
}

// ---------------------------------------------------------------- document

export function applyInfo(next: AudioDocInfo, samplesChanged: boolean): void {
  const first = !ws.doc;
  ws.doc = next;
  if (samplesChanged) {
    ws.version++;
    ws.overview = null;
    spectra.clear();
  }
  const ids = new Set(next.tracks.map((t) => t.id));
  for (const t of next.tracks) trackNames.set(t.id, t.name);
  for (const id of [...selTracks]) if (!ids.has(id)) selTracks.delete(id);
  for (const id of [...peaks.keys()]) if (!ids.has(id)) peaks.delete(id);
  if (ws.focusTrack !== null && !ids.has(ws.focusTrack)) ws.focusTrack = null;
  buildRows();
  measure();
  if (first) zoomFit();
  else clampView();
  renderHistory();
  chainChanged();
  dirtyAll();
}

/**
 * Opens a file as the project, or a new empty one. Answers whether it opened.
 * `clip` opens the audio of a timeline clip: `prepare` trims the document,
 * and that trimmed state is where the history starts. Opening anything else
 * cancels a pending clip session.
 */
export async function openProject(path: string, ask = true, clip?: { title: string; prepare(info: AudioDocInfo): Promise<AudioDocInfo> }): Promise<boolean> {
  if (rec.phase !== "idle") {
    toast("Stop the recording first", "bad");
    return false;
  }
  if (ask && ws.doc?.dirty && !(ws.clipSession && !clipChanged())) {
    const answer = await confirmBox(`Discard the changes to ${ws.doc.name}?`, [
      { id: "keep", label: "Keep editing" },
      { id: "discard", label: "Discard", tone: "danger" },
      ...(ws.clipSession ? [] : [{ id: "save", label: "Save", tone: "primary" }]),
    ]);
    if (answer === "keep" || answer === null) return false;
    if (answer === "save" && !(await save(sourceFormat() ?? "mp3", false))) return false;
  }
  stopPlay(true);
  ws.loading = true;
  ws.emptyNode.hidden = false;
  ws.emptyNode.innerHTML = path ? "<strong>Decoding the audio…</strong>" : "";
  ws.emptyNode.hidden = !path;
  try {
    let info = await ws.bridge.audioDocOpen(path);
    if (clip) info = await clip.prepare(info);
    // Another file replaces the clip that came from the timeline.
    if (!clip && ws.clipSession) endClip({ action: "cancel" }, false);
    ws.doc = null;
    peaks.clear();
    base.clear();
    spectra.clear();
    heights.clear();
    collapsed.clear();
    selTracks.clear();
    ws.focusTrack = info.tracks[0]?.id ?? null;
    ws.selStart = ws.selEnd = 0;
    history.steps = [clip ? clip.title : path ? `Opened ${fileName(path)}` : "New project"];
    history.owners = [null];
    history.files = [null];
    history.at = 0;
    ws.rowsKey = "";
    applyInfo(info, true);
    if (!clip) keep("record.aw.project", path);
    return true;
  } catch (error) {
    toast(`Could not open ${path ? fileName(path) : "a new project"}: ${reason(error)}`, "bad");
    if (path && !clip) {
      keep("record.aw.project", "");
      if (!ws.doc) await openProject("", false);
    }
    return false;
  } finally {
    ws.loading = false;
    refreshEmpty();
  }
}

export async function importFile(path: string): Promise<void> {
  if (!ws.doc) await openProject("", false);
  const next = await run({ kind: "importFile", path, track: null, at: 0 }, `Import ${fileName(path)}`);
  if (next?.made.length) {
    setSelection(0, next.tracks.find((t) => t.id === next.made[0])?.frames ?? 0, next.made);
    toast(`Imported ${fileName(path)}`, "good");
  }
}

export function sourceFormat(): "mp3" | "wav" | null {
  const extension = ws.doc?.path.split(".").pop()?.toLowerCase();
  return extension === "mp3" || extension === "wav" ? extension : null;
}

export async function save(format: "mp3" | "wav", copy: boolean): Promise<boolean> {
  if (!ws.doc || ws.busy) return false;
  if (!audioTracks().length) {
    toast("The project is empty: record or import first", "bad");
    return false;
  }
  // An Untitled project has no file yet: it takes a name and goes to the audio folder.
  if (!ws.doc.path) return saveUntitled(format);
  if (!copy && sourceFormat() !== format) copy = true;
  ws.busy++;
  ws.root.classList.add("busy");
  toast(`Saving ${format.toUpperCase()}…`);
  try {
    const written = await ws.bridge.audioDocSave(format, copy);
    if (ws.doc) ws.doc.dirty = false;
    toast(`Saved ${fileName(written)}`, "good");
    ws.host.saved(written);
    return true;
  } catch (error) {
    toast(`Could not save: ${reason(error)}`, "bad");
    return false;
  } finally {
    ws.busy--;
    if (!ws.busy) ws.root.classList.remove("busy");
    refreshControls();
  }
}

// ---------------------------------------------------------------- saving an Untitled project

/** Asks for a file name in a small prompt under the project title. Answers null when cancelled. */
function askName(title: string, suggestion: string): Promise<string | null> {
  return new Promise((resolve) => {
    const box = el("form", "aw-ask");
    box.setAttribute("role", "dialog");
    box.setAttribute("aria-label", title);
    const input = el("input", "aw-ask-input");
    input.value = suggestion;
    input.spellcheck = false;
    input.setAttribute("aria-label", "File name");
    const cancel = button("aw-btn", "Cancel", "Keep the project unsaved", () => finish(null));
    const ok = el("button", "aw-btn primary", "Save");
    ok.type = "submit";
    box.append(el("span", "aw-ask-label", title), input, cancel, ok);
    const finish = (answer: string | null) => {
      box.remove();
      window.removeEventListener("pointerdown", onDown, true);
      resolve(answer);
    };
    const onDown = (event: PointerEvent) => {
      if (!box.contains(event.target as Node)) finish(null);
    };
    box.addEventListener("submit", (event) => {
      event.preventDefault();
      const name = input.value.replace(/[<>:"/\\|?*\u0000-\u001f]/g, "").replace(/\.(mp3|wav)$/i, "").trim().slice(0, 80);
      if (!name) return input.focus();
      finish(name);
    });
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Escape") finish(null);
    });
    ws.projectPanel.append(box);
    window.addEventListener("pointerdown", onDown, true);
    input.focus();
    input.select();
  });
}

/** Saves an Untitled project into the audio folder under a name the user gives. */
export async function saveUntitled(format: "mp3" | "wav"): Promise<boolean> {
  const folder = ws.host.audioFolder().replace(/[\\/]+$/, "");
  if (!folder) {
    toast("The audio folder is not known yet; try again in a moment", "bad");
    return false;
  }
  const stamp = new Date();
  const two = (n: number) => String(n).padStart(2, "0");
  const name = await askName(`Save as ${format.toUpperCase()} in ${fileName(folder)}`, `Project ${stamp.getFullYear()}-${two(stamp.getMonth() + 1)}-${two(stamp.getDate())} ${two(stamp.getHours())}.${two(stamp.getMinutes())}`);
  if (!name || !ws.doc) return false;
  ws.busy++;
  ws.root.classList.add("busy");
  toast(`Saving ${format.toUpperCase()}…`);
  try {
    const written = await ws.bridge.audioDocSaveAs(`${folder}\\${name}.${format}`, format);
    if (ws.doc) {
      ws.doc.path = written;
      ws.doc.name = fileName(written).replace(/\.[^.]+$/, "");
      ws.doc.dirty = false;
    }
    keep("record.aw.project", written);
    rememberRecent(written);
    toast(`Saved ${fileName(written)}`, "good");
    ws.host.saved(written);
    return true;
  } catch (error) {
    toast(`Could not save: ${reason(error)}`, "bad");
    return false;
  } finally {
    ws.busy--;
    if (!ws.busy) ws.root.classList.remove("busy");
    refreshControls();
  }
}

/** Brings each own-track file in as a track named after its source, at the place of the recording. */
export async function importOwnTracks(tracks: MixerTrack[], at: number, mixTrack: number | null): Promise<void> {
  if (!tracks.length) return;
  if (!ws.doc) await openProject("", false);
  let next: AudioDocInfo | null = null;
  const made: number[] = [];
  try {
    for (const track of tracks) {
      next = await ws.bridge.audioDocEdit({ kind: "importFile", path: track.path, track: null, at });
      const id = next.made[0];
      if (id === undefined) continue;
      next = await ws.bridge.audioDocEdit({ kind: "setTrack", track: id, name: track.name });
      made.push(id);
    }
    // The sources are now tracks of their own; the mix of them stays, muted, so nothing plays twice.
    if (mixTrack !== null && made.length) next = await ws.bridge.audioDocEdit({ kind: "setTrack", track: mixTrack, mute: true });
  } catch (error) {
    toast(`Could not bring the source tracks in: ${reason(error)}`, "bad");
  }
  if (!next) return;
  // One step per import and rename, and one for the mute, as the engine counts them; each in the folder of its track.
  tracks.slice(0, made.length).forEach((track, i) => {
    pushStep(`Source track ${track.name}`, made[i] ?? null);
    pushStep(`Name ${track.name}`, made[i] ?? null);
  });
  if (mixTrack !== null && made.length) pushStep("Mute the mix", mixTrack);
  applyInfo(next, true);
  toast(made.length === 1 ? `${tracks[0]!.name} came in as its own track` : `${made.length} source tracks came in${mixTrack !== null ? "; the mix track is muted" : ""}`, "good");
}

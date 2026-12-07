// The audio workspace: the effects catalogue, the history panel and the effect chains.

import { closeTrackMenu, openInPlace } from "./inplace";
import { confirmWithCheck, type DialogHost, openEffectDialog, popMenu } from "../audio-dialogs";
import type { AudioDocInfo } from "../types";
import { addEffect, type ChainHost, renderPanel } from "../audio-chain";
import { analyzers, type EffectInfo, effects, generators, groupsOf } from "../audio-effects";
import { button, el, fileName, ICONS, keep, reason } from "./core";
import { foldedSteps, history, rec, selTracks, trackNames, ws } from "./state";
import { audioTracks, frameToX, hasRange, isLabel, laneLeft, rate, requireRange, requireTracks, setSelection, snapFrame, span, toast, trackById } from "./view";
import { applyInfo, jumpHistory, run } from "./document";
import { buildRows } from "./rows";
import { dirtyAll, dirtyPending, invalidateTrack, requestDraw } from "./lanes";
import { addMarks } from "./labels";
import { playFrameNow } from "./transport";
import { setSetupName } from "./setup";

// ---------------------------------------------------------------- catalogue

function dialogHost(): DialogHost {
  return {
    bridge: ws.bridge,
    say: toast,
    rate: rate(),
    span: () => (hasRange() ? span() : null),
    spectral: () => ws.spectral,
    selectionSeconds: () => (ws.selEnd - ws.selStart) / rate(),
    generateTarget: () => {
      const focused = trackById(ws.focusTrack);
      const track = focused && !isLabel(focused) ? focused.id : null;
      return { track, at: Math.round(ws.selStart), frames: hasRange() && track !== null ? Math.round(ws.selEnd - ws.selStart) : undefined };
    },
    apply: async (edit) => {
      const next = await run(edit);
      if (next && edit.kind === "generate" && next.made.length) setSelection(edit.at, next.tracks.find((t) => t.id === next.made[0])?.frames ?? edit.at, next.made);
      return next !== null ? true : ws.lastError;
    },
    addMarks,
    deviceChosen: setSetupName,
    addToChain: (info, values) => {
      const focused = trackById(ws.focusTrack);
      const track = focused && !isLabel(focused) ? focused : audioTracks().find((t) => selTracks.has(t.id)) ?? audioTracks()[0];
      if (!track) return toast("Record, import or generate a track first", "bad");
      addEffect(track.id, info.id, values);
    },
  };
}

export function openCatalogue(info: EffectInfo, kind: "effect" | "generate" | "analyze"): void {
  closeTrackMenu();
  if (!ws.doc) return;
  if (info.unavailable) return toast(info.unavailable, "bad");
  if (kind !== "generate") {
    if (!requireTracks() || !requireRange()) return;
    if (info.minSeconds && (ws.selEnd - ws.selStart) / rate() < info.minSeconds) return toast(`${info.name} needs a selection of at least ${info.minSeconds} s`, "bad");
  }
  if (kind !== "analyze") ws.lastEffect = { info, kind };
  // Effects and generators open in place, on the selection or at the cursor; analysers keep their dialog.
  if (kind === "analyze") openEffectDialog(info, kind, dialogHost());
  else openInPlace(info, kind);
}

export function renderEffects(): void {
  if (!ws.effectsList) return;
  const q = ws.effectQuery.trim().toLowerCase();
  const matches = (info: EffectInfo) => !q || `${info.name} ${info.group} ${info.about}`.toLowerCase().includes(q);
  ws.effectsList.replaceChildren();
  const item = (info: EffectInfo, kind: "effect" | "generate" | "analyze") => {
    const row = el("div", `aw-fx${info.unavailable ? " off" : ""}`);
    const open = button("aw-fx-open", "", info.unavailable ?? info.about, () => openCatalogue(info, kind));
    open.append(el("span", "aw-fx-name", info.name), el("span", "aw-fx-about", info.unavailable ?? info.about));
    const fav = button(`aw-fx-star${ws.favourites.has(info.id) ? " on" : ""}`, ICONS.star, ws.favourites.has(info.id) ? "Remove from favourites" : "Add to favourites", () => {
      if (ws.favourites.has(info.id)) ws.favourites.delete(info.id);
      else ws.favourites.add(info.id);
      keep("record.aw.favourites", [...ws.favourites]);
      renderEffects();
    });
    row.append(open, fav);
    return row;
  };
  const section = (title: string, list: [EffectInfo, "effect" | "generate" | "analyze"][]) => {
    if (!list.length) return;
    ws.effectsList!.append(el("div", "aw-fx-head", title));
    for (const [info, kind] of list) ws.effectsList!.append(item(info, kind));
  };
  const all: [EffectInfo, "effect" | "generate" | "analyze"][] = [
    ...effects.map((e) => [e, "effect"] as [EffectInfo, "effect"]),
    ...generators.map((g) => [g, "generate"] as [EffectInfo, "generate"]),
    ...analyzers.map((a) => [a, "analyze"] as [EffectInfo, "analyze"]),
  ];
  section("Favourites", all.filter(([info]) => ws.favourites.has(info.id) && matches(info)));
  for (const { group, items } of groupsOf(effects)) section(group, items.filter(matches).map((i) => [i, "effect"]));
  section("Generate", generators.filter(matches).map((i) => [i, "generate"]));
  section("Analyze", analyzers.filter(matches).map((i) => [i, "analyze"]));
  if (!ws.effectsList.childElementCount) ws.effectsList.append(el("p", "aw-fx-none", "No effect matches"));
}

/**
 * The history as a list in time, with a folder for each track: the steps that
 * act on one track sit in its folder (placed where its first step is), the
 * steps on several tracks or the whole project stay at the top. Undo stays
 * one line in time: any step jumps the whole project there.
 */
export function renderHistory(): void {
  if (!ws.historyList) return;
  ws.historyList.replaceChildren();
  const stepRow = (index: number) => {
    const row = el("div", `aw-steprow${dropping.has(index) ? " doomed" : ""}`);
    const item = button(`aw-step${index === history.at ? " on" : ""}${index > history.at ? " future" : ""}`, "", index === history.at ? "The project is here" : "Go back to this step (the whole project)", () => void jumpHistory(index));
    item.dataset.step = String(index);
    const name = el("span", "aw-step-name");
    name.textContent = history.steps[index] ?? "";
    item.append(el("span", "aw-step-n", String(index)), name);
    row.append(item);
    const why = dropBlocked(index);
    const menu = (event: MouseEvent) => {
      event.preventDefault();
      event.stopPropagation();
      popMenu({ x: event.clientX, y: event.clientY }, [{ label: "Delete step…", key: "Del", enabled: why === null, title: why ?? "", run: () => void dropStep(index) }]);
    };
    item.addEventListener("contextmenu", menu);
    if (index > 0) {
      const drop = button("aw-step-drop", "×", why ?? "Delete this step, as if it never happened · Del", () => void dropStep(index));
      drop.setAttribute("aria-label", "Delete step");
      drop.setAttribute("aria-disabled", String(why !== null));
      drop.tabIndex = -1;
      drop.addEventListener("contextmenu", menu);
      row.append(drop);
    }
    return row;
  };
  const folders = new Map<number, { box: HTMLElement; body: HTMLElement; count: HTMLElement; steps: number[] }>();
  history.steps.forEach((_, index) => {
    const owner = history.owners[index] ?? null;
    if (owner === null) {
      ws.historyList!.append(stepRow(index));
      return;
    }
    let folder = folders.get(owner);
    if (!folder) {
      const box = el("div", "aw-hfolder");
      const folded = foldedSteps.has(owner);
      const head = button(`aw-hfolder-head${folded ? "" : " open"}`, ICONS.folder, folded ? "Show the steps of this track" : "Fold the steps of this track", () => {
        if (foldedSteps.has(owner)) foldedSteps.delete(owner);
        else foldedSteps.add(owner);
        renderHistory();
      });
      const name = el("span", "aw-hfolder-name");
      name.textContent = trackById(owner)?.name ?? trackNames.get(owner) ?? `Track ${owner}`;
      const count = el("span", "aw-hfolder-count");
      head.append(name, count);
      const body = el("div", "aw-hfolder-body");
      body.hidden = folded;
      box.append(head, body);
      ws.historyList!.append(box);
      folder = { box, body, count, steps: [] };
      folders.set(owner, folder);
    }
    folder.steps.push(index);
    folder.body.append(stepRow(index));
  });
  for (const [owner, folder] of folders) {
    folder.count.textContent = String(folder.steps.length);
    // A folded folder that holds the current step says so.
    const here = folder.steps.includes(history.at);
    folder.box.classList.toggle("here", here && foldedSteps.has(owner));
    folder.box.classList.toggle("doomed", folder.steps.some((i) => dropping.has(i)));
  }
  ws.historyList.querySelector(".aw-step.on")?.scrollIntoView({ block: "nearest" });
}

// ---------------------------------------------------------------- deleting a step

/** The steps the open confirmation would delete, tinted in the list while it asks. */
const dropping = new Set<number>();

// Delete on a focused step deletes it. Added when the module loads, before the
// workspace's own key handler (also on the window, capturing), so that one
// sees the key as handled and does not delete the selected audio instead.
window.addEventListener(
  "keydown",
  (event) => {
    if (event.key !== "Delete" || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey || event.defaultPrevented) return;
    const step = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>(".aw-step[data-step]") : null;
    if (!step || !ws.historyList?.contains(step)) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    void dropStep(Number(step.dataset.step));
  },
  true,
);

/** Why a step cannot be deleted, or null when it can. */
function dropBlocked(index: number): string | null {
  if (index <= 0) return "The opened state cannot be deleted";
  if (index > history.at) return "A redo step cannot be deleted; go to it first";
  return null;
}

/**
 * What deleting a step takes with it: a step in a track's folder takes the
 * later steps of that track (up to the current one); a step of several tracks
 * or the whole project takes every step after it.
 */
function dropPlan(index: number): { track: number | null; cascade: number[]; steps: number[] } {
  const owner = history.owners[index] ?? null;
  if (owner === null) {
    const steps: number[] = [];
    for (let i = index; i <= history.at; i++) steps.push(i);
    return { track: null, cascade: [], steps };
  }
  const cascade: number[] = [];
  for (let i = index + 1; i <= history.at; i++) if (history.owners[i] === owner) cascade.push(i);
  return { track: owner, cascade, steps: [index, ...cascade] };
}

/** Deletes a step from the history, as if it never happened, after asking. */
export async function dropStep(index: number): Promise<void> {
  if (!ws.doc) return;
  const why = dropBlocked(index);
  if (why) return toast(why, "bad");
  if (ws.busy) return toast("Wait for the current edit to finish", "bad");
  if (rec.phase !== "idle") return toast("Stop the recording first", "bad");
  const plan = dropPlan(index);
  const files = [...new Set(plan.steps.map((i) => history.files[i]).filter((f): f is string => Boolean(f)))];
  const n = plan.steps.length;
  const trackName = plan.track === null ? "" : (trackById(plan.track)?.name ?? trackNames.get(plan.track) ?? `Track ${plan.track}`);
  const text =
    plan.track === null
      ? n === 1
        ? `Delete step ${index}, as if it never happened?`
        : `Delete step ${index} and the ${n - 1} step${n === 2 ? "" : "s"} after it, as if they never happened?`
      : n === 1
        ? `Delete step ${index} of ${trackName}, as if it never happened? Every later state gets ${trackName} as it was before it.`
        : `Delete step ${index} and the ${n - 1} later step${n === 2 ? "" : "s"} of ${trackName}, as if they never happened? The other tracks keep their steps.`;
  const redo = history.steps.length - 1 - history.at;
  const items = plan.steps.map((i) => `${i} · ${history.steps[i] ?? ""}`);
  dropping.clear();
  for (const i of plan.steps) dropping.add(i);
  renderHistory();
  let answer: { id: string; checked: boolean } | null;
  try {
    answer = await confirmWithCheck(
      `${text}${redo ? `\nThe ${redo} redo step${redo === 1 ? "" : "s"} go too.` : ""}`,
      items,
      files.length ? `Also move ${files.map(fileName).join(", ")} to the Recycle Bin` : null,
      [
        { id: "keep", label: "Keep" },
        { id: "drop", label: n === 1 ? "Delete 1 step" : `Delete ${n} steps`, tone: "danger" },
      ],
      "Delete from History",
    );
  } finally {
    dropping.clear();
    renderHistory();
  }
  if (answer?.id !== "drop" || !ws.doc) return;
  if (ws.busy) return toast("Wait for the current edit to finish", "bad");
  ws.busy++;
  ws.root.classList.add("busy");
  let next: AudioDocInfo;
  try {
    next = await ws.bridge.audioDocDropStep(index, plan.track, plan.cascade);
  } catch (error) {
    toast(`Could not delete the step: ${reason(error)}`, "bad");
    return;
  } finally {
    ws.busy--;
    if (!ws.busy) ws.root.classList.remove("busy");
  }
  // The client history follows: the deleted steps and the redo steps go; the lists stay aligned.
  const gone = new Set(plan.steps);
  const kept = history.steps.map((_, i) => i).filter((i) => i <= history.at && !gone.has(i));
  history.steps = kept.map((i) => history.steps[i]!);
  history.owners = kept.map((i) => history.owners[i] ?? null);
  history.files = kept.map((i) => history.files[i] ?? null);
  history.at = history.steps.length - 1;
  applyInfo(next, true);
  toast(n === 1 ? `Deleted ${items[0]}` : `Deleted ${n} steps`, "good");
  if (!answer.checked || !files.length) return;
  let moved = 0;
  for (const file of files) {
    try {
      await ws.bridge.deleteFile(file);
      moved++;
    } catch (error) {
      toast(`Could not move ${fileName(file)} to the Recycle Bin: ${reason(error)}`, "bad");
    }
  }
  if (!moved) return;
  ws.host.saved(files[0]!);
  toast(moved === 1 ? `Moved ${fileName(files[0]!)} to the Recycle Bin` : `Moved ${moved} recordings to the Recycle Bin`, "good");
}

// ---------------------------------------------------------------- the effect chains and the engine's events

export function chainHost(): ChainHost {
  return {
    bridge: ws.bridge,
    toast,
    rate,
    tracks: () => audioTracks(),
    focusTrack: () => ws.focusTrack,
    setFocus: (id) => {
      ws.focusTrack = id;
      dirtyAll();
    },
    playing: () => Boolean(ws.playing),
    selection: (id) => (ws.selEnd > ws.selStart && (selTracks.size === 0 || selTracks.has(id)) ? { start: ws.selStart / rate(), end: ws.selEnd / rate() } : null),
    playSeconds: () => (ws.playing ? playFrameNow() : ws.selStart) / rate(),
    commit: async (track, chain, name) => (await run({ kind: "setEffects", track, effects: chain, name }, name)) !== null,
    invalidate: (id) => invalidateTrack(id),
    layout: () => {
      ws.rowsKey = "";
      buildRows();
      dirtyAll();
    },
    draw: () => {
      dirtyPending();
      requestDraw();
    },
    frameToX,
    clientToFrame: (clientX) => ws.viewStart + (clientX - laneLeft()) * ws.spp,
    snapFrame,
    openPanel: () => ws.host.openDock("chain"),
  };
}

/** The panel shows the chain of the focused track; it follows a new focus. */
export function followFocus(): void {
  if (ws.focusTrack === ws.panelFocus) return;
  ws.panelFocus = ws.focusTrack;
  if (ws.focusTrack !== null && !isLabel(trackById(ws.focusTrack))) renderPanel();
}

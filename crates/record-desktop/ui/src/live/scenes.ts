// The scenes of a profile: the strip above the layers, switching (with a
// transition on the viewer and in a running recording), and their global
// hotkeys.

import { activateScene, activeScene, addScene, canvasOf, drawLayers, drawNow, ensureScenes, evenSize, liveRegions, moveScene, profile, removeScene, save, transitionInto, transitionKinds, withScene } from "../scene";
import { startLiveOverlay } from "../overlay";
import { forgetScene, precacheScenes, sceneReady } from "./scene-cache";
import type { Scene, Transition } from "../scene";
import { comboOf } from "../keys";
import type { SceneKeyState } from "../types";
import { $, host, recordBox, screenOnCanvas } from "./host";
import { icon, popMenu } from "./controls";
import type { MenuEntry } from "./controls";
import { alignViewerTransition, beginViewerTransition } from "./transition";
import { drawScreen } from "./viewer";
import { sceneForRecording } from "./output";
import { splitRequest } from "./overview";
import { shown } from "./setup";

export const sceneUi = { renaming: "", listening: "", deleteArmed: "", deleteAt: 0, problem: "" };
/** Whether each scene hotkey holds, by id. */
const keyStates = new Map<string, SceneKeyState>();
let dragScene = "";

const recording = () => {
  const phase = host.recording().phase;
  return phase === "rec" || phase === "paused";
};

/** A short name for a transition. */
export const transitionName = (t: Transition) => `${transitionKinds.find((one) => one.id === t.kind)?.label ?? t.kind}${t.kind === "cut" ? "" : ` ${t.ms} ms`}`;

// ---- Switching. ----

/** Each switch gets a number; a later one makes the steps of an earlier one stop. */
let switchSerial = 0;

/** How long each switch took to reach the recorder, newest last (also `window.recordSceneTimings`). */
export const sceneTimings: { scene: string; path: "cached" | "sent" | "hotkey" | "idle"; askedMs: number; ackMs: number }[] = [];
(window as unknown as { recordSceneTimings: typeof sceneTimings }).recordSceneTimings = sceneTimings;
const timed = (entry: (typeof sceneTimings)[number]) => {
  sceneTimings.push(entry);
  if (sceneTimings.length > 50) sceneTimings.shift();
  console.debug(`scenes: ${entry.scene} via ${entry.path}: asked after ${entry.askedMs.toFixed(1)} ms, recorder had it after ${entry.ackMs.toFixed(1)} ms`);
};

/** Makes a scene the program in the interface: the lists, the capture area, and the transition on the viewer. */
function showScene(target: Scene, transition: Transition): void {
  // The viewer as it is now is where the transition starts.
  beginViewerTransition($<HTMLCanvasElement>("desktop"), transition);
  // The capture area goes with the scene it was chosen in.
  const { source } = host;
  const leaving = activeScene();
  leaving.capture = { useRegion: source.useRegion, region: source.region ? { ...source.region } : null };
  activateScene(target.id);
  if (target.capture) {
    source.useRegion = target.capture.useRegion && Boolean(target.capture.region);
    if (target.capture.region) source.region = { ...target.capture.region };
  }
}

/** Makes a scene the program: at once in the lists, with its transition on the viewer and in a running recording. */
export function switchScene(sceneId: string): void {
  const pressed = performance.now();
  const current = profile();
  if (sceneId === current.scene) return;
  const target = ensureScenes(current).find((one) => one.id === sceneId);
  if (!target) return;
  const transition = transitionInto(target);
  showScene(target, transition);
  // The recorder hears first; drawing the side can wait.
  void tellRecorder(target, transition, ++switchSerial, pressed);
  save();
  shown.layers = "";
  host.render();
}

/** Follows a switch the recorder made itself on a global hotkey. */
export function followScene(sceneId: string): void {
  const received = performance.now();
  const current = profile();
  if (sceneId === current.scene) return;
  const target = ensureScenes(current).find((one) => one.id === sceneId);
  if (!target) return;
  switchSerial++;
  showScene(target, transitionInto(target));
  restartLiveLayers();
  save();
  shown.layers = "";
  host.render();
  timed({ scene: target.name, path: "hotkey", askedMs: 0, ackMs: performance.now() - received });
}

/** The live layers of the program scene go to its slots in the recorder. */
function restartLiveLayers(): void {
  const box = evenSize(canvasOf());
  void startLiveOverlay(host.bridge, liveRegions(box.width, box.height), box.width, box.height, Math.min(60, host.source.fps), () => host.recording());
}

/** Steps to the next or the previous scene, round the list. */
export function stepScene(by: 1 | -1): void {
  const list = ensureScenes(profile());
  const at = list.findIndex((one) => one.id === profile().scene);
  const next = list[(at + by + list.length) % list.length];
  if (next) switchScene(next.id);
}

/** Sends the scene to the recorder: its picture and live layers, then its layout and transition. */
async function tellRecorder(target: Scene, transition: Transition, serial: number, pressed: number): Promise<void> {
  const { bridge } = host;
  const durationMs = transition.kind === "cut" ? 0 : transition.ms;
  try {
    if (!recording()) {
      // Idle: the next recording starts on this scene.
      await bridge.switchVideoScene({ name: target.name, screen: null, region: null, hidden: [], transition: transition.kind, durationMs: transition.ms });
      return;
    }
    if (sceneReady(target.id)) {
      // Ready in the recorder: only the id goes; it takes it at its next frame.
      const asked = performance.now();
      const answer = await bridge.switchVideoScene({ id: target.id, cachedOnly: true, name: target.name, screen: null, region: null, hidden: [], transition: transition.kind, durationMs });
      if (answer === "cached") {
        alignViewerTransition();
        if (serial === switchSerial) restartLiveLayers();
        sceneUi.problem = "";
        timed({ scene: target.name, path: "cached", askedMs: asked - pressed, ackMs: performance.now() - pressed });
        return;
      }
      forgetScene(target.id);
    }
    // Not ready (a miss, or past the memory budget): the picture goes now.
    const made = await sceneForRecording();
    if (serial !== switchSerial) return;
    const split = await splitRequest();
    if (serial !== switchSerial) return;
    await bridge.setVideoScene(made.png, made.bitrate, made.dynamic);
    await made.start();
    const box = recordBox();
    const asked = performance.now();
    await bridge.switchVideoScene({
      id: target.id,
      name: target.name,
      screen: made.canvas?.screen ?? null,
      region: box ? { left: box.left, top: box.top, width: box.width, height: box.height } : null,
      hidden: split?.hidden ?? [],
      transition: transition.kind,
      durationMs,
    });
    alignViewerTransition();
    timed({ scene: target.name, path: "sent", askedMs: asked - pressed, ackMs: performance.now() - pressed });
    sceneUi.problem = "";
    // Ready for next time.
    void precacheScenes();
  } catch (error) {
    sceneUi.problem = `${target.name}: ${typeof error === "string" ? error : error instanceof Error ? error.message : "the recorder refused it"}`;
    shown.layers = "";
    host.render();
  }
}

// ---- Hotkeys. ----

/** What the scene hotkeys of the profile are now, for the recorder and the Key binds dialog. */
export function sceneKeyList(): { id: string; keys: string; label: string }[] {
  const current = profile();
  const list = ensureScenes(current)
    .filter((one) => one.hotkey)
    .map((one) => ({ id: one.id, keys: one.hotkey!, label: one.name }));
  if (current.sceneKeys?.next) list.push({ id: "next", keys: current.sceneKeys.next, label: "Next scene" });
  if (current.sceneKeys?.previous) list.push({ id: "previous", keys: current.sceneKeys.previous, label: "Previous scene" });
  return list;
}

let keysSent = "";
/** Registers the profile's scene hotkeys as global keys, when they changed. */
export function syncSceneKeys(force = false): void {
  const list = sceneKeyList();
  const key = JSON.stringify(list.map((one) => [one.id, one.keys]));
  if (key === keysSent && !force) return;
  keysSent = key;
  void host.bridge
    .setSceneHotkeys(list.map(({ id, keys }) => ({ id, keys })))
    .then((states) => {
      keyStates.clear();
      for (const state of states) keyStates.set(state.id, state);
      shown.layers = "";
      host.render();
    })
    .catch(() => {});
}

/** Whether one scene hotkey holds, or why not. */
export const sceneKeyState = (id: string) => keyStates.get(id) ?? null;

/** Sets the keys of a scene, or of `next` / `previous`; empty clears them. */
export function setSceneKey(id: string, keys: string): void {
  const current = profile();
  if (id === "next" || id === "previous") {
    current.sceneKeys = { ...current.sceneKeys, [id]: keys || undefined };
  } else {
    const target = ensureScenes(current).find((one) => one.id === id);
    if (!target) return;
    target.hotkey = keys || undefined;
  }
  save();
  syncSceneKeys();
}

/** Acts on a global scene hotkey. */
export function onSceneKey(id: string): void {
  if (id === "next") stepScene(1);
  else if (id === "previous") stepScene(-1);
  else switchScene(id);
}

/** Waits for the keys of one scene in its row; Escape keeps them, Delete clears them. */
function listenKeys(sceneId: string): void {
  sceneUi.listening = sceneId;
  shown.layers = "";
  host.render();
  const onDown = (event: KeyboardEvent) => {
    event.preventDefault();
    event.stopPropagation();
    const keys = comboOf(event);
    if (!keys) return;
    stop();
    if (keys === "Delete" || keys === "Backspace") setSceneKey(sceneId, "");
    else if (keys !== "Esc") setSceneKey(sceneId, keys);
  };
  const onPointer = () => stop();
  function stop(): void {
    document.removeEventListener("keydown", onDown, true);
    document.removeEventListener("pointerdown", onPointer, true);
    sceneUi.listening = "";
    shown.layers = "";
    host.render();
  }
  document.addEventListener("keydown", onDown, true);
  window.setTimeout(() => document.addEventListener("pointerdown", onPointer, true), 0);
}

// ---- The strip. ----

/** Draws a small picture of one scene: the screen at its place and its layers. */
function paintSceneThumb(canvas: HTMLCanvasElement, sceneId: string): void {
  const g = canvas.getContext("2d")!;
  const c = canvasOf();
  const box = { x: 0, y: 0, width: canvas.width, height: canvas.height };
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.fillStyle = "#000";
  g.fillRect(0, 0, canvas.width, canvas.height);
  withScene(sceneId, () => {
    const s = screenOnCanvas();
    const k = canvas.width / c.width;
    const into = { x: s.x * k, y: s.y * k, width: s.width * k, height: s.height * k };
    if (!drawScreen(g, into)) {
      g.fillStyle = "#1a2030";
      g.fillRect(into.x, into.y, into.width, into.height);
    }
    drawLayers(g, box, drawNow(host.recording().seconds));
  });
}

const thumbs = new Map<HTMLCanvasElement, string>();
let thumbsAt = 0;
/** Draws the scene pictures again, twice a second. */
export function paintSceneThumbs(): void {
  const now = performance.now();
  if (now - thumbsAt < 500) return;
  thumbsAt = now;
  for (const [canvas, sceneId] of thumbs) {
    if (!canvas.isConnected) thumbs.delete(canvas);
    else paintSceneThumb(canvas, sceneId);
  }
}

/** The key that tells when the strip must be drawn again. */
export function scenesKey(): string {
  const current = profile();
  return [
    current.scene,
    ensureScenes(current).map((one) => `${one.id}:${one.name}:${one.hotkey ?? ""}:${one.transition ? transitionName(one.transition) : ""}`).join(";"),
    transitionName(current.transition ?? transitionInto(activeScene())),
    JSON.stringify(current.sceneKeys ?? {}),
    sceneUi.renaming,
    sceneUi.listening,
    sceneUi.deleteArmed,
    sceneUi.problem,
    [...keyStates.values()].map((one) => `${one.id}${one.registered}`).join(","),
  ].join("|");
}

function transitionChoices(current: Transition | undefined, choose: (next: Transition | undefined) => void, withDefault: boolean): MenuEntry[] {
  const entries: MenuEntry[] = [];
  if (withDefault) entries.push({ label: "Profile default", checked: !current, run: () => choose(undefined) });
  for (const kind of transitionKinds) entries.push({ label: kind.label, checked: current?.kind === kind.id, run: () => choose({ kind: kind.id, ms: kind.id === "cut" ? 0 : (current?.ms || 300) }) });
  if (current && current.kind !== "cut") {
    entries.push("-", { heading: "Duration" });
    for (const ms of [150, 300, 500, 800, 1200]) entries.push({ label: `${ms} ms`, checked: current.ms === ms, run: () => choose({ ...current, ms }) });
  }
  return entries;
}

function sceneMenu(target: Scene): MenuEntry[] {
  const list = ensureScenes(profile());
  const armed = sceneUi.deleteArmed === target.id && Date.now() - sceneUi.deleteAt < 3000;
  const redraw = () => {
    shown.layers = "";
    host.render();
  };
  return [
    { label: "Make program", icon: "check", disabled: target.id === profile().scene, run: () => switchScene(target.id) },
    { label: "Rename…", icon: "rename", hint: "Double-click", run: () => ((sceneUi.renaming = target.id), redraw()) },
    { label: "Duplicate", icon: "copy", run: () => (addScene(target), redraw()) },
    { label: "Set hotkey…", icon: "key", hint: target.hotkey ?? "none", run: () => listenKeys(target.id) },
    ...(target.hotkey ? [{ label: "Clear hotkey", icon: "trash", run: () => setSceneKey(target.id, "") }] : []),
    "-",
    { heading: `Transition into ${target.name}` },
    ...transitionChoices(target.transition, (next) => ((target.transition = next), save(), redraw()), true),
    "-",
    {
      label: armed ? "Click again to delete" : "Delete scene",
      icon: "trash",
      danger: true,
      stay: !armed,
      disabled: list.length < 2,
      hint: list.length < 2 ? "the last one stays" : "",
      run: () => {
        if (armed) {
          sceneUi.deleteArmed = "";
          removeScene(target.id);
          syncSceneKeys();
          redraw();
        } else {
          sceneUi.deleteArmed = target.id;
          sceneUi.deleteAt = Date.now();
        }
      },
    },
  ];
}

function sceneTile(target: Scene, index: number): HTMLElement {
  const { h } = host;
  const on = target.id === profile().scene;
  const tile = h("div", { className: `scene-tile${on ? " on dither" : ""}`, tabIndex: 0, draggable: true, title: on ? `${target.name}: the program` : `Switch to ${target.name}`, dataset: { id: `scene-${index + 1}`, scene: target.id } });
  tile.setAttribute("role", "option");
  tile.setAttribute("aria-selected", String(on));
  const canvas = h("canvas", { className: "scene-thumb", width: 112, height: Math.max(8, Math.round((112 * canvasOf().height) / canvasOf().width)) });
  paintSceneThumb(canvas, target.id);
  thumbs.set(canvas, target.id);
  let name: HTMLElement;
  if (sceneUi.renaming === target.id) {
    const input = h("input", { type: "text", className: "scene-name-input", value: target.name, maxLength: 80, dataset: { id: "scene-rename" } });
    input.setAttribute("aria-label", "Scene name");
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return;
      done = true;
      const text = input.value.trim();
      if (keep && text) target.name = text;
      sceneUi.renaming = "";
      save();
      syncSceneKeys(true);
      shown.layers = "";
      host.render();
    };
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") finish(true);
      if (event.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
    input.addEventListener("click", (event) => event.stopPropagation());
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
    name = input;
  } else name = h("span", { className: "scene-name", textContent: target.name });
  const state = target.hotkey ? sceneKeyState(target.id) : null;
  const keys =
    sceneUi.listening === target.id
      ? h("span", { className: "scene-key wait", textContent: "Press keys" })
      : target.hotkey
        ? h("span", { className: `scene-key${state && !state.registered ? " bad" : ""}`, textContent: target.hotkey, title: state && !state.registered ? (state.error ?? "Not held") : "Global hotkey" })
        : null;
  tile.append(canvas, h("span", { className: "scene-line" }, h("span", { className: "scene-num", textContent: String(index + 1) }), name, keys));
  tile.addEventListener("click", () => switchScene(target.id));
  tile.addEventListener("dblclick", (event) => {
    event.preventDefault();
    sceneUi.renaming = target.id;
    shown.layers = "";
    host.render();
  });
  tile.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    popMenu(tile, () => sceneMenu(target));
  });
  tile.addEventListener("keydown", (event) => {
    if (event.target !== tile) return;
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      switchScene(target.id);
    } else if (event.key === "F2") {
      event.preventDefault();
      sceneUi.renaming = target.id;
      shown.layers = "";
      host.render();
    } else if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      event.preventDefault();
      popMenu(tile, () => sceneMenu(target));
    }
  });
  // Drag to reorder.
  tile.addEventListener("dragstart", (event) => {
    dragScene = target.id;
    tile.classList.add("dragging");
    event.dataTransfer?.setData("text/plain", target.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  });
  tile.addEventListener("dragend", () => {
    dragScene = "";
    tile.classList.remove("dragging");
  });
  tile.addEventListener("dragover", (event) => {
    if (!dragScene || dragScene === target.id) return;
    event.preventDefault();
    const box = tile.getBoundingClientRect();
    const after = event.clientX > box.left + box.width / 2;
    tile.classList.toggle("drop-before", !after);
    tile.classList.toggle("drop-after", after);
  });
  tile.addEventListener("dragleave", () => tile.classList.remove("drop-before", "drop-after"));
  tile.addEventListener("drop", (event) => {
    event.preventDefault();
    const after = tile.classList.contains("drop-after");
    tile.classList.remove("drop-before", "drop-after");
    if (!dragScene || dragScene === target.id) return;
    const list = ensureScenes(profile());
    const from = list.findIndex((one) => one.id === dragScene);
    let to = index + (after ? 1 : 0);
    if (from < to) to--;
    moveScene(dragScene, to);
    dragScene = "";
    shown.layers = "";
    host.render();
  });
  return tile;
}

/** The scenes strip: a tile for each scene, the program lit. */
export function renderScenes(): HTMLElement {
  const { h } = host;
  const current = profile();
  const list = ensureScenes(current);
  thumbs.clear();
  const add = h("button", { type: "button", className: "lbutton", title: "Add an empty scene", dataset: { id: "scene-add" } }, icon("plus"), h("span", { textContent: "Scene" }));
  add.addEventListener("click", () => {
    const made = addScene();
    sceneUi.renaming = made.id;
    shown.layers = "";
    host.render();
  });
  const fallback = current.transition;
  const pick = h("button", { type: "button", className: "lbutton scene-transition", title: "The transition between scenes, unless a scene has its own", dataset: { id: "scene-transition" } }, icon("transition"), h("span", { textContent: transitionName(fallback ?? { kind: "fade", ms: 300 }) }), icon("caret"));
  pick.setAttribute("aria-haspopup", "menu");
  pick.addEventListener("click", () =>
    popMenu(pick, () => [
      { heading: "Transition" },
      ...transitionChoices(fallback ?? { kind: "fade", ms: 300 }, (next) => {
        current.transition = next;
        save();
        shown.layers = "";
        host.render();
      }, false),
    ]),
  );
  const strip = h("div", { className: "scene-strip", role: "listbox" });
  strip.setAttribute("aria-label", "Scenes; click one to make it the program");
  list.forEach((one, index) => strip.append(sceneTile(one, index)));
  return h(
    "div",
    { className: "scenes", dataset: { id: "scenes" } },
    h("div", { className: "lhead" }, h("span", { className: "lhead-title", textContent: "Scenes" }), h("span", { className: "lhead-sub", textContent: recording() ? "Switching live" : `${list.length}` }), pick, add),
    strip,
    sceneUi.problem ? h("p", { className: "lnote warn", textContent: sceneUi.problem }) : null,
  );
}

/** Every scene bind of the profile for the Key binds dialog, set or not. */
export function sceneBindRows(): { id: string; label: string; keys: string }[] {
  const current = profile();
  return [
    ...ensureScenes(current).map((one) => ({ id: one.id, label: one.name, keys: one.hotkey ?? "" })),
    { id: "next", label: "Next scene", keys: current.sceneKeys?.next ?? "" },
    { id: "previous", label: "Previous scene", keys: current.sceneKeys?.previous ?? "" },
  ];
}

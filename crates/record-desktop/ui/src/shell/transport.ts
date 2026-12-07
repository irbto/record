// The recording transport: start, pause, stop and discard of a recording, and
// the row of buttons that does them.

import { confirmDialog } from "../confirm";
import type { OutputCanvas, Recorder, SplitRequest } from "../types";
import { sceneForRecording, splitRequest, precacheScenes } from "../live";
import { captureCursor } from "../vsourceopts";
import { projectActions, projectLine } from "../video-editor";
import { keysOf } from "../keys";
import { timeOfDay } from "./activity";
import { modeNames, render } from "./chrome";
import { dialog } from "./dialogs";
import { isRecorder } from "./routing";
import { $, app, bridge, clearTape, clock, deckSvg, elapsed, fail, h, idleRec, levels, mixTrace, reason, recorders, say, traces, type Phase } from "./shared";

// ---- Recording. Audio and video run independently. ----

export const active = (mode: Recorder) => app.rec[mode].phase !== "idle";
export const live = (mode: Recorder) => app.rec[mode].phase === "rec" || app.rec[mode].phase === "paused";
/** A recording that can be saved, cancelled, or discarded. */
export const stoppable = (mode: Recorder) => live(mode) || app.rec[mode].phase === "starting" || app.rec[mode].phase === "countdown";

/** The mode that a recording command acts on: this screen, or the one recording. */
export function target(): Recorder | null {
  if (isRecorder(app.route)) return app.route;
  const running = recorders.filter(active);
  return running.length === 1 ? running[0]! : null;
}

/** Empties the state of one mode before a new recording. */
export function resetRecording(mode: Recorder): void {
  app.rec[mode] = idleRec();
  if (mode !== "audio") {
    clearTape();
    return;
  }
  app.bands = [];
  traces.left.clear();
  traces.right.clear();
  mixTrace.clear();
  levels.left.reset();
  levels.right.reset();
}

/** Starts one mode. `sources` records only those audio mixer sources (from the video editor's Source viewer). */
export async function startRecording(mode: Recorder, sources?: string[]): Promise<void> {
  if (active(mode)) return;
  resetRecording(mode);
  app.rec[mode].phase = "starting";
  if (mode === "audio") app.saves = [];
  say("");
  render();
  const { monitor, fps, region, useRegion } = app.video;
  let canvas: OutputCanvas | null = null;
  let split: SplitRequest | null = null;
  try {
    if (mode === "video") {
      // The layers and the quality of the profile go with the recording.
      const scene = await sceneForRecording();
      canvas = scene.canvas;
      // Windows and apps split out of the screen, matched to what is open now.
      split = await splitRequest();
      try {
        await bridge.setVideoScene(scene.png, scene.bitrate, scene.dynamic);
        // The live sources (camera, video, clock…) are drawn in while it records.
        await scene.start();
      } catch (error) {
        say(`Recording without layers: ${reason(error)}`, "bad");
      }
    }
    const path = await bridge.startRecording(mode, mode === "video" ? { monitor, fps, region: useRegion ? region : null, captureCursor: captureCursor(), canvas, split } : sources?.length ? { sources } : {});
    // Every scene made ready in the recorder, so switches send only an id.
    if (mode === "video") void precacheScenes(true);
    if (active(mode) && !app.rec[mode].file) {
      app.rec[mode].file = path;
      render();
    }
  } catch (error) {
    const phase = app.rec[mode].phase;
    if (phase === "starting" || phase === "countdown") resetRecording(mode);
    render();
    fail(error);
  }
}

export async function togglePause(mode: Recorder | null = target()): Promise<void> {
  if (!mode || !live(mode)) return;
  try {
    const paused = await bridge.setPaused(mode, app.rec[mode].phase === "rec");
    const rec = app.rec[mode];
    if (rec.phase !== "rec" && rec.phase !== "paused") return;
    if (paused && rec.phase === "rec") rec.banked += (performance.now() - rec.since) / 1000;
    if (!paused) rec.since = performance.now();
    rec.phase = paused ? "paused" : "rec";
    render();
  } catch (error) {
    fail(error);
  }
}

export async function stopRecording(mode: Recorder | null = target()): Promise<void> {
  if (!mode || !stoppable(mode)) return;
  const rec = app.rec[mode];
  if (rec.phase === "rec") rec.banked += (performance.now() - rec.since) / 1000;
  // A start that still waits is cancelled. There is nothing to save then.
  if (live(mode)) rec.phase = "saving";
  render();
  try {
    await bridge.stopRecording(mode);
  } catch (error) {
    fail(error);
  }
}

/** Asks once, then stops the recording and deletes what it wrote. */
export function askDiscard(mode: Recorder | null = target()): void {
  if (!mode || !stoppable(mode)) return;
  const discard = async () => {
    dialog.close();
    app.rec[mode].discarding = true;
    try {
      await bridge.discardRecording(mode);
    } catch (error) {
      app.rec[mode].discarding = false;
      fail(error);
    }
  };
  void confirmDialog({
    title: "Discard the recording?",
    body: `${modeNames[mode]} · ${clock(elapsed(mode))}`,
    detail: "It stops, and what it wrote so far is deleted.",
    choices: [
      { id: "cancel", label: "Keep recording" },
      { id: "discard", label: "Discard", tone: "danger" },
    ],
  }).then((answer) => answer === "discard" && void discard());
}

export function recordOrPause(): void {
  if (!isRecorder(app.route)) return;
  if (!active(app.route)) void startRecording(app.route);
  else void togglePause(app.route);
}

interface Step {
  id: string;
  label: string;
  on: boolean;
  title: string;
  run: () => void;
}

/** The steps of a screen, in order: make the recording first, then edit it. */
export function steps(list: Step[]): HTMLElement {
  const group = h("div", { className: "steps", role: "group", ariaLabel: "Steps" });
  list.forEach((step, index) => {
    if (index) group.append(h("span", { className: "step-arrow", textContent: "›" }));
    const button = h("button", { className: `step${step.on ? " on" : ""}`, type: "button", title: step.title, dataset: { id: step.id } }, h("span", { className: "step-num", textContent: String(index + 1) }), h("span", { textContent: step.label }));
    if (step.on) button.setAttribute("aria-current", "step");
    button.addEventListener("click", step.run);
    group.append(button);
  });
  return group;
}

/** A round button of the top bar. The circle is the whole hit area. */
export function roundButton(id: string, className: string, icon: string, title: string, enabled: boolean, action: () => void): HTMLButtonElement {
  const button = h("button", { className: `round ${className}`, type: "button", title, disabled: !enabled, dataset: { id } });
  button.innerHTML = icon;
  button.setAttribute("aria-label", title.split(" · ")[0] ?? title);
  button.addEventListener("click", action);
  return button;
}

/** What the video records: the display or the region, and its size. */
function videoSource(): string {
  const { video } = app;
  const where = video.useRegion && video.region ? "Region" : `Display ${video.monitor + 1}`;
  const facts = app.rec.video.facts.replace(/ H\.264 AAC$/, "").replace(/(\d+)x(\d+)/, "$1×$2");
  return facts ? `${where} · ${facts}` : where;
}

/** The left of the top bar while a recording runs: its state, what it records, and since when. */
function recordingLine(mode: Recorder): HTMLElement {
  const rec = app.rec[mode];
  const labels: Record<Phase, string> = { idle: "Ready", starting: "Starting", countdown: `Starts in ${rec.countdown}`, rec: "Rec", paused: "Paused", saving: "Saving" };
  const what = mode === "audio" ? `System audio${rec.facts ? ` · ${rec.facts}` : ""}` : videoSource();
  return h(
    "div",
    { className: `rec-line ${rec.phase}` },
    h("i", { className: "live-dot" }),
    h("b", { className: "rec-state", textContent: labels[rec.phase].toUpperCase() }),
    h("span", { className: "rec-what", textContent: what, title: rec.file }),
    rec.startedAt > 0 && h("span", { className: "rec-since", textContent: `since ${timeOfDay(rec.startedAt)}` }),
  );
}

/**
 * The top bar of a recorder: the steps or the state of the recording at the
 * left, and at the right one big round button that records, and stops and
 * saves while a recording runs, with a small pause button beside it.
 */
export function renderTransport(mode: Recorder): void {
  const rec = app.rec[mode];
  const phase = rec.phase;
  // The audio workspace has its own transport: the top bar only says what
  // records while a take runs, and is gone the rest of the time.
  if (mode === "audio") {
    const bar = $("transport-audio");
    bar.hidden = phase === "idle";
    bar.replaceChildren(...(phase === "idle" ? [] : [h("div", { className: "tr-left" }, recordingLine(mode))]));
    return;
  }
  const left = h("div", { className: "tr-left" });
  if (phase === "idle") {
    // The project that each take lands in, and what the next take records.
    left.append(projectLine(), h("span", { className: "tr-hint", textContent: videoSource() }));
  } else left.append(recordingLine(mode));

  const right = h("div", { className: "tr-right" });
  if (live(mode) || phase === "saving") right.append(h("span", { className: `tr-clock ${phase}`, id: `clock-${mode}`, textContent: clock(elapsed(mode)) }));
  if (live(mode)) {
    const paused = phase === "paused";
    right.append(roundButton(`pause-${mode}`, paused ? "pause resume" : "pause", paused ? roundIcons.resume : roundIcons.pause, `${paused ? "Resume" : "Pause"} · ${keysOf("pause")}`, true, () => void togglePause(mode)));
  }
  const core = '<span class="core" aria-hidden="true"></span>';
  if (phase === "idle") right.append(projectActions(), roundButton(`record-${mode}`, "big record", core, `Record · ${keysOf("record")}`, true, () => void startRecording(mode)));
  else if (phase === "countdown" || phase === "starting") {
    const label = phase === "countdown" ? `<span class="count" aria-hidden="true">${rec.countdown}</span>` : core;
    right.append(roundButton(`stop-${mode}`, `big ${phase}`, label, `Cancel the start · ${keysOf("stop")}`, true, () => void stopRecording(mode)));
  } else if (phase === "saving") right.append(roundButton(`stop-${mode}`, "big saving", core, "Saving the file", false, () => undefined));
  else right.append(roundButton(`stop-${mode}`, `big stop ${phase}`, core, `Stop and save · ${keysOf("stop")}`, true, () => void stopRecording(mode)));

  const parts: HTMLElement[] = [left];
  parts.push(right);
  $(`transport-${mode}`).replaceChildren(...parts);
}
const roundIcons = {
  pause: deckSvg('<path d="M4.5 3h2.5v10H4.5zM9 3h2.5v10H9z"/>', true),
  resume: deckSvg('<path d="M5 2.5l8.5 5.5L5 13.5z"/>', true),
  clip: deckSvg('<circle cx="4.5" cy="4.5" r="2"/><circle cx="4.5" cy="11.5" r="2"/><path d="M6.2 5.6L14 12M6.2 10.4L14 4"/>'),
};

// The activity panel: what records now, what is open, and the recent events.

import type { Mode, Recorder, Route } from "../types";
import { keysOf } from "../keys";
import { dotIcons, lineIcons } from "../icons";
import { closeMenus } from "../menu";
import { reveal } from "./browsers";
import { modeNames, navNames, routeNames, stateLabels, stateText } from "./chrome";
import { isRecorder, openScreen, viewing, windows } from "./routing";
import { capture, captures, copyLink, delayArmed, editShot, hotkeyKeys, shotKind, toggleAuto } from "./screenshot";
import { $, app, baseName, bridge, clock, elapsed, events, fail, h, hooks, note, number, recorders, say, textButton } from "./shared";
import { active, askDiscard, live, startRecording, stoppable, stopRecording, togglePause } from "./transport";
import { openClipName, sourceBox } from "./video";

const shortNames: Record<Recorder, string> = { audio: "Audio", video: "Video" };

/** What a recording does now, in a word or a clock: for the activity button. */
function liveValue(mode: Recorder): string {
  const rec = app.rec[mode];
  if (rec.phase === "countdown") return `in ${rec.countdown} s`;
  if (rec.phase === "starting") return "starting";
  if (rec.phase === "saving") return "saving";
  return clock(elapsed(mode));
}

/**
 * The live part of the activity button: for each recording a dot, the mode
 * and the clock, or the countdown or "saving"; the state of the screenshots
 * while they capture or run on a timer. Rebuilt only when the state changes;
 * the paint loop moves the clocks.
 */
function renderActivityButton(): void {
  const pieces: HTMLElement[] = [];
  let key = "";
  const piece = (className: string, name: string, value: string, id = "") =>
    h("span", { className: `live ${className}` }, h("i", { className: "live-dot" }), h("b", { textContent: name }), h("span", { className: "live-clock", id, textContent: value }));
  for (const mode of recorders.filter(active)) {
    const rec = app.rec[mode];
    key += `${mode}:${rec.phase}:${rec.phase === "countdown" ? rec.countdown : ""}|`;
    pieces.push(piece(rec.phase, shortNames[mode], liveValue(mode), `activity-clock-${mode}`));
  }
  if (app.shots.busy) {
    key += "shot|";
    pieces.push(piece("countdown", "Shot", "capturing"));
  } else if (app.snapshot?.autoActive) {
    const every = `every ${number(app.snapshot.intervalSeconds)} s`;
    key += `auto:${every}|`;
    pieces.push(piece("auto", "Auto", every));
  }
  const holder = $("activity-count");
  if (holder.dataset.key === key) return;
  holder.dataset.key = key;
  holder.replaceChildren(...pieces);
}

/** Keeps one event for the activity panel. The newest 50 stay. */
function logEvent(text: string, tone: "" | "good" | "bad", path?: string): void {
  events.list.unshift({ id: events.next++, text, tone, path, at: Date.now() });
  events.list.length = Math.min(events.list.length, 50);
  renderActivity();
  showTicker(text, tone);
}
hooks.logEvent = logEvent;

let tickerTimer = 0;
/** A short marquee of the newest event, just left of the activity button, over the rest of the bar. */
function showTicker(text: string, tone: "" | "good" | "bad"): void {
  const wrap = document.querySelector<HTMLElement>(".activity-wrap");
  if (!wrap) return;
  let ticker = wrap.querySelector<HTMLElement>(".ticker");
  if (!ticker) {
    ticker = document.createElement("div");
    ticker.setAttribute("aria-hidden", "true");
    ticker.append(document.createElement("span"));
    wrap.prepend(ticker);
  }
  const box = ticker;
  const line = box.firstElementChild as HTMLElement;
  line.textContent = text;
  box.className = `ticker ${tone}`;
  void box.offsetWidth;
  const over = line.scrollWidth - box.clientWidth;
  if (over > 4) {
    box.style.setProperty("--roll", `${-over - 12}px`);
    box.style.setProperty("--roll-time", `${Math.max(3, over / 40)}s`);
    box.classList.add("roll");
  }
  box.classList.add("on");
  window.clearTimeout(tickerTimer);
  tickerTimer = window.setTimeout(() => box.classList.remove("on", "roll"), over > 4 ? 7000 + over * 25 : 5000);
}

export const timeOfDay = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

/** What the next recording of a mode will be, while nothing records. */
function readyFacts(mode: Recorder): string {
  if (mode === "audio") return "MP3 320 kbps · what the speakers play";
  const box = sourceBox();
  return box ? `${box.width}x${box.height} ${app.video.fps} fps H.264 AAC` : `${app.video.fps} fps H.264 AAC`;
}

/** What happens to a screenshot after it is taken, in a few words. */
export function afterFacts(): string {
  const snapshot = app.snapshot;
  if (!snapshot) return "";
  const after = [snapshot.copy && "copy", snapshot.save && `save ${snapshot.format}`, snapshot.upload && `upload to ${snapshot.destination ?? "none"}`, app.ui.editAfterCapture && "edit"].filter(Boolean).join(" + ");
  return after || "nothing";
}

/** The activity button and its panel: every recording that runs, with its controls, the screenshots, and the recent events. */
export function renderActivity(): void {
  const running = recorders.filter(active);
  const button = $("activity");
  const shooting = app.shots.busy || Boolean(app.snapshot?.autoActive);
  button.classList.toggle("on", running.length > 0 || shooting);
  button.classList.toggle("rec", running.some((mode) => app.rec[mode].phase === "rec"));
  button.setAttribute("aria-expanded", String(app.activityOpen));
  button.title = `Activity: recordings, captures and events · ${keysOf("activity")}`;
  renderActivityButton();
  // The events since the panel was open last.
  const before = events.seen;
  if (app.activityOpen) events.seen = events.list[0]?.id ?? events.seen;
  const unseen = events.list.filter((one) => one.id > events.seen);
  const badge = $("activity-unseen");
  badge.hidden = unseen.length === 0;
  badge.textContent = unseen.length > 9 ? "9+" : String(unseen.length);
  badge.classList.toggle("bad", unseen.some((one) => one.tone === "bad"));
  const recording = running.length ? running.map((mode) => `${modeNames[mode]} ${stateLabels[app.rec[mode].phase].slice(2).toLowerCase()}`).join(", ") : "idle";
  button.setAttribute("aria-label", `Activity, ${recording}${unseen.length ? `, ${unseen.length} new events` : ""}`);
  const panel = $("activity-panel");
  panel.hidden = !app.activityOpen;
  if (!app.activityOpen) return;

  renderViewing();
  const list = $("activity-list");
  list.replaceChildren();
  const small = (id: string, className: string, label: string, title: string, enabled: boolean, action: () => void) => textButton(id, `small dither ${className}`, label, title, enabled, action);
  const jumpTo = (route: Mode) => {
    const jump = h("button", { className: "jump", type: "button", title: `Open ${routeNames[route]} · ${keysOf(route)}`, dataset: { id: `act-go-${route}` } });
    jump.insertAdjacentHTML("beforeend", dotIcons[route]);
    jump.append(routeNames[route]);
    jump.insertAdjacentHTML("beforeend", lineIcons.jump);
    jump.addEventListener("click", () => {
      closeActivity();
      openScreen(route);
    });
    return jump;
  };
  const state = (className: string, text: string) => h("span", { className: `state ${className}`, textContent: text });

  for (const mode of running) {
    const rec = app.rec[mode];
    const waiting = rec.phase === "countdown" ? `Starts in ${rec.countdown} s` : rec.phase === "starting" ? "Starting" : rec.phase === "saving" ? "Saving the file" : "";
    const readout = h(
      "div",
      { className: "readout" },
      h("span", { className: "clock", id: `act-clock-${mode}`, textContent: clock(elapsed(mode)) }),
      h(
        "div",
        { className: "what" },
        h("span", { className: "facts", textContent: waiting || rec.facts }),
        rec.startedAt > 0 && h("span", { className: "since", textContent: `Since ${timeOfDay(rec.startedAt)}` }),
      ),
      mode === "audio" && h("canvas", { className: "levels", id: "act-levels" }),
    );
    // A countdown fills its bar; the start and the save run a moving one.
    let progress: HTMLElement | false = false;
    if (rec.phase === "countdown") {
      const total = Math.max(rec.countdown, app.snapshot?.countdownSeconds ?? rec.countdown, 1);
      const fill = h("i");
      fill.style.width = `${Math.round(((total - rec.countdown + 1) / (total + 1)) * 100)}%`;
      progress = h("div", { className: "act-progress countdown" }, fill);
    } else if (rec.phase === "starting" || rec.phase === "saving") progress = h("div", { className: "act-progress busy" }, h("i"));
    let where: HTMLElement | false = false;
    if (rec.file) {
      where = h("button", { className: "where", type: "button", title: `${rec.file}\nShow in folder`, dataset: { id: `act-where-${mode}` } }, `‎${rec.file}`);
      where.addEventListener("click", () => reveal(rec.file));
    }
    list.append(
      h(
        "div",
        { className: `act dither ${rec.phase} ${mode === "audio" ? "cyan" : "green"}` },
        jumpTo(mode),
        state(rec.phase, stateText(mode)),
        readout,
        progress,
        where,
        h(
          "div",
          { className: "act-buttons" },
          small(`act-pause-${mode}`, "", rec.phase === "paused" ? "Resume" : "Pause", `${rec.phase === "paused" ? "Resume" : "Pause"} · ${keysOf("pause")}`, live(mode), () => void togglePause(mode)),
          mode === "audio" && small("act-clip", "", "Clip", `Save the audio since the last file as a clip · ${keysOf("clip")}`, live(mode), openClipName),
          small(`act-stop-${mode}`, "save", rec.phase === "countdown" || rec.phase === "starting" ? "Cancel" : "■ Stop and save", `Stop and save · ${keysOf("stop")}`, stoppable(mode), () => void stopRecording(mode)),
          small(`act-discard-${mode}`, "", "Discard", `Stop and delete what was recorded · ${keysOf("discard")}`, stoppable(mode), () => askDiscard(mode)),
        ),
      ),
    );
  }

  // The screen of a recorder that rests: what the next recording will be.
  if (isRecorder(app.route) && !active(app.route)) {
    const mode = app.route;
    list.append(
      h(
        "div",
        { className: `act dither idle ${mode === "audio" ? "cyan" : "green"}` },
        jumpTo(mode),
        state("idle", "READY"),
        h("div", { className: "readout" }, h("span", { className: "clock", textContent: clock(0) }), h("div", { className: "what" }, h("span", { className: "facts", textContent: readyFacts(mode) }))),
        h("div", { className: "act-buttons" }, small(`act-record-${mode}`, "go", "● Record", `Record · ${keysOf("record")}`, true, () => void startRecording(mode))),
      ),
    );
  }

  // Screenshots: the state, what happens after a capture, and the newest capture.
  if (app.route === "screenshot" || shooting) {
    const { shots, snapshot } = app;
    const auto = Boolean(snapshot?.autoActive);
    const blocked = shots.busy || Boolean(snapshot?.engineError);
    const kind = captures.find((item) => item.kind === shotKind) ?? captures[0]!;
    const last = shots.last;
    const lastPath = last?.path ?? null;
    const lastUrl = last?.url ?? null;
    const facts = [`After capture: ${afterFacts()}`, auto && `every ${number(snapshot?.intervalSeconds ?? 5)} s`].filter(Boolean).join(" · ");
    list.append(
      h(
        "div",
        { className: `act dither shots ${shots.busy ? "countdown" : auto ? "paused" : "idle"} purple` },
        jumpTo("screenshot"),
        state(shots.busy ? "countdown" : auto ? "paused" : "idle", shots.busy ? "CAPTURING" : auto ? "AUTO" : "READY"),
        h("div", { className: "readout" }, h("span", { className: "clock kind", textContent: kind.name }), h("div", { className: "what" }, h("span", { className: "facts", textContent: facts, title: facts }))),
        shots.busy && h("div", { className: "act-progress busy" }, h("i")),
        last !== null &&
          h(
            "div",
            { className: `act-last${last.bad ? " bad" : ""}` },
            h("span", { className: "text", textContent: last.text, title: last.text }),
            h("span", { className: "when", textContent: timeOfDay(last.at) }),
          ),
        h(
          "div",
          { className: "act-buttons" },
          small("act-shot-capture", "go", `Capture ${kind.short.toLowerCase()}`, `Capture ${kind.name.toLowerCase()}${hotkeyKeys(kind.hotkey) ? ` · ${hotkeyKeys(kind.hotkey)}` : ""}`, !blocked, () => void capture(kind.kind, delayArmed)),
          lastPath !== null && small("act-shot-copy", "", "Copy image", "Copy the newest screenshot", true, () => void bridge.copyPicture(lastPath).then(() => say(`Copied ${baseName(lastPath)}`, "good"), fail)),
          lastUrl !== null && small("act-shot-link", "", "Copy link", lastUrl, true, () => copyLink(lastUrl)),
          lastPath !== null && small("act-shot-edit", "", "Edit", "Draw on the newest screenshot", !shots.busy, () => {
            closeActivity();
            editShot(lastPath);
          }),
          lastPath !== null && small("act-shot-reveal", "", "Show in folder", lastPath, true, () => reveal(lastPath)),
          small("act-shot-auto", auto ? "save" : "", auto ? "■ Stop auto" : "Auto", auto ? "Stop auto capture" : `Capture every ${number(snapshot?.intervalSeconds ?? 5)} s`, !snapshot?.engineError, () => void toggleAuto()),
        ),
      ),
    );
  }

  if (!list.childElementCount) {
    const open = (route: Mode, label: string) =>
      textButton(`act-open-${route}`, "small dither", label, `Open ${routeNames[route]} · ${keysOf(route)}`, true, () => {
        closeActivity();
        openScreen(route);
      });
    list.append(
      h("p", { className: "note", textContent: "Nothing records now." }),
      h("div", { className: "act-buttons" }, open("audio", "System audio"), open("video", "Screen capture"), open("screenshot", "Screenshot")),
    );
  }

  const happenings = $("activity-events");
  happenings.replaceChildren();
  for (const one of events.list) {
    const mark = one.tone === "bad" ? "✕" : one.tone === "good" ? "●" : "·";
    const show = one.path && h("button", { className: "tiny", type: "button", textContent: "Show", title: `${one.path}\nShow in folder`, dataset: { id: `event-show-${one.id}` } });
    if (show) show.addEventListener("click", () => reveal(one.path!));
    happenings.append(
      h(
        "div",
        { className: `event ${one.tone}${one.id > before ? " new" : ""}` },
        h("span", { className: "mark", textContent: mark }),
        h("span", { className: "text", textContent: one.text, title: one.text }),
        h("span", { className: "when", textContent: timeOfDay(one.at) }),
        show || h("span"),
      ),
    );
  }
  if (!events.list.length) note(happenings, "No events");
  $<HTMLButtonElement>("events-clear").disabled = events.list.length === 0;
}

const toneOf: Record<Route, string> = { home: "", audio: "cyan", video: "green", screenshot: "purple" };

/** The top of the activity panel: each open window, its screen, and what it shows. A click brings it forward. */
function renderViewing(): void {
  const holder = $("activity-viewing");
  const views = Object.keys(windows.views).length ? windows.views : { [windows.label]: { route: app.route, ...viewing(app.route) } };
  const labels = Object.keys(views).sort((a, b) => (a === "main" ? -1 : b === "main" ? 1 : a.localeCompare(b)));
  holder.replaceChildren(
    h("div", { className: "viewing-head", textContent: "Currently viewing" }),
    ...labels.map((label) => {
      const view = views[label]!;
      const mine = label === windows.label;
      const what = view.name || (view.route === "home" ? "Files and hotkeys" : "Nothing open");
      const entry = h(
        "button",
        { className: `viewing dither ${toneOf[view.route]}${mine ? " mine" : ""}`, type: "button", title: `${view.path || what}${mine ? "" : "\nBring this window forward"}`, dataset: { id: `viewing-${label}` } },
        h("span", { className: "viewing-screen" }, navNames[view.route]),
        h("span", { className: "viewing-what", textContent: what }),
        h("span", { className: "viewing-detail", textContent: [view.detail, mine ? "this window" : label === "main" ? "main window" : "own window"].filter(Boolean).join(" · ") }),
      );
      entry.querySelector(".viewing-screen")!.insertAdjacentHTML("afterbegin", dotIcons[view.route]);
      entry.addEventListener("click", () => {
        closeActivity();
        if (!mine) void bridge.focusWindow(label).catch(fail);
      });
      return entry;
    }),
  );
}

export function clearEvents(): void {
  events.list = [];
  renderActivity();
}

export function closeActivity(): void {
  if (!app.activityOpen) return;
  app.activityOpen = false;
  renderActivity();
}

export function toggleActivity(): void {
  app.activityOpen = !app.activityOpen;
  closeMenus();
  renderActivity();
  if (app.activityOpen) $("activity").focus();
}

// The frame around the screens: the tabs, their badges, the status bar, and
// the one function that draws everything again.

import type { Mode, Recorder, Route } from "../types";
import { renderNav } from "../nav";
import { keysOf } from "../keys";
import { refreshMenus } from "../menu";
import { renderActivity } from "./activity";
import { renderAudio } from "./audio";
import { renderHome } from "./home";
import { drawArt } from "./paint";
import { isRecorder, reportView, viewing } from "./routing";
import { renderScreenshot } from "./screenshot";
import { folderOf } from "./settings";
import { $, app, clock, elapsed, number, recorders, type Phase } from "./shared";
import { active } from "./transport";
import { renderVideo } from "./video";

// ---- Rendering. ----

export const stateLabels: Record<Phase, string> = { idle: "○ Ready", starting: "○ Starting", countdown: "○ Starts in", rec: "● Recording", paused: "● Paused", saving: "○ Saving" };
export const modeNames: Record<Recorder, string> = { audio: "System audio", video: "Screen capture" };
export const routeNames: Record<Route, string> = { home: "Home", audio: "System audio", video: "Screen capture", screenshot: "Screenshot" };

export function stateText(mode: Recorder): string {
  const rec = app.rec[mode];
  const label = stateLabels[rec.phase].toUpperCase();
  return rec.phase === "countdown" ? `${label} ${rec.countdown}` : label;
}

/** Short names of the screens, for the screen button of the title bar. */
export const navNames: Record<Route, string> = { home: "Home", audio: "Audio", video: "Video", screenshot: "Screenshot" };

export function renderTabs(): void {
  const { route } = app;
  const name = $("nav-name");
  if (name.textContent !== navNames[route]) name.textContent = navNames[route];
  // A red dot on the screen button while anything records.
  $("nav-rec").hidden = !recorders.some(active);
  // What is open, small beside the name; the full path in the tip.
  const open = viewing(route);
  const file = $("nav-file");
  if (file.textContent !== open.name) file.textContent = open.name;
  file.hidden = !open.name;
  $("nav-button").dataset.open = open.path || open.name;
  renderNav();
  for (const view of document.querySelectorAll<HTMLElement>(".view")) view.classList.toggle("on", view.id === route);
  for (const choice of document.querySelectorAll<HTMLAnchorElement>(".choice")) {
    const mode = choice.dataset.mode as Mode;
    choice.classList.toggle("busy", isRecorder(mode) && active(mode));
    const keys = choice.querySelector("kbd");
    if (keys) keys.textContent = keysOf(mode);
    choice.title = `Open ${routeNames[mode]} · ${keysOf(mode)}`;
  }
  renderBadges();
  renderActivity();
}

/** What one screen does now, for its tab and its home card. `null` when it rests. */
export function badgeOf(route: Route): { text: string; tone: string } | null {
  if (route === "home") return null;
  if (route === "screenshot") {
    if (app.shots.busy) return { text: "CAPTURING", tone: "on" };
    return app.snapshot?.autoActive ? { text: `AUTO ${number(app.snapshot.intervalSeconds)} s`, tone: "on" } : null;
  }
  const rec = app.rec[route];
  if (rec.phase === "idle") return null;
  if (rec.phase === "countdown") return { text: `STARTS IN ${rec.countdown}`, tone: "countdown" };
  if (rec.phase === "starting" || rec.phase === "saving") return { text: stateLabels[rec.phase].slice(2).toUpperCase(), tone: "" };
  return { text: `${rec.phase === "rec" ? "● REC" : "PAUSED"} ${clock(elapsed(route))}`, tone: rec.phase };
}

/** The badges of the home cards. The paint loop calls this too, for the clocks. */
export function renderBadges(): void {
  for (const mode of ["audio", "video", "screenshot"] as const) {
    const badge = document.getElementById(`badge-${mode}`);
    if (!badge) continue;
    const now = badgeOf(mode);
    badge.hidden = now === null;
    if (!now) continue;
    if (badge.textContent !== now.text) badge.textContent = now.text;
    const className = `badge ${now.tone}`.trim();
    if (badge.className !== className) badge.className = className;
  }
}

function renderStatus(): void {
  const output = $<HTMLButtonElement>("output");
  const { route, snapshot } = app;
  const recording = isRecorder(route) && active(route) ? app.rec[route].file : "";
  const text = recording || (route === "home" ? `record ${snapshot?.version ?? ""}` : folderOf(route));
  output.disabled = route === "home";
  output.title = route === "home" ? "" : recording ? "Show in folder" : `Open folder · ${keysOf("openFolder")}`;
  // The text runs right to left so a long path keeps its end. This mark
  // keeps the punctuation of the path in place.
  $("output-text").textContent = `\u200e${text}`;
}

export function render(): void {
  const focused = (document.activeElement as HTMLElement | null)?.dataset?.id;
  renderTabs();
  if (app.route === "home") renderHome();
  else if (app.route === "audio") renderAudio();
  else if (app.route === "video") renderVideo();
  else renderScreenshot();
  renderStatus();
  reportView();
  refreshMenus();
  if (app.route === "home") drawArt();
  if (focused && (document.activeElement as HTMLElement | null)?.dataset?.id !== focused) {
    const again = document.querySelector<HTMLElement>(`[data-id="${CSS.escape(focused)}"]`);
    if (again && !(again as HTMLButtonElement).disabled) again.focus();
  }
}

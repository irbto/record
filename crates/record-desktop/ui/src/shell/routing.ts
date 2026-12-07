// Routes and windows: which screen shows, in which window, and what the
// title bar says is open.

import type { Mode, Recorder, Route, WindowView } from "../types";
import { projectFacts } from "../video-editor";
import { closeNav, type OpenHow } from "../nav";
import { closeActivity, renderActivity } from "./activity";
import { viewingAudio } from "./audio";
import { navNames, render, renderTabs } from "./chrome";
import { pickedShot } from "./screenshot";
import { app, baseName, bridge, fail } from "./shared";
import { active, startRecording } from "./transport";

// ---- Routes. ----

const hashes: Record<string, Route> = { audio: "audio", video: "video", screenshot: "screenshot" };
export const isRecorder = (route: Route): route is Recorder => route === "audio" || route === "video";

export function readRoute(): Route {
  return hashes[location.hash.replace(/^#\/?/, "")] ?? "home";
}

export function go(route: Route): void {
  location.hash = route === "home" ? "/" : `/${route}`;
}

// ---- Windows. ----
//
// Home lives in the main window. Audio, video, and screenshots can each open
// in a window of their own (labels `screen-audio` and so on). Every window
// gets every event of the engines, so a follow-up with side effects (a take
// onto the timeline, the image editor after a capture, the tracks of the
// audio workspace) runs in one window only: the one that owns the screen.

/** This window's label, and what each open window shows. */
export const windows = { label: bridge.windowLabel, views: {} as Record<string, WindowView> };
const inScreenWindow = () => windows.label.startsWith("screen-");

/**
 * True when this window acts for a screen: the screen window that shows it,
 * else any other window that shows it, else the main window.
 */
export function owns(route: Route): boolean {
  if (bridge.demo) return true;
  const showing = Object.keys(windows.views)
    .filter((label) => windows.views[label]?.route === route)
    .sort();
  return (showing.find((label) => label.startsWith("screen-")) ?? showing[0] ?? "main") === windows.label;
}

/** True when the main action opens a screen in a window of its own. */
export function opensWindow(route: Route): boolean {
  // The browser preview has no windows of the program: it keeps one tab.
  return !bridge.demo && route !== "home" && route !== app.route && app.ui.screenWindows && !inScreenWindow();
}

// The audio workspace tells what it has open (see `onViewing` below) while
// it draws, so the title follows a frame later, outside that drawing.
let viewingFrame = 0;
window.addEventListener("record:viewing", () => {
  if (viewingFrame) return;
  viewingFrame = requestAnimationFrame(() => {
    viewingFrame = 0;
    renderTabs();
    reportView();
  });
});

/** What this window shows on a screen: the file or the project, and a few words more. */
export function viewing(route: Route): { name: string; path: string; detail: string } {
  if (route === "audio") {
    const open = viewingAudio();
    if (!open) return { name: "", path: "", detail: "" };
    return { name: open.name || baseName(open.path), path: open.path, detail: open.dirty ? "unsaved changes" : "" };
  }
  if (route === "video") {
    const project = projectFacts();
    if (!project.ready) return { name: "", path: "", detail: "" };
    return { name: project.name, path: project.path, detail: `${project.media} imported ${project.media === 1 ? "file" : "files"}` };
  }
  if (route === "screenshot") {
    const shot = pickedShot();
    return shot ? { name: shot.name, path: shot.path, detail: "" } : { name: "", path: "", detail: "" };
  }
  return { name: "", path: "", detail: "" };
}

let reported = "";

/**
 * Tells the program what this window shows, which names the window after
 * it, and learns what the other windows show. Only a change is sent.
 */
export function reportView(): void {
  const route = app.route;
  const open = viewing(route);
  const key = JSON.stringify([route, open]);
  if (key === reported) return;
  reported = key;
  document.title = route === "home" ? "record" : `record · ${navNames[route]}${open.name ? ` — ${open.name}` : ""}`;
  void bridge.setWindowRoute(route, open).then(
    (info) => {
      windows.label = info.label;
      windows.views = info.views;
      if (app.activityOpen) renderActivity();
    },
    () => undefined,
  );
}

/**
 * Opens a screen: in this window, or in a window of its own as the setting
 * says. With `start`, a recorder starts its recording once it shows.
 */
export function openScreen(route: Route, how: OpenHow = "auto", start = false): void {
  closeNav();
  const windowed = route !== "home" && (how === "window" || (how === "auto" && opensWindow(route)));
  if (!windowed) {
    app.pending = start && isRecorder(route) && !active(route) ? route : null;
    if (route !== app.route) go(route);
    else if (app.pending) {
      app.pending = null;
      void startRecording(route as Recorder);
    }
    return;
  }
  void bridge.openScreenWindow(route, start && isRecorder(route) && !active(route)).catch(fail);
}

export async function refreshFiles(mode: Mode): Promise<void> {
  try {
    app.files[mode] = await bridge.files(mode);
  } catch (error) {
    fail(error);
  }
  if (mode === "screenshot" && !app.files.screenshot.some((file) => file.path === app.shots.picked)) app.shots.picked = null;
  render();
}

export async function enter(route: Route): Promise<void> {
  app.route = route;
  closeActivity();
  closeNav();
  render();
  if (route === "home") await Promise.all((["audio", "video", "screenshot"] as const).map(refreshFiles));
  else await refreshFiles(route);
  if (route === "video") {
    try {
      app.monitors = await bridge.monitors();
      if (!app.monitors.some((monitor) => monitor.index === app.video.monitor)) {
        app.video.monitor = (app.monitors.find((monitor) => monitor.primary) ?? app.monitors[0])?.index ?? 0;
      }
    } catch (error) {
      fail(error);
    }
    render();
  }
  if (app.pending && app.pending === app.route) {
    const mode = app.pending;
    app.pending = null;
    void startRecording(mode);
  } else app.pending = null;
}

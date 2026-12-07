// The interface settings, and the settings that change through the bridge.

import { views, type View } from "../files";
import { changedBinds, setBinds } from "../keys";
import type { Flag, Route, Snapshot } from "../types";
import { render } from "./chrome";
import { openDestinations } from "./dialogs";
import { isRecorder } from "./routing";
import { app, bridge, defaultUi, fail, type Ui } from "./shared";
import { active } from "./transport";

// ---- Interface settings. ----

export function readUi(text: string): Ui {
  const ui = defaultUi();
  try {
    const stored = JSON.parse(text) as Record<string, unknown> | null;
    if (!stored || typeof stored !== "object") return ui;
    for (const name of ["startAudioAtOnce", "startVideoAtOnce", "thumbnails", "editAfterCapture", "screenWindows"] as const) {
      if (typeof stored[name] === "boolean") ui[name] = stored[name] as boolean;
    }
    const stored_views = stored.views as Record<string, unknown> | undefined;
    for (const name of ["recent", "audio", "video", "screenshot"] as const) {
      const view = stored_views?.[name];
      if (views.some((one) => one.view === view)) ui.views[name] = view as View;
    }
    setBinds(stored.binds);
    ui.binds = changedBinds();
  } catch {
    // Text that is not JSON counts as no settings.
  }
  return ui;
}

export function saveUi(): void {
  app.ui.binds = changedBinds();
  void bridge.setUiSettings(JSON.stringify(app.ui)).catch(fail);
}

// ---- Settings that change through the bridge. ----

export async function change(request: Promise<Snapshot>): Promise<boolean> {
  try {
    app.snapshot = await request;
    render();
    return true;
  } catch (error) {
    fail(error);
    return false;
  }
}

export function toggleFlag(name: Flag): void {
  const snapshot = app.snapshot;
  if (!snapshot) return;
  if (name === "upload" && !snapshot.upload && !snapshot.destination) {
    openDestinations();
    return;
  }
  void change(bridge.setFlag(name, !snapshot[name]));
}

export function folderOf(route: Route): string {
  const snapshot = app.snapshot;
  if (!snapshot || route === "home") return "";
  return route === "audio" ? snapshot.audioFolder : route === "video" ? snapshot.videoFolder : snapshot.folder;
}

export async function openFolder(): Promise<void> {
  if (app.route === "home") return;
  try {
    await bridge.openFolder(app.route);
  } catch (error) {
    fail(error);
  }
}

/** The click on the path of the status bar: the recording, or the folder. */
export function openOutput(): void {
  const route = app.route;
  if (isRecorder(route) && active(route) && app.rec[route].file) void bridge.reveal(app.rec[route].file).catch(fail);
  else void openFolder();
}

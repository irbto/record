// The menu bar and the keyboard commands.

import type { MenuEntry } from "../menu";
import { workspaceMenu } from "../audio-workspace";
import { videoMenu } from "../video-editor";
import { imageEditorOpen, imageMenu } from "../image-editor";
import type { CaptureKind } from "../types";
import { comboOf, commandFor, keysOf, type Command } from "../keys";
import { navOpen, toggleNav } from "../nav";
import { closeActivity, toggleActivity } from "./activity";
import { routeNames } from "./chrome";
import { dialog, openAbout, openDestinations, openKeyBinds, openSettings } from "./dialogs";
import { isRecorder, openScreen } from "./routing";
import { capture, captures, hotkeyKeys, toggleAuto } from "./screenshot";
import { openFolder, toggleFlag } from "./settings";
import { app, bridge, fail, number } from "./shared";
import { active, askDiscard, live, recordOrPause, startRecording, stoppable, stopRecording, target, togglePause } from "./transport";
import { openClipName } from "./video";

// ---- Menus and keys. ----

export function menuEntries(menu: string, inner = false): MenuEntry[] {
  // The image editor, while open, brings its menus; the program keeps its settings, captures and help.
  if (imageEditorOpen() && !inner) {
    const own = imageMenu(menu);
    if (menu === "File") return [...own, "separator", { label: "Settings", key: keysOf("settings"), run: openSettings }, { label: "Key binds", key: keysOf("keyBinds"), run: openKeyBinds }];
    if (menu === "View") return [...own, "separator", { label: "Activity", key: keysOf("activity"), checked: app.activityOpen, run: toggleActivity }];
    return own.length ? own : menuEntries(menu, true);
  }
  // The audio screen has the menus of an audio editor; they keep these inside.
  if (app.route === "audio" && !inner) return workspaceMenu(menu);
  // The screen capture screen has the menus of a video editor.
  if (app.route === "video" && !inner) return videoMenu(menu);
  const { shots, snapshot } = app;
  const mode = target();
  const shot = (kind: CaptureKind, label: string, key = "", delayed = false): MenuEntry => ({
    label,
    key,
    enabled: !shots.busy && !snapshot?.engineError,
    run: () => void capture(kind, delayed),
  });
  switch (menu) {
    case "File":
      return [
        { label: "Record", key: keysOf("record"), enabled: isRecorder(app.route) && !active(app.route), run: () => isRecorder(app.route) && void startRecording(app.route) },
        { label: mode && app.rec[mode].phase === "paused" ? "Resume" : "Pause", key: keysOf("pause"), enabled: mode !== null && live(mode), run: () => void togglePause(mode) },
        { label: "Clip", key: keysOf("clip"), enabled: live("audio"), run: openClipName },
        { label: "Save and stop", key: keysOf("stop"), enabled: mode !== null && stoppable(mode), run: () => void stopRecording(mode) },
        { label: "Discard", key: keysOf("discard"), enabled: mode !== null && stoppable(mode), run: () => askDiscard(mode) },
        "separator",
        { label: "Open folder", key: keysOf("openFolder"), enabled: app.route !== "home", run: () => void openFolder() },
        "separator",
        { label: "Settings", key: keysOf("settings"), run: openSettings },
        { label: "Key binds", key: keysOf("keyBinds"), run: openKeyBinds },
        "separator",
        { label: "Close window", key: "Alt+F4", run: () => void bridge.closeWindow().catch(fail) },
        { label: "Quit", run: () => void bridge.quit().catch(fail) },
      ];
    case "View":
      return [
        ...(["home", "audio", "video", "screenshot"] as const).map((route): MenuEntry => ({ label: routeNames[route], key: keysOf(route), checked: app.route === route, run: () => openScreen(route) })),
        { label: "Screens", key: keysOf("screens"), checked: navOpen(), run: toggleNav },
        "separator",
        { label: "Activity", key: keysOf("activity"), checked: app.activityOpen, run: toggleActivity },
      ];
    case "Capture": {
      const delay = number(snapshot?.delaySeconds ?? 3);
      return [
        ...captures.map((item) => shot(item.kind, item.name, hotkeyKeys(item.hotkey))),
        "separator",
        shot("region", `Region after ${delay} s`, "", true),
        shot("fullscreen", `Fullscreen after ${delay} s`, "", true),
        "separator",
        { label: "Auto capture", checked: Boolean(snapshot?.autoActive), enabled: !snapshot?.engineError, run: () => void toggleAuto() },
        "separator",
        { label: "Copy", checked: Boolean(snapshot?.copy), run: () => toggleFlag("copy") },
        { label: "Save", checked: Boolean(snapshot?.save), run: () => toggleFlag("save") },
        { label: "Upload", checked: Boolean(snapshot?.upload), run: () => toggleFlag("upload") },
        { label: "Destination", key: keysOf("destination"), run: openDestinations },
      ];
    }
    default:
      return [
        { label: "Key binds", key: keysOf("keyBinds"), run: openKeyBinds },
        { label: "About record", run: openAbout },
      ];
  }
}

/** What each command of the window does. The editor runs its own. */
const run: Partial<Record<Command, () => void>> = {
  home: () => openScreen("home"),
  audio: () => openScreen("audio"),
  video: () => openScreen("video"),
  screenshot: () => openScreen("screenshot"),
  screens: toggleNav,
  activity: toggleActivity,
  record: () => isRecorder(app.route) && void startRecording(app.route),
  recordPause: recordOrPause,
  pause: () => void togglePause(),
  stop: () => void stopRecording(),
  discard: () => askDiscard(),
  clip: openClipName,
  openFolder: () => void openFolder(),
  destination: openDestinations,
  settings: openSettings,
  keyBinds: openKeyBinds,
};

/** Keys that the browser underneath would take: print, save, reload, find. */
const browserKeys = new Set(["F5", "F3", "F7", "Ctrl+Shift+R", "Ctrl+R", "Ctrl+P", "Ctrl+S", "Ctrl+O", "Ctrl+D", "Ctrl+J", "Ctrl+F", "Ctrl+G", "Ctrl+U", "Ctrl+H"]);

export function onKey(event: KeyboardEvent): void {
  if (event.defaultPrevented) return;
  const keys = comboOf(event);
  if (!keys) return;
  if (browserKeys.has(keys)) event.preventDefault();
  if (keys === "Esc" && app.activityOpen && !dialog.open) {
    closeActivity();
    return;
  }
  const command = commandFor(keys);
  const action = command && run[command];
  if (!action) return;
  const target = event.target instanceof Element ? event.target : null;
  // A key without Ctrl or Alt belongs to the field or the button that has the focus.
  const bare = !event.ctrlKey && !event.altKey && !event.metaKey && !/^(Shift\+)?F\d+$/.test(keys);
  if (bare && target?.closest("input, select, textarea, button, a, dialog, .menubar")) return;
  if (target?.closest("input, select, textarea") && /^(Ctrl\+)?(Shift\+)?(Left|Right|Up|Down|Home|End|Backspace|Delete|[ACVXZY])$/.test(keys)) return;
  event.preventDefault();
  if (!dialog.open) action();
}

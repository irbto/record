// Wires the parts of the shell to the page and to the bridge, once.

import { setupNav } from "../nav";
import { keysOf } from "../keys";
import { dotIcons, lineIcons } from "../icons";
import { importMedia, liveViewer, setMediaQuery, setupVideoEditor, startVideoEditor, videoMenuNames } from "../video-editor";
import { setupMenus } from "../menu";
import { imageEditorOpen, imageMenuNames } from "../image-editor";
import { workspaceMenuList } from "../audio-workspace";
import { setupEditors } from "../edit";
import { forgetThumbnail } from "../files";
import { setupLive } from "../live";
import type { Mode } from "../types";
import { clearEvents, closeActivity, renderActivity, toggleActivity } from "./activity";
import { editAudio, startWorkspace } from "./audio";
import { onShot, onSound, onVideo } from "./bridge-events";
import { askRemove, picturesAllowed, setView } from "./browsers";
import { badgeOf, render } from "./chrome";
import { dialog, onSubmit, openDialog, stopListening } from "./dialogs";
import { decorateDocks, openDockPane, setupDocks } from "./docks";
import { menuEntries, onKey } from "./menus";
import { drawArt, moving, paint } from "./paint";
import { enter, isRecorder, openScreen, opensWindow, owns, readRoute, windows } from "./routing";
import { showShot } from "./screenshot";
import { change, openOutput, readUi, saveUi } from "./settings";
import { $, app, bridge, elapsed, fail, h, levels, say, tape } from "./shared";
import { setupTips } from "./tips";
import { active, startRecording, stopRecording, togglePause } from "./transport";
import { pickRegion, pollPicture, setupPictureTabs } from "./video";
import { startupMark } from "../startup-trace";

export async function start(): Promise<void> {
  setupNav({
    current: () => app.route,
    opensWindow,
    // The second action opens a screen the other way: here, or in a window.
    other: (route) => (route === "home" || windows.label === `screen-${route}` ? null : opensWindow(route) ? "here" : "window"),
    badge: badgeOf,
    navKeys: () => keysOf("screens"),
    keys: (route) => keysOf(route),
    open: (route, how) => openScreen(route, how),
    windowsOn: () => app.ui.screenWindows,
    setWindowsOn: (on) => {
      app.ui.screenWindows = on;
      saveUi();
    },
  });
  $("activity").insertAdjacentHTML("afterbegin", dotIcons.activity);
  $("activity").addEventListener("click", toggleActivity);
  $("events-clear").addEventListener("click", clearEvents);
  // A click on the meters resets their held peaks and the clip lights.
  document.getElementById("meters")?.addEventListener("click", () => {
    levels.left.reset();
    levels.right.reset();
  });
  setupTips();
  decorateDocks();
  setupDocks();
  setupPictureTabs();
  // The search of the media pool filters as the user types; Esc clears it.
  const mediaSearch = $<HTMLInputElement>("video-search");
  mediaSearch.addEventListener("input", () => setMediaQuery(mediaSearch.value));
  mediaSearch.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && mediaSearch.value) {
      event.stopPropagation();
      mediaSearch.value = "";
      setMediaQuery("");
    }
  });
  setupMenus($("menubar"), () => (imageEditorOpen() ? imageMenuNames : app.route === "audio" ? workspaceMenuList() : app.route === "video" ? videoMenuNames : ["File", "View", "Capture", "Help"]), (name) => menuEntries(name));
  startWorkspace();
  setupEditors({
    bridge,
    h,
    say,
    fail,
    openDialog,
    closeDialog: () => dialog.close(),
    clipTrimmed: (path, seconds) => {
      const save = app.saves.find((one) => one.path === path);
      if (save) save.seconds = seconds;
      forgetThumbnail(path);
      render();
    },
  });
  // The video editor: its keys come before the keys of the window.
  setupVideoEditor({
    bridge,
    h,
    say,
    fail,
    openDialog,
    closeDialog: () => dialog.close(),
    render,
    shown: () => app.route === "video",
    videoFolder: () => app.snapshot?.videoFolder ?? "",
    recordingFps: () => app.video.fps,
    recording: () => ({ phase: app.rec.video.phase, seconds: elapsed("video") }),
    tape: () => tape,
    startRecording: () => void startRecording("video"),
    // The audio recorder, for the Source viewer: one mixer source recorded on its own.
    audio: {
      phase: () => app.rec.audio.phase,
      seconds: () => elapsed("audio"),
      file: () => app.rec.audio.file,
      start: (sources) => void startRecording("audio", sources),
      stop: () => void stopRecording("audio"),
      pause: () => void togglePause("audio"),
    },
    editAudio: (path) => editAudio(path),
    // One window edits the video project: the one that owns the video screen.
    ownsVideo: () => owns("video"),
    openVideoWindow: () => openScreen("video", "window"),
    appMenu: (name) => menuEntries(name, true),
    openDock: (pane) => openDockPane("dock", liveViewer() ? "video-live" : "video-edit", pane),
    picturesAllowed,
    poolView: () => app.ui.views.video,
    setPoolView: (view) => setView("video", view),
    askRemove,
    // The capture sources of the Source viewer: the displays and the region the recorder knows.
    monitors: () => app.monitors,
    region: () => app.video.region,
    useAsLiveSource: (monitor) => {
      if (active("video")) return;
      app.video.monitor = monitor;
      app.video.useRegion = false;
      app.video.picture?.close();
      app.video.picture = null;
      render();
    },
  });
  setupLive({
    h,
    bridge,
    source: app.video,
    monitors: () => app.monitors,
    recording: () => ({ phase: app.rec.video.phase, seconds: elapsed("video"), countdown: app.rec.video.countdown, facts: app.rec.video.facts }),
    render,
    pickRegion: () => void pickRegion(),
  });
  document.addEventListener("keydown", onKey);
  // A focus outline is for the keyboard. A click leaves none behind.
  document.addEventListener("pointerdown", () => document.documentElement.classList.add("pointer"), true);
  document.addEventListener("keydown", (event) => event.key === "Tab" && document.documentElement.classList.remove("pointer"), true);
  document.addEventListener("pointerdown", (event) => {
    if (app.activityOpen && !(event.target as Element).closest(".activity-wrap")) closeActivity();
  });
  document.addEventListener("contextmenu", (event) => {
    if (!(event.target instanceof HTMLInputElement)) event.preventDefault();
  });
  $("sheet").addEventListener("submit", (event) => {
    event.preventDefault();
    onSubmit?.();
  });
  // A form with several fields does not submit on Enter by itself.
  $("sheet").addEventListener("keydown", (event) => {
    if (event.key === "Enter" && event.target instanceof HTMLInputElement) {
      event.preventDefault();
      onSubmit?.();
    }
  });
  dialog.addEventListener("click", (event) => {
    if (event.target === dialog) dialog.close();
  });
  dialog.addEventListener("close", () => stopListening?.());
  $("output").insertAdjacentHTML("afterbegin", lineIcons.folder);
  $("output").addEventListener("click", openOutput);
  // The home cards: the drawing moves under the pointer and with the focus,
  // and a card of a recorder can start its recording at once.
  for (const choice of document.querySelectorAll<HTMLAnchorElement>(".choice")) {
    const mode = choice.dataset.mode as Mode;
    const id = choice.querySelector("canvas")?.id ?? "";
    const move = () => moving.has(id) || moving.set(id, performance.now());
    const rest = () => {
      if (choice.matches(":hover") || document.activeElement === choice) return;
      moving.delete(id);
      if (app.route === "home") drawArt();
    };
    choice.addEventListener("pointerenter", move);
    choice.addEventListener("focus", move);
    choice.addEventListener("pointerleave", () => window.setTimeout(rest));
    choice.addEventListener("blur", () => window.setTimeout(rest));
    choice.addEventListener("click", (event) => {
      event.preventDefault();
      const atOnce = mode === "audio" ? app.ui.startAudioAtOnce : mode === "video" && app.ui.startVideoAtOnce;
      openScreen(mode, "auto", Boolean(atOnce));
    });
  }
  // The window buttons of the title bar.
  const showMaximized = (maximized: boolean) => {
    document.body.classList.toggle("maximized", maximized);
    const label = maximized ? "Restore" : "Maximize";
    $("win-max").title = label;
    $("win-max").setAttribute("aria-label", label);
  };
  $("win-min").addEventListener("click", () => void bridge.minimize().catch(fail));
  $("win-max").addEventListener("click", () => void bridge.toggleMaximize().then(showMaximized, fail));
  $("win-close").addEventListener("click", () => void bridge.closeWindow().catch(fail));
  window.addEventListener("hashchange", () => void enter(readRoute()));
  window.addEventListener("resize", () => {
    // A double-click on the title bar or a snap also changes this state.
    void bridge.isMaximized().then(showMaximized, () => undefined);
    if (app.route === "home") drawArt();
    if (app.route === "screenshot") void showShot();
  });

  bridge.on("sound", onSound);
  bridge.on("video", onVideo);
  bridge.on("shots", onShot);
  bridge.on("hotkeys", (hotkeys) => {
    if (app.snapshot) app.snapshot.hotkeys = hotkeys;
    app.hotkeyProblem = null;
    render();
  });
  bridge.on("closing", () => say("Saving recording"));
  bridge.on("windows", (views) => {
    windows.views = views;
    if (app.activityOpen) renderActivity();
    // Who owns the video screen may have changed: the editor shows it.
    if (app.route === "video") render();
  });
  // A screen window that is open already is asked to show its screen again.
  bridge.on("screenShow", (show) => {
    if (show.label !== windows.label) return;
    if (app.route !== show.route) openScreen(show.route, "here", show.start);
    else if (show.start && isRecorder(show.route) && !active(show.route)) void startRecording(show.route);
  });
  bridge.on("drop", (paths) => {
    const uploader = paths.find((path) => path.toLowerCase().endsWith(".sxcu"));
    // Files dropped on the screen capture screen go to the Imported bin of the project.
    if (!uploader && app.route === "video") void importMedia(paths);
    if (!uploader) return;
    void change(bridge.importUploader(uploader)).then((done) => {
      if (!done) return;
      if (dialog.open) dialog.close();
      say(`Destination: ${app.snapshot?.destination ?? ""}`, "good");
    });
  });

  startupMark("shell");
  try {
    app.ui = readUi(await bridge.uiSettings());
  } catch (error) {
    fail(error);
  }
  try {
    const snapshot = await bridge.snapshot();
    app.snapshot = snapshot;
    // A recording that runs already: the window was opened again, or reloaded.
    for (const mode of snapshot.running ?? []) {
      if (active(mode)) continue;
      app.rec[mode].phase = "rec";
      app.rec[mode].since = performance.now();
      app.rec[mode].startedAt = Date.now();
    }
  } catch (error) {
    fail(error);
  }
  // The project of the video editor lives beside the recordings.
  void startVideoEditor();
  window.setInterval(() => void pollPicture(), 150);
  requestAnimationFrame(paint);
  await enter(readRoute());
  if (isRecorder(app.route) && new URLSearchParams(location.search).has("rec")) {
    // A reload must not start another recording.
    if (!bridge.demo) history.replaceState(null, "", `${location.pathname}${location.hash}`);
    if (!active(app.route)) await startRecording(app.route);
  }
}

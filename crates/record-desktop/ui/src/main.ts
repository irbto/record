// The interface of the record desktop program: a home screen, one screen for
// each of the three modes, a menu bar, the activity panel, and the dialogs.

import { desktopBridge } from "./bridge";
import { demoBridge } from "./demo";
import * as draw from "./draw";
import { openClipEditor, setupEditors } from "./edit";
import { importMedia, liveViewer, mediaRemoved, paintTake, projectActions, projectFacts, projectLine, renderVideoEditor, setMediaQuery, setupVideoEditor, startVideoEditor, takeCancelled, takeFinished, takeStarting, videoMenu, videoMenuNames } from "./video-editor";
import { ago, extension, fileIcons, forgetThumbnail, forgetThumbnails, kindOf, renderBrowser, renderTools, size, stamp, views, type Action, type BrowserOptions, type Item, type View } from "./files";
import { dotIcons, lineIcons } from "./icons";
import { openImageEditor } from "./image-editor";
import { importIntoWorkspace, openInWorkspace, setupWorkspace, showWorkspace, workspaceMenu, workspaceMenuList, workspaceMeter, workspaceSound } from "./audio-workspace";
import { mixerPanel, mixSourceCount, onMixChange, setupMixer } from "./audio-mixer";
import { bind, changedBinds, commandFor, commands, comboOf, keysOf, sameKeys, setBinds, type Command } from "./keys";
import { paintLive, previewBox, renderLiveSide, sceneForRecording, setupLive } from "./live";
import { captureCursor } from "./vsourceopts";
import { closeMenus, refreshMenus, setupMenus, type MenuEntry } from "./menu";
import { closeNav, navOpen, renderNav, setupNav, toggleNav, type OpenHow } from "./nav";
import type { CaptureKind, FileEntry, Flag, HotkeyId, HotkeyInfo, Mode, Monitor, Recorder, Region, Route, Save, Setting, ShotUpdate, Snapshot, SoundUpdate, Stopped, VideoUpdate, WindowView } from "./types";

const bridge = desktopBridge() ?? demoBridge();
const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

type Phase = "idle" | "starting" | "countdown" | "rec" | "paused" | "saving";
const recorders: Recorder[] = ["audio", "video"];

/** The state of the recording of one mode. */
interface Rec {
  phase: Phase;
  facts: string;
  /** The file or the session folder. */
  file: string;
  seconds: number;
  since: number;
  banked: number;
  /** Seconds until the start, while the program counts down. */
  countdown: number;
  /** The user asked to discard this recording. */
  discarding: boolean;
  /** The time of day the recording started, in ms since the epoch. 0 before the start. */
  startedAt: number;
}
const idleRec = (): Rec => ({ phase: "idle", facts: "", file: "", seconds: 0, since: 0, banked: 0, countdown: 0, discarding: false, startedAt: 0 });

type Browser = "recent" | "audio" | "video" | "screenshot";

/** What the interface stores through `ui_settings`. */
interface Ui {
  startAudioAtOnce: boolean;
  startVideoAtOnce: boolean;
  thumbnails: boolean;
  /** A new screenshot opens in the image editor. */
  editAfterCapture: boolean;
  /** Home opens audio, video, and screenshots in windows of their own. */
  screenWindows: boolean;
  views: Record<Browser, View>;
  binds: Partial<Record<Command, string>>;
}
const defaultUi = (): Ui => ({ startAudioAtOnce: false, startVideoAtOnce: false, thumbnails: false, editAfterCapture: false, screenWindows: true, views: { recent: "list", audio: "list", video: "list", screenshot: "list" }, binds: {} });

/** What a capture of this run told about its file: the size of the picture, the link, the HDR level. */
interface ShotMeta {
  width: number;
  height: number;
  url: string | null;
  hdrNits: number | null;
  copied: boolean;
}

const app = {
  route: "home" as Route,
  snapshot: null as Snapshot | null,
  monitors: [] as Monitor[],
  files: { audio: [], video: [], screenshot: [] } as Record<Mode, FileEntry[]>,
  rec: { audio: idleRec(), video: idleRec() } as Record<Recorder, Rec>,
  video: { monitor: 0, fps: 60, region: null as Region | null, useRegion: false, picture: null as ImageBitmap | null, polling: false, problem: "" },
  shots: {
    busy: false,
    /** The path of the selected screenshot. `null` selects the newest. */
    picked: null as string | null,
    bitmap: null as ImageBitmap | null,
    shown: "",
    /** The newest capture, until its arrival has been shown. */
    fresh: "",
    meta: new Map<string, ShotMeta>(),
    /** The last capture that left no file: copied or uploaded only. */
    loose: null as (ShotMeta & { at: number }) | null,
    /** What the newest capture of this run gave, for the activity panel. */
    last: null as { path: string | null; text: string; bad: boolean; url: string | null; at: number } | null,
  },
  bands: [] as number[],
  /** The parts and clips of the newest audio session, with the time of each. */
  saves: [] as (Save & { at: number })[],
  /** The selected file of each browser that keeps a selection. */
  picked: { recent: null, audio: null } as Record<"recent" | "audio", string | null>,
  ui: defaultUi(),
  /** The mode that starts as soon as its screen is open. */
  pending: null as Recorder | null,
  activityOpen: false,
  /** Why the last change of a global hotkey was refused. */
  hotkeyProblem: null as { id: HotkeyId; text: string } | null,
};
const traces = { left: new draw.Trace(), right: new draw.Trace() };
/** The peak meters of the two channels. They fall on their own after a recording. */
const levels = { left: new draw.Level(), right: new draw.Level() };
/** Both channels in one, for the large waveform of the audio screen. */
const mixTrace = new draw.Trace();

/**
 * What the timeline of the screen capture screen shows while a video
 * records: a small picture of the source about every second, and the audio
 * levels by the time of the video.
 */
const tape = {
  thumbs: [] as draw.TapeThumb[],
  /** The time of the video, the lowest and the highest sample of each audio block. */
  audio: { t: [] as number[], low: [] as number[], high: [] as number[] },
  lastThumb: -Infinity,
};

function clearTape(): void {
  tape.thumbs = [];
  tape.audio = { t: [], low: [], high: [] };
  tape.lastThumb = -Infinity;
}

/** Takes one small picture of the live source for the timeline, at most one a second. */
function sampleTape(): void {
  const rec = app.rec.video;
  const picture = app.video.picture;
  if (rec.phase !== "rec" || !picture) return;
  const seconds = elapsed("video");
  if (seconds - tape.lastThumb < 1) return;
  tape.lastThumb = seconds;
  const height = 54;
  const width = Math.max(1, Math.round((picture.width / Math.max(1, picture.height)) * height));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")?.drawImage(picture, 0, 0, width, height);
  tape.thumbs.push({ t: seconds, image: canvas });
  // A long recording keeps every other picture, so the memory stays small.
  if (tape.thumbs.length > 1200) tape.thumbs = tape.thumbs.filter((_, index) => index % 2 === 0);
}

/** Keeps one audio block for the timeline of a video that records. */
function tapeAudio(left: [number, number], right: [number, number]): void {
  if (app.rec.video.phase !== "rec") return;
  const { audio } = tape;
  audio.t.push(elapsed("video"));
  audio.low.push(Math.min(left[0], right[0]));
  audio.high.push(Math.max(left[1], right[1]));
  if (audio.t.length > 240_000) {
    const keep = (list: number[]) => list.filter((_, index) => index % 2 === 0);
    tape.audio = { t: keep(audio.t), low: keep(audio.low), high: keep(audio.high) };
  }
}

/** One thing that happened, for the list of events in the activity panel. */
interface Happening {
  id: number;
  text: string;
  tone: "" | "good" | "bad";
  /** A file to show in its folder. */
  path?: string;
  at: number;
}
const events = { list: [] as Happening[], next: 1, /** The newest event the user has seen. */ seen: 0 };

// ---- Small helpers. ----

type Child = Node | string | null | false;

/** Creates one element with its properties and children. */
function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> } = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  const { dataset, ...rest } = props;
  Object.assign(element, rest);
  for (const [name, value] of Object.entries(dataset ?? {})) element.dataset[name] = value;
  for (const child of children) if (child !== null && child !== false) element.append(child);
  return element;
}

const reason = (error: unknown) => (typeof error === "string" ? error : error instanceof Error ? error.message : String(error));

/**
 * Shows one line in the status bar. With a path, the text up to the first
 * separator is a link that shows that file in its folder.
 */
function say(text: string, tone: "" | "good" | "bad" = "", path?: string): void {
  const message = $("message");
  message.className = tone;
  // A result or a failure also goes to the events of the activity panel.
  if (text && (tone || path)) logEvent(text, tone, path);
  if (!path) {
    message.textContent = text;
    return;
  }
  const cut = text.indexOf(" · ");
  const link = h("button", { className: "link", type: "button", textContent: cut < 0 ? text : text.slice(0, cut), title: "Show in folder", dataset: { id: "message-link" } });
  link.addEventListener("click", () => void bridge.reveal(path).catch(fail));
  message.replaceChildren(link, cut < 0 ? "" : text.slice(cut));
}

/** Shows the reason of a failed command in the status bar. */
function fail(error: unknown): void {
  say(reason(error), "bad");
}

function clock(seconds: number): string {
  const whole = Math.max(0, Math.floor(seconds));
  const two = (value: number) => String(value).padStart(2, "0");
  return `${two(Math.floor(whole / 3600))}:${two(Math.floor(whole / 60) % 60)}:${two(whole % 60)}`;
}

const number = (value: number) => String(Number(value.toFixed(2)));
const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;

interface RowOptions {
  id: string;
  name: string;
  /** Keys in front of the name. */
  keys?: string;
  value?: string;
  selected?: boolean;
  /** A switch: on, off, or on without effect. Leave it out for a plain row. */
  dot?: boolean | "taken";
  /** Shown but not usable. */
  off?: boolean;
  /** Without the column of the selection mark. */
  bare?: boolean;
  title?: string;
  action?: () => void;
}

/** Adds one row: a marker, an optional switch, a name, and a value. */
function row(parent: HTMLElement, options: RowOptions): void {
  const { id, name, keys, value = "", selected = false, dot, off = false, bare = false, title = "", action } = options;
  const marks = [
    h("span", { className: "mark", textContent: "▌" }),
    dot === undefined ? h("span") : h("span", { className: `dot${dot === true ? " on" : dot === "taken" ? " taken" : ""}`, textContent: dot ? "●" : "○" }),
    h("span", { className: "name" }, keys !== undefined && h("kbd", { textContent: keys }), name),
    h("span", { className: `val${dot === "taken" ? " taken" : ""}`, textContent: value }),
  ];
  const className = `row${selected ? " sel" : ""}${off ? " off" : ""}${bare ? " bare" : ""}`;
  if (!action) {
    parent.append(h("div", { className: `${className} plain`, title }, ...marks));
    return;
  }
  const button = h("button", { className, type: "button", title, disabled: off, dataset: { id } }, ...marks);
  if (dot !== undefined) {
    button.setAttribute("role", "switch");
    button.setAttribute("aria-checked", String(dot !== false));
  }
  button.addEventListener("click", action);
  parent.append(button);
}

function note(parent: HTMLElement, text: string): void {
  parent.append(h("p", { className: "note", textContent: text }));
}

function textButton(id: string, className: string, label: string, title: string, enabled: boolean, action: () => void): HTMLButtonElement {
  const element = h("button", { className: `button ${className}`, type: "button", textContent: label, title, disabled: !enabled, dataset: { id } });
  element.addEventListener("click", action);
  return element;
}

// ---- Docks: one panel whose pages are tabs set into its top edge. ----

/** The open page of each dock, by a key that names the dock and its state. */
const docks: Record<string, string> = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem("record.docks") ?? "{}");
    const docks = saved && typeof saved === "object" ? saved : {};
    // Once: the audio panel opens on the Mixer now (most just press record), not on the files.
    if (!localStorage.getItem("record.audioDockMixer")) {
      if (docks.audio === "recordings" || docks.audio === "files") docks.audio = "mixer";
      localStorage.setItem("record.audioDockMixer", "1");
      localStorage.setItem("record.docks", JSON.stringify(docks));
    }
    return docks;
  } catch {
    return {};
  }
})();

/** Shows the pages that `panes` lists as tabs, and the remembered one of them, or `fallback`. */
function renderDock(root: HTMLElement, key: string, panes: string[], fallback: string): void {
  root.dataset.dockKey = key;
  const saved = docks[key];
  const pane = saved && panes.includes(saved) ? saved : fallback;
  for (const tab of root.querySelectorAll<HTMLButtonElement>(".dock-tab")) {
    const name = tab.dataset.pane ?? "";
    tab.hidden = !panes.includes(name);
    tab.setAttribute("aria-selected", String(name === pane));
    tab.tabIndex = name === pane ? 0 : -1;
  }
  for (const page of root.querySelectorAll<HTMLElement>(".dock-pane")) page.hidden = page.dataset.pane !== pane;
  // Folded, the dock is a thin strip with one icon per page.
  const shut = folded(root.id);
  root.classList.toggle("collapsed", shut);
  root.closest(".view")?.classList.toggle("dock-folded", shut);
  const fold = root.querySelector<HTMLButtonElement>(".dock-fold");
  if (fold) {
    fold.title = shut ? "Show the panel" : "Fold the panel to a strip";
    fold.setAttribute("aria-label", fold.title);
    fold.setAttribute("aria-expanded", String(!shut));
  }
}

/**
 * Whether each dock is folded to a strip. A dock folds by itself while its
 * screen records, and opens again after; the user can fold or open it by
 * hand at any time. The choice made while nothing records is remembered.
 */
const foldState = {
  idle: ((): Record<string, boolean> => {
    try {
      const saved = JSON.parse(localStorage.getItem("record.dockFold") ?? "{}");
      return saved && typeof saved === "object" ? saved : {};
    } catch {
      return {};
    }
  })(),
  /** The choice of the user during the current recording. */
  live: {} as Record<string, boolean | undefined>,
  wasLive: {} as Record<string, boolean>,
};

/** True while the screen of this dock records, so the dock steps aside. */
function dockRecording(id: string): boolean {
  if (id === "dock") return active("video");
  // The panel under the audio tracks stays open: its mixer and levels matter while recording.
  if (id === "audio-dock") return false;
  if (id === "shot-dock") return Boolean(app.snapshot?.autoActive);
  return false;
}

function folded(id: string): boolean {
  const recording = dockRecording(id);
  if (foldState.wasLive[id] !== recording) {
    foldState.wasLive[id] = recording;
    delete foldState.live[id];
  }
  return recording ? (foldState.live[id] ?? true) : Boolean(foldState.idle[id]);
}

function setFolded(id: string, shut: boolean): void {
  if (dockRecording(id)) foldState.live[id] = shut;
  else {
    foldState.idle[id] = shut;
    try {
      localStorage.setItem("record.dockFold", JSON.stringify(foldState.idle));
    } catch {
      // The choice lasts for this run only.
    }
  }
  render();
}

/** A click on a tab opens its page; Left and Right move between the tabs. */
function setupDocks(): void {
  const open = (root: HTMLElement, tab: HTMLButtonElement) => {
    docks[root.dataset.dockKey ?? root.id] = tab.dataset.pane ?? "";
    try {
      localStorage.setItem("record.docks", JSON.stringify(docks));
    } catch {
      // The choice lasts for this run only.
    }
    // A tab of the folded strip opens the dock on its page.
    if (root.classList.contains("collapsed")) setFolded(root.id, false);
    else render();
    root.querySelector<HTMLButtonElement>(`.dock-tab[data-pane="${tab.dataset.pane}"]`)?.focus();
  };
  for (const root of document.querySelectorAll<HTMLElement>(".dock")) {
    root.addEventListener("click", (event) => {
      const fold = (event.target as Element).closest<HTMLButtonElement>(".dock-fold");
      if (fold && root.contains(fold)) {
        setFolded(root.id, !root.classList.contains("collapsed"));
        return;
      }
      const tab = (event.target as Element).closest<HTMLButtonElement>(".dock-tab");
      if (tab && root.contains(tab)) open(root, tab);
    });
    root.addEventListener("keydown", (event) => {
      const tab = (event.target as Element).closest<HTMLButtonElement>(".dock-tab");
      if (!tab || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
      const shown = [...root.querySelectorAll<HTMLButtonElement>(".dock-tab")].filter((each) => !each.hidden);
      const next = shown[(shown.indexOf(tab) + (event.key === "ArrowRight" ? 1 : shown.length - 1)) % shown.length];
      event.preventDefault();
      event.stopPropagation();
      if (next) open(root, next);
    });
  }
}

// ---- Interface settings. ----

function readUi(text: string): Ui {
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

function saveUi(): void {
  app.ui.binds = changedBinds();
  void bridge.setUiSettings(JSON.stringify(app.ui)).catch(fail);
}

/** True for this run once the user agreed to show the pictures of the files. */
let mediaRevealed = false;
const picturesAllowed = () => app.ui.thumbnails || mediaRevealed;

function setView(browser: Browser, view: View): void {
  const apply = () => {
    app.ui.views[browser] = view;
    saveUi();
    render();
  };
  // The list shows names only. The other views show the pictures of the
  // files, so they ask first, unless the user said not to.
  if (view === "list" || picturesAllowed()) apply();
  else askReveal(view, apply);
}

/** Warns that a view shows the pictures of the recordings and screenshots. */
function askReveal(view: View, then: () => void): void {
  openDialog(
    "Show previews?",
    (body) => {
      const always = h("input", { type: "checkbox", id: "reveal-always" });
      const show = h("button", { className: "button go", type: "submit", textContent: "Show previews", id: "reveal-yes" });
      body.append(
        h("p", { textContent: view === "thumbs" ? "The thumbnail view shows a picture of every screenshot and video in the list." : "The details view shows a tiny 8 × 8 sketch of every screenshot and video: its colours, not its content." }),
        h("p", { className: "hint", textContent: "Anyone who can see your screen will see them. The list view shows names only." }),
        h("label", { className: "check" }, always, h("span", { textContent: " Don't ask again" })),
        h("div", { className: "buttons" }, closeButton("Keep list"), show),
      );
    },
    () => {
      dialog.close();
      mediaRevealed = true;
      if ((document.getElementById("reveal-always") as HTMLInputElement | null)?.checked) app.ui.thumbnails = true;
      then();
    },
  );
  $("reveal-yes").focus();
}

// ---- Routes. ----

const hashes: Record<string, Route> = { audio: "audio", video: "video", screenshot: "screenshot" };
const isRecorder = (route: Route): route is Recorder => route === "audio" || route === "video";

function readRoute(): Route {
  return hashes[location.hash.replace(/^#\/?/, "")] ?? "home";
}

function go(route: Route): void {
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
const windows = { label: bridge.windowLabel, views: {} as Record<string, WindowView> };
const inScreenWindow = () => windows.label.startsWith("screen-");

/**
 * True when this window acts for a screen: the screen window that shows it,
 * else any other window that shows it, else the main window.
 */
function owns(route: Route): boolean {
  if (bridge.demo) return true;
  const showing = Object.keys(windows.views)
    .filter((label) => windows.views[label]?.route === route)
    .sort();
  return (showing.find((label) => label.startsWith("screen-")) ?? showing[0] ?? "main") === windows.label;
}

/** True when the main action opens a screen in a window of its own. */
function opensWindow(route: Route): boolean {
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
function viewing(route: Route): { name: string; path: string; detail: string } {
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
function reportView(): void {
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
function openScreen(route: Route, how: OpenHow = "auto", start = false): void {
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

async function refreshFiles(mode: Mode): Promise<void> {
  try {
    app.files[mode] = await bridge.files(mode);
  } catch (error) {
    fail(error);
  }
  if (mode === "screenshot" && !app.files.screenshot.some((file) => file.path === app.shots.picked)) app.shots.picked = null;
  render();
}

async function enter(route: Route): Promise<void> {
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

// ---- Recording. Audio and video run independently. ----

const active = (mode: Recorder) => app.rec[mode].phase !== "idle";
const live = (mode: Recorder) => app.rec[mode].phase === "rec" || app.rec[mode].phase === "paused";
/** A recording that can be saved, cancelled, or discarded. */
const stoppable = (mode: Recorder) => live(mode) || app.rec[mode].phase === "starting" || app.rec[mode].phase === "countdown";

function elapsed(mode: Recorder): number {
  const rec = app.rec[mode];
  if (mode === "audio") return rec.seconds;
  return rec.banked + (rec.phase === "rec" ? (performance.now() - rec.since) / 1000 : 0);
}

/** The mode that a recording command acts on: this screen, or the one recording. */
function target(): Recorder | null {
  if (isRecorder(app.route)) return app.route;
  const running = recorders.filter(active);
  return running.length === 1 ? running[0]! : null;
}

/** Empties the state of one mode before a new recording. */
function resetRecording(mode: Recorder): void {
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
async function startRecording(mode: Recorder, sources?: string[]): Promise<void> {
  if (active(mode)) return;
  resetRecording(mode);
  app.rec[mode].phase = "starting";
  if (mode === "audio") app.saves = [];
  say("");
  render();
  const { monitor, fps, region, useRegion } = app.video;
  try {
    if (mode === "video") {
      // The layers and the quality of the profile go with the recording.
      const scene = await sceneForRecording();
      try {
        await bridge.setVideoScene(scene.png, scene.bitrate, scene.dynamic);
        // The live sources (camera, video, clock…) are drawn in while it records.
        await scene.start();
      } catch (error) {
        say(`Recording without layers: ${reason(error)}`, "bad");
      }
    }
    const path = await bridge.startRecording(mode, mode === "video" ? { monitor, fps, region: useRegion ? region : null, captureCursor: captureCursor() } : sources?.length ? { sources } : {});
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

async function togglePause(mode: Recorder | null = target()): Promise<void> {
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

async function stopRecording(mode: Recorder | null = target()): Promise<void> {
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
function askDiscard(mode: Recorder | null = target()): void {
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
  openDialog(
    "Discard",
    (body) => {
      const sure = h("button", { className: "button go", type: "submit", textContent: "Discard", id: "discard-yes" });
      body.append(
        h("p", { textContent: `${modeNames[mode]} · ${clock(elapsed(mode))}` }),
        h("div", { className: "buttons" }, closeButton("Cancel"), sure),
      );
    },
    () => void discard(),
  );
  $("discard-yes").focus();
}

function recordOrPause(): void {
  if (!isRecorder(app.route)) return;
  if (!active(app.route)) void startRecording(app.route);
  else void togglePause(app.route);
}

/** The backend announces every start, also one from a hotkey or the tray. */
function onStarting(mode: Recorder, path: string, countdown: number): void {
  resetRecording(mode);
  const rec = app.rec[mode];
  rec.file = path;
  rec.countdown = countdown;
  rec.phase = countdown > 0 ? "countdown" : "starting";
  if (mode === "audio") app.saves = [];
  // The timeline shows where the take will land.
  // Only the window that owns the video screen marks the timeline.
  if (mode === "video" && owns("video")) takeStarting();
  render();
}

function onStarted(mode: Recorder, facts: string): void {
  const rec = app.rec[mode];
  rec.facts = facts;
  if (rec.phase !== "paused" && rec.phase !== "saving") {
    rec.phase = "rec";
    rec.since = performance.now();
  }
  if (!rec.startedAt) rec.startedAt = Date.now();
  render();
}

function onStopped(mode: Recorder, update: Stopped): void {
  const before = app.rec[mode];
  // A start from a hotkey or the tray that failed: there is no recording to end.
  if (before.phase === "idle" && update.error) {
    say(`Recording failed: ${update.error}`, "bad");
    return;
  }
  const path = update.path ?? before.file;
  app.rec[mode] = idleRec();
  if (mode === "audio") {
    app.bands = [];
    if (update.discarded) app.saves = [];
  }
  // A discard that could not delete leaves its files, so the path stays a link.
  if (update.error && before.discarding) say(`Discard failed: ${update.error}`, "bad");
  else if (update.error) say(`Recording failed: ${update.error}`, "bad");
  else if (update.discarded) say("Discarded");
  else if (update.file) say(`Saved ${update.file}`, "good", path || undefined);
  // A finished audio recording is selected in the Files page; the panel stays
  // on the page the user chose (the take is already a track above).
  if (mode === "audio" && !update.error && !update.discarded) {
    const newest = app.saves[app.saves.length - 1];
    if (newest) app.picked.audio = newest.path;
  }
  render();
  // A finished take goes to the Recordings bin and onto the timeline of the project.
  if (mode === "video") {
    // One window puts the take on the timeline and saves the project.
    if (!update.error && !update.discarded && path && owns("video")) void takeFinished(path);
    else takeCancelled();
  }
  void refreshFiles(mode);
}

function onSound(update: SoundUpdate): void {
  const rec = app.rec.audio;
  switch (update.kind) {
    case "starting":
      onStarting("audio", update.path, update.countdown);
      break;
    case "countdown":
      rec.phase = "countdown";
      rec.countdown = update.seconds;
      render();
      break;
    case "started":
      traces.left.setRate(update.sampleRate);
      traces.right.setRate(update.sampleRate);
      mixTrace.setRate(update.sampleRate);
      onStarted("audio", `MP3 ${Math.round(update.bitrate / 1000)} kbps ${update.sampleRate / 1000} kHz`);
      break;
    case "block":
      traces.left.push(update.left);
      traces.right.push(update.right);
      mixTrace.push([Math.min(update.left[0], update.right[0]), Math.max(update.left[1], update.right[1])]);
      // The video timeline takes its audio from the video recorder's own "block".
      app.bands = update.bands;
      rec.seconds = update.seconds;
      break;
    case "finalizing":
      rec.phase = "saving";
      render();
      break;
    case "saved":
      app.saves.push({ name: update.name, path: update.path, clip: update.clip, seconds: update.seconds, editable: update.editable, at: Date.now() });
      if (update.clip) say(`Clip ${update.name}`, "good", update.path);
      render();
      break;
    case "notice":
      say(update.text);
      break;
    case "stopped":
      onStopped("audio", update);
      break;
  }
  // The audio workspace records into its tracks from the same updates, in
  // the one window that owns the audio screen.
  if (owns("audio")) workspaceSound(update);
}

/** Asks for a name and cuts the audio since the last file into a clip. */
function openClipName(): void {
  if (!live("audio")) return;
  const count = app.saves.filter((save) => save.clip).length + 1;
  const input = h("input", { type: "text", id: "clip-name", value: `clip-${count}`, spellcheck: false });
  const problem = h("p", { className: "problem" });
  const send = async () => {
    try {
      await bridge.saveClip(input.value);
      dialog.close();
    } catch (error) {
      problem.textContent = reason(error);
    }
  };
  openDialog(
    "Clip",
    (body) => {
      body.append(
        h("div", { className: "field" }, h("label", { htmlFor: input.id, textContent: "Name" }), input),
        problem,
        h("div", { className: "buttons" }, closeButton("Cancel"), h("button", { className: "button save", type: "submit", textContent: "Create clip" })),
      );
    },
    () => void send(),
  );
  input.select();
}

function onVideo(update: VideoUpdate): void {
  const rec = app.rec.video;
  switch (update.kind) {
    case "starting":
      // The preview follows what the recording captures.
      if (app.monitors.some((monitor) => monitor.index === update.monitor)) app.video.monitor = update.monitor;
      app.video.useRegion = update.region !== null;
      if (update.region) app.video.region = update.region;
      onStarting("video", update.path, update.countdown);
      break;
    case "countdown":
      rec.phase = "countdown";
      rec.countdown = update.seconds;
      render();
      break;
    case "started":
      onStarted("video", `${update.width}x${update.height} ${update.fps} fps H.264 AAC`);
      break;
    case "block":
      // The video recorder's own sound, for the audio track of its timeline.
      tapeAudio(update.left, update.right);
      break;
    case "finalizing":
      rec.phase = "saving";
      render();
      break;
    case "notice":
      say(update.text);
      break;
    case "stopped":
      onStopped("video", update);
      break;
  }
}

/** The part of the desktop that the next video records. */
function sourceBox(): Region | null {
  const video = app.video;
  if (video.useRegion && video.region) return video.region;
  return app.monitors.find((one) => one.index === video.monitor) ?? null;
}

/** Opens the region selector of the desktop and takes its answer as the source. */
async function pickRegion(): Promise<void> {
  if (active("video")) return;
  try {
    const region = await bridge.selectRegion();
    if (!region) return;
    app.video.region = region;
    app.video.useRegion = true;
    app.video.picture?.close();
    app.video.picture = null;
    render();
  } catch (error) {
    fail(error);
  }
}

/**
 * Shows the source as it looks now. This runs while the screen capture
 * screen shows the live picture, with or without a recording.
 */
async function pollPicture(): Promise<void> {
  const video = app.video;
  // A region shows inside its monitor, so the viewer can draw it in place.
  const box = previewBox();
  if (video.polling || !box || app.route !== "video" || !liveViewer() || document.hidden) return;
  video.polling = true;
  let problem = "";
  try {
    const { left, top, width, height } = box;
    const picture = await createImageBitmap(await bridge.monitorPreview({ left, top, width, height }));
    if (previewBox() === box) {
      video.picture?.close();
      video.picture = picture;
    } else picture.close();
  } catch (error) {
    problem = reason(error);
  }
  if (problem !== video.problem) {
    video.problem = problem;
    const empty = $("desktop-empty");
    empty.textContent = problem;
    empty.hidden = !problem || !liveViewer();
  }
  video.polling = false;
}

// ---- Screenshots. ----

const captures: { kind: CaptureKind; name: string; short: string; hotkey?: HotkeyId }[] = [
  { kind: "region", name: "Region", short: "Region", hotkey: "region" },
  { kind: "fullscreen", name: "Fullscreen", short: "Fullscreen", hotkey: "fullscreen" },
  { kind: "window", name: "Active window", short: "Window", hotkey: "window" },
  { kind: "monitor", name: "Active monitor", short: "Monitor" },
  { kind: "last", name: "Last region", short: "Last region" },
];

/** The keys of one global hotkey, while it is on. */
function hotkeyKeys(id: HotkeyId | undefined): string {
  const hotkey = app.snapshot?.hotkeys.find((one) => one.id === id);
  return hotkey?.enabled ? hotkey.keys : "";
}

/** The kind of the last capture: the big capture button takes it again. */
let shotKind: CaptureKind = (() => {
  try {
    const saved = localStorage.getItem("record.shotKind");
    return captures.find((item) => item.kind === saved)?.kind ?? "region";
  } catch {
    return "region";
  }
})();

async function capture(kind: CaptureKind, delayed = false): Promise<void> {
  if (app.shots.busy) return;
  if (kind !== shotKind) {
    shotKind = kind;
    try {
      localStorage.setItem("record.shotKind", kind);
    } catch {
      // The choice lasts for this run only.
    }
    render();
  }
  try {
    await bridge.capture(kind, delayed);
  } catch (error) {
    fail(error);
  }
}

async function toggleAuto(): Promise<void> {
  try {
    await bridge.toggleAuto();
  } catch (error) {
    fail(error);
  }
}

function onShot(update: ShotUpdate): void {
  const shots = app.shots;
  switch (update.kind) {
    case "capturing":
      shots.busy = true;
      say("Capturing");
      break;
    case "finished": {
      shots.busy = false;
      const parts = [update.file ? `Saved ${update.file}` : "Copied", `${update.width}x${update.height}`];
      if (update.url) parts.splice(0, 2, `Uploaded ${update.url}`, update.copied ? "link copied" : "");
      else if (update.copied && update.file) parts.push("copied");
      if (update.hdrNits !== null) parts.push(`HDR at ${Math.round(update.hdrNits)} nits`);
      const linked = !update.error && !update.url && update.file && update.path;
      if (update.error) parts.unshift(update.error);
      say(parts.filter(Boolean).join(" · "), update.error ? "bad" : "good", linked ? (update.path ?? undefined) : undefined);
      shots.last = { path: update.path, text: parts.filter(Boolean).join(" · "), bad: Boolean(update.error), url: update.url, at: Date.now() };
      if (update.path) {
        const path = update.path;
        shots.meta.set(path, { width: update.width, height: update.height, url: update.url, hdrNits: update.hdrNits, copied: update.copied });
        // The new shot shows at once: selected, in the browser and in the
        // preview, before the folder has been read again.
        shots.picked = path;
        shots.fresh = path;
        const listed = app.files.screenshot.find((file) => file.path === path);
        if (listed) listed.modifiedMs = Date.now();
        else app.files.screenshot.unshift({ name: update.file ?? baseName(path), path, ageSeconds: 0, modifiedMs: Date.now(), sizeBytes: 0 });
        // An edited file keeps its name, so the picture must load again.
        forgetThumbnail(path);
        if (app.ui.editAfterCapture && !update.error && owns("screenshot")) editShot(path);
      }
      shots.shown = "";
      void refreshFiles("screenshot");
      break;
    }
    case "cancelled":
      shots.busy = false;
      say("Cancelled");
      break;
    case "failed":
      shots.busy = false;
      say(`Capture failed: ${update.error}`, "bad");
      break;
    case "auto":
      if (app.snapshot) app.snapshot.autoActive = update.active;
      say(update.active ? `Auto capture every ${number(app.snapshot?.intervalSeconds ?? 0)} s` : "Auto capture stopped");
      break;
  }
  render();
}

/** The selected screenshot, or the newest one. */
function pickedShot(): FileEntry | undefined {
  const files = app.files.screenshot;
  return files.find((file) => file.path === app.shots.picked) ?? files[0];
}

/** Opens a screenshot in the image editor. A saved edit is shown and selected. */
function editShot(path: string): void {
  openImageEditor(path, {
    bridge,
    say: (text, tone = "") => say(text, tone),
    onSaved: (written) => {
      forgetThumbnail(written);
      if (app.shots.shown === written) app.shots.shown = "";
      app.shots.picked = written;
      void refreshFiles("screenshot").then(() => render());
    },
  });
}

/** Opens a recording as the project of the audio workspace. */
function editAudio(path: string): void {
  if (app.route !== "audio") go("audio");
  openInWorkspace(path);
}

/** The count on the Mixer tab: how many sources the recordings take. */
function mixCount(): string {
  const count = mixSourceCount();
  return count === null ? "" : String(count);
}

/** What the audio workspace asks of the program. */
/** What the audio workspace has open: its name, its path ("" when new), and whether it has unsaved changes. */
let audioViewing: { name: string; path: string; dirty: boolean } | null = null;
/** The file the audio screen shows, for the window title and the Activity panel. */
export function viewingAudio(): typeof audioViewing {
  return audioViewing;
}

function startWorkspace(): void {
  // The mixer first: the workspace shows its summary on the setup button.
  setupMixer(bridge, (text, tone = "") => say(text, tone));
  $("audio-mixer").append(mixerPanel());
  onMixChange(() => {
    if (app.route === "audio") $("audio-mixer-count").textContent = mixCount();
  });
  setupAudioGrip();
  setupWorkspace(
    $("aw"),
    {
      bridge,
      say: (text, tone = "") => say(text, tone),
      phase: () => app.rec.audio.phase,
      startRecording: () => void startRecording("audio"),
      stopRecording: () => void stopRecording("audio"),
      togglePause: () => void togglePause("audio"),
      clip: openClipName,
      saved: (written) => {
        app.picked.audio = written;
        void refreshFiles("audio").then(() => render());
      },
      openDock: (pane) => openDockPane("audio-dock", "audio", pane),
      appMenu: (name) => menuEntries(name, true),
      pickedFile: () => app.picked.audio,
      openSettings,
      audioFolder: () => app.snapshot?.audioFolder ?? "",
      videoFolder: () => app.snapshot?.videoFolder ?? "",
      // What the audio workspace has open, for the window title and the Activity panel:
      // kept here, and sent as a `record:viewing` event to whoever shows it.
      onViewing: (name, path, dirty) => {
        audioViewing = { name, path, dirty };
        window.dispatchEvent(new CustomEvent("record:viewing", { detail: { screen: "audio", name, path, dirty } }));
      },
    },
    { effects: $("aw-effects"), history: $("aw-history"), chain: $("aw-chain"), chainCount: $("aw-chain-count") },
  );
}

/** Loads the selected screenshot and draws it, or a stand-in when there is no picture. */
async function showShot(): Promise<void> {
  const shots = app.shots;
  const file = pickedShot();
  const canvas = $<HTMLCanvasElement>("shot");
  $("shot-empty").hidden = Boolean(file);
  if (!file) {
    shots.shown = "";
    shots.bitmap = null;
    draw.contain(canvas, null, 0, 0);
    return;
  }
  if (shots.shown !== file.path) {
    shots.shown = file.path;
    shots.bitmap = null;
    try {
      const blob = await bridge.picture(file.path);
      const bitmap = blob ? await createImageBitmap(blob) : null;
      if (shots.shown !== file.path) return;
      shots.bitmap = bitmap;
    } catch (error) {
      if (shots.shown === file.path) fail(error);
    }
    if (app.route === "screenshot") renderShotInfo();
  }
  if (shots.bitmap) draw.contain(canvas, shots.bitmap, shots.bitmap.width, shots.bitmap.height);
  else draw.standInShot(canvas, app.files.screenshot.length - app.files.screenshot.indexOf(file));
}

async function withShot(action: (path: string) => Promise<void>, done: string): Promise<void> {
  const file = pickedShot();
  if (!file) return;
  try {
    await action(file.path);
    if (done) say(done.replace("{}", file.name), "good");
  } catch (error) {
    fail(error);
  }
}

/** Copies the upload link of a screenshot. */
function copyLink(url: string): void {
  navigator.clipboard.writeText(url).then(
    () => say(`Copied ${url}`, "good"),
    (error: unknown) => fail(error),
  );
}

/** The paths of the screenshots as the browser shows them. */
function shotOrder(): string[] {
  return [...$("screenshot-files").querySelectorAll<HTMLElement>("button.file")].map((button) => button.dataset.path ?? "");
}

/** Moves the selection one screenshot up or down, in the order of the browser. */
function stepShot(by: number): void {
  const order = shotOrder();
  const at = order.indexOf(pickedShot()?.path ?? "");
  const next = order[at + by];
  if (at < 0 || !next) return;
  app.shots.picked = next;
  render();
}

// ---- Settings that change through the bridge. ----

async function change(request: Promise<Snapshot>): Promise<boolean> {
  try {
    app.snapshot = await request;
    render();
    return true;
  } catch (error) {
    fail(error);
    return false;
  }
}

function toggleFlag(name: Flag): void {
  const snapshot = app.snapshot;
  if (!snapshot) return;
  if (name === "upload" && !snapshot.upload && !snapshot.destination) {
    openDestinations();
    return;
  }
  void change(bridge.setFlag(name, !snapshot[name]));
}

function folderOf(route: Route): string {
  const snapshot = app.snapshot;
  if (!snapshot || route === "home") return "";
  return route === "audio" ? snapshot.audioFolder : route === "video" ? snapshot.videoFolder : snapshot.folder;
}

async function openFolder(): Promise<void> {
  if (app.route === "home") return;
  try {
    await bridge.openFolder(app.route);
  } catch (error) {
    fail(error);
  }
}

/** The click on the path of the status bar: the recording, or the folder. */
function openOutput(): void {
  const route = app.route;
  if (isRecorder(route) && active(route) && app.rec[route].file) void bridge.reveal(app.rec[route].file).catch(fail);
  else void openFolder();
}

// ---- Files. ----

const toItem = (file: FileEntry): Item => ({ path: file.path, name: file.name, modifiedMs: file.modifiedMs, sizeBytes: file.sizeBytes });

const reveal = (path: string) => void bridge.reveal(path).catch(fail);

/** Moves one listed file to the Recycle Bin. */
async function removeFile(path: string): Promise<void> {
  try {
    await bridge.deleteFile(path);
    if (kindOf(path) === "video") mediaRemoved(path);
  } catch (error) {
    fail(error);
    return;
  }
  forgetThumbnail(path);
  app.saves = app.saves.filter((save) => save.path !== path);
  for (const name of ["recent", "audio"] as const) if (app.picked[name] === path) app.picked[name] = null;
  const files = app.files.screenshot;
  const at = files.findIndex((file) => file.path === path);
  if (at >= 0 && pickedShot()?.path === path) {
    // The next screenshot in the list takes the place of the deleted one.
    app.shots.picked = files[at + 1]?.path ?? files[at - 1]?.path ?? null;
  }
  app.shots.meta.delete(path);
  say(`Deleted ${baseName(path)}`);
  void refreshFiles(kindOf(path));
}

/** Asks before a file goes to the Recycle Bin. Shift+Delete does not ask. */
function askRemove(path: string): void {
  openDialog(
    "Delete",
    (body) => {
      const sure = h("button", { className: "button go", type: "submit", textContent: "Delete", id: "delete-yes" });
      body.append(
        h("p", { textContent: baseName(path) }),
        h("p", { className: "hint", textContent: "The file goes to the Recycle Bin. Shift+Delete skips this question." }),
        h("div", { className: "buttons" }, closeButton("Cancel"), sure),
      );
    },
    () => {
      dialog.close();
      void removeFile(path);
    },
  );
  $("delete-yes").focus();
}

/** The buttons that every browser has for its selected file. */
function fileActions(path: string | null, more: Action[] = []): Action[] {
  return [
    ...more,
    { id: "reveal", label: "Show in folder", icon: lineIcons.folder, enabled: path !== null, run: () => path && reveal(path) },
    { id: "folder", label: "Open folder", icon: fileIcons.openFolder, enabled: app.route !== "home", keys: keysOf("openFolder"), run: () => void openFolder() },
    { id: "delete", label: "Delete", icon: lineIcons.trash, enabled: path !== null, keys: "Delete", run: () => path && askRemove(path) },
  ];
}

function browser(
  name: Browser,
  items: Item[],
  selected: string | null,
  empty: string,
  select: (item: Item) => void,
  open: (item: Item) => void,
  more: Partial<BrowserOptions> = {},
): void {
  const view = app.ui.views[name];
  renderBrowser($(name === "recent" ? "recent" : `${name}-files`), {
    items,
    selected,
    view,
    // Pictures show only after the user agreed to them, and never in the list.
    thumbnails: view !== "list" && picturesAllowed(),
    empty,
    thumbnail: bridge.thumbnail,
    select,
    open,
    remove: (item, now) => (now ? void removeFile(item.path) : askRemove(item.path)),
    // A selection in the media pool opens the video in the editor.
    selectOnMove: name !== "video",
    ...more,
  });
}

// ---- Rendering. ----

const stateLabels: Record<Phase, string> = { idle: "○ Ready", starting: "○ Starting", countdown: "○ Starts in", rec: "● Recording", paused: "● Paused", saving: "○ Saving" };
const modeNames: Record<Recorder, string> = { audio: "System audio", video: "Screen capture" };
const routeNames: Record<Route, string> = { home: "Home", audio: "System audio", video: "Screen capture", screenshot: "Screenshot" };

function stateText(mode: Recorder): string {
  const rec = app.rec[mode];
  const label = stateLabels[rec.phase].toUpperCase();
  return rec.phase === "countdown" ? `${label} ${rec.countdown}` : label;
}

/** Short names of the screens, for the screen button of the title bar. */
const navNames: Record<Route, string> = { home: "Home", audio: "Audio", video: "Video", screenshot: "Screenshot" };

function renderTabs(): void {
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
function badgeOf(route: Route): { text: string; tone: string } | null {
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
function renderBadges(): void {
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
}

const timeOfDay = (at: number) => new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });

/** What the next recording of a mode will be, while nothing records. */
function readyFacts(mode: Recorder): string {
  if (mode === "audio") return "MP3 320 kbps · what the speakers play";
  const box = sourceBox();
  return box ? `${box.width}x${box.height} ${app.video.fps} fps H.264 AAC` : `${app.video.fps} fps H.264 AAC`;
}

/** What happens to a screenshot after it is taken, in a few words. */
function afterFacts(): string {
  const snapshot = app.snapshot;
  if (!snapshot) return "";
  const after = [snapshot.copy && "copy", snapshot.save && `save ${snapshot.format}`, snapshot.upload && `upload to ${snapshot.destination ?? "none"}`, app.ui.editAfterCapture && "edit"].filter(Boolean).join(" + ");
  return after || "nothing";
}

/** The activity button and its panel: every recording that runs, with its controls, the screenshots, and the recent events. */
function renderActivity(): void {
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

function clearEvents(): void {
  events.list = [];
  renderActivity();
}

function closeActivity(): void {
  if (!app.activityOpen) return;
  app.activityOpen = false;
  renderActivity();
}

function toggleActivity(): void {
  app.activityOpen = !app.activityOpen;
  closeMenus();
  renderActivity();
  if (app.activityOpen) $("activity").focus();
}

/** Opens one page of a dock, and the dock itself when it is folded. */
function openDockPane(rootId: string, key: string, pane: string): void {
  docks[key] = pane;
  try {
    localStorage.setItem("record.docks", JSON.stringify(docks));
  } catch {
    // The choice lasts for this run only.
  }
  if (folded(rootId)) setFolded(rootId, false);
  else render();
}

interface Step {
  id: string;
  label: string;
  on: boolean;
  title: string;
  run: () => void;
}

/** The steps of a screen, in order: make the recording first, then edit it. */
function steps(list: Step[]): HTMLElement {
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
function roundButton(id: string, className: string, icon: string, title: string, enabled: boolean, action: () => void): HTMLButtonElement {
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
function renderTransport(mode: Recorder): void {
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

const deckSvg = (body: string, solid = false) =>
  `<svg class="deck-ic${solid ? " solid" : ""}" viewBox="0 0 16 16" aria-hidden="true">${body}</svg>`;
const roundIcons = {
  pause: deckSvg('<path d="M4.5 3h2.5v10H4.5zM9 3h2.5v10H9z"/>', true),
  resume: deckSvg('<path d="M5 2.5l8.5 5.5L5 13.5z"/>', true),
  clip: deckSvg('<circle cx="4.5" cy="4.5" r="2"/><circle cx="4.5" cy="11.5" r="2"/><path d="M6.2 5.6L14 12M6.2 10.4L14 4"/>'),
};

// ---- The panel under the audio tracks. ----

/** The icons of the tabs of the panel under the audio tracks. */
const popIcons = {
  spectrum: deckSvg('<path d="M2.5 13.5v-3M5.5 13.5v-7M8.5 13.5v-9M11.5 13.5v-5M14 13.5v-2"/>'),
  mixer: deckSvg('<path d="M4 2v12M8 2v12M12 2v12"/><path d="M2.5 10h3M6.5 5h3M10.5 8h3"/>'),
  levels: deckSvg('<path d="M3 14V8M6.5 14V4M10 14V6.5M13.5 14V2.5"/>'),
};

/** Lets the top edge of the panel under the audio tracks drag its height. */
function setupAudioGrip(): void {
  const grip = $("audio-grip");
  const view = $("audio");
  const fallback = 250;
  const apply = (height: number) => {
    // Hidden, the screen has no height yet: only the lower limit applies then.
    // The workspace above keeps room for its toolbar, a track, the overview and the selection bar.
    const most = view.clientHeight ? Math.max(180, view.clientHeight - 330) : Infinity;
    const value = Math.round(Math.min(most, Math.max(180, height)));
    view.style.setProperty("--audio-bottom", `${value}px`);
    return value;
  };
  let height = Number(localStorage.getItem("record.audioBottom")) || fallback;
  apply(height);
  const keep = () => {
    try {
      localStorage.setItem("record.audioBottom", String(height));
    } catch {
      // The height lasts for this run only.
    }
  };
  let drag: { y: number; height: number } | null = null;
  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    drag = { y: event.clientY, height: $("audio-dock").getBoundingClientRect().height };
    grip.classList.add("dragging");
  });
  grip.addEventListener("pointermove", (event) => {
    if (drag) height = apply(drag.height + drag.y - event.clientY);
  });
  const end = () => {
    if (!drag) return;
    drag = null;
    grip.classList.remove("dragging");
    keep();
  };
  grip.addEventListener("pointerup", end);
  grip.addEventListener("pointercancel", end);
  grip.addEventListener("dblclick", () => {
    height = apply(fallback);
    keep();
  });
  grip.addEventListener("keydown", (event) => {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    height = apply(height + (event.key === "ArrowUp" ? 20 : -20));
    keep();
  });
}

function renderHome(): void {
  const all = (["audio", "video", "screenshot"] as const)
    .flatMap((mode) => app.files[mode])
    .sort((first, second) => second.modifiedMs - first.modifiedMs)
    .slice(0, 60);
  const picked = all.some((file) => file.path === app.picked.recent) ? app.picked.recent : null;
  app.picked.recent = picked;
  const open = (path: string) => void bridge.openFile(path).catch(fail);
  browser(
    "recent",
    all.map(toItem),
    picked,
    "No files",
    (item) => {
      app.picked.recent = item.path;
      render();
    },
    (item) => open(item.path),
  );
  renderTools(
    $("recent-tools"),
    fileActions(picked, [{ id: "open", label: "Open", icon: lineIcons.open, enabled: picked !== null, run: () => picked && open(picked) }]),
    app.ui.views.recent,
    (view) => setView("recent", view),
  );
  $("card-format").textContent = app.snapshot?.format ?? "PNG";

  // The library at a glance: how much of each there is, and the space it takes.
  const stat = (tone: string, value: string, label: string, title: string) => h("div", { className: `home-stat ${tone}`, title }, h("b", { textContent: value }), h("span", { textContent: label }));
  const count = (mode: "audio" | "video" | "screenshot") => app.files[mode].length;
  const bytes = (["audio", "video", "screenshot"] as const).flatMap((mode) => app.files[mode]).reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0);
  const space = bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(0, Math.round(bytes / 1e6))} MB`;
  $("home-stats").replaceChildren(
    stat("cyan", String(count("audio")), "Audio", "Audio recordings in the audio folder"),
    stat("green", String(count("video")), "Videos", "Videos in the video folder"),
    stat("purple", String(count("screenshot")), "Shots", "Screenshots in the screenshot folder"),
    stat("", space, "On disk", "The space the three folders take"),
  );

  const hotkeys = $("hotkeys");
  hotkeys.replaceChildren();
  renderTools($("hotkeys-tools"), [{ id: "binds", label: "Key binds", icon: lineIcons.keyboard, enabled: true, run: openKeyBinds }], null, () => undefined);
  const snapshot = app.snapshot;
  if (snapshot?.engineError) note(hotkeys, `Screenshot engine failed: ${snapshot.engineError}`);
  for (const hotkey of snapshot?.hotkeys ?? []) hotkeyRow(hotkeys, hotkey);
}

/** Turns one global hotkey on or off. A refusal is kept for its row. */
async function toggleHotkey(hotkey: HotkeyInfo): Promise<string> {
  let problem = "";
  try {
    app.snapshot = await bridge.setHotkeyEnabled(hotkey.id, !hotkey.enabled);
  } catch (error) {
    problem = reason(error);
  }
  app.hotkeyProblem = problem ? { id: hotkey.id, text: problem } : null;
  render();
  return problem;
}

/** One global hotkey as a switch: green when it works, amber when another program holds the keys. */
function hotkeyRow(parent: HTMLElement, hotkey: HotkeyInfo): void {
  const taken = hotkey.enabled && !hotkey.registered;
  const problem = app.hotkeyProblem?.id === hotkey.id ? app.hotkeyProblem.text : "";
  row(parent, {
    id: `hotkey-${hotkey.id}`,
    keys: hotkey.keys,
    name: hotkey.label,
    dot: taken ? "taken" : hotkey.enabled,
    value: taken ? "in use" : "",
    bare: true,
    action: () => void toggleHotkey(hotkey),
  });
  // The reason of a refused change stays under the row.
  if (problem) parent.append(h("p", { className: "note bad", textContent: problem }));
}

/** The session first, newest on top, then the older recordings. */
function audioItems(): Item[] {
  const listed = new Map(app.files.audio.map((file) => [file.path, file]));
  const saves = [...app.saves].reverse().map((save): Item => {
    const file = listed.get(save.path);
    return { path: save.path, name: save.name, modifiedMs: file?.modifiedMs ?? save.at, sizeBytes: file?.sizeBytes ?? null, extra: clock(save.seconds) };
  });
  const session = new Set(saves.map((save) => save.path));
  return [...saves, ...app.files.audio.filter((file) => !session.has(file.path)).map(toItem)];
}

function renderAudio(): void {
  placeMixer();
  renderTransport("audio");
  // The panels that the user shows or hides.
  const view = $("audio");
  view.classList.toggle("scopes-live", active("audio"));

  const items = audioItems();
  const picked = items.some((item) => item.path === app.picked.audio) ? app.picked.audio : null;
  app.picked.audio = picked;
  const save = app.saves.find((one) => one.path === picked);
  $("audio-files-title").textContent = `Recordings · ${items.length}`;
  $("audio-files-count").textContent = String(items.length);
  $("audio-mixer-count").textContent = mixCount();
  renderDock($("audio-dock"), "audio", ["recordings", "mixer", "chain", "levels", "history", "spectrum"], "mixer");
  showWorkspace();
  browser(
    "audio",
    items,
    picked,
    "No recordings",
    (item) => {
      app.picked.audio = item.path;
      render();
    },
    (item) => {
      // A double click opens the recording as the project.
      editAudio(item.path);
    },
    { emptyHint: "Record, and the files show here" },
  );
  renderTools(
    $("audio-tools"),
    fileActions(picked, [
      { id: "edit", label: "Open as the project", icon: lineIcons.edit, enabled: Boolean(picked), run: () => picked && editAudio(picked) },
      { id: "import", label: "Import as a new track", icon: lineIcons.open, enabled: Boolean(picked), run: () => picked && importIntoWorkspace(picked) },
      { id: "trim", label: "Quick trim", icon: lineIcons.trim, enabled: Boolean(save?.editable), run: () => save && void openClipEditor(save) },
    ]),
    app.ui.views.audio,
    (view) => setView("audio", view),
  );
}

/** The page in the place of the viewer: the picture, or the audio sources. */
let pictureView: "viewer" | "audio" = (() => {
  try {
    return localStorage.getItem("record.pictureView") === "audio" ? "audio" : "viewer";
  } catch {
    return "viewer";
  }
})();

/** Puts the one mixer console where it shows: the video Audio sources page, or the audio screen. */
function placeMixer(): void {
  const panel = mixerPanel();
  const target = $(app.route === "video" ? "audio-sources" : "audio-mixer");
  if (panel.parentElement !== target) target.append(panel);
}

/** Shows the picked page of the viewer panel and marks its tab. */
function renderPictureTabs(): void {
  const audio = pictureView === "audio";
  for (const tab of document.querySelectorAll<HTMLElement>(".picture-tabs .dock-tab")) tab.setAttribute("aria-selected", String(tab.dataset.view === pictureView));
  $("audio-sources").hidden = !audio;
  document.querySelector<HTMLElement>("#video .picture > .body.viewer")!.hidden = audio;
  $("video").classList.toggle("sound-page", audio);
  if (audio) placeMixer();
}

function setupPictureTabs(): void {
  const tabs = [...document.querySelectorAll<HTMLButtonElement>(".picture-tabs .dock-tab")];
  const open = (view: "viewer" | "audio") => {
    pictureView = view;
    try {
      localStorage.setItem("record.pictureView", view);
    } catch {
      // The choice lasts for this run.
    }
    render();
  };
  for (const tab of tabs) {
    tab.addEventListener("click", () => open(tab.dataset.view === "audio" ? "audio" : "viewer"));
    tab.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const next = pictureView === "audio" ? "viewer" : "audio";
      open(next);
      tabs.find((one) => one.dataset.view === next)?.focus();
    });
  }
}

function renderVideo(): void {
  renderPictureTabs();
  renderTransport("video");
  const { video } = app;
  // One page: the viewer shows the live screen, a file, or the timeline; the
  // timeline of the project stays under it in every mode.
  const editing = !liveViewer();
  $("video").classList.toggle("editing", editing);
  // The source map, the region, and the output settings.
  renderLiveSide();
  const source = video.useRegion && video.region ? `Region ${video.region.width}x${video.region.height}` : `Display ${video.monitor + 1}`;
  $("picture-title").textContent = editing ? "Viewer" : `Viewer · ${source}`;
  const sourceCount = mixSourceCount();
  $("audio-sources-count").textContent = sourceCount ? String(sourceCount) : "";
  $("desktop-empty").hidden = !video.problem || editing;
  renderDock($("dock"), editing ? "video-edit" : "video-live", editing ? ["inspector", "media", "history"] : ["source", "layers", "output", "media"], editing ? "inspector" : "source");
  // The media pool, the timeline, the inspector and the history draw themselves.
  renderVideoEditor();
}

/**
 * The top bar of the screenshot screen: the steps at the left, and at the
 * right one big capture button that takes the last kind of capture again.
 * The kinds and the timing live in the Capture page of the dock.
 */
function renderShotTransport(blocked: boolean): void {
  const { shots, snapshot } = app;
  const auto = Boolean(snapshot?.autoActive);
  const delay = number(snapshot?.delaySeconds ?? 3);
  const kind = captures.find((item) => item.kind === shotKind) ?? captures[0]!;
  const file = pickedShot();
  const left = h(
    "div",
    { className: "tr-left" },
    steps([
      { id: "step-capture", label: "Capture", on: true, title: "Pick the kind and the timing in the Capture panel", run: () => openDockPane("shot-dock", "screenshot", "capture") },
      { id: "step-edit-shot", label: "Edit", on: false, title: file ? `Draw on ${file.name}` : "Capture a screenshot first", run: () => file && !shots.busy && editShot(file.path) },
    ]),
    h("span", {
      className: "tr-hint",
      textContent: shots.busy ? "Capturing…" : auto ? `Auto capture every ${number(snapshot?.intervalSeconds ?? 5)} s` : `After capture: ${afterFacts()}`,
    }),
  );
  // The kind of the next capture: a click opens the Capture page to change it.
  const pick = h("button", { className: `tr-kind${delayArmed ? " armed" : ""}`, type: "button", title: "Change what the button captures", dataset: { id: "shot-kind" } });
  pick.insertAdjacentHTML("beforeend", shotIcons[kind.kind]);
  pick.append(h("span", { textContent: delayArmed ? `${kind.short} · ${delay} s` : kind.short }));
  pick.addEventListener("click", () => openDockPane("shot-dock", "screenshot", "capture"));
  const keys = hotkeyKeys(kind.hotkey);
  const what = delayArmed ? `Capture ${kind.name.toLowerCase()} after ${delay} s` : `Capture ${kind.name.toLowerCase()}`;
  const big = roundButton("shot-capture", `big capture${shots.busy ? " busy" : ""}`, shotIcons.aperture, keys ? `${what} · ${keys}` : what, !blocked, () => void capture(kind.kind, delayArmed));
  $("transport-shot").replaceChildren(left, h("div", { className: "tr-right" }, pick, big));
}

/** Whether the captures wait the delay first. */
let delayArmed = false;
const shotIcons: Record<CaptureKind | "delay" | "auto" | "aperture", string> = {
  region: deckSvg('<path d="M2 5V2h3M11 2h3v3M14 11v3h-3M5 14H2v-3"/><path d="M5.5 5.5h5v5h-5z" stroke-dasharray="1.5 1.5"/>'),
  fullscreen: deckSvg('<rect x="1.5" y="2" width="13" height="9.5" rx="1"/><path d="M5.5 14.5h5M8 11.5v3M4 6.5V4.5h2.5M12 7V9h-2.5"/>'),
  window: deckSvg('<rect x="2" y="3" width="12" height="10" rx="1"/><path d="M2 6h12"/><path d="M4 4.5h.01M5.7 4.5h.01M7.4 4.5h.01" stroke-width="1.8"/>'),
  monitor: deckSvg('<rect x="1.5" y="2" width="13" height="9.5" rx="1"/><path d="M5.5 14.5h5M8 11.5v3"/><path d="M6.5 4.5l4 2.2-1.8.5-.8 1.8z"/>'),
  last: deckSvg('<path d="M2 5V2h3M11 2h3v3M14 11v3h-3M5 14H2v-3"/><path d="M10.4 9.4A2.6 2.6 0 1 1 10.5 6.4M10.6 4.6v2h-2"/>'),
  delay: deckSvg('<circle cx="8" cy="9" r="5.5"/><path d="M8 6v3l2 1.5M6.5 1.5h3"/>'),
  auto: deckSvg('<path d="M13 6.5A5.5 5.5 0 0 0 3 5M3 2v3h3M3 9.5A5.5 5.5 0 0 0 13 11M13 14v-3h-3"/>'),
  aperture: deckSvg('<circle cx="8" cy="8" r="6"/><path d="M8 2l2.2 5M14 8l-5 2.2M8 14l-2.2-5M2 8l5-2.2"/>'),
};
const afterIcons = {
  copy: deckSvg('<rect x="3.5" y="2.5" width="9" height="11.5" rx="1"/><path d="M6 2.5V1.5h4v1M6 7h4M6 9.5h4M6 12h2"/>'),
  save: deckSvg('<path d="M8 1.5v8M5 6.5l3 3 3-3"/><path d="M2 9.5v4h12v-4"/>'),
  upload: deckSvg('<path d="M4.5 11.5H4a3 3 0 0 1-.4-6A4 4 0 0 1 11.4 5 3 3 0 0 1 12 11.5h-.5"/><path d="M8 14V8M5.8 10L8 7.8 10.2 10"/>'),
  edit: deckSvg('<path d="M2.5 13.5l1-3.2 7.3-7.3 2.2 2.2-7.3 7.3z"/><path d="M9.5 4.3l2.2 2.2"/>'),
  format: deckSvg('<path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3h3"/><path d="M5.5 9h5M5.5 11.5h3"/>'),
  destination: deckSvg('<path d="M6.5 9.5l3-3"/><path d="M7.5 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M8.5 11.5l-1 1A2.5 2.5 0 0 1 4 9l1-1"/>'),
};

interface Opt {
  id: string;
  icon: string;
  name: string;
  sub?: string;
  /** A switch: on or off. Leave it out for an action. */
  on?: boolean;
  value?: string;
  keys?: string;
  /** The choice that the big button takes. */
  current?: boolean;
  off?: boolean;
  title?: string;
  run: () => void;
}

/** One option of a dock page: an icon, a name with a line under it, and a switch, a value or keys. */
function option(parent: HTMLElement, choice: Opt): void {
  const button = h("button", {
    className: `opt${choice.current ? " current" : ""}${choice.on ? " on" : ""}`,
    type: "button",
    disabled: Boolean(choice.off),
    title: choice.title ?? "",
    dataset: { id: choice.id },
  });
  const icon = h("span", { className: "opt-ic" });
  icon.innerHTML = choice.icon;
  button.append(icon, h("span", { className: "opt-text" }, h("span", { className: "opt-name", textContent: choice.name }), choice.sub !== undefined && h("span", { className: "opt-sub", textContent: choice.sub })));
  if (choice.on !== undefined) {
    button.setAttribute("role", "switch");
    button.setAttribute("aria-checked", String(choice.on));
    button.append(h("span", { className: "switch" }, h("i")));
  } else if (choice.value !== undefined) button.append(h("span", { className: "opt-val", textContent: choice.value }));
  else if (choice.keys) button.append(h("kbd", { textContent: choice.keys }));
  else button.append(h("span"));
  if (choice.current) button.setAttribute("aria-current", "true");
  button.addEventListener("click", choice.run);
  parent.append(button);
}

function optionHead(parent: HTMLElement, title: string, hint = ""): void {
  parent.append(h("div", { className: "opt-head" }, h("span", { textContent: title }), hint && h("span", { className: "opt-hint", textContent: hint })));
}

/** The facts of the selected screenshot, over the bottom of the preview. */
function renderShotInfo(): void {
  const { shots } = app;
  const file = pickedShot();
  const info = $("shot-info");
  info.replaceChildren();
  if (!file) return;
  const meta = shots.meta.get(file.path);
  const bitmap = shots.shown === file.path ? shots.bitmap : null;
  const width = meta?.width ?? bitmap?.width ?? 0;
  const height = meta?.height ?? bitmap?.height ?? 0;
  const fact = (label: string, value: Node | string, className = "") =>
    info.append(h("span", { className: `fact ${className}` }, h("span", { className: "label", textContent: label }), value));
  fact("Size", width && height ? `${width}×${height}` : "…");
  if (file.sizeBytes) fact("File", size(file.sizeBytes));
  fact("Format", extension(file.name).toUpperCase() || "image");
  if (meta && meta.hdrNits !== null) fact("HDR", `${Math.round(meta.hdrNits)} nits`, "hdr");
  fact("Taken", h("span", { textContent: stamp(file.modifiedMs), title: ago(file.modifiedMs) }));
  if (meta?.url) {
    const url = meta.url;
    const link = h("button", { className: "link", type: "button", textContent: url, title: "Copy link", dataset: { id: "shot-link" } });
    link.addEventListener("click", () => copyLink(url));
    fact("Link", link, "url");
  }
}

function renderScreenshot(): void {
  const snapshot = app.snapshot;
  const { shots } = app;
  const blocked = shots.busy || Boolean(snapshot?.engineError);
  renderShotTransport(blocked);

  // The Capture page: what to capture, then when.
  const delay = number(snapshot?.delaySeconds ?? 3);
  const interval = number(snapshot?.intervalSeconds ?? 5);
  const auto = Boolean(snapshot?.autoActive);
  const menu = $("capture-menu");
  menu.replaceChildren();
  optionHead(menu, "Capture", "a click captures");
  const subs: Record<CaptureKind, string> = {
    region: "Drag a rectangle on the screen",
    fullscreen: "Every display at once",
    window: "The window in front",
    monitor: "The display under the pointer",
    last: "The same rectangle as last time",
  };
  for (const item of captures) {
    const keys = hotkeyKeys(item.hotkey);
    option(menu, {
      id: `shot-${item.kind}`,
      icon: shotIcons[item.kind],
      name: item.name,
      sub: subs[item.kind],
      keys,
      current: item.kind === shotKind,
      off: blocked,
      title: `${delayArmed ? `${item.name} after ${delay} s` : `Capture ${item.name.toLowerCase()}`}${item.kind === shotKind ? "\nThe big capture button takes this one" : ""}`,
      run: () => void capture(item.kind, delayArmed),
    });
  }
  optionHead(menu, "Timing");
  option(menu, {
    id: "shot-delayed",
    icon: shotIcons.delay,
    name: "Delay",
    sub: delayArmed ? `Each capture waits ${delay} s` : `Wait ${delay} s before a capture`,
    on: delayArmed,
    off: blocked,
    run: () => {
      delayArmed = !delayArmed;
      render();
    },
  });
  option(menu, {
    id: "shot-auto",
    icon: shotIcons.auto,
    name: "Auto capture",
    sub: auto ? `Running · every ${interval} s` : `Capture every ${interval} s`,
    on: auto,
    off: Boolean(snapshot?.engineError),
    run: () => void toggleAuto(),
  });
  if (snapshot?.engineError) note(menu, `Screenshot engine failed: ${snapshot.engineError}`);

  // The After page: what happens to each capture.
  const after = $("after-menu");
  after.replaceChildren();
  if (snapshot) {
    optionHead(after, "After capture");
    option(after, { id: "flag-copy", icon: afterIcons.copy, name: "Copy to clipboard", sub: "Paste it anywhere", on: snapshot.copy, run: () => toggleFlag("copy") });
    option(after, { id: "flag-save", icon: afterIcons.save, name: "Save to folder", sub: snapshot.folder, on: snapshot.save, title: snapshot.folder, run: () => toggleFlag("save") });
    option(after, { id: "flag-upload", icon: afterIcons.upload, name: "Upload", sub: snapshot.destination ? `To ${snapshot.destination}` : "Pick a destination first", on: snapshot.upload, run: () => toggleFlag("upload") });
    option(after, {
      id: "flag-edit",
      icon: afterIcons.edit,
      name: "Open the editor",
      sub: "Draw on each new screenshot",
      on: app.ui.editAfterCapture,
      run: () => {
        app.ui.editAfterCapture = !app.ui.editAfterCapture;
        saveUi();
        render();
      },
    });
    optionHead(after, "File");
    const formats = snapshot.formats.length ? snapshot.formats : [snapshot.format];
    option(after, {
      id: "format",
      icon: afterIcons.format,
      name: "Format",
      sub: "Click for the next one",
      value: snapshot.format,
      run: () => {
        const next = formats[(formats.indexOf(snapshot.format) + 1) % formats.length] ?? snapshot.format;
        if (next !== snapshot.format) void change(bridge.setSetting("format", next));
      },
    });
    option(after, { id: "destination", icon: afterIcons.destination, name: "Upload destination", sub: keysOf("destination"), value: snapshot.destination ?? "none", run: openDestinations });
  }

  // The browser and the preview show the same selection.
  const files = app.files.screenshot;
  const file = pickedShot();
  const picked = file?.path ?? null;
  const open = (path: string) => void bridge.openFile(path).catch(fail);
  const copy = (path: string) => void bridge.copyPicture(path).then(() => say(`Copied ${baseName(path)}`, "good"), fail);
  $("shot-files-title").textContent = `Screenshots · ${files.length}`;
  $("shot-files-count").textContent = String(files.length);
  renderDock($("shot-dock"), "screenshot", ["files", "capture", "after"], "files");
  const region = hotkeyKeys("region");
  browser(
    "screenshot",
    files.map((one) => ({ ...toItem(one), sizeBytes: one.sizeBytes || null })),
    picked,
    "No screenshots yet",
    (item) => {
      shots.picked = item.path;
      render();
    },
    (item) => open(item.path),
    { emptyHint: region ? `Press ${region} or the capture button` : "Press the capture button at the top right" },
  );
  renderTools(
    $("screenshot-tools"),
    fileActions(picked, [
      { id: "open", label: "Open", icon: lineIcons.open, enabled: picked !== null, keys: "Enter", run: () => picked && open(picked) },
      { id: "edit", label: "Edit", icon: lineIcons.edit, enabled: picked !== null && !shots.busy, run: () => picked && editShot(picked) },
      { id: "copy", label: "Copy image", icon: fileIcons.copy, enabled: picked !== null, run: () => picked && copy(picked) },
    ]),
    app.ui.views.screenshot,
    (view) => setView("screenshot", view),
  );

  // The preview: the picture fills the panel; its facts lie over its foot and
  // what to do with it sits in its top edge.
  const preview = $("shot-preview");
  preview.classList.toggle("busy", shots.busy);
  $("preview-title").textContent = file ? file.name : "Preview";
  // The place of the shown screenshot in the order of the browser, which may be sorted.
  const at = shotOrder().indexOf(picked ?? "");
  const url = file ? shots.meta.get(file.path)?.url : null;
  renderTools(
    $("preview-tools"),
    [
      { id: "edit", label: "Edit: draw on the screenshot", icon: lineIcons.edit, enabled: picked !== null && !shots.busy, run: () => picked && editShot(picked) },
      { id: "copy", label: "Copy image", icon: fileIcons.copy, enabled: picked !== null, run: () => void withShot(bridge.copyPicture, "Copied {}") },
      ...(url ? [{ id: "link", label: "Copy link", icon: afterIcons.destination, enabled: true, run: () => copyLink(url) }] : []),
      { id: "open", label: "Open", icon: lineIcons.open, enabled: picked !== null, keys: "Enter", run: () => void withShot(bridge.openFile, "") },
      { id: "reveal", label: "Show in folder", icon: lineIcons.folder, enabled: picked !== null, run: () => void withShot(bridge.reveal, "") },
      { id: "delete", label: "Delete", icon: lineIcons.trash, enabled: picked !== null, keys: "Delete", run: () => picked && askRemove(picked) },
      { id: "newer", label: "Previous", icon: fileIcons.up, enabled: at > 0, run: () => stepShot(-1) },
      { id: "older", label: "Next", icon: fileIcons.down, enabled: at >= 0 && at < files.length - 1, run: () => stepShot(1) },
    ],
    null,
    () => undefined,
  );
  $("preview-count").textContent = files.length ? `${at + 1} / ${files.length}` : "";
  $("shot-empty").replaceChildren(
    h("strong", { textContent: "No screenshots yet" }),
    h("span", { className: "hint", textContent: region ? `${region} captures a region` : "The button at the top right captures one" }),
  );
  renderShotInfo();
  // A new capture flashes the preview once.
  if (shots.fresh && shots.fresh === picked) {
    shots.fresh = "";
    preview.classList.remove("flash");
    void preview.offsetWidth;
    preview.classList.add("flash");
  }
  void showShot();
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

function render(): void {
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

// The drawings of the home cards. The one under the pointer or with the
// keyboard focus moves.
const arts: { id: string; paint: (canvas: HTMLCanvasElement, time?: number) => void }[] = [
  { id: "art-audio", paint: draw.audioArt },
  { id: "art-video", paint: draw.videoArt },
  { id: "art-shot", paint: draw.shotArt },
];
const moving = new Map<string, number>();
const stillness = window.matchMedia("(prefers-reduced-motion: reduce)");

function drawArt(): void {
  for (const art of arts) if (!moving.has(art.id)) art.paint($<HTMLCanvasElement>(art.id));
}

/** Draws what moves: the scopes, the spectrum, the live picture, the clocks. */
function paint(): void {
  requestAnimationFrame(paint);
  if (document.hidden) return;
  const { route } = app;
  const now = performance.now();
  // The meters run wherever they show: on this screen and in the activity panel.
  const running = app.rec.audio.phase === "rec";
  levels.left.update(running ? traces.left.peak(2) : 0, now);
  levels.right.update(running ? traces.right.peak(2) : 0, now);
  const cyan = draw.token("--cyan");
  const green = draw.token("--green");
  sampleTape();
  if (route === "audio") {
    // Only the panels that show are drawn. Without new blocks the bars of
    // the spectrum fall on their own.
    const shows = (id: string) => $(id).offsetParent !== null;
    const meter = workspaceMeter();
    if (meter) draw.miniMeters(meter, [
      { level: levels.left, color: cyan },
      { level: levels.right, color: green },
    ]);
    if (shows("spectrum")) draw.spectrum($<HTMLCanvasElement>("spectrum"), running ? app.bands : [], draw.token("--purple"), now);
    if (shows("meters")) draw.meters($<HTMLCanvasElement>("meters"), [
      { label: "L", level: levels.left, color: cyan },
      { label: "R", level: levels.right, color: green },
    ]);
  } else if (route === "video") {
    if (liveViewer()) paintLive();
    // The take grows on the timeline where it will land.
    if (active("video")) paintTake();
  } else if (route === "home" && moving.size && !stillness.matches) {
    for (const art of arts) {
      const since = moving.get(art.id);
      if (since !== undefined) art.paint($<HTMLCanvasElement>(art.id), (now - since) / 1000 + 0.01);
    }
  }
  const set = (id: string, text: string) => {
    const element = document.getElementById(id);
    if (element && element.textContent !== text) element.textContent = text;
  };
  for (const mode of recorders) {
    if (!active(mode)) continue;
    const text = clock(elapsed(mode));
    set(`clock-${mode}`, text);
    if (live(mode)) set(`activity-clock-${mode}`, text);
    if (app.activityOpen) set(`act-clock-${mode}`, text);
  }
  if (route === "home") renderBadges();
  const small = app.activityOpen ? document.getElementById("act-levels") : null;
  if (small instanceof HTMLCanvasElement) {
    draw.miniMeters(small, [
      { level: levels.left, color: cyan },
      { level: levels.right, color: green },
    ]);
  }
}

// ---- Dialogs. ----

const dialog = $<HTMLDialogElement>("dialog");
let onSubmit: (() => void) | null = null;

function openDialog(title: string, build: (body: HTMLElement) => void, submit: (() => void) | null = null, wide = false): void {
  closeMenus();
  closeActivity();
  $("dialog-title").textContent = title;
  dialog.classList.toggle("wide", wide);
  const body = $("dialog-body");
  body.replaceChildren();
  onSubmit = submit;
  build(body);
  if (!dialog.open) dialog.showModal();
}

function closeButton(label = "Close"): HTMLButtonElement {
  const button = h("button", { className: "button", type: "button", textContent: label });
  button.addEventListener("click", () => dialog.close());
  return button;
}

function openSettings(): void {
  const snapshot = app.snapshot;
  if (!snapshot) return;
  const problem = h("p", { className: "problem" });
  const plain: { name: Setting; label: string; value: string; placeholder?: string }[] = [
    { name: "folder", label: "Screenshot folder", value: snapshot.folder },
    { name: "delaySeconds", label: "Delay (s)", value: number(snapshot.delaySeconds) },
    { name: "intervalSeconds", label: "Auto capture (s)", value: number(snapshot.intervalSeconds) },
    { name: "countdownSeconds", label: "Countdown (s)", value: number(snapshot.countdownSeconds ?? 0) },
    { name: "sdrWhiteNits", label: "HDR white (nits)", value: snapshot.sdrWhiteNits === null ? "" : number(snapshot.sdrWhiteNits), placeholder: "auto" },
  ];
  const fields = plain.map((field) => ({
    ...field,
    input: h("input", { type: "text", value: field.value, placeholder: field.placeholder ?? "", spellcheck: false, id: `setting-${field.name}` }),
  }));
  const format = h("select", { id: "setting-format" }, ...snapshot.formats.map((name) => h("option", { value: name, textContent: name, selected: name === snapshot.format })));
  const save = async () => {
    problem.textContent = "";
    const changes: { name: Setting; label: string; value: string; focus: HTMLElement }[] = fields
      .filter((field) => field.input.value.trim() !== field.value)
      .map((field) => ({ name: field.name, label: field.label, value: field.input.value, focus: field.input }));
    if (format.value !== snapshot.format) changes.push({ name: "format", label: "Format", value: format.value, focus: format });
    for (const one of changes) {
      try {
        app.snapshot = await bridge.setSetting(one.name, one.value);
      } catch (error) {
        problem.textContent = `${one.label}: ${reason(error)}`;
        one.focus.focus();
        render();
        return;
      }
    }
    render();
    dialog.close();
    say("Settings saved", "good");
  };
  const switches = h("div", { className: "rows" });
  const drawSwitches = () => {
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.id;
    switches.replaceChildren();
    const current = app.snapshot;
    if (!current) return;
    const flip = (name: Flag) => async () => {
      try {
        app.snapshot = await bridge.setFlag(name, !current[name]);
        problem.textContent = "";
      } catch (error) {
        problem.textContent = reason(error);
      }
      drawSwitches();
      render();
    };
    const mine = (id: string, name: string, key: "startAudioAtOnce" | "startVideoAtOnce" | "thumbnails" | "screenWindows") =>
      row(switches, {
        id,
        name,
        dot: app.ui[key],
        action: () => {
          app.ui[key] = !app.ui[key];
          if (key === "thumbnails" && !app.ui.thumbnails) {
            mediaRevealed = false;
            forgetThumbnails();
          }
          saveUi();
          drawSwitches();
          render();
        },
      });
    mine("set-audio-at-once", "Record audio starts at once", "startAudioAtOnce");
    mine("set-video-at-once", "Record video starts at once", "startVideoAtOnce");
    mine("set-thumbnails", "Show previews without asking", "thumbnails");
    mine("set-screen-windows", "Open screens in new windows", "screenWindows");
    row(switches, { id: "set-primary", name: "Capture primary monitor", dot: current.primaryMonitor, action: () => void flip("primaryMonitor")() });
    row(switches, { id: "set-tray", name: "Close to tray", dot: current.closeToTray, action: () => void flip("closeToTray")() });
    row(switches, { id: "set-autostart", name: "Start at sign-in", dot: current.autostart, action: () => void flip("autostart")() });
    if (focused) switches.querySelector<HTMLElement>(`[data-id="${CSS.escape(focused)}"]`)?.focus();
  };
  drawSwitches();
  openDialog(
    "Settings",
    (body) => {
      const [folder, ...rest] = fields;
      const line = (label: string, control: HTMLElement) => h("div", { className: "field" }, h("label", { htmlFor: control.id, textContent: label }), control);
      if (folder) body.append(line(folder.label, folder.input));
      body.append(line("Format", format));
      for (const field of rest) body.append(line(field.label, field.input));
      body.append(switches);
      const binds = h("button", { className: "button", type: "button", textContent: "Key binds", id: "settings-binds" });
      binds.addEventListener("click", openKeyBinds);
      const saveButton = h("button", { className: "button save", type: "submit", textContent: "Save" });
      body.append(problem, h("div", { className: "buttons" }, binds, h("span", { className: "spacer" }), closeButton("Cancel"), saveButton));
    },
    () => void save(),
  );
}

function openDestinations(): void {
  let keyFor: string | null = null;
  const problem = h("p", { className: "problem" });
  const apply = async (request: Promise<Snapshot>, done: (snapshot: Snapshot) => string) => {
    try {
      app.snapshot = await request;
      render();
      dialog.close();
      say(done(app.snapshot), "good");
    } catch (error) {
      problem.textContent = reason(error);
    }
  };
  const uploadsTo = (snapshot: Snapshot) => `Destination: ${snapshot.destination ?? ""}`;
  const build = (body: HTMLElement) => {
    const snapshot = app.snapshot;
    if (!snapshot) return;
    const list = h("div", { className: "rows" });
    row(list, { id: "dest-off", name: "Off", value: "no upload", selected: !snapshot.upload, action: () => void apply(bridge.selectDestination(null), () => "Upload off") });
    let submit: (() => void) | null = null;
    for (const destination of snapshot.destinations) {
      row(list, {
        id: `dest-${destination.id}`,
        name: destination.name,
        value: destination.note,
        selected: snapshot.upload && snapshot.destination === destination.name,
        action: () => {
          if (destination.keyLabel) {
            keyFor = destination.id;
            problem.textContent = "";
            openDialog("Upload destination", build);
            document.getElementById("dest-key")?.focus();
          } else void apply(bridge.selectDestination(destination.id), uploadsTo);
        },
      });
      if (destination.keyLabel && keyFor === destination.id) {
        const input = h("input", { type: "text", id: "dest-key", spellcheck: false, placeholder: `${destination.name} ${destination.keyLabel}` });
        const send = () => void apply(bridge.saveKey(destination.id, input.value), uploadsTo);
        const save = h("button", { className: "button save", type: "button", textContent: "Save and use" });
        save.addEventListener("click", send);
        submit = send;
        list.append(h("div", { className: "note" }, h("div", { className: "inline" }, input, save), h("p", { textContent: destination.keySource })));
      }
    }
    const path = h("input", { type: "text", id: "dest-import", spellcheck: false, placeholder: ".sxcu path" });
    const importIt = () => void apply(bridge.importUploader(path.value), uploadsTo);
    const importButton = h("button", { className: "button", type: "button", textContent: "Import" });
    importButton.addEventListener("click", importIt);
    onSubmit = () => (document.activeElement === path ? importIt() : submit?.());
    body.append(
      list,
      h("div", { className: "inline" }, path, importButton),
      problem,
      h("div", { className: "buttons" }, closeButton()),
    );
  };
  openDialog("Upload destination", build);
}

/** Ends the wait for new keys in the Key binds dialog. */
let stopListening: (() => void) | null = null;

/**
 * Every global hotkey and every key of the window. A click on the keys
 * waits for the new ones. Escape leaves them as they are.
 */
function openKeyBinds(): void {
  let problem = "";
  /** The bind that waits for keys: `global:` or `window:` and its name. */
  let waiting = "";
  const listen = (id: string, take: (keys: string) => void) => {
    stopListening?.();
    waiting = id;
    problem = "";
    const onDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const keys = comboOf(event);
      if (!keys) return;
      stopListening?.();
      if (keys === "Esc") build();
      else take(keys);
    };
    // Windows sends no key-down for Print Screen, only the key-up.
    const onUp = (event: KeyboardEvent) => {
      if (event.code === "PrintScreen" || event.key === "PrintScreen") onDown(event);
    };
    const onPointer = (event: PointerEvent) => {
      if ((event.target as HTMLElement | null)?.dataset?.id === `bind-${id}`) return;
      stopListening?.();
      build();
    };
    document.addEventListener("keydown", onDown, true);
    document.addEventListener("keyup", onUp, true);
    document.addEventListener("pointerdown", onPointer, true);
    stopListening = () => {
      document.removeEventListener("keydown", onDown, true);
      document.removeEventListener("keyup", onUp, true);
      document.removeEventListener("pointerdown", onPointer, true);
      stopListening = null;
      waiting = "";
    };
    build();
  };
  const keysButton = (id: string, keys: string, take: (keys: string) => void) => {
    const on = waiting === id;
    const button = h("button", { className: `bind${on ? " on" : ""}`, type: "button", textContent: on ? "Press keys" : keys, title: "Change", dataset: { id: `bind-${id}` } });
    button.addEventListener("click", () => {
      if (waiting === id) {
        stopListening?.();
        build();
      } else listen(id, take);
    });
    return button;
  };
  const setGlobal = async (hotkey: HotkeyInfo, keys: string) => {
    const holder = commandFor(keys);
    if (holder) problem = `${keys}: in use by ${commands.find((one) => one.id === holder)?.label ?? holder}`;
    else {
      try {
        app.snapshot = await bridge.setHotkey(hotkey.id, keys);
        app.hotkeyProblem = null;
      } catch (error) {
        problem = `${keys}: ${reason(error)}`;
      }
    }
    render();
    build();
  };
  const setWindow = (command: Command, keys: string) => {
    const global = app.snapshot?.hotkeys.find((one) => one.enabled && sameKeys(one.keys) === sameKeys(keys));
    const holder = global ? null : bind(command, keys);
    if (global) problem = `${keys}: in use by ${global.label}`;
    else if (holder) problem = `${keys}: in use by ${commands.find((one) => one.id === holder)?.label ?? holder}`;
    else saveUi();
    render();
    build();
  };
  const build = () => {
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.id;
    const column = (...children: Child[]) => h("div", { className: "binds" }, ...children);
    const head = (text: string) => h("h3", { textContent: text });
    const global = column(head("Global"));
    for (const hotkey of app.snapshot?.hotkeys ?? []) {
      const taken = hotkey.enabled && !hotkey.registered;
      const toggle = h("button", { className: `dot${taken ? " taken" : hotkey.enabled ? " on" : ""}`, type: "button", textContent: hotkey.enabled ? "●" : "○", title: taken ? "In use" : hotkey.enabled ? "On" : "Off", dataset: { id: `bind-switch-${hotkey.id}` } });
      toggle.setAttribute("role", "switch");
      toggle.setAttribute("aria-checked", String(hotkey.enabled));
      toggle.setAttribute("aria-label", hotkey.label);
      toggle.addEventListener("click", () => {
        void toggleHotkey(hotkey).then((refused) => {
          problem = refused ? `${hotkey.label}: ${refused}` : "";
          build();
        });
      });
      global.append(toggle, h("span", { textContent: hotkey.label }), keysButton(`global:${hotkey.id}`, hotkey.keys, (keys) => void setGlobal(hotkey, keys)));
    }
    const groups = (["Window", "Recording", "Editor"] as const).map((group) => {
      const list = column(head(group));
      for (const command of commands.filter((one) => one.group === group)) {
        list.append(h("span"), h("span", { textContent: command.label }), keysButton(`window:${command.id}`, keysOf(command.id), (keys) => setWindow(command.id, keys)));
      }
      return list;
    });
    const reset = h("button", { className: "button", type: "button", textContent: "Reset to defaults", id: "binds-reset", disabled: !Object.keys(changedBinds()).length });
    reset.addEventListener("click", () => {
      setBinds({});
      problem = "";
      saveUi();
      render();
      build();
    });
    openDialog(
      "Key binds",
      (body) => {
        body.append(
          h("div", { className: "binds-columns" }, h("div", {}, global, groups[0]!), h("div", {}, groups[1]!, groups[2]!)),
          h("p", { className: "problem", textContent: problem }),
          h("div", { className: "buttons" }, reset, h("span", { className: "spacer" }), closeButton()),
        );
      },
      null,
      true,
    );
    if (focused) document.querySelector<HTMLElement>(`#dialog [data-id="${CSS.escape(focused)}"]`)?.focus();
  };
  build();
}

function openAbout(): void {
  openDialog("About record", (body) => {
    body.append(
      h("p", { textContent: `record ${app.snapshot?.version ?? ""}` }),
      h("p", { className: "hint", textContent: "MIT" }),
      h("p", { className: "hint", textContent: "github.com/irbto/record" }),
      h("div", { className: "buttons" }, closeButton()),
    );
  });
}

// ---- Tooltips. ----

/** Keys as the key binds write them, such as Ctrl+Shift+R, F1 or Space. */
const keysPattern = /^(?:(?:Ctrl|Alt|Shift|Win)\+)*(?:[A-Z0-9]|F\d{1,2}|Space|Esc|Enter|Tab|Delete|Backspace|Insert|Home|End|PageUp|PageDown|Left|Right|Up|Down|PrtSc|Pause|Numpad\w+|[,./;'[\]\\=`-])$/;

/**
 * Shows the title of a control in a tooltip of the program after a short
 * rest of the pointer. A title that ends in ` · keys` shows the keys as a
 * key cap, so every shortcut can be found where its control is. The title
 * moves to `data-tip`, so the system shows no second tooltip.
 */
function setupTips(): void {
  const tip = h("div", { className: "tip", hidden: true });
  tip.setAttribute("role", "tooltip");
  document.body.append(tip);
  let owner: HTMLElement | null = null;
  let timer = 0;
  const hide = () => {
    window.clearTimeout(timer);
    tip.hidden = true;
    owner = null;
  };
  const show = (element: HTMLElement) => {
    const text = element.dataset.tip ?? "";
    if (!text || !element.isConnected) return;
    const cut = text.lastIndexOf(" · ");
    const tail = (cut < 0 ? text : text.slice(cut + 3)).trim();
    tip.replaceChildren();
    if (keysPattern.test(tail)) {
      // Only keys: the name of the control goes in front of them.
      const name = cut < 0 ? (element.textContent ?? "").trim() : text.slice(0, cut);
      if (name) tip.append(name);
      tip.append(h("kbd", { textContent: tail }));
    } else tip.append(text);
    // A modal dialog sits above the page, so its tooltips go in it.
    const host = element.closest("dialog") ?? document.body;
    if (tip.parentElement !== host) host.append(tip);
    tip.hidden = false;
    const box = element.getBoundingClientRect();
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    const below = box.bottom + 6;
    const top = below + height > window.innerHeight - 4 ? box.top - height - 6 : below;
    const left = Math.min(window.innerWidth - width - 4, Math.max(4, box.left + box.width / 2 - width / 2));
    tip.style.top = `${Math.round(top)}px`;
    tip.style.left = `${Math.round(left)}px`;
  };
  document.addEventListener("pointerover", (event) => {
    const element = event.target instanceof Element ? event.target.closest<HTMLElement>("[title], [data-tip]") : null;
    if (element === owner) return;
    hide();
    if (!element) return;
    const title = element.getAttribute("title");
    if (title !== null) {
      element.dataset.tip = title;
      element.removeAttribute("title");
      // A control without text keeps its name for a screen reader.
      if (title && !element.hasAttribute("aria-label") && !(element.textContent ?? "").trim()) element.setAttribute("aria-label", title.split(" · ")[0]!);
    }
    owner = element;
    timer = window.setTimeout(() => owner === element && show(element), 450);
  });
  for (const name of ["pointerdown", "keydown", "wheel"] as const) document.addEventListener(name, hide, true);
  document.addEventListener("scroll", hide, true);
  window.addEventListener("blur", hide);
}

// ---- Menus and keys. ----

function menuEntries(menu: string, inner = false): MenuEntry[] {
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

function onKey(event: KeyboardEvent): void {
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

// ---- Start. ----

/**
 * Gives every tab of a dock its icon, which is all the folded strip shows,
 * and every dock its button that folds it to the strip and opens it again.
 */
function decorateDocks(): void {
  const icons: Record<string, string> = {
    source: deckSvg('<rect x="1.5" y="2.5" width="13" height="9" rx="1"/><path d="M5.5 14h5M8 11.5V14"/>'),
    layers: deckSvg('<path d="M8 1.5l6.5 3.5L8 8.5 1.5 5z"/><path d="M1.5 8L8 11.5 14.5 8M1.5 11L8 14.5 14.5 11"/>'),
    output: deckSvg('<path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3h3M8 7v5M6 10l2 2 2-2"/>'),
    inspector: deckSvg('<path d="M2 4h7M12.5 4H14M2 8h2M7 8h7M2 12h9M14 12h0"/><circle cx="10.5" cy="4" r="1.5"/><circle cx="5.5" cy="8" r="1.5"/><circle cx="12.5" cy="12" r="1.5"/>'),
    media: deckSvg('<rect x="1.5" y="3" width="13" height="10" rx="1"/><path d="M4.5 3v10M11.5 3v10M1.5 6.5h3M1.5 9.5h3M11.5 6.5h3M11.5 9.5h3"/>'),
    color: deckSvg('<circle cx="8" cy="8" r="6"/><path d="M8 2a6 6 0 0 1 0 12z" fill="currentColor"/>'),
    files: deckSvg('<rect x="1.5" y="3" width="13" height="10" rx="1"/><path d="M1.5 11l4-4 3 3 2-2 4 4"/><circle cx="11" cy="6" r="1"/>'),
    capture: shotIcons.aperture,
    after: deckSvg('<path d="M2 4h6M2 8h6M2 12h4"/><path d="M9.5 9.5l2 2L15 8"/>'),
    recordings: deckSvg('<path d="M2 8h1M5 5v6M8 2v12M11 5v6M14 8h-1"/>'),
    effects: deckSvg('<path d="M2 13.5l6-6M9.5 2.5v2M13.5 6.5h-2M12.3 3.7l-1.4 1.4M9 6.5l.5.5"/>'),
    history: deckSvg('<path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v2.5H5M8 5v3l2 1.5"/>'),
    spectrum: popIcons.spectrum,
    mixer: popIcons.mixer,
    chain: deckSvg('<path d="M1.5 5h4M9 5h5.5M1.5 11h7M12 11h2.5"/><rect x="5.5" y="3" width="3.5" height="4" rx="1"/><rect x="8.5" y="9" width="3.5" height="4" rx="1"/>'),
    levels: popIcons.levels,
  };
  for (const tab of document.querySelectorAll<HTMLElement>(".dock-tab")) {
    const icon = icons[tab.dataset.pane ?? ""];
    if (icon) tab.insertAdjacentHTML("afterbegin", icon);
  }
  for (const dock of document.querySelectorAll<HTMLElement>(".dock")) {
    const fold = h("button", { className: "dock-fold", type: "button", dataset: { id: `fold-${dock.id}` } });
    fold.innerHTML = deckSvg('<path d="M6 3.5L10.5 8 6 12.5"/>');
    dock.prepend(fold);
  }
}

async function start(): Promise<void> {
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
  $("meters").addEventListener("click", () => {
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
  setupMenus($("menubar"), () => (app.route === "audio" ? workspaceMenuList() : app.route === "video" ? videoMenuNames : ["File", "View", "Capture", "Help"]), (name) => menuEntries(name));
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

void start();

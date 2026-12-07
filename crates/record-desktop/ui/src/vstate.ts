// The state of the video editor that its parts share: the project, the
// selection, the playhead, the viewer, the history, and what the program
// knows of each file. Each part draws itself when told that it is dirty,
// once per animation frame at most.

import type { MenuEntry } from "./menu";
import type { Bridge, MediaItem, VideoProject } from "./types";
import { History, newProject, normalize, scopeOf, tidy, uid } from "./vmodel";

type Child = Node | string | null | false;

/** What the video editor needs from the rest of the interface. */
export interface VHost {
  bridge: Bridge;
  h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> }, ...children: Child[]): HTMLElementTagNameMap[K];
  say(text: string, tone?: "" | "good" | "bad", path?: string): void;
  fail(error: unknown): void;
  openDialog(title: string, build: (body: HTMLElement) => void, submit?: (() => void) | null, wide?: boolean): void;
  closeDialog(): void;
  /** Draws the whole screen again. */
  render(): void;
  /** True while the screen capture screen shows. */
  shown(): boolean;
  videoFolder(): string;
  /** The frame rate the recorder uses. */
  recordingFps(): number;
  /** The phase of the video recorder, and the seconds it has recorded. */
  recording(): { phase: string; seconds: number };
  /** The pictures and the sound of the take that records now. */
  tape(): { thumbs: { t: number; image: CanvasImageSource }[]; audio: { t: number[]; low: number[]; high: number[] } };
  startRecording(): void;
  /** The menus of the program, for the menus of the editor. */
  appMenu(name: string): MenuEntry[];
  openDock(pane: string): void;
  /** True once the user agreed to see pictures of the files. */
  picturesAllowed(): boolean;
  poolView(): "list" | "details" | "thumbs";
  setPoolView(view: "list" | "details" | "thumbs"): void;
  askRemove(path: string): void;
  /** The displays and the region of the recorder, for the Source viewer's capture sources. */
  monitors?(): import("./types").Monitor[];
  region?(): import("./types").Region | null;
  /** Makes a display the live recorder's source. */
  useAsLiveSource?(monitor: number): void;
  /** The audio recorder: its state, and a recording of only some mixer sources. */
  audio?: {
    phase(): string;
    seconds(): number;
    file(): string;
    start(sources: string[]): void;
    stop(): void;
    pause(): void;
  };
  /** Opens a sound file in the audio workspace, to edit it. */
  editAudio?(path: string): void;
  /** True when this window owns the video screen: it alone edits and saves the project. */
  ownsVideo?(): boolean;
  /** Shows the window that owns the video screen. */
  openVideoWindow?(): void;
}

export type ViewerMode = "live" | "source" | "timeline";
export type Tool = "select" | "trim" | "blade";
export type Part = "timeline" | "over" | "viewer" | "inspector" | "pool" | "history" | "chrome" | "clip" | "overview";

export const ed = {
  host: null as unknown as VHost,
  project: newProject("Untitled", 60),
  /** The .recproj of the project. */
  path: null as string | null,
  /** Changes not yet written to the file. */
  dirty: false,
  history: new History(),
  /** The facts of every file the editor has seen. */
  media: new Map<string, MediaItem>(),
  selection: new Set<string>(),
  /** The clip the inspector shows: the last one clicked. */
  focus: null as string | null,
  playhead: 0,
  /** The in and out marks of the timeline. */
  marks: { in: null as number | null, out: null as number | null },
  viewer: "timeline" as ViewerMode,
  /** The file in the source viewer, its time in seconds, and its marks. */
  source: { path: null as string | null, seconds: 0, in: null as number | null, out: null as number | null },
  tool: "select" as Tool,
  snapping: true,
  /** A click selects a clip and its linked sound together. */
  linked: true,
  /** Where a new recording goes: the playhead of V1 and A1, or new tracks. */
  recordTo: "playhead" as "playhead" | "newTrack",
  /** The take that records now: where it will land. */
  take: null as null | { frame: number; newTrack: boolean },
  clipboard: [] as { kind: "video" | "audio"; track: number; clip: import("./types").TimelineClip }[],
  /** The timeline view: the first frame at the left edge, pixels per frame, and the vertical scroll. */
  view: { first: 0, scale: 2, scrollY: 0, width: 800 },
  /** Playback speed: negative plays backwards, 0 stands still. */
  shuttle: 0,
  exporting: "",
  /** Recent projects for the File menu, refreshed in the background. */
  recent: [] as { path: string; name: string; modifiedMs: number }[],
  /** True once a project is open: the last one, or a new one. */
  ready: false,
  /** The property that the keyframe keys act on and the timeline shows. */
  keyed: "opacity" as import("./vkeys").Channel,
  /** A change at the playhead writes a keyframe even where the property has none. */
  autoKey: true,
  /** The control drawn on the viewer for the selected clip. */
  overlay: "transform" as "transform" | "3d" | "crop" | "off",
};

// ---- Drawing on demand. ----

const painters: Partial<Record<Part, () => void>> = {};
const pending = new Set<Part>();
let frame = 0;

export function onPaint(part: Part, paint: () => void): void {
  painters[part] = paint;
}

/** Asks the parts to draw again on the next animation frame. */
export function dirty(...parts: Part[]): void {
  for (const part of parts) pending.add(part);
  if (!frame) frame = requestAnimationFrame(flush);
}

/** Everything that an edit of the project can change. */
export function dirtyAll(): void {
  dirty("timeline", "over", "viewer", "inspector", "pool", "history", "chrome", "clip");
}

function flush(): void {
  frame = 0;
  const parts = [...pending];
  pending.clear();
  if (!ed.host?.shown()) return;
  for (const part of parts) {
    try {
      painters[part]?.();
    } catch (error) {
      console.error(error);
    }
  }
}

// ---- Edits, the history and the autosave. ----

let saveTimer = 0;
const listeners: (() => void)[] = [];
/** Runs after each commit, undo and redo. */
export function onChange(listener: () => void): void {
  listeners.push(listener);
}

/**
 * Runs one edit of the project and keeps it as a step of the history. An
 * edit that answers false, or changes nothing, leaves no step.
 */
export function commit(name: string, edit: (project: VideoProject) => void | boolean, merge = ""): boolean {
  // Only the window that owns the video screen changes the project.
  if (!canEdit()) {
    restore();
    readOnlyNote();
    return false;
  }
  if (edit(ed.project) === false) {
    restore();
    return false;
  }
  tidy(ed.project);
  // The step remembers what it changed, so the History can file it under that clip or track.
  const before = ed.history.steps[ed.history.at];
  const scope = before ? scopeOf(JSON.parse(before.json) as VideoProject, ed.project) : undefined;
  if (!ed.history.push(name, ed.project, merge, scope)) return false;
  changed();
  return true;
}

/** Puts back the project of the current step: after a drag that was cancelled. */
export function restore(): void {
  ed.project = ed.history.current();
  dirtyAll();
}

export function jumpHistory(index: number): void {
  if (!canEdit()) {
    readOnlyNote();
    return;
  }
  const project = ed.history.go(index);
  if (!project) return;
  ed.project = project;
  // The selection keeps the clips that are still there.
  const ids = new Set(project.tracks.flatMap((track) => track.clips.map((clip) => clip.id)));
  for (const id of [...ed.selection]) if (!ids.has(id)) ed.selection.delete(id);
  if (ed.focus && !ids.has(ed.focus)) ed.focus = null;
  changed();
}

export const undo = () => jumpHistory(ed.history.at - 1);
export const redo = () => jumpHistory(ed.history.at + 1);

function changed(): void {
  ed.dirty = true;
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => void save(), 1500);
  for (const listener of listeners) listener();
  dirtyAll();
}

// ---- One writer: the window that owns the video screen. ----

/** True when this window may change and save the project: it owns the video screen. */
export const canEdit = (): boolean => ed.host?.ownsVideo?.() ?? true;

let noted = 0;
function readOnlyNote(): void {
  if (performance.now() - noted < 4000) return;
  noted = performance.now();
  ed.host.say("Read only here: the project is edited in the video window");
}

/** This page, among the windows: a saved project is announced with it, so a window ignores its own news. */
export const instance = uid();
/** The modified time of the file when this window last read or wrote it, in ms. */
let known = 0;

/** The modified time of a project file, from the list of projects; null when it is not listed. */
async function fileTime(path: string): Promise<number | null> {
  try {
    return (await ed.host.bridge.listProjects()).find((one) => one.path === path)?.modifiedMs ?? null;
  } catch {
    return null;
  }
}

let conflictHandler: (() => void) | null = null;
/** Sets what happens when another window wrote the file since this one read it. */
export function onConflict(handler: () => void): void {
  conflictHandler = handler;
}

/** Forgets the time check once: "keep mine" writes over the newer file. */
export function overrideStale(): void {
  known = Number.MAX_SAFE_INTEGER;
}

let saving: Promise<void> | null = null;

/** Writes the project to its file. `ask` lets the program ask for a new place. */
export async function save(ask = false): Promise<boolean> {
  window.clearTimeout(saveTimer);
  if (saving) await saving;
  if (!canEdit()) return true;
  if (!ask && !ed.dirty && ed.path) return true;
  // A file another window wrote since this one read it is not written over.
  if (!ask && ed.path && known) {
    const now = await fileTime(ed.path);
    if (now !== null && now > known + 500) {
      conflictHandler?.();
      return false;
    }
  }
  let ok = true;
  saving = (async () => {
    try {
      const path = await ed.host.bridge.saveProject(ed.project, ask ? null : ed.path);
      if (path !== ed.path) {
        ed.path = path;
        const name = baseName(path).replace(/\.recproj$/i, "");
        if (ask && name && name !== ed.project.name) {
          ed.project.name = name;
          ed.history.steps[ed.history.at]!.json = JSON.stringify(ed.project);
        }
      }
      ed.dirty = false;
      remember();
      void refreshRecent();
      // The time of the file now, and the news for the other windows.
      known = (await fileTime(path)) ?? Date.now();
      void ed.host.bridge.emitProjectSaved({ path, sender: instance, modifiedMs: known }).catch(() => undefined);
    } catch (error) {
      ok = false;
      ed.host.fail(error);
    }
  })();
  await saving;
  saving = null;
  dirty("chrome");
  return ok;
}

/** Takes a project as the one being edited. */
export function adopt(project: VideoProject, path: string | null, step: string): void {
  ed.project = normalize(project);
  ed.path = path;
  ed.dirty = false;
  ed.selection.clear();
  ed.focus = null;
  ed.playhead = 0;
  ed.marks = { in: null, out: null };
  ed.view = { ...ed.view, first: 0, scrollY: 0 };
  ed.history.reset(step, ed.project);
  ed.ready = true;
  known = 0;
  if (path) void fileTime(path).then((time) => (known = time ?? Date.now()));
  remember();
  for (const listener of listeners) listener();
  dirtyAll();
}

export async function refreshRecent(): Promise<void> {
  try {
    ed.recent = (await ed.host.bridge.listProjects()).sort((first, second) => second.modifiedMs - first.modifiedMs);
  } catch {
    ed.recent = [];
  }
}

const lastKey = "record.video.project";

function remember(): void {
  try {
    if (ed.path) localStorage.setItem(lastKey, ed.path);
  } catch {
    // The next start opens a new project.
  }
}

export function lastProject(): string | null {
  try {
    return localStorage.getItem(lastKey);
  } catch {
    return null;
  }
}

export const baseName = (path: string) => path.split(/[\\/]/).pop() ?? path;

// ---- Facts of files. ----

const probing = new Map<string, Promise<MediaItem | null>>();

/** The facts of a file, asked once. Answers null for a file that cannot be read. */
export function probe(path: string): Promise<MediaItem | null> {
  const known = ed.media.get(path);
  if (known) return Promise.resolve(known);
  let request = probing.get(path);
  if (!request) {
    request = ed.host.bridge.probeMedia(path).then(
      (item) => {
        ed.media.set(path, item);
        dirtyAll();
        return item;
      },
      () => null,
    );
    probing.set(path, request);
  }
  return request;
}

export const fps = () => ed.project.fps;

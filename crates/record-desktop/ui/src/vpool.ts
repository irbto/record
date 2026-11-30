// The media pool of the video editor: bins of files the project can use.
// Recordings is the folder the recorder writes to; each folder the user
// added to the project is a bin; Imported holds single files and any file a
// clip uses that no bin lists. A file goes to the timeline by a drag, by a
// double-click into the source viewer, or by the menu of a right-click.

import { renderBrowser, renderTools, type Action, type Item } from "./files";
import { lineIcons } from "./icons";
import { keysOf } from "./keys";
import type { MediaItem } from "./types";
import { sourceLength } from "./vmodel";
import { placeMedia, tc } from "./vops";
import { popMenu } from "./vpop";
import { baseName, commit, dirty, ed, onChange, onPaint, probe } from "./vstate";
import { dragMedia } from "./vtimeline";
import { openSource, setViewer } from "./vviewer";

const IMPORTED = "*imported";

const pool = {
  bin: "",
  lists: new Map<string, MediaItem[] | "loading" | { error: string }>(),
  imported: [] as string[],
  picked: null as string | null,
  query: "",
  /** The project path the imported list belongs to. */
  importedFor: "" as string,
};

const recordingsFolder = () => ed.host.videoFolder();

function binName(key: string): string {
  if (key === IMPORTED) return "Imported";
  if (key === recordingsFolder()) return "Recordings";
  return baseName(key.replace(/[\\/]+$/, "")) || key;
}

function bins(): string[] {
  return [recordingsFolder(), ...ed.project.folders, IMPORTED];
}

/** Reads one folder again. */
export async function refreshBin(folder: string): Promise<void> {
  if (!folder || folder === IMPORTED) return;
  if (!pool.lists.has(folder)) pool.lists.set(folder, "loading");
  dirty("pool");
  try {
    const items = await ed.host.bridge.listMedia(folder);
    for (const item of items) ed.media.set(item.path, item);
    pool.lists.set(folder, items);
  } catch (error) {
    pool.lists.set(folder, { error: typeof error === "string" ? error : String(error) });
  }
  dirty("pool", "timeline", "viewer");
}

export function refreshPool(): void {
  for (const folder of bins()) void refreshBin(folder);
}

/** The files of a bin. */
function itemsOf(key: string): MediaItem[] {
  if (key === IMPORTED) {
    const listed = new Set<string>();
    for (const folder of bins()) {
      const list = pool.lists.get(folder);
      if (Array.isArray(list)) for (const item of list) listed.add(item.path);
    }
    // Single files, and the files of clips that no bin lists.
    const paths = new Set(pool.imported);
    for (const track of ed.project.tracks) for (const clip of track.clips) if (!listed.has(clip.source)) paths.add(clip.source);
    const out: MediaItem[] = [];
    for (const path of paths) {
      const item = ed.media.get(path);
      if (item) out.push(item);
      else void probe(path);
    }
    return out;
  }
  const list = pool.lists.get(key);
  return Array.isArray(list) ? list : [];
}

const imported = () => `record.video.imported:${ed.path ?? "untitled"}`;

function loadImported(): void {
  if (pool.importedFor === imported()) return;
  pool.importedFor = imported();
  try {
    const saved = JSON.parse(localStorage.getItem(imported()) ?? "[]") as unknown;
    pool.imported = Array.isArray(saved) ? saved.filter((one): one is string => typeof one === "string") : [];
  } catch {
    pool.imported = [];
  }
  for (const path of pool.imported) void probe(path);
}

function saveImported(): void {
  try {
    localStorage.setItem(imported(), JSON.stringify(pool.imported));
  } catch {
    // The list lasts for this run.
  }
}

// ---- Adding media. ----

export async function addFolder(): Promise<void> {
  let folder: string | null = null;
  try {
    folder = await ed.host.bridge.pickMediaFolder();
  } catch (error) {
    ed.host.fail(error);
    return;
  }
  if (!folder) return;
  const chosen = folder;
  if (chosen === recordingsFolder() || ed.project.folders.includes(chosen)) {
    pool.bin = chosen;
    dirty("pool");
    return;
  }
  commit(`Add folder ${binName(chosen)}`, (project) => {
    project.folders.push(chosen);
  });
  pool.bin = chosen;
  ed.host.openDock("media");
  await refreshBin(chosen);
  const list = pool.lists.get(chosen);
  ed.host.say(`Added ${binName(chosen)}${Array.isArray(list) ? ` · ${list.length} file${list.length === 1 ? "" : "s"}` : ""}`, "good");
}

export function removeFolder(folder: string): void {
  commit(`Remove folder ${binName(folder)}`, (project) => {
    project.folders = project.folders.filter((one) => one !== folder);
  });
  if (pool.bin === folder) pool.bin = recordingsFolder();
  ed.host.say(`Removed ${binName(folder)} from the project · the files stay where they are`);
}

export async function importFiles(): Promise<void> {
  let paths: string[] = [];
  try {
    paths = await ed.host.bridge.pickMediaFiles();
  } catch (error) {
    ed.host.fail(error);
    return;
  }
  await importPaths(paths);
}

/** Adds single files to the Imported bin. */
export async function importPaths(paths: string[]): Promise<void> {
  if (!paths.length) return;
  loadImported();
  let added = 0;
  for (const path of paths) {
    const item = await probe(path);
    if (!item) {
      ed.host.say(`${baseName(path)} is not a video, sound or picture file`, "bad");
      continue;
    }
    if (!pool.imported.includes(path)) pool.imported.push(path);
    added++;
  }
  saveImported();
  if (added) {
    pool.bin = IMPORTED;
    ed.host.openDock("media");
    ed.host.say(`Imported ${added} file${added === 1 ? "" : "s"}`, "good");
  }
  dirty("pool");
}

function forget(path: string): void {
  pool.imported = pool.imported.filter((one) => one !== path);
  saveImported();
  dirty("pool");
}

/** The recordings folder changed: a take was saved, or a file deleted. */
export async function recordingsChanged(): Promise<void> {
  await refreshBin(recordingsFolder());
}

export function pickedItem(): MediaItem | undefined {
  return pool.picked ? ed.media.get(pool.picked) : undefined;
}

export function setQuery(text: string): void {
  pool.query = text.trim().toLowerCase();
  dirty("pool");
}

export function showBin(folder: string, select?: string): void {
  pool.bin = folder;
  if (select) pool.picked = select;
  dirty("pool");
}

// ---- Drawing. ----

const minutes = (seconds: number) => {
  const whole = Math.max(0, Math.round(seconds));
  const hours = Math.floor(whole / 3600);
  const rest = `${String(Math.floor(whole / 60) % 60).padStart(hours ? 2 : 1, "0")}:${String(whole % 60).padStart(2, "0")}`;
  return hours ? `${hours}:${rest}` : rest;
};

function facts(item: MediaItem): string {
  const length = Number.isFinite(sourceLength(item)) ? minutes(item.seconds) : "";
  if (item.kind === "audio") return `${length} · sound`;
  if (item.kind === "image") return `${item.width}×${item.height} · still`;
  return `${length} · ${item.width}×${item.height}${item.hasAudio ? "" : " · no sound"}`;
}

const toItem = (item: MediaItem): Item => ({ path: item.path, name: item.name, modifiedMs: item.modifiedMs, sizeBytes: item.sizeBytes || null, extra: facts(item) });

const folderIcon = lineIcons.folder;
const addFolderIcon = '<svg class="line" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h4l2 2h6v7H2zM10.5 8v3M9 9.5h3"/></svg>';
const importIcon = '<svg class="line" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v8M5 7l3 3 3-3M2.5 11v2.5h11V11"/></svg>';
const appendIcon = '<svg class="line" viewBox="0 0 16 16" aria-hidden="true"><path d="M2 4h7v8H2zM11 8h3.5M13 6.5L14.5 8 13 9.5"/></svg>';
const sourceIcon = '<svg class="line" viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 3h13v9h-13zM6.5 6v3.5L9.5 7.75z"/></svg>';

function itemMenu(item: MediaItem, bin: string, x: number, y: number): void {
  const recording = bin === recordingsFolder();
  popMenu(x, y, [
    { label: "Open in source viewer", key: "Enter", run: () => openSource(item.path) },
    "separator",
    { label: "Insert at playhead", key: keysOf("insertEdit"), run: () => edit(item, "insert") },
    { label: "Overwrite at playhead", key: keysOf("overwriteEdit"), run: () => edit(item, "overwrite") },
    { label: "Append to the end", key: keysOf("appendEdit"), run: () => edit(item, "append") },
    "separator",
    { label: "Reveal in folder", run: () => void ed.host.bridge.reveal(item.path).catch(ed.host.fail) },
    ...(item.kind === "audio" && ed.host.editAudio ? [{ label: "Edit in the audio editor", run: () => ed.host.editAudio?.(item.path) }] : []),
    ...(bin === IMPORTED && pool.imported.includes(item.path) ? [{ label: "Remove from project", run: () => forget(item.path) }] : []),
    ...(recording ? [{ label: "Delete file…", run: () => ed.host.askRemove(item.path) }] : []),
  ]);
}

function edit(item: MediaItem, mode: "insert" | "overwrite" | "append"): void {
  placeMedia(item, mode);
  if (ed.viewer === "source") setViewer("timeline");
  else dirty("viewer");
}

function binMenu(key: string, x: number, y: number): void {
  const folder = key !== IMPORTED;
  popMenu(x, y, [
    { label: "Refresh", enabled: folder, run: () => void refreshBin(key) },
    { label: "Reveal in folder", enabled: folder, run: () => void ed.host.bridge.reveal(key).catch(ed.host.fail) },
    ...(folder && key !== recordingsFolder() ? ["separator" as const, { label: "Remove from project", run: () => removeFolder(key) }] : []),
  ]);
}

function renderBins(): void {
  const holder = document.getElementById("vp-bins");
  if (!holder) return;
  const { h } = ed.host;
  const chips: HTMLElement[] = [];
  for (const key of bins()) {
    const list = pool.lists.get(key);
    const count = key === IMPORTED ? itemsOf(key).length : Array.isArray(list) ? list.length : null;
    const on = pool.bin === key && !pool.query;
    const chip = h("div", { className: `vp-bin${on ? " on" : ""}${key === IMPORTED ? " imported" : key === recordingsFolder() ? " recordings" : " folder"}` });
    const button = h("button", { type: "button", className: "vp-bin-main", title: key === IMPORTED ? "Single files, and files of clips that no bin lists" : key }, h("span", { className: "vp-bin-name", textContent: binName(key) }), h("span", { className: "vp-bin-count", textContent: list === "loading" ? "…" : count === null ? "!" : String(count) }));
    button.dataset.id = `bin-${key}`;
    button.setAttribute("aria-pressed", String(on));
    button.addEventListener("click", () => {
      pool.bin = key;
      dirty("pool");
    });
    button.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      binMenu(key, event.clientX, event.clientY);
    });
    chip.append(button);
    if (key !== IMPORTED && key !== recordingsFolder()) {
      const remove = h("button", { type: "button", className: "vp-bin-x", title: `Remove ${binName(key)} from the project` });
      remove.innerHTML = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2L2 8"/></svg>';
      remove.addEventListener("click", () => removeFolder(key));
      chip.append(remove);
    }
    chips.push(chip);
  }
  holder.replaceChildren(...chips);
}

function paintPool(): void {
  loadImported();
  if (!pool.bin || !bins().includes(pool.bin)) pool.bin = recordingsFolder();
  renderBins();
  const query = pool.query;
  let items: MediaItem[];
  let title: string;
  if (query) {
    const seen = new Set<string>();
    items = bins()
      .flatMap(itemsOf)
      .filter((item) => !seen.has(item.path) && seen.add(item.path) && item.name.toLowerCase().includes(query));
    title = `Search · ${items.length}`;
  } else {
    items = itemsOf(pool.bin);
    title = `${binName(pool.bin)} · ${items.length}`;
  }
  const state = pool.lists.get(pool.bin);
  const titleElement = document.getElementById("video-files-title");
  if (titleElement) titleElement.textContent = title;
  const count = document.getElementById("video-files-count");
  if (count) count.textContent = String(bins().reduce((sum, key) => sum + itemsOf(key).length, 0));
  if (pool.picked && !items.some((item) => item.path === pool.picked)) pool.picked = null;
  const view = ed.host.poolView();
  const list = document.getElementById("video-files")!;
  renderBrowser(list, {
    items: items.map(toItem),
    selected: pool.picked,
    view,
    // Pictures show only after the user agreed to them, and never in the list.
    thumbnails: view !== "list" && ed.host.picturesAllowed(),
    empty: query ? "Nothing matches" : state === "loading" ? "Reading the folder…" : typeof state === "object" && !Array.isArray(state) ? `Cannot read ${binName(pool.bin)}` : pool.bin === IMPORTED ? "No single files" : "No media in this folder",
    emptyHint: query ? "" : typeof state === "object" && !Array.isArray(state) ? state.error : pool.bin === recordingsFolder() ? "Record, and each take shows here" : pool.bin === IMPORTED ? "Import files with the button above" : "",
    thumbnail: (path, edge) => {
      const item = ed.media.get(path);
      const at = item && item.kind === "video" ? Math.min(1, item.seconds / 3) : 0;
      return ed.host.bridge.sourceFrame(path, at, edge);
    },
    select: (item) => {
      pool.picked = item.path;
      if (ed.viewer === "source") openSource(item.path);
      dirty("pool");
    },
    open: (item) => openSource(item.path),
    remove: (item) => {
      if (pool.bin === recordingsFolder() && !query) ed.host.askRemove(item.path);
      else if (pool.imported.includes(item.path)) forget(item.path);
    },
  });
  // Each file can be dragged to the timeline.
  for (const button of list.querySelectorAll<HTMLElement>("button.file:not(.head)")) button.classList.add("draggable");
  const picked = pickedItem();
  const actions: Action[] = [
    { id: "add-folder", label: "Add folder to project", icon: addFolderIcon, enabled: true, run: () => void addFolder() },
    { id: "import", label: "Import files", icon: importIcon, enabled: true, run: () => void importFiles() },
    { id: "source", label: "Open in source viewer", icon: sourceIcon, enabled: Boolean(picked), keys: "Enter", run: () => picked && openSource(picked.path) },
    { id: "append", label: "Append to the timeline", icon: appendIcon, enabled: Boolean(picked), keys: keysOf("appendEdit"), run: () => picked && edit(picked, "append") },
    { id: "reveal", label: "Reveal in folder", icon: folderIcon, enabled: Boolean(picked), run: () => picked && void ed.host.bridge.reveal(picked.path).catch(ed.host.fail) },
  ];
  renderTools(document.getElementById("video-tools")!, actions, view, (next) => ed.host.setPoolView(next));
}

/** The length of a file as a timecode, for the inspector. */
export const lengthOf = (item: MediaItem) => tc((Number.isFinite(sourceLength(item)) ? item.seconds : 5) * ed.project.fps);

export function setupPool(): void {
  const list = document.getElementById("video-files")!;
  list.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const button = (event.target as Element).closest<HTMLElement>("button.file");
    const item = button?.dataset.path ? ed.media.get(button.dataset.path) : undefined;
    if (item) dragMedia(item, event);
  });
  list.addEventListener("contextmenu", (event) => {
    const button = (event.target as Element).closest<HTMLElement>("button.file");
    const item = button?.dataset.path ? ed.media.get(button.dataset.path) : undefined;
    if (!item) return;
    event.preventDefault();
    pool.picked = item.path;
    dirty("pool");
    itemMenu(item, pool.query ? "" : pool.bin, event.clientX, event.clientY);
  });
  onPaint("pool", paintPool);
  onChange(() => {
    // A folder added or removed by an undo is read or dropped.
    for (const folder of ed.project.folders) if (!pool.lists.has(folder)) void refreshBin(folder);
  });
}

/** How many files the open project imported into its Imported bin. */
export function importedCount(): number {
  loadImported();
  return pool.imported.length;
}

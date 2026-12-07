// The media pool of the video editor: bins of files the project can use.
// Recordings is the folder the recorder writes to; each folder the user
// added to the project is a bin; Imported holds single files and any file a
// clip uses that no bin lists. A file goes to the timeline by a drag, by a
// double-click into the source viewer, or by the menu of a right-click.

import { renderBrowser, renderTools, type Action, type Item } from "./files";
import { lineIcons } from "./icons";
import { followMediaDrag, mediaRef } from "./media-drag";
import { keysOf } from "./keys";
import type { MediaItem } from "./types";
import { sourceLength } from "./vmodel";
import { placeMedia, tc } from "./vops";
import { popMenu } from "./vpop";
import { baseName, commit, dirty, ed, onChange, onPaint, probe } from "./vstate";
import { dragMedia } from "./vtimeline";
import { openSource, setViewer } from "./vviewer";

const IMPORTED = "*imported";
/** Every file of the shown folders: the first node of the tree. */
const ALL = "*all";

const pool = {
  bin: ALL,
  /** Folders of the tree folded shut. */
  folded: new Set<string>(),
  lists: new Map<string, MediaItem[] | "loading" | { error: string }>(),
  imported: [] as string[],
  picked: null as string | null,
  query: "",
  /** The project path the imported list belongs to. */
  importedFor: "" as string,
};

const recordingsFolder = () => ed.host.videoFolder();

function binName(key: string): string {
  if (key === ALL) return "All media";
  if (key === IMPORTED) return "Imported";
  if (key === recordingsFolder()) return "Recordings";
  return baseName(key.replace(/[\\/]+$/, "")) || key;
}

/** The top folders of the tree: Recordings, each folder of the project, Imported. */
function bins(): string[] {
  return [recordingsFolder(), ...ed.project.folders, IMPORTED];
}

// ---- The tree: each top folder, and the folders inside it from the paths of its files. ----

interface PoolNode {
  key: string;
  name: string;
  /** The top folder it belongs to (itself for a top folder). */
  root: string;
  /** The files directly in it. */
  items: MediaItem[];
  children: PoolNode[];
}

/** The subfolder of `root` that holds `path`, one level down, or null for a file directly in it. */
function subfolderOf(root: string, path: string): string | null {
  const base = root.replace(/[\\/]+$/, "");
  const sep = path[base.length];
  if ((sep !== "\\" && sep !== "/") || path.slice(0, base.length).toLowerCase() !== base.toLowerCase()) return null;
  const rest = path.slice(base.length + 1);
  const cut = rest.search(/[\\/]/);
  if (cut <= 0) return null;
  return `${base}${sep}${rest.slice(0, cut)}`;
}

function tree(): PoolNode[] {
  return bins().map((root) => {
    const all = filesOf(root);
    if (root === IMPORTED) return { key: root, name: binName(root), root, items: all, children: [] };
    const direct: MediaItem[] = [];
    const subs = new Map<string, MediaItem[]>();
    for (const item of all) {
      const sub = subfolderOf(root, item.path);
      if (!sub) direct.push(item);
      else subs.set(sub, [...(subs.get(sub) ?? []), item]);
    }
    const children = [...subs.entries()]
      .sort(([a], [b]) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" }))
      .map(([key, items]): PoolNode => ({ key, name: baseName(key), root, items, children: [] }));
    return { key: root, name: binName(root), root, items: direct, children };
  });
}

const hiddenKeys = () => new Set(ed.project.hiddenFolders ?? []);

/** Every node by its key, with its parent. */
function nodes(): Map<string, { node: PoolNode; parent: PoolNode | null }> {
  const out = new Map<string, { node: PoolNode; parent: PoolNode | null }>();
  for (const node of tree()) {
    out.set(node.key, { node, parent: null });
    for (const child of node.children) out.set(child.key, { node: child, parent: node });
  }
  return out;
}

/** The files a node shows: its own (a top folder: only those directly in it); All media: every shown one. */
function itemsOf(key: string): MediaItem[] {
  const found = nodes();
  if (key !== ALL) return found.get(key)?.node.items ?? [];
  const hidden = hiddenKeys();
  const seen = new Set<string>();
  const out: MediaItem[] = [];
  for (const { node, parent } of found.values()) {
    if (hidden.has(node.key) || (parent && hidden.has(parent.key))) continue;
    for (const item of node.items) if (!seen.has(item.path) && seen.add(item.path)) out.push(item);
  }
  return out;
}

/** Hides a folder's files from All media and search, or shows them again. Kept in the project, undoable. */
function setHidden(key: string, hide: boolean): void {
  const name = binName(key);
  commit(`${hide ? "Hide" : "Show"} ${name} in All media`, (project) => {
    const set = new Set(project.hiddenFolders ?? []);
    if (hide) set.add(key);
    else set.delete(key);
    if (set.size) project.hiddenFolders = [...set];
    else delete project.hiddenFolders;
  });
  ed.host.say(hide ? `${name} is hidden from All media and search · it stays in the project` : `${name} shows in All media again`);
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

/** Every file of a top folder, its subfolders' files included. */
function filesOf(key: string): MediaItem[] {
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
    // Its hidden marks go with it.
    const kept = (project.hiddenFolders ?? []).filter((key) => key !== folder && subfolderOf(folder, `${key}\\x`) === null);
    if (kept.length) project.hiddenFolders = kept;
    else delete project.hiddenFolders;
  });
  if (pool.bin === folder || nodes().get(pool.bin) === undefined) pool.bin = ALL;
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

/** True when `path` lies in `folder` or a folder inside it. */
function under(folder: string, path: string): boolean {
  const base = folder.replace(/[\\/]+$/, "").toLowerCase();
  const sep = path[base.length];
  return (sep === "\\" || sep === "/") && path.slice(0, base.length).toLowerCase() === base;
}

/** Shows a file in Explorer, selected. */
const showFile = (path: string) => void ed.host.bridge.reveal(path).catch(ed.host.fail);

/** Opens a folder of the tree in Explorer. The recordings open as the program's own folder. */
function openInExplorer(key: string): void {
  if (key === recordingsFolder()) void ed.host.bridge.openFolder("video").catch(ed.host.fail);
  else void ed.host.bridge.reveal(key).catch(ed.host.fail);
}

function itemMenu(item: MediaItem, x: number, y: number): void {
  const recording = under(recordingsFolder(), item.path);
  popMenu(x, y, [
    { label: "Open in source viewer", key: "Enter", run: () => openSource(item.path) },
    "separator",
    { label: "Insert at playhead", key: keysOf("insertEdit"), run: () => edit(item, "insert") },
    { label: "Overwrite at playhead", key: keysOf("overwriteEdit"), run: () => edit(item, "overwrite") },
    { label: "Append to the end", key: keysOf("appendEdit"), run: () => edit(item, "append") },
    "separator",
    { label: `Show ${item.name} in Explorer`, run: () => showFile(item.path) },
    ...(item.kind === "audio" && ed.host.editAudio ? [{ label: "Edit in the audio editor", run: () => ed.host.editAudio?.(item.path) }] : []),
    ...(pool.imported.includes(item.path) ? [{ label: "Remove from project", run: () => forget(item.path) }] : []),
    ...(recording ? [{ label: "Delete file…", run: () => ed.host.askRemove(item.path) }] : []),
  ]);
}

function edit(item: MediaItem, mode: "insert" | "overwrite" | "append"): void {
  placeMedia(item, mode);
  if (ed.viewer === "source") setViewer("timeline");
  else dirty("viewer");
}

function binMenu(key: string, x: number, y: number): void {
  if (key === ALL) return;
  const name = binName(key);
  const folder = key !== IMPORTED;
  const top = bins().includes(key);
  const hidden = hiddenKeys().has(key);
  popMenu(x, y, [
    ...(folder ? [{ label: `Open ${name} in Explorer`, run: () => openInExplorer(key) }] : []),
    { label: hidden ? `Show ${name} in All media` : `Hide ${name} from All media`, run: () => setHidden(key, !hidden) },
    ...(folder ? [{ label: "Read the folder again", run: () => void refreshBin(nodes().get(key)?.node.root ?? key) }] : []),
    ...(folder && top && key !== recordingsFolder() ? ["separator" as const, { label: `Remove ${name} from the project`, run: () => removeFolder(key) }] : []),
  ]);
}

const twistIcon = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M3.5 2l3 3-3 3"/></svg>';
const eyeIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>';
const eyeOffIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8zM2.5 13.5l11-11"/></svg>';
const allIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 3h5v4H2zM9 3h5v4H9zM2 9h5v4H2zM9 9h5v4H9z"/></svg>';
const importedIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v7M5 6.5L8 9.5l3-3M2.5 10.5v3h11v-3"/></svg>';
const recIcon = '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5"/><circle cx="8" cy="8" r="2.2"/></svg>';

const TREE_KEY = "record.video.poolTree";
let shownBin = "";
/** The height of the tree and whether it is folded away; per viewer, not in the project. */
function treeLook(): { height: number; shut: boolean } {
  try {
    const saved = JSON.parse(localStorage.getItem(TREE_KEY) ?? "null") as { height?: unknown; shut?: unknown } | null;
    return { height: typeof saved?.height === "number" ? saved.height : 132, shut: saved?.shut === true };
  } catch {
    return { height: 132, shut: false };
  }
}
function keepTreeLook(look: { height: number; shut: boolean }): void {
  try {
    localStorage.setItem(TREE_KEY, JSON.stringify(look));
  } catch {
    // It lasts for this run.
  }
}

/** The folder tree over the files: All media, Recordings, each added folder with its subfolders, Imported. */
function renderBins(): void {
  const holder = document.getElementById("vp-bins");
  if (!holder) return;
  const { h } = ed.host;
  const look = treeLook();
  const hidden = hiddenKeys();
  const all = tree();
  const shownCount = itemsOf(ALL).length;

  const row = (key: string, name: string, depth: number, count: string, options: { kind: string; icon: string; title: string; open?: boolean; dim?: boolean; eye?: boolean }) => {
    const on = pool.bin === key && !pool.query;
    const node = h("div", { className: `vp-node ${options.kind}${on ? " on dither" : ""}${options.dim ? " dim" : ""}` });
    node.setAttribute("role", "treeitem");
    node.setAttribute("aria-level", String(depth + 1));
    node.setAttribute("aria-selected", String(on));
    node.style.setProperty("--depth", String(depth));
    if (options.open !== undefined) {
      node.setAttribute("aria-expanded", String(options.open));
      const twist = h("button", { type: "button", className: `vp-twist${options.open ? " open" : ""}`, title: options.open ? `Fold ${name}` : `Unfold ${name}` });
      twist.innerHTML = twistIcon;
      twist.addEventListener("click", () => {
        if (pool.folded.has(key)) pool.folded.delete(key);
        else pool.folded.add(key);
        dirty("pool");
      });
      node.append(twist);
    } else node.append(h("span", { className: "vp-twist none" }));
    const main = h("button", { type: "button", className: "vp-node-main", title: options.title });
    main.dataset.id = `bin-${key}`;
    main.innerHTML = `<span class="vp-node-icon">${options.icon}</span>`;
    main.append(h("span", { className: "vp-node-name", textContent: name }), h("span", { className: "vp-node-count", textContent: count }));
    main.addEventListener("click", () => {
      pool.bin = key;
      pool.query = "";
      const search = document.getElementById("video-search") as HTMLInputElement | null;
      if (search) search.value = "";
      dirty("pool");
    });
    main.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      binMenu(key, event.clientX, event.clientY);
    });
    node.append(main);
    if (options.eye) {
      const off = hidden.has(key);
      const eye = h("button", { type: "button", className: `vp-eye${off ? " off" : ""}`, title: off ? `Show ${name} in All media and search` : `Hide ${name} from All media and search · it stays in the project` });
      eye.setAttribute("aria-pressed", String(off));
      eye.setAttribute("aria-label", off ? `Show ${name}` : `Hide ${name}`);
      eye.innerHTML = off ? eyeOffIcon : eyeIcon;
      eye.addEventListener("click", () => setHidden(key, !off));
      node.append(eye);
    }
    return node;
  };

  const rows: HTMLElement[] = [row(ALL, "All media", 0, String(shownCount), { kind: "all", icon: allIcon, title: "Every file of the shown folders" })];
  for (const top of all) {
    const list = pool.lists.get(top.key);
    const kind = top.key === IMPORTED ? "imported" : top.key === recordingsFolder() ? "recordings" : "folder";
    const count = list === "loading" ? "…" : top.key !== IMPORTED && !Array.isArray(list) ? "!" : String(top.items.length);
    const open = top.children.length ? !pool.folded.has(top.key) : undefined;
    const title = top.key === IMPORTED ? "Single files, and files of clips that no folder lists" : typeof list === "object" && !Array.isArray(list) ? `${top.key} · ${list.error}` : top.key;
    rows.push(row(top.key, top.name, 1, count, { kind, icon: top.key === IMPORTED ? importedIcon : top.key === recordingsFolder() ? recIcon : lineIcons.folder, title, open, dim: hidden.has(top.key), eye: true }));
    if (open) {
      for (const child of top.children) {
        rows.push(row(child.key, child.name, 2, String(child.items.length), { kind: `${kind} sub`, icon: lineIcons.folder, title: child.key, dim: hidden.has(top.key) || hidden.has(child.key), eye: true }));
      }
    }
  }

  // The head: folds the whole tree away, and says which folder shows.
  const head = h("button", { type: "button", className: `vp-tree-head${look.shut ? "" : " open"}`, title: look.shut ? "Show the folders" : "Fold the folders away" });
  head.innerHTML = `<span class="vp-twist${look.shut ? "" : " open"}">${twistIcon}</span>`;
  head.append(h("span", { className: "vp-tree-label", textContent: "Folders" }), h("span", { className: "vp-tree-now", textContent: look.shut ? (pool.query ? "Search" : binName(pool.bin)) : "" }));
  head.setAttribute("aria-expanded", String(!look.shut));
  head.addEventListener("click", () => {
    keepTreeLook({ ...treeLook(), shut: !look.shut });
    dirty("pool");
  });

  const body = h("div", { className: "vp-tree scroll" });
  body.setAttribute("role", "tree");
  body.setAttribute("aria-label", "Folders");
  body.hidden = look.shut;
  // At most about half the pane, so the files keep room in a short dock.
  const pane = holder.parentElement?.clientHeight ?? 0;
  body.style.height = `${Math.round(pane > 120 ? Math.min(look.height, Math.max(44, pane * 0.5)) : look.height)}px`;
  body.append(...rows);
  const keepScroll = holder.querySelector(".vp-tree")?.scrollTop ?? 0;

  // The grip under the tree sets its height.
  const grip = h("div", { className: "vp-tree-grip", title: "Drag to make the folders taller or shorter · double-click for the usual height" });
  grip.setAttribute("role", "separator");
  grip.setAttribute("aria-orientation", "horizontal");
  grip.setAttribute("aria-label", "Height of the folders");
  grip.hidden = look.shut;
  grip.append(h("span", { className: "vp-tree-pill" }));
  grip.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    event.preventDefault();
    grip.setPointerCapture(event.pointerId);
    grip.classList.add("held");
    const startY = event.clientY;
    const startH = body.getBoundingClientRect().height;
    const room = holder.parentElement?.getBoundingClientRect().height ?? 600;
    const most = Math.max(60, room * 0.5);
    let height = startH;
    const move = (moved: PointerEvent) => {
      height = Math.min(most, Math.max(44, startH + moved.clientY - startY));
      body.style.height = `${Math.round(height)}px`;
    };
    const up = () => {
      grip.classList.remove("held");
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      keepTreeLook({ ...treeLook(), height });
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  });
  grip.addEventListener("dblclick", () => {
    keepTreeLook({ ...treeLook(), height: 132 });
    dirty("pool");
  });
  holder.setAttribute("aria-label", "Folders");
  holder.replaceChildren(head, body, grip);
  body.scrollTop = keepScroll;
  // A folder just picked (added, or shown by a take) comes into view.
  if (shownBin !== pool.bin) {
    shownBin = pool.bin;
    body.querySelector<HTMLElement>(".vp-node.on")?.scrollIntoView({ block: "nearest" });
  }
}

function paintPool(): void {
  loadImported();
  if (!pool.bin || (pool.bin !== ALL && !nodes().has(pool.bin))) pool.bin = ALL;
  renderBins();
  const query = pool.query;
  let items: MediaItem[];
  let title: string;
  if (query) {
    // Search looks through the shown folders, as All media does.
    items = itemsOf(ALL).filter((item) => item.name.toLowerCase().includes(query));
    title = `Search · ${items.length}`;
  } else {
    items = itemsOf(pool.bin);
    title = `${binName(pool.bin)} · ${items.length}`;
  }
  const state = pool.lists.get(nodes().get(pool.bin)?.node.root ?? pool.bin);
  const titleElement = document.getElementById("video-files-title");
  if (titleElement) {
    titleElement.textContent = title;
    titleElement.title = pool.bin === ALL || pool.bin === IMPORTED || query ? title : pool.bin;
  }
  const count = document.getElementById("video-files-count");
  if (count) count.textContent = String(itemsOf(ALL).length);
  if (pool.picked && !items.some((item) => item.path === pool.picked)) pool.picked = null;
  const view = ed.host.poolView();
  const list = document.getElementById("video-files")!;
  renderBrowser(list, {
    items: items.map(toItem),
    selected: pool.picked,
    view,
    ownDrag: true,
    // Pictures show only after the user agreed to them, and never in the list.
    thumbnails: view !== "list" && ed.host.picturesAllowed(),
    empty: query ? "Nothing matches" : pool.bin === ALL ? "No media shown" : state === "loading" ? "Reading the folder…" : typeof state === "object" && !Array.isArray(state) ? `Cannot read ${binName(pool.bin)}` : pool.bin === IMPORTED ? "No single files" : "No media in this folder",
    emptyHint: query ? "" : pool.bin === ALL ? "Add a folder, import files, or show a hidden folder" : typeof state === "object" && !Array.isArray(state) ? state.error : pool.bin === recordingsFolder() ? "Record, and each take shows here" : pool.bin === IMPORTED ? "Import files with the button above" : "",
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
      if (under(recordingsFolder(), item.path)) ed.host.askRemove(item.path);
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
    { id: "reveal", label: picked ? `Show ${picked.name} in Explorer` : "Show the picked file in Explorer", icon: folderIcon, enabled: Boolean(picked), run: () => picked && showFile(picked.path) },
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
    if (!item) return;
    dragMedia(item, event);
    // The same drag reaches other panels, as the audio tracks; the timeline draws its own ghost.
    followMediaDrag(event, [mediaRef(item.path, item.name, item.seconds)], { chip: false });
  });
  list.addEventListener("contextmenu", (event) => {
    const button = (event.target as Element).closest<HTMLElement>("button.file");
    const item = button?.dataset.path ? ed.media.get(button.dataset.path) : undefined;
    if (!item) return;
    event.preventDefault();
    pool.picked = item.path;
    dirty("pool");
    itemMenu(item, event.clientX, event.clientY);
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

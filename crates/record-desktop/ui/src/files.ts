// The file browser: one list of files with three views, as in a file
// manager. Home, System audio, Screen capture, and Screenshot each show one.
//
// The details view sorts by a click on a column. The arrow keys move the
// selection, Enter opens, and Delete deletes. A file that was not there the
// last time the list was drawn comes in with a short animation.

import { dotIcons, lineIcons } from "./icons";
import { dragSource, mediaRef } from "./media-drag";

export type View = "list" | "details" | "thumbs";
export const views: { view: View; label: string; icon: string }[] = [
  { view: "list", label: "List", icon: lineIcons.list },
  { view: "details", label: "Details", icon: lineIcons.details },
  { view: "thumbs", label: "Thumbnails", icon: lineIcons.thumbs },
];

export interface Item {
  path: string;
  name: string;
  modifiedMs: number;
  /** `null` when the size is not known. */
  sizeBytes: number | null;
  /** A length or another fact, shown after the name. */
  extra?: string;
}

export interface BrowserOptions {
  items: Item[];
  selected: string | null;
  view: View;
  /** Pictures of the files, in the details and thumbnail views. Without this both show type icons. */
  thumbnails: boolean;
  empty: string;
  /** A second line under `empty`: what makes a file appear here. */
  emptyHint?: string;
  thumbnail(path: string, edge: number): Promise<Blob>;
  select(item: Item): void;
  /** A double-click or Enter. */
  open(item: Item): void;
  /** Delete, or Shift+Delete with `now` true: without a question. */
  remove(item: Item, now: boolean): void;
  /**
   * False when a selection costs much, as opening a video does: then the
   * arrow keys only move the focus, and Space selects.
   */
  selectOnMove?: boolean;
  /** The list moves its files by the pointer itself, so its rows are no drag sources of their own. */
  ownDrag?: boolean;
}

export interface Action {
  id: string;
  label: string;
  icon: string;
  enabled: boolean;
  /** The keys of the command, shown in the tooltip. */
  keys?: string;
  run(): void;
}

// ---- Words for sizes, times, and kinds. ----

const stampFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "short", timeStyle: "short" });
const timeFormat = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const dayFormat = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const dateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });

/** The date and time of a file in the locale and the time zone of the user. */
export function stamp(milliseconds: number): string {
  return milliseconds > 0 ? stampFormat.format(milliseconds) : "";
}

/** How long ago, in words: "just now", "12 min ago", "yesterday 14:05". */
export function ago(milliseconds: number, now = Date.now()): string {
  if (milliseconds <= 0) return "";
  const seconds = (now - milliseconds) / 1000;
  if (seconds < 45) return "just now";
  if (seconds < 3600) return `${Math.max(1, Math.round(seconds / 60))} min ago`;
  const then = new Date(milliseconds);
  const midnight = new Date(now);
  midnight.setHours(0, 0, 0, 0);
  const days = Math.ceil((midnight.getTime() - then.getTime()) / 86_400_000);
  if (days <= 0) return seconds < 6 * 3600 ? `${Math.round(seconds / 3600)} h ago` : `today ${timeFormat.format(then)}`;
  if (days === 1) return `yesterday ${timeFormat.format(then)}`;
  if (days < 7) return `${dayFormat.format(then)} ${timeFormat.format(then)}`;
  return dateFormat.format(then);
}

export function size(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

export function extension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
}

type Kind = "audio" | "video" | "screenshot";

/** The kind of a file, from its extension. */
export function kindOf(name: string): Kind {
  const end = extension(name);
  if (["mp3", "wav", "flac", "m4a", "ogg"].includes(end)) return "audio";
  if (["mp4", "mkv", "webm", "mov"].includes(end)) return "video";
  return "screenshot";
}

const line = (path: string) => `<svg class="line" viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;

/** The icons of the file buttons that `icons.ts` does not have. */
export const fileIcons = {
  copy: line("M5 5h8v9H5zM3 11V2h7"),
  openFolder: line("M2 4h4l2 2h6v2M2 4v9h10l2-5H5l-3 5"),
  audio: line("M2 8h1M5 5v6M8 2v12M11 5v6M14 8h-1"),
  video: line("M2 4h9v8H2zM11 7l3-2v6l-3-2"),
  screenshot: line("M2 3h12v10H2zM2 11l4-4 3 3 2-2 3 3M10.5 6h0"),
  up: line("M4 10l4-4 4 4"),
  down: line("M4 6l4 4 4-4"),
};

const kindNames: Record<Kind, string> = { audio: "Audio", video: "Video", screenshot: "Image" };

// ---- Elements. ----

const el = <K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
};

/** A time that keeps its words current: "just now" becomes "2 min ago". */
function when(className: string, milliseconds: number, prefix = ""): HTMLElement {
  const element = el("span", className, prefix + ago(milliseconds));
  element.dataset.ms = String(milliseconds);
  if (prefix) element.dataset.prefix = prefix;
  if (milliseconds > 0) element.title = stamp(milliseconds);
  return element;
}

window.setInterval(() => {
  const now = Date.now();
  for (const element of document.querySelectorAll<HTMLElement>(".files [data-ms]")) {
    const text = (element.dataset.prefix ?? "") + ago(Number(element.dataset.ms), now);
    if (element.textContent !== text) element.textContent = text;
  }
}, 20_000);

// ---- Thumbnails: each one loads once, when its tile comes into view. ----

const pictures = new Map<string, string>();
const failed = new Set<string>();
const waiting = new Map<Element, () => void>();
const watcher = new IntersectionObserver((entries) => {
  for (const entry of entries) {
    if (!entry.isIntersecting) continue;
    waiting.get(entry.target)?.();
    waiting.delete(entry.target);
    watcher.unobserve(entry.target);
  }
});

/** Forgets the picture of one file, after it changed or was deleted. */
export function forgetThumbnail(path: string): void {
  const url = pictures.get(path);
  if (url) URL.revokeObjectURL(url);
  pictures.delete(path);
  specks.delete(path);
  failed.delete(path);
}

/** Forgets every picture, when the user turns the thumbnails off. */
export function forgetThumbnails(): void {
  for (const path of new Set([...pictures.keys(), ...specks.keys()])) forgetThumbnail(path);
}

const specks = new Map<string, string>();

/**
 * An 8 by 8 pixel sketch of a file for the details view: its colours and
 * rough shape, never its content. It loads when its row comes into view.
 */
function speckPicture(item: Item, options: BrowserOptions, fallback: string): HTMLElement {
  const frame = el("span", "kind speck");
  frame.innerHTML = fallback;
  if (!options.thumbnails || failed.has(item.path)) return frame;
  const show = (url: string) => {
    const image = el("img");
    image.alt = "";
    image.draggable = false;
    image.src = url;
    frame.classList.add("shown");
    frame.replaceChildren(image);
  };
  const known = specks.get(item.path);
  if (known) {
    show(known);
    return frame;
  }
  waiting.set(frame, () => {
    options.thumbnail(item.path, 64).then(
      async (blob) => {
        const bitmap = await createImageBitmap(blob);
        const canvas = document.createElement("canvas");
        canvas.width = 8;
        canvas.height = 8;
        const g = canvas.getContext("2d")!;
        g.imageSmoothingQuality = "high";
        const scale = Math.max(8 / bitmap.width, 8 / bitmap.height);
        g.drawImage(bitmap, (8 - bitmap.width * scale) / 2, (8 - bitmap.height * scale) / 2, bitmap.width * scale, bitmap.height * scale);
        bitmap.close();
        const url = canvas.toDataURL("image/png");
        specks.set(item.path, url);
        if (frame.isConnected) show(url);
      },
      () => failed.add(item.path),
    );
  });
  watcher.observe(frame);
  return frame;
}

function tilePicture(item: Item, options: BrowserOptions): HTMLElement {
  const kind = kindOf(item.name);
  const frame = el("span", `thumb ${kind}`);
  const icon = () => {
    frame.classList.remove("loading");
    frame.innerHTML = dotIcons[kind];
  };
  const show = (url: string) => {
    const image = el("img");
    image.alt = "";
    image.draggable = false;
    image.src = url;
    frame.classList.remove("loading");
    frame.replaceChildren(image);
  };
  const known = pictures.get(item.path);
  if (!options.thumbnails || failed.has(item.path)) icon();
  else if (known) show(known);
  else {
    frame.classList.add("loading");
    waiting.set(frame, () => {
      options.thumbnail(item.path, 320).then(
        (blob) => {
          const url = URL.createObjectURL(blob);
          pictures.set(item.path, url);
          if (frame.isConnected) show(url);
        },
        () => {
          failed.add(item.path);
          if (frame.isConnected) icon();
        },
      );
    });
    watcher.observe(frame);
  }
  return frame;
}

// ---- Sorting. The order of each browser stays across starts. ----

export type SortKey = "name" | "date" | "type" | "size";
interface Sort {
  key: SortKey;
  desc: boolean;
}
const sortStore = "record.sort";
const sorts = new Map<string, Sort>();
try {
  const stored = JSON.parse(localStorage.getItem(sortStore) ?? "{}") as Record<string, Sort>;
  for (const [id, sort] of Object.entries(stored)) {
    if (sort && ["name", "date", "type", "size"].includes(sort.key)) sorts.set(id, { key: sort.key, desc: Boolean(sort.desc) });
  }
} catch {
  // Without storage each browser starts in the order of the program.
}

function saveSorts(): void {
  try {
    localStorage.setItem(sortStore, JSON.stringify(Object.fromEntries(sorts)));
  } catch {
    // The order is kept for this run only.
  }
}

const columns: { key: SortKey; label: string; className: string; desc: boolean }[] = [
  { key: "name", label: "Name", className: "name", desc: false },
  { key: "date", label: "Modified", className: "when", desc: true },
  { key: "type", label: "Type", className: "type", desc: false },
  { key: "size", label: "Size", className: "num", desc: true },
];

function sorted(items: Item[], sort: Sort | undefined): Item[] {
  if (!sort) return items;
  const byName = (first: Item, second: Item) => first.name.localeCompare(second.name, undefined, { numeric: true, sensitivity: "base" });
  const compare: Record<SortKey, (first: Item, second: Item) => number> = {
    name: byName,
    date: (first, second) => first.modifiedMs - second.modifiedMs,
    type: (first, second) => extension(first.name).localeCompare(extension(second.name)) || byName(first, second),
    size: (first, second) => (first.sizeBytes ?? -1) - (second.sizeBytes ?? -1),
  };
  const sign = sort.desc ? -1 : 1;
  return [...items].sort((first, second) => sign * compare[sort.key](first, second) || byName(first, second));
}

/** A click on a column: sort by it, then the other way, then in the order of the program. */
function cycleSort(id: string, key: SortKey): void {
  const column = columns.find((one) => one.key === key)!;
  const now = sorts.get(id);
  if (!now || now.key !== key) sorts.set(id, { key, desc: column.desc });
  else if (now.desc === column.desc) sorts.set(id, { key, desc: !column.desc });
  else sorts.delete(id);
  saveSorts();
}

// ---- Drawing. ----

let lastClick = { path: "", time: 0 };
/** The paths that each browser showed the last time, to find the new ones. */
const seen = new WeakMap<HTMLElement, Set<string>>();
/** When each new file came in. The animation of `.fresh` takes this long. */
const arrived = new Map<string, number>();
const freshMs = 900;
/** The options of the last drawing of each browser, for the keys. */
const current = new WeakMap<HTMLElement, BrowserOptions>();

const fileButtons = (list: HTMLElement) => [...list.querySelectorAll<HTMLButtonElement>("button.file")];

/** Marks the selected file without drawing the list again. */
function markSelected(list: HTMLElement, selected: string | null, scroll: boolean): void {
  const buttons = fileButtons(list);
  let focusable: HTMLButtonElement | undefined;
  for (const button of buttons) {
    const on = button.dataset.path === selected;
    button.classList.toggle("sel", on);
    button.setAttribute("aria-selected", String(on));
    button.tabIndex = -1;
    if (on) focusable = button;
  }
  focusable ??= buttons[0];
  if (focusable) focusable.tabIndex = 0;
  if (scroll && selected && focusable?.dataset.path === selected) focusable.scrollIntoView({ block: "nearest" });
}

/** Draws the files into `list`. Nothing changes when the same files are drawn again. */
export function renderBrowser(list: HTMLElement, options: BrowserOptions): void {
  const { view, selected } = options;
  // Only the details view shows the columns, so only it is sorted.
  const sort = view === "details" ? sorts.get(list.id) : undefined;
  const items = sorted(options.items, sort);
  current.set(list, options);
  if (!list.dataset.keys) {
    list.dataset.keys = "on";
    list.addEventListener("keydown", (event) => onKey(list, event));
  }
  const signature = JSON.stringify([
    view,
    options.thumbnails,
    sort ?? null,
    options.empty,
    items.map((item) => [item.path, item.name, item.modifiedMs, item.sizeBytes, item.extra]),
  ]);
  if (list.dataset.signature === signature) {
    if (list.dataset.selected !== (selected ?? "")) {
      list.dataset.selected = selected ?? "";
      markSelected(list, selected, true);
    }
    return;
  }
  const before = seen.get(list);
  seen.set(list, new Set(items.map((item) => item.path)));
  for (const [path, at] of arrived) if (performance.now() - at > freshMs) arrived.delete(path);
  const selectionMoved = list.dataset.selected !== (selected ?? "");
  list.dataset.signature = signature;
  list.dataset.selected = selected ?? "";
  for (const frame of list.querySelectorAll(".thumb")) {
    waiting.delete(frame);
    watcher.unobserve(frame);
  }
  list.className = `body scroll files ${view}`;
  list.setAttribute("role", "listbox");
  list.replaceChildren();
  if (!items.length) {
    const empty = el("div", "nothing");
    empty.append(el("span", "nothing-mark"), el("strong", "", options.empty));
    if (options.emptyHint) empty.append(el("span", "hint", options.emptyHint));
    list.append(empty);
    return;
  }
  if (view === "details") {
    const head = el("div", "file head");
    head.setAttribute("role", "presentation");
    for (const column of columns) {
      const button = el("button", `col ${column.className}`);
      button.type = "button";
      button.tabIndex = -1;
      button.dataset.id = `${list.id}-sort-${column.key}`;
      const on = sort?.key === column.key;
      button.setAttribute("aria-sort", on ? (sort!.desc ? "descending" : "ascending") : "none");
      button.title = `Sort by ${column.label.toLowerCase()}`;
      button.append(el("span", "", column.label), el("span", "arrow", on ? (sort!.desc ? "▼" : "▲") : ""));
      button.addEventListener("click", () => {
        cycleSort(list.id, column.key);
        renderBrowser(list, current.get(list) ?? options);
      });
      head.append(button);
    }
    list.append(head);
  }
  for (const item of items) {
    const kind = kindOf(item.name);
    const button = el("button", `file ${kind}`);
    button.type = "button";
    button.setAttribute("role", "option");
    button.dataset.id = `file-${item.path}`;
    button.dataset.path = item.path;
    // New is a file that was not listed before and was written just now, not
    // an old file that a second folder brought in.
    if (before && !before.has(item.path) && Date.now() - item.modifiedMs < 60_000) arrived.set(item.path, performance.now());
    const since = performance.now() - (arrived.get(item.path) ?? -1e9);
    if (since < freshMs) {
      // A file that came in a moment ago keeps its animation through a new drawing.
      button.classList.add("fresh");
      button.style.animationDelay = `${-Math.round(since)}ms`;
    }
    const name = el("span", "name");
    name.append(el("span", "label", item.name));
    const icon = el("span", "kind");
    icon.innerHTML = fileIcons[kind];
    const facts = [item.name, stamp(item.modifiedMs), size(item.sizeBytes)].filter(Boolean);
    button.title = facts.join("\n");
    if (view === "thumbs") {
      const meta = el("span", "meta");
      meta.append(when("ago", item.modifiedMs), el("span", "num", item.extra ?? size(item.sizeBytes)));
      button.append(tilePicture(item, options), name, meta);
    } else if (view === "details") {
      if (item.extra) name.append(el("span", "extra", item.extra));
      button.append(speckPicture(item, options, fileIcons[kind]), name, when("when", item.modifiedMs), el("span", "type", extension(item.name).toUpperCase() || kindNames[kind]), el("span", "num", size(item.sizeBytes)));
    } else {
      button.append(icon, name, when("when", item.modifiedMs, item.extra ? `${item.extra} · ` : ""));
    }
    button.addEventListener("click", () => {
      const now = performance.now();
      const twice = lastClick.path === item.path && now - lastClick.time < 450;
      lastClick = { path: twice ? "" : item.path, time: now };
      const latest = current.get(list) ?? options;
      if (twice) latest.open(item);
      else latest.select(item);
    });
    button.addEventListener("animationend", () => button.classList.remove("fresh"), { once: true });
    // A file can be dragged to another panel: the tracks of the audio screen, for one.
    if (!options.ownDrag) dragSource(button, () => [mediaRef(item.path, item.name)]);
    list.append(button);
  }
  markSelected(list, selected, selectionMoved);
}

/** The keys of a browser: the arrows, Home, End, Enter, and Delete. */
function onKey(list: HTMLElement, event: KeyboardEvent): void {
  if (event.ctrlKey || event.altKey || event.metaKey) return;
  const options = current.get(list);
  const from = (event.target as HTMLElement).closest<HTMLButtonElement>("button.file");
  if (!options || !from || from.classList.contains("head")) return;
  const buttons = fileButtons(list);
  const at = buttons.indexOf(from);
  const item = options.items.find((one) => one.path === from.dataset.path);
  if (!item || at < 0) return;
  // The number of tiles in one row of the thumbnail view.
  const across = options.view === "thumbs" ? Math.max(1, buttons.filter((button) => button.offsetTop === buttons[0]!.offsetTop).length) : 1;
  const page = Math.max(1, Math.floor(list.clientHeight / Math.max(1, from.offsetHeight)) - 1) * across;
  let to = -1;
  switch (event.key) {
    case "ArrowDown":
      to = at + across;
      break;
    case "ArrowUp":
      to = at - across;
      break;
    case "ArrowRight":
      if (options.view === "thumbs") to = at + 1;
      break;
    case "ArrowLeft":
      if (options.view === "thumbs") to = at - 1;
      break;
    case "PageDown":
      to = Math.min(buttons.length - 1, at + page);
      break;
    case "PageUp":
      to = Math.max(0, at - page);
      break;
    case "Home":
      to = 0;
      break;
    case "End":
      to = buttons.length - 1;
      break;
    case "Enter":
      event.preventDefault();
      event.stopPropagation();
      options.open(item);
      return;
    case "Delete":
      event.preventDefault();
      event.stopPropagation();
      options.remove(item, event.shiftKey);
      return;
    default:
      return;
  }
  event.preventDefault();
  event.stopPropagation();
  const target = buttons[to];
  if (!target || target === from) return;
  target.focus();
  target.scrollIntoView({ block: "nearest" });
  const next = options.items.find((one) => one.path === target.dataset.path);
  if (next && options.selectOnMove !== false) options.select(next);
}

/** Draws the buttons in the top edge of a browser: the actions, then the views. */
export function renderTools(tools: HTMLElement, actions: Action[], view: View | null, setView: (view: View) => void): void {
  const button = (id: string, label: string, icon: string, enabled: boolean, pressed: boolean | null, run: () => void, keys = "") => {
    const element = el("button", "icon");
    element.type = "button";
    element.title = keys ? `${label} · ${keys}` : label;
    element.setAttribute("aria-label", label);
    element.dataset.id = id;
    element.disabled = !enabled;
    if (pressed !== null) element.setAttribute("aria-pressed", String(pressed));
    element.innerHTML = icon;
    element.addEventListener("click", run);
    return element;
  };
  const prefix = tools.id;
  const nodes: HTMLElement[] = actions.map((action) => button(`${prefix}-${action.id}`, action.label, action.icon, action.enabled, null, action.run, action.keys));
  if (view !== null) {
    if (nodes.length) nodes.push(el("span", "split"));
    for (const one of views) nodes.push(button(`${prefix}-${one.view}`, one.label, one.icon, true, one.view === view, () => setView(one.view)));
  }
  tools.replaceChildren(...nodes);
}

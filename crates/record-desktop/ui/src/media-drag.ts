// Dragging files between the panels of the program: one payload for all.
//
// A drag carries a list of files as JSON under the `record/media` type, and
// their paths as plain text for anything outside the program. Three roads
// bring a drag to a target, and each target listens to all three:
//
// - HTML drag and drop, from a list that lets its rows be dragged.
// - A pointer drag, for lists that move their files with the pointer
//   themselves (the media pool, and every list in the desktop program on
//   Windows, where the window takes the drops of the system and HTML drops
//   inside the page never arrive).
// - A drag from the system (Windows Explorer), which the desktop program
//   reports with the paths and a position.

export type MediaKind = "audio" | "video" | "image" | "other";

/** One dragged file. `seconds` is its length, when the source knows it. */
export interface MediaRef {
  path: string;
  name: string;
  kind: MediaKind;
  seconds?: number;
}

export const MEDIA_MIME = "record/media";

const extensionOf = (name: string) => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
};

/** The kind of a file, from its extension. */
export function mediaKind(name: string): MediaKind {
  const end = extensionOf(name);
  if (["mp3", "wav", "flac", "m4a", "ogg", "aac", "opus", "aiff", "aif", "wma"].includes(end)) return "audio";
  if (["mp4", "mkv", "webm", "mov", "avi", "m4v", "wmv"].includes(end)) return "video";
  if (["png", "jpg", "jpeg", "gif", "bmp", "webp", "tif", "tiff"].includes(end)) return "image";
  return "other";
}

/** A dragged file from its path. */
export function mediaRef(path: string, name?: string, seconds?: number): MediaRef {
  const shown = name ?? path.split(/[\\/]/).pop() ?? path;
  return { path, name: shown, kind: mediaKind(shown), ...(seconds !== undefined && Number.isFinite(seconds) && seconds > 0 ? { seconds } : {}) };
}

/** The files of an HTML drag that started in this page, until it ends. A drop target cannot read the data before the drop. */
let active: MediaRef[] | null = null;

/** The files dragged in this page now, by any road but the system's. */
export const draggingMedia = (): MediaRef[] | null => active;

/** Puts the files on an HTML drag. */
export function setMediaDrag(data: DataTransfer, items: MediaRef[]): void {
  data.setData(MEDIA_MIME, JSON.stringify(items));
  data.setData("text/plain", items.map((item) => item.path).join("\n"));
  data.effectAllowed = "copy";
  active = items;
}

/** Whether an HTML drag carries files of the program (readable during dragover). */
export function hasMediaDrag(data: DataTransfer | null): boolean {
  return Boolean(data && [...data.types].includes(MEDIA_MIME));
}

function parse(text: string): MediaRef[] | null {
  try {
    const list = JSON.parse(text) as unknown;
    if (!Array.isArray(list)) return null;
    const items = list.filter((one): one is MediaRef => Boolean(one) && typeof (one as MediaRef).path === "string" && (one as MediaRef).path !== "");
    return items.length ? items.map((one) => ({ ...mediaRef(one.path, typeof one.name === "string" ? one.name : undefined, one.seconds), ...(one.kind ? { kind: one.kind } : {}) })) : null;
  } catch {
    return null;
  }
}

/** The files of an HTML drag: at the drop, its data; before it, the drag of this page, if it is one. */
export function readMediaDrag(data: DataTransfer | null): MediaRef[] | null {
  const text = data?.getData(MEDIA_MIME) ?? "";
  return (text && parse(text)) || (hasMediaDrag(data) ? active : null);
}

/**
 * Whether HTML drags work in this window. In the desktop program on Windows
 * the window takes the drops itself, so a list moves its files by pointer.
 */
export function htmlDragWorks(): boolean {
  return !(window.__TAURI__ && /Windows/i.test(navigator.userAgent));
}

/** Makes an element a source of a file drag, by the road that works here. */
export function dragSource(node: HTMLElement, items: () => MediaRef[]): void {
  if (htmlDragWorks()) {
    node.draggable = true;
    node.addEventListener("dragstart", (event) => {
      if (event.dataTransfer) setMediaDrag(event.dataTransfer, items());
    });
    node.addEventListener("dragend", () => {
      active = null;
    });
  } else {
    node.addEventListener("pointerdown", (event) => {
      if (event.button === 0) followMediaDrag(event, items());
    });
  }
}

// ---- The pointer road.

export interface PointerMediaDrag {
  phase: "move" | "drop" | "cancel";
  items: MediaRef[];
  x: number;
  y: number;
}

/** A target answers whether the files would land where the pointer is. */
type PointerTarget = (drag: PointerMediaDrag) => boolean;
const pointerTargets = new Set<PointerTarget>();

/** Listens to pointer drags of files. Answers a function that stops listening. */
export function onPointerMediaDrag(target: PointerTarget): () => void {
  pointerTargets.add(target);
  return () => pointerTargets.delete(target);
}

/**
 * Follows a press that may become a drag of files: past a few pixels it is
 * one, and each target hears where it goes. `chip` shows the names by the
 * pointer; a source that draws its own leaves it off.
 */
export function followMediaDrag(down: PointerEvent, items: MediaRef[], options: { chip?: boolean } = {}): void {
  if (!items.length) return;
  const start = { x: down.clientX, y: down.clientY };
  let started = false;
  let chip: HTMLElement | null = null;
  const tell = (phase: PointerMediaDrag["phase"], event: PointerEvent) => {
    let taken = false;
    for (const target of pointerTargets) if (target({ phase, items, x: event.clientX, y: event.clientY })) taken = true;
    return taken;
  };
  const move = (event: PointerEvent) => {
    if (!started) {
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < 6) return;
      started = true;
      active = items;
      if (options.chip !== false) {
        chip = document.createElement("div");
        chip.className = "media-drag-chip";
        chip.textContent = items.length === 1 ? items[0]!.name : `${items[0]!.name} +${items.length - 1}`;
        document.body.append(chip);
      }
    }
    const taken = tell("move", event);
    if (chip) {
      chip.style.transform = `translate(${event.clientX + 14}px, ${event.clientY + 12}px)`;
      chip.classList.toggle("ok", taken);
    }
  };
  const end = (event: PointerEvent) => {
    document.removeEventListener("pointermove", move, true);
    document.removeEventListener("pointerup", end, true);
    document.removeEventListener("pointercancel", end, true);
    chip?.remove();
    if (!started) return;
    active = null;
    tell(event.type === "pointerup" ? "drop" : "cancel", event);
  };
  document.addEventListener("pointermove", move, true);
  document.addEventListener("pointerup", end, true);
  document.addEventListener("pointercancel", end, true);
}

// ---- The system road: files from Explorer, in the desktop program.

export interface NativeFileDrag {
  phase: "enter" | "over" | "drop" | "leave";
  items: MediaRef[];
  /** In CSS pixels of the page. */
  x: number;
  y: number;
}

/**
 * Listens to drags of files from the system onto this window. Only the
 * desktop program has them; in a browser the page's own drop events bring
 * File objects instead.
 */
export function onNativeFileDrag(handler: (drag: NativeFileDrag) => void): void {
  const tauri = window.__TAURI__;
  if (!tauri) return;
  const own = tauri.webviewWindow?.getCurrentWebviewWindow();
  const listen = own ? own.listen.bind(own) : tauri.event.listen;
  let items: MediaRef[] = [];
  let last = { x: -1, y: -1 };
  const where = (payload: unknown) => {
    const position = (payload as { position?: { x: number; y: number } } | null)?.position;
    // The position comes in physical pixels of the window.
    if (position) last = { x: position.x / (window.devicePixelRatio || 1), y: position.y / (window.devicePixelRatio || 1) };
    return last;
  };
  const pathsOf = (payload: unknown): MediaRef[] => {
    const paths = (payload as { paths?: string[] } | null)?.paths ?? [];
    // A drag of a row of this page, taken by the window: its own files.
    return paths.length ? paths.map((path) => mediaRef(path)) : (active ?? []);
  };
  void listen("tauri://drag-enter", (event) => {
    items = pathsOf(event.payload);
    handler({ phase: "enter", items, ...where(event.payload) });
  });
  void listen("tauri://drag-over", (event) => handler({ phase: "over", items, ...where(event.payload) }));
  void listen("tauri://drag-drop", (event) => {
    const dropped = pathsOf(event.payload);
    handler({ phase: "drop", items: dropped.length ? dropped : items, ...where(event.payload) });
    items = [];
  });
  void listen("tauri://drag-leave", () => {
    handler({ phase: "leave", items, ...last });
    items = [];
  });
}

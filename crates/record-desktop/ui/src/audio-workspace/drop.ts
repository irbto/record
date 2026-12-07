// The audio workspace: files dragged onto the tracks.
//
// A file from the Files panel, the media pool of the video screen, or the
// system lands where it is let go: on a track it goes into that track at the
// time under the pointer; anywhere else in the track area it becomes a new
// track starting there. While it is dragged, a ghost shows where it goes.

import { draggingMedia, hasMediaDrag, mediaRef, type MediaRef, onNativeFileDrag, onPointerMediaDrag, readMediaDrag } from "../media-drag";
import { el, fileName, hms, type Row } from "./core";
import { rec, ws } from "./state";
import { frameAtClient, frameToX, isLabel, laneLeft, rate, setSelection, snapFrame, toast } from "./view";
import { openProject, run } from "./document";

interface Target {
  /** The track it goes into, or null for a new track. */
  track: number | null;
  at: number;
  row: Row | null;
}

/** The width of the ghost of a file whose length is not known, in pixels. */
const UNKNOWN_W = 160;

let ghost: HTMLElement | null = null;
let ghostRow: HTMLElement | null = null;
/** When the last drop was taken, so the same drop by a second road is not taken again. */
let lastDrop = 0;

const usable = (items: MediaRef[]) => items.filter((item) => item.kind !== "image");

/** Where files let go at this point would go, or null when they cannot go there. */
function targetAt(x: number, y: number): Target | null {
  if (rec.phase !== "idle" || !ws.tracksNode?.isConnected || !ws.tracksNode.getClientRects().length) return null;
  const box = ws.tracksNode.getBoundingClientRect();
  if (x < box.left || x > box.right || y < box.top || y > box.bottom) return null;
  // Something over the tracks, as a dialog or a menu, takes the drop instead.
  const hit = document.elementFromPoint(x, y);
  if (hit && !ws.tracksNode.contains(hit)) return null;
  const at = Math.max(0, Math.round(snapFrame(frameAtClient(Math.max(x, laneLeft())))));
  for (const row of ws.rows) {
    const rect = row.root.getBoundingClientRect();
    if (y < rect.top || y >= rect.bottom) continue;
    // A label track, or the track being recorded, takes no audio.
    if (!row.track || isLabel(row.track)) return null;
    return { track: row.track.id, at, row };
  }
  // An automation lane belongs to its track: not a place for a file.
  for (const lane of ws.laneRows) {
    const rect = lane.getBoundingClientRect();
    if (y >= rect.top && y < rect.bottom) return null;
  }
  return { track: null, at, row: null };
}

function ghostText(items: MediaRef[], at: number): string {
  const first = items[0]?.name ?? "File";
  const name = items.length > 1 ? `${first} +${items.length - 1}` : first;
  return `${name} · ${hms(at / rate()).replace(/^00:/, "")}`;
}

function ghostWidth(items: MediaRef[]): number {
  const seconds = items.reduce((sum, item) => sum + (item.seconds ?? 0), 0);
  const known = items.length > 0 && items.every((item) => item.seconds);
  // Never much wider than the lane: the rest is out of sight anyway.
  return known ? Math.min(ws.laneWidth + 8, Math.max(24, (seconds * rate()) / ws.spp)) : UNKNOWN_W;
}

/** Shows where the files would go; answers whether they can go there. */
function hover(x: number, y: number, items: MediaRef[]): boolean {
  const list = usable(items);
  const target = list.length ? targetAt(x, y) : null;
  if (!target) {
    clear();
    return false;
  }
  if (!ghost) {
    ghost = el("div", "aw-drop-ghost dither");
    ghost.append(el("span", "aw-drop-name"));
  }
  let lane: HTMLElement;
  if (target.row) {
    ghostRow?.remove();
    ghostRow = null;
    lane = target.row.lane;
    ghost.classList.remove("new");
  } else {
    if (!ghostRow) {
      ghostRow = el("div", "aw-drop-row");
      ghostRow.append(el("div", "aw-drop-head", "New track"), el("div", "aw-drop-lane"));
    }
    // Right under the last track, where + Add track is.
    const before = ws.addRow && !ws.addRow.hidden ? ws.addRow : ws.emptyNode;
    if (ghostRow.nextSibling !== before) ws.tracksNode.insertBefore(ghostRow, before);
    lane = ghostRow.lastElementChild as HTMLElement;
    ghost.classList.add("new");
  }
  if (ghost.parentElement !== lane) lane.append(ghost);
  ghost.style.left = `${Math.round(frameToX(target.at))}px`;
  ghost.style.width = `${Math.round(ghostWidth(list))}px`;
  ghost.firstElementChild!.textContent = ghostText(list, target.at);
  ghost.title = target.track === null ? "Drop to add a new track here" : "Drop to insert into this track here";
  ws.tracksNode.classList.add("dropping");
  return true;
}

function clear(): void {
  ghost?.remove();
  ghostRow?.remove();
  ghostRow = null;
  ws.tracksNode?.classList.remove("dropping");
}

/** Lets the files go at this point: imports them there. */
function land(x: number, y: number, items: MediaRef[]): boolean {
  const list = usable(items);
  const target = list.length ? targetAt(x, y) : null;
  clear();
  if (!target) {
    if (items.length && !list.length) toast("Pictures cannot go into an audio track", "bad");
    return false;
  }
  lastDrop = performance.now();
  void importAt(list, target);
  return true;
}

/** Imports the files at the target, one after another, and selects what came in. */
async function importAt(items: MediaRef[], target: Target): Promise<void> {
  if (!ws.doc) await openProject("", false);
  if (!ws.doc) return;
  let at = target.at;
  let end = at;
  const made: number[] = [];
  for (const item of items) {
    const before = target.track === null ? undefined : ws.doc.tracks.find((t) => t.id === target.track);
    const next = await run({ kind: "importFile", path: item.path, track: target.track, at }, `Import ${item.name || fileName(item.path)}`);
    if (!next) break;
    if (target.track === null) {
      const id = next.made[0] ?? null;
      const track = id === null ? undefined : next.tracks.find((t) => t.id === id);
      if (id === null || !track) continue;
      made.push(id);
      end = Math.max(end, track.frames);
    } else {
      const track = next.tracks.find((t) => t.id === target.track);
      // An insert lengthens the track by the file; past its end, silence comes first.
      const length = Math.max(0, (track?.frames ?? 0) - Math.max(before?.frames ?? 0, at));
      if (!made.length) made.push(target.track);
      at += length;
      end = at;
    }
  }
  if (!made.length) return;
  setSelection(target.at, end, made);
  toast(items.length === 1 ? `Imported ${items[0]!.name}` : `Imported ${items.length} files`, "good");
}

// ---- The three roads.

/** The files of an HTML drag from outside the program: only their names are known, and only at the drop. */
function outsideFiles(data: DataTransfer | null): MediaRef[] {
  if (!data) return [];
  const files = [...data.files];
  if (files.length) {
    return files.map((file) => {
      const path = (file as File & { path?: string }).path;
      // A browser gives no paths; the demo engine makes up its sound from the name.
      return mediaRef(path || file.name, file.name);
    });
  }
  const count = [...data.items].filter((item) => item.kind === "file").length || 1;
  return [{ path: "", name: count === 1 ? "File" : `${count} files`, kind: "other" }];
}

const isOutside = (data: DataTransfer | null) => Boolean(data && !hasMediaDrag(data) && [...data.types].includes("Files"));

function setupHtmlDrops(): void {
  const node = ws.tracksNode;
  const over = (event: DragEvent) => {
    const data = event.dataTransfer;
    const items = hasMediaDrag(data) ? (readMediaDrag(data) ?? draggingMedia() ?? []) : isOutside(data) ? outsideFiles(data) : [];
    if (!items.length) return;
    // A placeholder of a file from outside has no path yet: still a ghost.
    const shown = items.map((item) => (item.path ? item : { ...item, kind: "other" as const }));
    if (hover(event.clientX, event.clientY, shown)) {
      event.preventDefault();
      if (data) data.dropEffect = "copy";
    } else if (data) data.dropEffect = "none";
  };
  node.addEventListener("dragenter", over);
  node.addEventListener("dragover", over);
  node.addEventListener("dragleave", (event) => {
    const to = event.relatedTarget as Node | null;
    if (!to || !node.contains(to)) clear();
  });
  node.addEventListener("drop", (event) => {
    const data = event.dataTransfer;
    if (!hasMediaDrag(data) && !isOutside(data)) return;
    event.preventDefault();
    // In the desktop program the window reports files of the system with their paths: that road takes them.
    if (isOutside(data) && window.__TAURI__) {
      clear();
      return;
    }
    const items = hasMediaDrag(data) ? (readMediaDrag(data) ?? []) : outsideFiles(data).filter((item) => item.path);
    if (!items.length) {
      clear();
      return;
    }
    if (isOutside(data) && !ws.bridge.demo) {
      clear();
      toast("Drop files from Explorer in the desktop program", "bad");
      return;
    }
    land(event.clientX, event.clientY, items);
  });
  // A drag that ends anywhere else leaves no ghost behind.
  window.addEventListener("dragend", clear, true);
  window.addEventListener("drop", () => window.setTimeout(clear), true);
}

/** Lets files be dragged onto the tracks. Called once, when the workspace is built. */
export function setupDrops(): void {
  setupHtmlDrops();
  onPointerMediaDrag((drag) => {
    if (drag.phase === "move") return hover(drag.x, drag.y, drag.items);
    if (drag.phase === "drop") return land(drag.x, drag.y, drag.items);
    clear();
    return false;
  });
  onNativeFileDrag((drag) => {
    if (drag.phase === "leave") return clear();
    if (drag.phase !== "drop") return void hover(drag.x, drag.y, drag.items);
    // The same drop may have come by the page's own events already.
    if (performance.now() - lastDrop < 400) return clear();
    land(drag.x, drag.y, drag.items);
  });
}

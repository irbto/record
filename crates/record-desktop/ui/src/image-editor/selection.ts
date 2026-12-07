import { boundsOf, frameOf, hits, rotate, union } from "./geometry";
import { HANDLE, ROT_REACH, TOLERANCE, isBox } from "./model";
import type { Frame, Handle, Point, Shape } from "./model";
import { insideMask, maskTarget } from "./overlay";
import { E } from "./state";
import { commitText } from "./tools";
import { changed, toImage, toScreen } from "./view";

// ---------------------------------------------------------------- selection

export const selectedShapes = () => E.shapes.filter((s) => E.selected.has(s.id));
export const editable = (s: Shape) => !s.hidden && !s.locked;

/** The frame that the handles of the selection sit on, in image space. */
export function selectionFrame(): Frame | null {
  const list = selectedShapes();
  if (!list.length) return null;
  const only = list.length === 1 ? list[0]! : null;
  if (only && (only.kind === "line" || only.kind === "arrow")) return null;
  if (only && isBox(only.kind)) return frameOf(only);
  const r = union(list.map(boundsOf))!;
  return { cx: r.x + r.w / 2, cy: r.y + r.h / 2, w: r.w, h: r.h, rot: 0 };
}

export const HANDLE_SPOTS: [Handle, number, number][] = [
  ["nw", -1, -1],
  ["n", 0, -1],
  ["ne", 1, -1],
  ["e", 1, 0],
  ["se", 1, 1],
  ["s", 0, 1],
  ["sw", -1, 1],
  ["w", -1, 0],
];

/** Every handle of the selection, in screen space. */
export function selectionHandles(): { id: Handle; at: Point }[] {
  const list = selectedShapes();
  if (!list.length || list.some((s) => s.locked)) return [];
  const only = list.length === 1 ? list[0]! : null;
  if (only && (only.kind === "line" || only.kind === "arrow")) {
    return [
      { id: "p0", at: toScreen(only.pts[0]!) },
      { id: "p1", at: toScreen(only.pts[1]!) },
    ];
  }
  const f = selectionFrame()!;
  const out: { id: Handle; at: Point }[] = [];
  const small = f.w * E.zoom < 24 || f.h * E.zoom < 24;
  for (const [id, ux, uy] of HANDLE_SPOTS) {
    if (small && (ux === 0 || uy === 0)) continue;
    const local = rotate({ x: (ux * f.w) / 2, y: (uy * f.h) / 2 }, f.rot);
    out.push({ id, at: toScreen({ x: f.cx + local.x, y: f.cy + local.y }) });
  }
  const turnable = !list.every((s) => s.kind === "blur");
  if (turnable) {
    const n = rotate({ x: 0, y: -f.h / 2 }, f.rot);
    const at = toScreen({ x: f.cx + n.x, y: f.cy + n.y });
    const up = rotate({ x: 0, y: -1 }, f.rot);
    out.push({ id: "rot", at: { x: at.x + up.x * ROT_REACH, y: at.y + up.y * ROT_REACH } });
  }
  return out;
}

export function handleAt(screen: Point): Handle | null {
  const list = selectionHandles();
  // The last drawn handle is on top.
  for (let i = list.length - 1; i >= 0; i--) {
    const handle = list[i]!;
    if (Math.abs(screen.x - handle.at.x) <= HANDLE + 3 && Math.abs(screen.y - handle.at.y) <= HANDLE + 3) return handle.id;
  }
  return null;
}

export function cropHandles(): { id: Handle; at: Point }[] {
  if (!E.cropRect) return [];
  const r = E.cropRect;
  return HANDLE_SPOTS.map(([id, ux, uy]) => ({ id, at: toScreen({ x: r.x + ((ux + 1) / 2) * r.w, y: r.y + ((uy + 1) / 2) * r.h }) }));
}

/** The top shape under an image point that takes the pointer. */
export function shapeAt(p: Point): Shape | null {
  const tol = TOLERANCE / E.zoom;
  for (let i = E.shapes.length - 1; i >= 0; i--) {
    const shape = E.shapes[i]!;
    if (editable(shape) && hits(shape, p, tol)) return shape;
  }
  return null;
}

export function select(ids: Iterable<number>): void {
  commitText();
  E.selected = new Set(ids);
  E.backgroundActive = false;
  if (E.maskEdit && !E.selected.has(E.maskEdit)) E.maskEdit = 0;
  changed(false);
}

export function selectBackground(): void {
  select([]);
  E.backgroundActive = true;
  changed(false);
}

/** The ids of a shape and every shape grouped with it. */
export function members(id: number): number[] {
  const shape = E.shapes.find((s) => s.id === id);
  if (!shape?.group) return [id];
  return E.shapes.filter((s) => s.group === shape.group && editable(s)).map((s) => s.id);
}

function cursorFor(handle: Handle, frameRot: number): string {
  if (handle === "rot") return "grab";
  if (handle === "p0" || handle === "p1") return "crosshair";
  const spot = HANDLE_SPOTS.find(([id]) => id === handle)!;
  const angle = Math.atan2(spot[2], spot[1]) + frameRot;
  const step = ((Math.round(angle / (Math.PI / 4)) % 4) + 4) % 4;
  return ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][step]!;
}

export function setCursor(screen: Point | null): void {
  let cursor = "default";
  if (E.spaceDown || E.tool === "hand") cursor = E.drag?.type === "pan" ? "grabbing" : "grab";
  else if (E.drag?.type === "pan") cursor = "grabbing";
  else if (E.drag?.type === "rotate") cursor = "grabbing";
  else if (E.tool === "zoom") cursor = E.altDown ? "zoom-out" : "zoom-in";
  else if (E.tool === "text") cursor = "text";
  else if (E.tool === "eyedropper") cursor = "copy";
  else if (E.tool === "crop") {
    cursor = "crosshair";
    if (screen && E.cropRect) {
      const handle = cropHandles().find((h) => Math.abs(screen.x - h.at.x) <= HANDLE + 3 && Math.abs(screen.y - h.at.y) <= HANDLE + 3);
      const p = toImage(screen.x, screen.y);
      if (handle) cursor = cursorFor(handle.id, 0);
      else if (p.x >= E.cropRect.x && p.x <= E.cropRect.x + E.cropRect.w && p.y >= E.cropRect.y && p.y <= E.cropRect.y + E.cropRect.h) cursor = "move";
    }
  } else if (E.tool !== "select") cursor = "crosshair";
  else if (screen) {
    const handle = E.hoverHandle;
    const masked = maskTarget();
    if (handle) cursor = cursorFor(handle, masked ? 0 : (selectionFrame()?.rot ?? 0));
    else if (masked && insideMask(masked.mask!, toImage(screen.x, screen.y))) cursor = "move";
    else if (E.hoverId) cursor = "move";
  }
  if (E.pickColor) cursor = "copy";
  E.view.style.cursor = cursor;
}

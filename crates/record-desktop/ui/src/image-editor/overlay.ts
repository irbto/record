import { HANDLE, isBox } from "./model";
import type { Handle, Mask, Point, Shape } from "./model";
import { HANDLE_SPOTS, selectedShapes, selectionFrame, selectionHandles } from "./selection";
import { E } from "./state";
import { toScreen } from "./view";

/** The mask of the layer whose mask is edited in the canvas, while it is the only selection. */
export function maskTarget(): Shape | null {
  if (!E.maskEdit || E.tool !== "select" || E.selected.size !== 1 || !E.selected.has(E.maskEdit)) return null;
  const shape = E.shapes.find((s) => s.id === E.maskEdit);
  return shape?.mask ? shape : null;
}

function maskHandles(mask: Mask): { id: Handle; at: Point }[] {
  return HANDLE_SPOTS.map(([id, ux, uy]) => ({ id, at: toScreen({ x: mask.x + ((ux + 1) / 2) * mask.w, y: mask.y + ((uy + 1) / 2) * mask.h }) }));
}

export function maskHandleAt(screen: Point): Handle | null {
  const shape = maskTarget();
  if (!shape) return null;
  const handle = maskHandles(shape.mask!).find((h) => Math.abs(screen.x - h.at.x) <= HANDLE + 3 && Math.abs(screen.y - h.at.y) <= HANDLE + 3);
  return handle?.id ?? null;
}

export function insideMask(mask: Mask, p: Point): boolean {
  if (mask.kind === "rect") return p.x >= mask.x && p.x <= mask.x + mask.w && p.y >= mask.y && p.y <= mask.y + mask.h;
  const rx = mask.w / 2 || 1e-6;
  const ry = mask.h / 2 || 1e-6;
  return ((p.x - mask.x - rx) / rx) ** 2 + ((p.y - mask.y - ry) / ry) ** 2 <= 1;
}

export function drawMask(mask: Mask): void {
  const purple = "#ac7aff";
  const trace = (grow: number) => {
    const a = toScreen({ x: mask.x - grow, y: mask.y - grow });
    const w = (mask.w + grow * 2) * E.zoom;
    const h = (mask.h + grow * 2) * E.zoom;
    E.g.beginPath();
    if (mask.kind === "rect") E.g.rect(a.x, a.y, w, h);
    else E.g.ellipse(a.x + w / 2, a.y + h / 2, Math.max(0, w / 2), Math.max(0, h / 2), 0, 0, Math.PI * 2);
    E.g.stroke();
  };
  E.g.save();
  E.g.strokeStyle = purple;
  E.g.setLineDash([5, 3]);
  trace(0);
  if (mask.feather > 0) {
    E.g.globalAlpha = 0.45;
    E.g.setLineDash([2, 3]);
    trace(mask.feather / 2);
    if (Math.min(mask.w, mask.h) > mask.feather) trace(-mask.feather / 2);
  }
  E.g.restore();
  for (const handle of maskHandles(mask)) square(handle.at, E.hoverHandle === handle.id ? "#ffffff" : purple);
}

export function square(at: Point, color: string): void {
  E.g.fillStyle = "#0c0c0c";
  E.g.strokeStyle = color;
  E.g.fillRect(at.x - HANDLE, at.y - HANDLE, HANDLE * 2, HANDLE * 2);
  E.g.strokeRect(at.x - HANDLE + 0.5, at.y - HANDLE + 0.5, HANDLE * 2 - 1, HANDLE * 2 - 1);
}

export function drawHandles(): void {
  if (E.editingId) return;
  const frame = selectionFrame();
  const list = selectionHandles();
  if (frame && list.length) {
    const corners = (["nw", "ne", "se", "sw"] as const).map((id) => list.find((h) => h.id === id)!.at);
    const many = E.selected.size > 1 || !isBox(selectedShapes()[0]!.kind);
    if (many) {
      E.g.setLineDash([3, 3]);
      E.g.strokeStyle = "#41d6e0";
      E.g.beginPath();
      corners.forEach((p, i) => (i ? E.g.lineTo(p.x, p.y) : E.g.moveTo(p.x, p.y)));
      E.g.closePath();
      E.g.stroke();
      E.g.setLineDash([]);
    }
    const rot = list.find((h) => h.id === "rot");
    if (rot) {
      const n = list.find((h) => h.id === "n")!.at;
      E.g.strokeStyle = "#41d6e0";
      E.g.beginPath();
      E.g.moveTo(n.x, n.y);
      E.g.lineTo(rot.at.x, rot.at.y);
      E.g.stroke();
    }
  }
  for (const handle of list) {
    if (handle.id === "rot") {
      E.g.fillStyle = E.hoverHandle === "rot" ? "#41d6e0" : "#0c0c0c";
      E.g.strokeStyle = "#41d6e0";
      E.g.beginPath();
      E.g.arc(handle.at.x, handle.at.y, HANDLE, 0, Math.PI * 2);
      E.g.fill();
      E.g.stroke();
    } else if (handle.id === "p0" || handle.id === "p1") {
      E.g.fillStyle = E.hoverHandle === handle.id ? "#41d6e0" : "#0c0c0c";
      E.g.strokeStyle = "#41d6e0";
      E.g.beginPath();
      E.g.arc(handle.at.x, handle.at.y, HANDLE + 0.5, 0, Math.PI * 2);
      E.g.fill();
      E.g.stroke();
    } else square(handle.at, E.hoverHandle === handle.id ? "#ffffff" : "#41d6e0");
  }
}

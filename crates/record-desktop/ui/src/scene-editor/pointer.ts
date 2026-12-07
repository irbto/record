// Geometry of layers and the pointer tools on the canvas.

import * as vdraw from "../vdraw";
import { addFilter, save, scene, screenLayer } from "../scene";
import type { Layer } from "../scene";
import { liveHost, placed } from "../live";
import { area, byId, clamp, ed, layers, locked, pickedLayers, primary } from "./state";
import type { Frac } from "./state";
import { commit, pick, restore } from "./history";
import { cropFilter, cropRect, screenRect, setZoom, toWorld } from "./canvas";
import { showLayerMenu } from "./commands";
import { renderPanel, showTab } from "./panel";

// ---- Geometry of layers. ----

export function boundsOf(list: Layer[]): Frac {
  const x = Math.min(...list.map((one) => one.x));
  const y = Math.min(...list.map((one) => one.y));
  return { x, y, w: Math.max(...list.map((one) => one.x + one.w)) - x, h: Math.max(...list.map((one) => one.y + one.h)) - y };
}

/** The topmost layer under a point of the screen that the pointer may take. */
function layerUnder(x: number, y: number): Layer | null {
  for (const layer of layers()) {
    if (!layer.visible || layer.locked) continue;
    const r = screenRect(layer);
    if (x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return layer;
  }
  // Under every overlay lies the screen.
  const screen = screenLayer();
  const r = screenRect(screen);
  if (!screen.locked && x >= r.x && x <= r.x + r.width && y >= r.y && y <= r.y + r.height) return screen;
  return null;
}

/** Where a moving set of edges may snap: the page, its centre, and the other layers. */
function snapTargets(skip: Set<string>): { xs: number[]; ys: number[] } {
  const xs = [0, 0.5, 1];
  const ys = [0, 0.5, 1];
  for (const layer of layers()) {
    if (!layer.visible || skip.has(layer.id)) continue;
    xs.push(layer.x, layer.x + layer.w / 2, layer.x + layer.w);
    ys.push(layer.y, layer.y + layer.h / 2, layer.y + layer.h);
  }
  return { xs, ys };
}

/** The nearest snap of some edges to the targets, within `reach`: the shift and the line. */
function nearest(edges: number[], targets: number[], reach: number): { shift: number; at: number } | null {
  let best: { shift: number; at: number } | null = null;
  for (const edge of edges) {
    for (const target of targets) {
      const shift = target - edge;
      if (Math.abs(shift) <= reach && (!best || Math.abs(shift) < Math.abs(best.shift))) best = { shift, at: target };
    }
  }
  return best;
}

// ---- The pointer on the canvas. ----

function cropHit(layer: Layer, x: number, y: number): vdraw.FrameHandle | null {
  return vdraw.frameHit(cropRect(layer, cropFilter(layer)), x, y);
}

function updateCursor(x: number, y: number): void {
  const over = ed.over!;
  ed.hover = "";
  ed.hoverHandle = null;
  if (ed.tool === "hand" || ed.space) {
    over.style.cursor = ed.drag?.kind === "pan" ? "grabbing" : "grab";
    return;
  }
  const main = primary();
  const editable = main && main.visible && !main.locked && !locked() && ed.picked.size === 1;
  if (ed.tool === "crop" && editable) {
    const handle = cropHit(main, x, y);
    if (handle) {
      ed.hoverHandle = handle === "move" ? null : handle;
      over.style.cursor = vdraw.handleCursors[handle];
      return;
    }
  }
  if (ed.tool === "select" && editable) {
    const handle = vdraw.frameHit(screenRect(main), x, y);
    if (handle && handle !== "move") {
      ed.hoverHandle = handle;
      over.style.cursor = vdraw.handleCursors[handle];
      return;
    }
  }
  const under = layerUnder(x, y);
  ed.hover = under?.id ?? "";
  over.style.cursor = under ? (locked() ? "pointer" : "move") : "default";
}

function startCrop(layer: Layer, handle: vdraw.FrameHandle, x: number, y: number): void {
  const filter = cropFilter(layer);
  ed.drag = { kind: "crop", handle, x0: x, y0: y, id: layer.id, from: { left: filter?.left ?? 0, top: filter?.top ?? 0, right: filter?.right ?? 0, bottom: filter?.bottom ?? 0 }, moved: false };
}

export function onPointerDown(event: PointerEvent): void {
  const over = ed.over!;
  const { x, y } = vdraw.pointerAt(over, event);
  over.focus({ preventScroll: true });
  if (event.button === 1 || (event.button === 0 && (ed.tool === "hand" || ed.space))) {
    ed.drag = { kind: "pan", sx: x, sy: y, px: ed.panX, py: ed.panY, moved: false };
    over.setPointerCapture(event.pointerId);
    event.preventDefault();
    updateCursor(x, y);
    return;
  }
  if (event.button === 2) {
    const under = layerUnder(x, y);
    if (under) {
      if (!ed.picked.has(under.id)) pick([under.id]);
      else scene.selected = under.id;
      showLayerMenu(under, event.clientX, event.clientY);
    }
    return;
  }
  if (event.button !== 0) return;
  const world = toWorld(x, y);
  const main = primary();
  const editable = main && main.visible && !main.locked && !locked() && ed.picked.size === 1;
  if (ed.tool === "crop" && editable) {
    const handle = cropHit(main, x, y);
    if (handle) {
      startCrop(main, handle, world.x, world.y);
      over.setPointerCapture(event.pointerId);
      return;
    }
  }
  if (ed.tool === "select" && editable) {
    const handle = vdraw.frameHit(screenRect(main), x, y);
    if (handle && handle !== "move") {
      const at = placed(main);
      ed.drag = { kind: "resize", handle, x0: world.x, y0: world.y, id: main.id, from: { x: at.x, y: at.y, w: at.w, h: at.h }, moved: false };
      over.setPointerCapture(event.pointerId);
      return;
    }
  }
  const under = layerUnder(x, y);
  if (under) {
    if (event.shiftKey || event.ctrlKey || event.metaKey) {
      const next = new Set(ed.picked);
      if (next.has(under.id)) next.delete(under.id);
      else next.add(under.id);
      pick([...next], next.has(under.id) ? under.id : [...next][0]);
      if (!next.has(under.id)) return;
    } else if (!ed.picked.has(under.id)) pick([under.id]);
    else scene.selected = under.id;
    if (ed.tool === "crop") return;
    if (!locked()) {
      const from = new Map<string, Frac>();
      for (const layer of pickedLayers()) if (!layer.locked) from.set(layer.id, (({ x, y, w, h }) => ({ x, y, w, h }))(placed(layer)));
      ed.drag = { kind: "move", x0: world.x, y0: world.y, from, moved: false };
      over.setPointerCapture(event.pointerId);
    }
    return;
  }
  // A drag over the empty page draws a box that picks.
  const base = event.shiftKey || event.ctrlKey ? new Set(ed.picked) : new Set<string>();
  if (!base.size) pick([]);
  ed.drag = { kind: "marquee", x0: world.x, y0: world.y, x1: world.x, y1: world.y, base, moved: false };
  over.setPointerCapture(event.pointerId);
}

export function onPointerMove(event: PointerEvent): void {
  const over = ed.over!;
  const { x, y } = vdraw.pointerAt(over, event);
  const world = toWorld(x, y);
  const a = area();
  ed.pointer = { x: world.x, y: world.y };
  const drag = ed.drag;
  if (!drag) {
    updateCursor(x, y);
    return;
  }
  ed.guides = { x: [], y: [] };
  const snaps = !(event.ctrlKey || event.metaKey);
  const reachX = 6 / (ed.zoom * a.width);
  const reachY = 6 / (ed.zoom * a.height);
  switch (drag.kind) {
    case "pan":
      ed.panX = drag.px + (x - drag.sx);
      ed.panY = drag.py + (y - drag.sy);
      ed.fit = false;
      drag.moved = true;
      return;
    case "marquee": {
      drag.x1 = world.x;
      drag.y1 = world.y;
      drag.moved = drag.moved || Math.abs(drag.x1 - drag.x0) * ed.zoom > 3 || Math.abs(drag.y1 - drag.y0) * ed.zoom > 3;
      if (!drag.moved) return;
      const [x0, y0, x1, y1] = [Math.min(drag.x0, drag.x1) / a.width, Math.min(drag.y0, drag.y1) / a.height, Math.max(drag.x0, drag.x1) / a.width, Math.max(drag.y0, drag.y1) / a.height];
      const inside = layers().filter((one) => one.visible && !one.locked && one.x < x1 && one.x + one.w > x0 && one.y < y1 && one.y + one.h > y0).map((one) => one.id);
      const ids = [...new Set([...drag.base, ...inside])];
      ed.picked = new Set(ids);
      scene.selected = ids.includes(scene.selected) ? scene.selected : (ids[0] ?? "");
      return;
    }
    case "move": {
      let dx = (world.x - drag.x0) / a.width;
      let dy = (world.y - drag.y0) / a.height;
      if (!drag.moved && Math.hypot(dx * a.width, dy * a.height) * ed.zoom < 3) return;
      drag.moved = true;
      if (event.shiftKey) {
        // Shift keeps the move on one axis.
        if (Math.abs(dx * a.width) > Math.abs(dy * a.height)) dy = 0;
        else dx = 0;
      }
      const list = [...drag.from.values()];
      if (!list.length) return;
      const b = { x: Math.min(...list.map((one) => one.x)), y: Math.min(...list.map((one) => one.y)) };
      const b2 = { x: Math.max(...list.map((one) => one.x + one.w)), y: Math.max(...list.map((one) => one.y + one.h)) };
      if (snaps) {
        const targets = snapTargets(new Set(drag.from.keys()));
        const [l, r, t, bb] = [b.x + dx, b2.x + dx, b.y + dy, b2.y + dy];
        const sx = nearest([l, (l + r) / 2, r], targets.xs, reachX);
        const sy = nearest([t, (t + bb) / 2, bb], targets.ys, reachY);
        if (sx) {
          dx += sx.shift;
          ed.guides.x.push(sx.at);
        }
        if (sy) {
          dy += sy.shift;
          ed.guides.y.push(sy.at);
        }
      }
      for (const [id, from] of drag.from) {
        const layer = byId(id);
        if (layer) Object.assign(layer, { x: from.x + dx, y: from.y + dy, w: from.w, h: from.h }, layer.kind === "capture" ? { auto: false } : {});
      }
      return;
    }
    case "resize": {
      const layer = byId(drag.id);
      if (!layer) return;
      drag.moved = true;
      const f = drag.from;
      const handle = drag.handle;
      const dx = (world.x - drag.x0) / a.width;
      const dy = (world.y - drag.y0) / a.height;
      let [l, t, r, b] = [f.x, f.y, f.x + f.w, f.y + f.h];
      if (handle.includes("w")) l += dx;
      if (handle.includes("e")) r += dx;
      if (handle.includes("n")) t += dy;
      if (handle.includes("s")) b += dy;
      if (snaps) {
        const targets = snapTargets(new Set([layer.id]));
        const snapOne = (value: number, list: number[], reach: number, guides: number[]) => {
          const found = nearest([value], list, reach);
          if (!found) return value;
          guides.push(found.at);
          return value + found.shift;
        };
        if (handle.includes("w")) l = snapOne(l, targets.xs, reachX, ed.guides.x);
        if (handle.includes("e")) r = snapOne(r, targets.xs, reachX, ed.guides.x);
        if (handle.includes("n")) t = snapOne(t, targets.ys, reachY, ed.guides.y);
        if (handle.includes("s")) b = snapOne(b, targets.ys, reachY, ed.guides.y);
      }
      if (event.altKey) {
        // Alt resizes about the centre: the far side moves the other way.
        if (handle.includes("w")) r = f.x + f.w + (f.x - l);
        if (handle.includes("e")) l = f.x - (r - f.x - f.w);
        if (handle.includes("n")) b = f.y + f.h + (f.y - t);
        if (handle.includes("s")) t = f.y - (b - f.y - f.h);
      }
      const least = { w: 4 / a.width, h: 4 / a.height };
      if (r - l < least.w) handle.includes("w") ? (l = r - least.w) : (r = l + least.w);
      if (b - t < least.h) handle.includes("n") ? (t = b - least.h) : (b = t + least.h);
      if (event.shiftKey) {
        // Shift keeps the shape. A corner follows the width; an edge sizes the other way about the centre.
        const aspect = (f.w * a.width) / Math.max(1e-6, f.h * a.height);
        if (handle.length === 2 || handle === "e" || handle === "w") {
          const height = ((r - l) * a.width) / aspect / a.height;
          if (handle.length === 1 || event.altKey) {
            const cy = f.y + f.h / 2;
            [t, b] = [cy - height / 2, cy + height / 2];
          } else if (handle.includes("n")) t = b - height;
          else b = t + height;
        } else {
          const width = ((b - t) * a.height * aspect) / a.width;
          const cx = f.x + f.w / 2;
          [l, r] = [cx - width / 2, cx + width / 2];
        }
      }
      Object.assign(layer, { x: l, y: t, w: r - l, h: b - t }, layer.kind === "capture" ? { auto: false } : {});
      return;
    }
    case "crop": {
      const layer = byId(drag.id);
      if (!layer) return;
      drag.moved = true;
      const dx = ((world.x - drag.x0) / (layer.w * a.width)) * 100;
      const dy = ((world.y - drag.y0) / (layer.h * a.height)) * 100;
      const f = drag.from;
      const next = { ...f };
      const room = 95;
      if (drag.handle === "move") {
        const sx = clamp(dx, -f.left, f.right);
        const sy = clamp(dy, -f.top, f.bottom);
        Object.assign(next, { left: f.left + sx, right: f.right - sx, top: f.top + sy, bottom: f.bottom - sy });
      } else {
        if (drag.handle.includes("w")) next.left = clamp(f.left + dx, 0, room - f.right);
        if (drag.handle.includes("e")) next.right = clamp(f.right - dx, 0, room - f.left);
        if (drag.handle.includes("n")) next.top = clamp(f.top + dy, 0, room - f.bottom);
        if (drag.handle.includes("s")) next.bottom = clamp(f.bottom - dy, 0, room - f.top);
      }
      let filter = cropFilter(layer);
      if (!filter) filter = addFilter(layer, "crop");
      for (const side of ["left", "top", "right", "bottom"] as const) filter[side] = Math.round(next[side] * 10) / 10;
      return;
    }
  }
}

export function onPointerUp(event: PointerEvent): void {
  const drag = ed.drag;
  if (!drag) return;
  ed.drag = null;
  ed.guides = { x: [], y: [] };
  if (ed.over?.hasPointerCapture(event.pointerId)) ed.over.releasePointerCapture(event.pointerId);
  if (!drag.moved) return;
  if (drag.kind === "move" || drag.kind === "resize" || drag.kind === "crop") {
    save();
    const count = drag.kind === "move" ? drag.from.size : 1;
    commit(drag.kind === "move" ? `Move ${count > 1 ? `${count} layers` : (byId([...drag.from.keys()][0] ?? "")?.name ?? "layer")}` : drag.kind === "resize" ? `Resize ${byId(drag.id)?.name ?? "layer"}` : `Crop ${byId(drag.id)?.name ?? "layer"}`);
    liveHost().render();
  }
}

/** Cancels a drag in progress and puts the scene back as it was. */
export function cancelDrag(): boolean {
  const drag = ed.drag;
  if (!drag) return false;
  ed.drag = null;
  ed.guides = { x: [], y: [] };
  if (drag.kind === "pan") {
    ed.panX = drag.px;
    ed.panY = drag.py;
  } else if (drag.kind !== "marquee" && drag.moved) restore(ed.steps[ed.cursor]!.json);
  return true;
}

export function onWheel(event: WheelEvent): void {
  event.preventDefault();
  const { x, y } = vdraw.pointerAt(ed.over!, event);
  if (event.shiftKey && !event.ctrlKey) {
    ed.panX -= event.deltaY;
    ed.fit = false;
    return;
  }
  setZoom(ed.zoom * Math.exp(-event.deltaY * 0.0015), x, y);
}

export function onDoubleClick(event: MouseEvent): void {
  const { x, y } = vdraw.pointerAt(ed.over!, event);
  const under = layerUnder(x, y);
  if (!under) return;
  pick([under.id]);
  showTab("properties");
  ed.closed.delete("content");
  renderPanel();
  ed.panes.properties.querySelector<HTMLElement>("[data-focus]")?.focus();
}

// The pointer on the viewer: the region and the layers.

import * as vdraw from "../vdraw";
import type { Region } from "../types";
import { canvasOf, layerAt, placeOf, save, scene, screenLayer, selectedLayer } from "../scene";
import type { Layer } from "../scene";
import { sceneEditorOpen } from "../scene-editor";
import { host, idle, least, placed as onCanvas, pointer, view } from "./host";
import { syncLayerFields } from "./layers";
import { geometry, layerPointer, stage } from "./viewer";

/**
 * Lets the pointer draw and change the region on the viewer while nothing
 * records: a corner or an edge moves those sides, the inside moves the region,
 * and a drag anywhere else draws a new one.
 */
export function setupRegion(canvas: HTMLCanvasElement): void {
  let held: { handle: vdraw.FrameHandle | "draw"; x: number; y: number; region: Region } | null = null;
  const even = (value: number) => Math.round(value / 2) * 2;
  /** A point of the canvas in desktop pixels, kept inside the preview. */
  const desktopAt = (placed: NonNullable<ReturnType<typeof geometry>>, x: number, y: number) => ({
    x: Math.min(placed.preview.left + placed.preview.width, Math.max(placed.preview.left, placed.preview.left + (x - placed.picture.x) / placed.unit)),
    y: Math.min(placed.preview.top + placed.preview.height, Math.max(placed.preview.top, placed.preview.top + (y - placed.picture.y) / placed.unit)),
  });
  canvas.addEventListener("pointermove", (event) => {
    const placed = view.editCapture ? geometry(canvas) : null;
    if (!placed || !idle()) {
      canvas.style.cursor = "";
      return;
    }
    const { x, y } = vdraw.pointerAt(canvas, event);
    if (!held) {
      const handle = placed.region ? vdraw.frameHit(placed.box, x, y) : null;
      const onPicture = x >= placed.picture.x && x <= placed.picture.x + placed.picture.width && y >= placed.picture.y && y <= placed.picture.y + placed.picture.height;
      canvas.style.cursor = handle ? vdraw.handleCursors[handle] : onPicture ? "crosshair" : "";
      pointer.hover = handle;
      return;
    }
    const { preview } = placed;
    const from = held.region;
    const [dx, dy] = [(x - held.x) / placed.unit, (y - held.y) / placed.unit];
    const right = preview.left + preview.width;
    const bottom = preview.top + preview.height;
    let next: Region;
    if (held.handle === "draw") {
      const a = desktopAt(placed, held.x, held.y);
      const b = desktopAt(placed, x, y);
      next = { left: Math.round(Math.min(a.x, b.x)), top: Math.round(Math.min(a.y, b.y)), width: even(Math.abs(b.x - a.x)), height: even(Math.abs(b.y - a.y)) };
      if (next.width < least || next.height < least) return;
    } else if (held.handle === "move") {
      next = {
        ...from,
        left: Math.round(Math.min(right - from.width, Math.max(preview.left, from.left + dx))),
        top: Math.round(Math.min(bottom - from.height, Math.max(preview.top, from.top + dy))),
      };
    } else {
      let [l, t, r, b] = [from.left, from.top, from.left + from.width, from.top + from.height];
      if (held.handle.includes("w")) l = Math.min(r - least, Math.max(preview.left, l + dx));
      if (held.handle.includes("e")) r = Math.max(l + least, Math.min(right, r + dx));
      if (held.handle.includes("n")) t = Math.min(b - least, Math.max(preview.top, t + dy));
      if (held.handle.includes("s")) b = Math.max(t + least, Math.min(bottom, b + dy));
      next = { left: Math.round(l), top: Math.round(t), width: even(r - l), height: even(b - t) };
    }
    host.source.region = next;
    host.source.useRegion = true;
  });
  canvas.addEventListener("pointerdown", (event) => {
    const placed = view.editCapture ? geometry(canvas) : null;
    if (!placed || !idle() || event.button !== 0) return;
    const { x, y } = vdraw.pointerAt(canvas, event);
    const onPicture = x >= placed.picture.x && x <= placed.picture.x + placed.picture.width && y >= placed.picture.y && y <= placed.picture.y + placed.picture.height;
    const handle = placed.region ? vdraw.frameHit(placed.box, x, y) : null;
    if (!handle && !onPicture) return;
    const region = placed.region ?? { ...placed.preview };
    held = { handle: handle ?? "draw", x, y, region: { ...region } };
    pointer.held = true;
    canvas.setPointerCapture(event.pointerId);
  });
  const end = () => {
    if (!held) return;
    held = null;
    pointer.held = false;
    // The side panels show the new region.
    host.render();
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => {
    if (!held) pointer.hover = null;
  });
}

/**
 * Lets the pointer pick, move and resize layers on the viewer. It runs before
 * the region, and takes the pointer only over a layer or the frame of the
 * picked one. Shift keeps the shape while resizing; Alt stops the snapping.
 */
export function setupLayerPointer(canvas: HTMLCanvasElement): void {
  let held: { handle: vdraw.FrameHandle; x: number; y: number; layer: Layer; from: { x: number; y: number; w: number; h: number } } | null = null;
  const reach = 6;
  const hit = (x: number, y: number) => {
    if (view.editCapture || !idle() || !host.monitors().length) return null;
    const placed = stage(canvas);
    const picked = selectedLayer();
    if (picked && picked.visible && !picked.locked) {
      const handle = vdraw.frameHit(placeOf(onCanvas(picked), placed.box), x, y);
      if (handle) return { placed, layer: picked, handle };
    }
    const under = layerAt(placed.box, x, y);
    if (under) return { placed, layer: under, handle: "move" as vdraw.FrameHandle };
    // Under every overlay lies the screen, inside the canvas.
    const screen = screenLayer();
    const { screen: r, box } = placed;
    const inside = (rect: vdraw.Box) => x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;
    if (!screen.locked && inside(r) && inside(box)) return { placed, layer: screen, handle: "move" as vdraw.FrameHandle };
    return null;
  };
  canvas.addEventListener("pointermove", (event) => {
    const { x, y } = vdraw.pointerAt(canvas, event);
    if (!held) {
      const found = hit(x, y);
      const overScreen = found?.layer.kind === "capture";
      if (overScreen !== layerPointer.overScreen) {
        layerPointer.overScreen = overScreen;
        host.render();
      }
      layerPointer.hover = found && found.layer.id === scene.selected ? found.handle : null;
      if (found) {
        canvas.style.cursor = vdraw.handleCursors[found.handle];
        event.stopImmediatePropagation();
        pointer.hover = null;
      }
      return;
    }
    event.stopImmediatePropagation();
    const { box } = stage(canvas);
    const [dx, dy] = [(x - held.x) / box.width, (y - held.y) / box.height];
    const { from, layer } = held;
    const least = 8 / box.width;
    let [l, t, r, b] = [from.x, from.y, from.x + from.w, from.y + from.h];
    layerPointer.snapX = null;
    layerPointer.snapY = null;
    if (held.handle === "move") {
      [l, t] = [from.x + dx, from.y + dy];
      [r, b] = [l + from.w, t + from.h];
      if (!event.altKey) {
        // Snap the edges and the centre to the edges and the centre of the box.
        const snap = (start: number, length: number, scale: number): [number, number | null] => {
          for (const target of [0, 0.5, 1]) {
            for (const [edge, offset] of [[start, 0], [start + length / 2, length / 2], [start + length, length]] as const) {
              if (Math.abs((edge - target) * scale) <= reach) return [target - offset, target];
            }
          }
          return [start, null];
        };
        const [nl, sx] = snap(l, from.w, box.width);
        const [nt, sy] = snap(t, from.h, box.height);
        [l, t] = [nl, nt];
        [r, b] = [l + from.w, t + from.h];
        layerPointer.snapX = sx === null ? null : box.x + sx * box.width;
        layerPointer.snapY = sy === null ? null : box.y + sy * box.height;
      }
    } else {
      const handle = held.handle;
      if (handle.includes("w")) l = Math.min(r - least, from.x + dx);
      if (handle.includes("e")) r = Math.max(l + least, from.x + from.w + dx);
      if (handle.includes("n")) t = Math.min(b - least, from.y + dy);
      if (handle.includes("s")) b = Math.max(t + least, from.y + from.h + dy);
      if (event.shiftKey && handle.length === 2) {
        // Keep the shape: the width leads, the height follows.
        const aspect = (from.w * box.width) / Math.max(1e-6, from.h * box.height);
        const height = ((r - l) * box.width) / aspect / box.height;
        if (handle.includes("n")) t = b - height;
        else b = t + height;
      }
    }
    // The screen keeps its fitted place until it really moves.
    if (layer.kind === "capture" && !dx && !dy) return;
    Object.assign(layer, { x: l, y: t, w: r - l, h: b - t }, layer.kind === "capture" ? { auto: false } : {});
    syncLayerFields();
  });
  canvas.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const { x, y } = vdraw.pointerAt(canvas, event);
    const found = hit(x, y);
    if (!found) {
      // A press away from every layer lets go of the picked one.
      if (scene.selected && !view.editCapture && idle()) {
        scene.selected = "";
        host.render();
      }
      return;
    }
    event.stopImmediatePropagation();
    const { layer } = found;
    if (scene.selected !== layer.id) {
      scene.selected = layer.id;
      host.render();
    }
    const at = onCanvas(layer);
    held = { handle: found.handle, x, y, layer, from: { x: at.x, y: at.y, w: at.w, h: at.h } };
    canvas.setPointerCapture(event.pointerId);
  });
  const end = (event: PointerEvent) => {
    if (!held) return;
    event.stopImmediatePropagation();
    held = null;
    layerPointer.snapX = null;
    layerPointer.snapY = null;
    save();
    host.render();
  };
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);
  canvas.addEventListener("pointerleave", () => {
    if (!held) layerPointer.hover = null;
  });
  // Arrow keys nudge the picked layer while the viewer or the list has the focus.
  document.addEventListener("keydown", (event) => {
    const layer = selectedLayer();
    if (!layer || layer.locked || !idle() || sceneEditorOpen() || !/^Arrow/.test(event.key)) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest("input, textarea, select, .layer")) return;
    if (document.getElementById("video")?.offsetParent === null) return;
    const box = canvasOf();
    if (docksHide() || view.editCapture) return;
    if (layer.kind === "capture") Object.assign(layer, onCanvas(layer), { auto: false });
    const step = event.shiftKey ? 10 : 1;
    const moves: Record<string, [number, number]> = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
    const [dx, dy] = moves[event.key] ?? [0, 0];
    layer.x += dx / box.width;
    layer.y += dy / box.height;
    event.preventDefault();
    event.stopPropagation();
    syncLayerFields();
    save();
  }, true);
}

/** True when the layers page is not the open page of the dock. */
function docksHide(): boolean {
  const pane = document.querySelector<HTMLElement>('#dock .dock-pane[data-pane="layers"]');
  return !pane || pane.hidden;
}

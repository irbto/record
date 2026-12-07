import { boundsOf, clamp, distance, intersects, layout, mapped, normalize, rotate, shifted, snapAngle } from "./geometry";
import { pushStep, record, snapshot } from "./history";
import { refreshStatus } from "./keys";
import { highlightLayer } from "./layers-panel";
import { openMenu } from "./menu";
import { backgroundMenu, shapeMenu } from "./menus";
import { HANDLE, LABELS, isBox } from "./model";
import type { Frame, Handle, Kind, Mask, Point, Rect, Shape, Snap } from "./model";
import { insideMask, maskHandleAt, maskTarget } from "./overlay";
import { refreshPanels } from "./panels";
import { compose } from "./render";
import { cropHandles, editable, handleAt, members, select, selectBackground, selectedShapes, selectionFrame, setCursor, shapeAt } from "./selection";
import { cloneShapes, countLabel, newShape, nextStep } from "./shapes";
import { E } from "./state";
import { beginText, commitText, setStyle } from "./tools";
import { afterView, changed, eventPoint, invalidate, toImage, zoomBy } from "./view";

// ---------------------------------------------------------------- pointer

export type Drag =
  | { type: "pan"; sx: number; sy: number; px: number; py: number }
  | { type: "move"; start: Point; orig: Shape[]; recorded: boolean; alt: boolean }
  | { type: "resize"; handle: Handle; frame: Frame; orig: Shape[]; recorded: boolean }
  | { type: "rotate"; center: Point; from: number; orig: Shape[]; recorded: boolean }
  | { type: "endpoint"; index: 0 | 1; orig: Shape; recorded: boolean }
  | { type: "marquee"; start: Point; now: Point; base: Set<number> }
  | { type: "create"; shape: Shape; start: Point; pre: Snap }
  | { type: "crop"; handle: Handle | "move" | "new"; start: Point; orig: Rect }
  | { type: "mask"; id: number; handle: Handle | "move"; start: Point; orig: Mask; recorded: boolean };

function pressSelect(event: PointerEvent, screen: Point, p: Point): void {
  const masked = maskTarget();
  if (masked) {
    const mask = masked.mask!;
    const at = maskHandleAt(screen);
    if (at || insideMask(mask, p)) {
      E.drag = { type: "mask", id: masked.id, handle: at ?? "move", start: p, orig: { ...mask }, recorded: false };
      setCursor(screen);
      return;
    }
  }
  const handle = handleAt(screen);
  const list = selectedShapes();
  if (handle && list.length) {
    const orig = structuredClone(list);
    if (handle === "p0" || handle === "p1") {
      E.drag = { type: "endpoint", index: handle === "p0" ? 0 : 1, orig: orig[0]!, recorded: false };
    } else if (handle === "rot") {
      const f = selectionFrame()!;
      E.drag = { type: "rotate", center: { x: f.cx, y: f.cy }, from: Math.atan2(p.y - f.cy, p.x - f.cx), orig, recorded: false };
    } else {
      E.drag = { type: "resize", handle, frame: selectionFrame()!, orig, recorded: false };
    }
    setCursor(screen);
    return;
  }
  const hit = shapeAt(p);
  if (hit) {
    const group = members(hit.id);
    if (event.shiftKey) {
      const next = new Set(E.selected);
      const had = next.has(hit.id);
      for (const id of group) {
        if (had) next.delete(id);
        else next.add(id);
      }
      select(next);
      if (!next.has(hit.id)) return;
    } else if (!E.selected.has(hit.id)) select(group);
    E.drag = { type: "move", start: p, orig: structuredClone(selectedShapes()), recorded: false, alt: event.altKey };
    return;
  }
  const keep = event.shiftKey ? new Set(E.selected) : new Set<number>();
  if (!event.shiftKey) select([]);
  E.drag = { type: "marquee", start: p, now: p, base: keep };
}

function pressCrop(screen: Point, p: Point): void {
  const clampPoint = (q: Point) => ({ x: clamp(q.x, 0, E.baseCanvas.width), y: clamp(q.y, 0, E.baseCanvas.height) });
  if (E.cropRect) {
    const handle = cropHandles().find((h) => Math.abs(screen.x - h.at.x) <= HANDLE + 3 && Math.abs(screen.y - h.at.y) <= HANDLE + 3);
    if (handle) {
      E.drag = { type: "crop", handle: handle.id, start: p, orig: { ...E.cropRect } };
      return;
    }
    const r = E.cropRect;
    if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) {
      E.drag = { type: "crop", handle: "move", start: p, orig: { ...E.cropRect } };
      return;
    }
  }
  const start = clampPoint(p);
  E.cropRect = { x: start.x, y: start.y, w: 0, h: 0 };
  E.drag = { type: "crop", handle: "new", start, orig: { ...E.cropRect } };
  refreshPanels();
}

function dragTo(event: PointerEvent, screen: Point, p: Point): void {
  const d = E.drag!;
  switch (d.type) {
    case "pan":
      E.panX = d.px + screen.x - d.sx;
      E.panY = d.py + screen.y - d.sy;
      afterView();
      return;
    case "move": {
      let dx = p.x - d.start.x;
      let dy = p.y - d.start.y;
      if (!d.recorded) {
        if (Math.hypot(dx, dy) * E.zoom < 3) return;
        record(d.alt ? countLabel("Duplicate", d.orig) : countLabel("Move", d.orig), d.alt ? "duplicate" : "move");
        d.recorded = true;
        if (d.alt) {
          const copies = cloneShapes(d.orig, 0);
          E.shapes.push(...copies);
          d.orig = structuredClone(copies);
          E.selected = new Set(copies.map((s) => s.id));
        }
      }
      if (event.shiftKey) {
        if (Math.abs(dx) > Math.abs(dy)) dy = 0;
        else dx = 0;
      }
      for (const orig of d.orig) {
        const shape = E.shapes.find((s) => s.id === orig.id);
        if (!shape || shape.locked) continue;
        shifted(shape, orig, dx, dy);
      }
      changed();
      return;
    }
    case "mask": {
      const shape = E.shapes.find((s) => s.id === d.id);
      if (!shape?.mask) return;
      if (!d.recorded) {
        record("Edit mask", "mask");
        d.recorded = true;
      }
      const o = d.orig;
      let next: Rect;
      if (d.handle === "move") next = { x: o.x + p.x - d.start.x, y: o.y + p.y - d.start.y, w: o.w, h: o.h };
      else {
        let x0 = o.x;
        let y0 = o.y;
        let x1 = o.x + o.w;
        let y1 = o.y + o.h;
        if (d.handle.includes("w")) x0 = p.x;
        if (d.handle.includes("e")) x1 = p.x;
        if (d.handle.includes("n")) y0 = p.y;
        if (d.handle.includes("s")) y1 = p.y;
        next = normalize({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
      }
      Object.assign(shape.mask, next);
      E.statusInfo.textContent = `mask ${Math.round(next.w)} × ${Math.round(next.h)}`;
      changed();
      return;
    }
    case "resize":
      if (!d.recorded) {
        record(countLabel("Resize", d.orig), "resize");
        d.recorded = true;
      }
      resizeSelection(d, p, event.shiftKey, event.altKey);
      changed();
      return;
    case "rotate": {
      if (!d.recorded) {
        record(countLabel("Rotate", d.orig), "rotate");
        d.recorded = true;
      }
      let delta = Math.atan2(p.y - d.center.y, p.x - d.center.x) - d.from;
      const single = d.orig.length === 1 ? d.orig[0]! : null;
      if (event.shiftKey) {
        const step = Math.PI / 12;
        const startRot = single && isBox(single.kind) ? single.rot : 0;
        delta = Math.round((startRot + delta) / step) * step - startRot;
      }
      for (const orig of d.orig) {
        const shape = E.shapes.findIndex((s) => s.id === orig.id);
        if (shape < 0) continue;
        const turn = (q: Point) => {
          const r = rotate({ x: q.x - d.center.x, y: q.y - d.center.y }, delta);
          return { x: r.x + d.center.x, y: r.y + d.center.y };
        };
        const next = structuredClone(orig);
        if (isBox(orig.kind)) {
          const c = turn({ x: orig.x + orig.w / 2, y: orig.y + orig.h / 2 });
          next.x = c.x - orig.w / 2;
          next.y = c.y - orig.h / 2;
          if (orig.kind !== "blur") next.rot = orig.rot + delta;
        } else next.pts = orig.pts.map(turn);
        E.shapes[shape] = next;
      }
      E.statusInfo.textContent = `${Math.round((((single?.rot ?? 0) + delta) * 180) / Math.PI)}°`;
      changed();
      return;
    }
    case "endpoint": {
      if (!d.recorded) {
        record(`Move point of ${d.orig.name}`, "move");
        d.recorded = true;
      }
      const shape = E.shapes.find((s) => s.id === d.orig.id);
      if (!shape) return;
      const other = d.orig.pts[1 - d.index]!;
      shape.pts[d.index] = event.shiftKey ? snapAngle(other, p) : p;
      changed();
      return;
    }
    case "marquee": {
      d.now = p;
      const r = normalize({ x: d.start.x, y: d.start.y, w: p.x - d.start.x, h: p.y - d.start.y });
      const next = new Set(d.base);
      for (const shape of E.shapes) if (editable(shape) && intersects(r, boundsOf(shape))) for (const id of members(shape.id)) next.add(id);
      E.selected = next;
      changed(false);
      return;
    }
    case "create":
      shapeTo(d, p, event.shiftKey, event.altKey);
      changed();
      return;
    case "crop": {
      const q = { x: clamp(p.x, 0, E.baseCanvas.width), y: clamp(p.y, 0, E.baseCanvas.height) };
      const o = d.orig;
      if (d.handle === "new") {
        let w = q.x - d.start.x;
        let h = q.y - d.start.y;
        if (event.shiftKey) {
          const s = Math.max(Math.abs(w), Math.abs(h));
          w = Math.sign(w || 1) * s;
          h = Math.sign(h || 1) * s;
        }
        E.cropRect = normalize({ x: d.start.x, y: d.start.y, w, h });
      } else if (d.handle === "move") {
        const dx = clamp(p.x - d.start.x, -o.x, E.baseCanvas.width - o.x - o.w);
        const dy = clamp(p.y - d.start.y, -o.y, E.baseCanvas.height - o.y - o.h);
        E.cropRect = { x: o.x + dx, y: o.y + dy, w: o.w, h: o.h };
      } else {
        let x0 = o.x;
        let y0 = o.y;
        let x1 = o.x + o.w;
        let y1 = o.y + o.h;
        if (d.handle.includes("w")) x0 = q.x;
        if (d.handle.includes("e")) x1 = q.x;
        if (d.handle.includes("n")) y0 = q.y;
        if (d.handle.includes("s")) y1 = q.y;
        E.cropRect = normalize({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
      }
      E.cropRect = clipRect(E.cropRect);
      invalidate();
      refreshPanels();
      refreshStatus();
      return;
    }
  }
}

export function clipRect(r: Rect): Rect {
  const x = clamp(Math.round(r.x), 0, E.baseCanvas.width);
  const y = clamp(Math.round(r.y), 0, E.baseCanvas.height);
  return { x, y, w: clamp(Math.round(r.w), 0, E.baseCanvas.width - x), h: clamp(Math.round(r.h), 0, E.baseCanvas.height - y) };
}

function shapeTo(d: Extract<Drag, { type: "create" }>, p: Point, shift: boolean, alt: boolean): void {
  const shape = d.shape;
  const start = d.start;
  if (isBox(shape.kind)) {
    let w = p.x - start.x;
    let h = p.y - start.y;
    if (shift) {
      const s = Math.max(Math.abs(w), Math.abs(h));
      w = Math.sign(w || 1) * s;
      h = Math.sign(h || 1) * s;
    }
    const r = alt ? { x: start.x - w, y: start.y - h, w: w * 2, h: h * 2 } : { x: start.x, y: start.y, w, h };
    Object.assign(shape, normalize(r));
  } else if (shape.kind === "line" || shape.kind === "arrow") {
    shape.pts = [start, shift ? snapAngle(start, p) : p];
  } else if (shift) {
    shape.pts = [start, p];
  } else {
    const last = shape.pts[shape.pts.length - 1]!;
    if (distance(last, p) * E.zoom >= 1.5) shape.pts.push(p);
  }
}

function resizeSelection(d: Extract<Drag, { type: "resize" }>, p: Point, shift: boolean, alt: boolean): void {
  const f = d.frame;
  const handle = d.handle;
  const local = rotate({ x: p.x - f.cx, y: p.y - f.cy }, -f.rot);
  const only = d.orig.length === 1 ? d.orig[0]! : null;
  const uniform = shift || (only && (only.kind === "text" || only.kind === "step"));
  const w = Math.max(f.w, 1e-6);
  const h = Math.max(f.h, 1e-6);
  let x0 = -w / 2;
  let x1 = w / 2;
  let y0 = -h / 2;
  let y1 = h / 2;
  const west = handle.includes("w");
  const east = handle.includes("e");
  const north = handle.includes("n");
  const south = handle.includes("s");
  if (west) x0 = alt ? -Math.abs(local.x) : local.x;
  if (east) x1 = alt ? Math.abs(local.x) : local.x;
  if (north) y0 = alt ? -Math.abs(local.y) : local.y;
  if (south) y1 = alt ? Math.abs(local.y) : local.y;
  if (alt) {
    if (west) x1 = -x0;
    if (east) x0 = -x1;
    if (north) y1 = -y0;
    if (south) y0 = -y1;
  }
  if (uniform) {
    const horizontal = west || east;
    const vertical = north || south;
    let sx = (x1 - x0) / w;
    let sy = (y1 - y0) / h;
    const s = horizontal && vertical ? Math.max(Math.abs(sx), Math.abs(sy)) : horizontal ? Math.abs(sx) : Math.abs(sy);
    sx = Math.sign(sx || 1) * s;
    sy = Math.sign(sy || 1) * s;
    if (horizontal) {
      if (alt) [x0, x1] = [(-w * sx) / 2, (w * sx) / 2];
      else if (west) x0 = x1 - w * sx;
      else x1 = x0 + w * sx;
    } else [x0, x1] = [(-w * sx) / 2, (w * sx) / 2];
    if (vertical) {
      if (alt) [y0, y1] = [(-h * sy) / 2, (h * sy) / 2];
      else if (north) y0 = y1 - h * sy;
      else y1 = y0 + h * sy;
    } else [y0, y1] = [(-h * sy) / 2, (h * sy) / 2];
  }
  const sx = (x1 - x0) / w;
  const sy = (y1 - y0) / h;
  if (only && isBox(only.kind)) {
    const next = structuredClone(only);
    const centre = rotate({ x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, f.rot);
    if (only.kind === "text" || only.kind === "step") {
      next.fontSize = Math.max(4, only.fontSize * Math.abs(sx));
      layout(next);
    } else {
      next.w = Math.abs(x1 - x0);
      next.h = Math.abs(y1 - y0);
    }
    next.x = f.cx + centre.x - next.w / 2;
    next.y = f.cy + centre.y - next.h / 2;
    replace(next);
    E.statusInfo.textContent = `${Math.round(next.w)} × ${Math.round(next.h)}`;
    return;
  }
  const map = (q: Point) => ({ x: f.cx + x0 + (q.x - (f.cx - w / 2)) * sx, y: f.cy + y0 + (q.y - (f.cy - h / 2)) * sy });
  for (const orig of d.orig) replace(mapped(orig, map, sx, sy));
  E.statusInfo.textContent = `${Math.round(Math.abs(x1 - x0))} × ${Math.round(Math.abs(y1 - y0))}`;
}

export function replace(next: Shape): void {
  const index = E.shapes.findIndex((s) => s.id === next.id);
  if (index >= 0) E.shapes[index] = next;
}

function release(): void {
  const d = E.drag;
  E.drag = null;
  if (!d) return;
  if (d.type === "create") {
    const shape = d.shape;
    const b = boundsOf(shape);
    const tiny = isBox(shape.kind) ? Math.max(shape.w, shape.h) * E.zoom < 3 : shape.kind === "pen" || shape.kind === "highlight" ? false : distance(shape.pts[0]!, shape.pts[1]!) * E.zoom < 3;
    if (tiny || (shape.kind === "blur" && (shape.w < 1 || shape.h < 1)) || b.w <= 0) {
      E.shapes = E.shapes.filter((s) => s !== shape);
      E.selected.clear();
      E.nameCounts[shape.kind]!--;
    } else pushStep(d.pre, LABELS[shape.kind], shape.kind);
    changed();
  } else if (d.type === "crop") {
    if (E.cropRect && (E.cropRect.w < 2 || E.cropRect.h < 2)) E.cropRect = null;
    refreshPanels();
    invalidate();
  } else {
    changed(false);
  }
  E.statusInfo.textContent = "";
  refreshStatus();
}

/** The colour of the flattened picture at an image point. */
function colorAt(p: Point): string | null {
  if (p.x < 0 || p.y < 0 || p.x >= E.composite.width || p.y >= E.composite.height) return null;
  if (E.compositeStale) compose(true);
  const [r = 0, gr = 0, b = 0] = E.composite.getContext("2d")!.getImageData(Math.floor(p.x), Math.floor(p.y), 1, 1).data;
  return `#${[r, gr, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
}

function sample(p: Point, toFill: boolean): void {
  const hex = colorAt(p);
  if (!hex) return;
  setStyle(toFill ? "fill" : "stroke", hex);
  E.say(`Took ${hex} for the ${toFill ? "fill" : "stroke"}`);
}

export function initPointer(): void {
  E.drag = null;

  E.view.tabIndex = -1;
  E.root.addEventListener("contextmenu", (event) => event.preventDefault());
  E.view.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (!E.ready || E.busy || performance.now() - E.menuKeyAt < 600) return;
    const screen = eventPoint(event);
    const hit = shapeAt(toImage(screen.x, screen.y));
    if (hit) {
      if (!E.selected.has(hit.id)) select(members(hit.id));
      openMenu(shapeMenu(), event.clientX, event.clientY, false);
    } else {
      selectBackground();
      openMenu(backgroundMenu(), event.clientX, event.clientY, false);
    }
  });

  E.view.addEventListener("pointerdown", (event) => {
    if (!E.ready || E.busy) return;
    if (E.editingId) commitText();
    const screen = eventPoint(event);
    const p = toImage(screen.x, screen.y);
    if (E.pickColor && event.button === 0) {
      const take = E.pickColor;
      E.pickColor = null;
      const hex = colorAt(p);
      if (hex) take(hex);
      setCursor(screen);
      return;
    }
    E.view.setPointerCapture(event.pointerId);
    if (event.button === 1 || E.spaceDown || E.tool === "hand") {
      event.preventDefault();
      E.drag = { type: "pan", sx: screen.x, sy: screen.y, px: E.panX, py: E.panY };
      setCursor(screen);
      return;
    }
    if (event.button !== 0) return;
    switch (E.tool) {
      case "select":
        return pressSelect(event, screen, p);
      case "zoom":
        zoomBy(event.altKey ? 1 / 1.5 : 1.5, screen);
        return;
      case "eyedropper":
        return sample(p, event.altKey);
      case "crop":
        return pressCrop(screen, p);
      case "text": {
        const hit = shapeAt(p);
        const pre = snapshot();
        if (hit?.kind === "text") return beginText(hit, pre);
        const shape = newShape("text", { x: p.x, y: p.y - E.styles.text.fontSize * 0.6 });
        layout(shape);
        E.shapes.push(shape);
        beginText(shape, pre);
        return;
      }
      case "step": {
        const pre = snapshot();
        const num = nextStep();
        const shape = newShape("step", { num, x: p.x, y: p.y });
        layout(shape);
        E.shapes.push(shape);
        pushStep(pre, "Step marker", "step");
        E.selected = new Set([shape.id]);
        changed();
        return;
      }
      default: {
        const kind = E.tool as Kind;
        const pre = snapshot();
        const shape = newShape(kind, { x: p.x, y: p.y, pts: kind === "pen" || kind === "highlight" ? [p] : isBox(kind) ? [] : [p, { ...p }] });
        E.shapes.push(shape);
        E.selected = new Set([shape.id]);
        E.drag = { type: "create", shape, start: p, pre };
        changed();
      }
    }
  });

  E.view.addEventListener("pointermove", (event) => {
    const screen = eventPoint(event);
    const p = toImage(screen.x, screen.y);
    E.pointer = p;
    E.altDown = event.altKey;
    if (E.drag) {
      dragTo(event, screen, p);
    } else if (E.tool === "select" && E.ready) {
      const handle = maskTarget() ? maskHandleAt(screen) : handleAt(screen);
      const hit = handle ? null : shapeAt(p);
      if (handle !== E.hoverHandle || (hit?.id ?? 0) !== E.hoverId) {
        E.hoverHandle = handle;
        E.hoverId = hit?.id ?? 0;
        invalidate();
        highlightLayer();
      }
    }
    setCursor(screen);
    refreshStatus();
  });

  E.view.addEventListener("pointerleave", () => {
    E.pointer = null;
    if (E.hoverId || E.hoverHandle) {
      E.hoverId = 0;
      E.hoverHandle = null;
      invalidate();
      highlightLayer();
    }
    refreshStatus();
  });

  E.view.addEventListener("pointerup", (event) => {
    if (E.view.hasPointerCapture(event.pointerId)) E.view.releasePointerCapture(event.pointerId);
    release();
    setCursor(eventPoint(event));
  });
  E.view.addEventListener("pointercancel", () => release());
  E.view.addEventListener("lostpointercapture", () => release());

  E.view.addEventListener("dblclick", (event) => {
    if (E.tool !== "select") return;
    const screen = eventPoint(event);
    const hit = shapeAt(toImage(screen.x, screen.y));
    if (hit?.kind === "text") beginText(hit, snapshot());
  });

  E.view.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      if (!E.ready) return;
      const screen = eventPoint(event);
      const scale = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
      const dy = event.deltaY * scale;
      const dx = event.deltaX * scale;
      if (!event.ctrlKey && Math.abs(dx) > Math.abs(dy)) {
        E.panX -= dx;
        afterView();
        return;
      }
      zoomBy(Math.exp(-dy * (event.ctrlKey ? 0.01 : 0.0018)), screen);
    },
    { passive: false },
  );
}

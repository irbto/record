import { applyFilter, blank, filterReach, maskCanvas } from "./filters";
import { boundsOf, clamp, frameOf, normalize, rotate } from "./geometry";
import { isBox } from "./model";
import type { Rect, Shape } from "./model";
import { drawHandles, drawMask, maskTarget, square } from "./overlay";
import { paint } from "./paint";
import { cropHandles, selectedShapes } from "./selection";
import { E, session } from "./state";
import { dpr, filterText, stageSize, toScreen } from "./view";

// ---------------------------------------------------------------- rendering
//
// The screen and every save go through `compose`: the Background layer, then
// each shape layer rendered on its own (paint, filters, mask) and composited
// with its opacity and blend mode. A layer is rendered again only when its
// inputs change; redaction reads what lies under it, so it is always fresh.

/** The Background layer: the bitmap with its colour adjustment and filters. */
function renderBackground(): void {
  const key = `${E.baseId}|${JSON.stringify(E.adjust)}|${JSON.stringify(E.bgFilters)}`;
  if (key === E.bgKey) return;
  let canvas = E.baseCanvas;
  if (E.adjust.brightness || E.adjust.contrast || E.adjust.saturation) {
    const [next, c] = blank(canvas.width, canvas.height);
    c.filter = filterText();
    c.drawImage(canvas, 0, 0);
    canvas = next;
  }
  for (const f of E.bgFilters) if (f.on) canvas = applyFilter(canvas, f);
  const fc = E.filtered.getContext("2d")!;
  fc.clearRect(0, 0, E.filtered.width, E.filtered.height);
  fc.drawImage(canvas, 0, 0);
  E.bgKey = key;
}

const cacheKeyOf = (shape: Shape) =>
  JSON.stringify(shape, (k, v) => (k === "name" || k === "hidden" || k === "locked" || k === "group" || k === "opacity" || k === "blend" ? undefined : v));

/** The rendered pixels of one shape layer, before its opacity and blend. */
function layerOf(shape: Shape, under: HTMLCanvasElement): { canvas: HTMLCanvasElement; x: number; y: number } | null {
  const reach = 2 + shape.filters.reduce((sum, f) => sum + filterReach(f), 0);
  const b = boundsOf(shape);
  const x0 = Math.max(0, Math.floor(b.x - reach));
  const y0 = Math.max(0, Math.floor(b.y - reach));
  const x1 = Math.min(E.baseCanvas.width, Math.ceil(b.x + b.w + reach));
  const y1 = Math.min(E.baseCanvas.height, Math.ceil(b.y + b.h + reach));
  if (x1 <= x0 || y1 <= y0) return null;
  const live = shape.kind === "blur";
  const key = live ? "" : `${x0},${y0},${x1},${y1}|${cacheKeyOf(shape)}`;
  const hit = E.layerCache.get(shape.id);
  if (hit && key && hit.key === key) return hit;
  let [canvas, c] = blank(x1 - x0, y1 - y0);
  c.translate(-x0, -y0);
  paint(c, shape, under);
  for (const f of shape.filters) if (f.on) canvas = applyFilter(canvas, f, x0, y0);
  if (shape.mask?.enabled) {
    const m = maskCanvas(shape.mask, x0, y0, canvas.width, canvas.height);
    const mc = canvas.getContext("2d")!;
    // The paint pass left the context in image space; the mask is in layer space.
    mc.setTransform(1, 0, 0, 1, 0, 0);
    mc.globalCompositeOperation = "destination-in";
    mc.drawImage(m, 0, 0);
    mc.globalCompositeOperation = "source-over";
  }
  const entry = { key, canvas, x: x0, y: y0 };
  E.layerCache.set(shape.id, entry);
  return entry;
}

/** Flattens the picture and every visible layer at full resolution. */
export function compose(skipEditing: boolean): void {
  renderBackground();
  const c = E.composite.getContext("2d")!;
  c.globalAlpha = 1;
  c.globalCompositeOperation = "source-over";
  c.clearRect(0, 0, E.composite.width, E.composite.height);
  c.drawImage(E.filtered, 0, 0);
  const seen = new Set<number>();
  for (const shape of E.shapes) {
    if (shape.hidden || (skipEditing && shape.id === E.editingId)) continue;
    seen.add(shape.id);
    const layer = layerOf(shape, E.composite);
    if (!layer) continue;
    c.globalAlpha = clamp(shape.opacity, 0, 1);
    c.globalCompositeOperation = (E.previewBlend && E.selected.has(shape.id) ? E.previewBlend : shape.blend) || "source-over";
    c.drawImage(layer.canvas, layer.x, layer.y);
    c.globalAlpha = 1;
    c.globalCompositeOperation = "source-over";
  }
  for (const id of [...E.layerCache.keys()]) if (!seen.has(id)) E.layerCache.delete(id);
  E.compositeStale = false;
}

export function draw(): void {
  E.frameRequested = false;
  if (!session.open) return;
  const ratio = dpr();
  const { w, h } = stageSize();
  const pw = Math.max(1, Math.round(w * ratio));
  const ph = Math.max(1, Math.round(h * ratio));
  if (E.view.width !== pw || E.view.height !== ph) {
    E.view.width = pw;
    E.view.height = ph;
  }
  E.g.setTransform(1, 0, 0, 1, 0, 0);
  E.g.clearRect(0, 0, pw, ph);
  if (!E.ready) return;
  if (E.compositeStale) compose(true);

  // The picture, in image space.
  E.g.setTransform(ratio * E.zoom, 0, 0, ratio * E.zoom, ratio * E.panX, ratio * E.panY);
  E.g.imageSmoothingEnabled = E.zoom < 2;
  E.g.imageSmoothingQuality = "high";
  E.g.drawImage(E.composite, 0, 0);

  // Everything else in screen space, so lines stay one pixel wide.
  E.g.setTransform(ratio, 0, 0, ratio, 0, 0);
  const corner = toScreen({ x: 0, y: 0 });
  E.g.strokeStyle = "#374152";
  E.g.lineWidth = 1;
  E.g.strokeRect(Math.round(corner.x) - 0.5, Math.round(corner.y) - 0.5, Math.round(E.baseCanvas.width * E.zoom) + 1, Math.round(E.baseCanvas.height * E.zoom) + 1);

  if (E.tool === "crop" && E.cropRect) drawCrop(E.cropRect);

  const hover = E.shapes.find((s) => s.id === E.hoverId);
  if (hover && !E.selected.has(hover.id) && !E.drag) outline(hover, "rgba(65, 214, 224, 0.75)", 1);
  for (const shape of selectedShapes()) outline(shape, "#41d6e0", 1);
  const masked = maskTarget();
  // Handles take the pointer only in the select tool, so only it shows them.
  if (masked) drawMask(masked.mask!);
  else if (E.tool === "select" && (!E.drag || E.drag.type !== "create")) drawHandles();

  if (E.drag?.type === "marquee") {
    const r = normalize({ x: E.drag.start.x, y: E.drag.start.y, w: E.drag.now.x - E.drag.start.x, h: E.drag.now.y - E.drag.start.y });
    const a = toScreen(r);
    E.g.fillStyle = "rgba(65, 214, 224, 0.08)";
    E.g.fillRect(a.x, a.y, r.w * E.zoom, r.h * E.zoom);
    E.g.setLineDash([4, 3]);
    E.g.strokeStyle = "#41d6e0";
    E.g.strokeRect(a.x + 0.5, a.y + 0.5, r.w * E.zoom, r.h * E.zoom);
    E.g.setLineDash([]);
  }
}

/** Traces the outline of a shape on the screen. */
function outline(shape: Shape, color: string, width: number): void {
  E.g.save();
  E.g.strokeStyle = color;
  E.g.lineWidth = width;
  E.g.beginPath();
  if (isBox(shape.kind)) {
    const f = frameOf(shape);
    const pts = [
      { x: -f.w / 2, y: -f.h / 2 },
      { x: f.w / 2, y: -f.h / 2 },
      { x: f.w / 2, y: f.h / 2 },
      { x: -f.w / 2, y: f.h / 2 },
    ].map((p) => toScreen({ x: rotate(p, f.rot).x + f.cx, y: rotate(p, f.rot).y + f.cy }));
    if (shape.kind === "ellipse" || shape.kind === "step") {
      const c = toScreen({ x: f.cx, y: f.cy });
      E.g.ellipse(c.x, c.y, (f.w / 2) * E.zoom, (f.h / 2) * E.zoom, f.rot, 0, Math.PI * 2);
    } else {
      pts.forEach((p, i) => (i ? E.g.lineTo(p.x, p.y) : E.g.moveTo(p.x, p.y)));
      E.g.closePath();
    }
  } else {
    shape.pts.forEach((p, i) => {
      const s = toScreen(p);
      if (i) E.g.lineTo(s.x, s.y);
      else E.g.moveTo(s.x, s.y);
    });
  }
  E.g.stroke();
  E.g.restore();
}

function drawCrop(r: Rect): void {
  const a = toScreen(r);
  const w = r.w * E.zoom;
  const h = r.h * E.zoom;
  const { w: sw, h: sh } = stageSize();
  E.g.fillStyle = "rgba(0, 0, 0, 0.6)";
  E.g.beginPath();
  E.g.rect(0, 0, sw, sh);
  E.g.rect(a.x, a.y, w, h);
  E.g.fill("evenodd");
  E.g.strokeStyle = "rgba(255, 255, 255, 0.35)";
  E.g.beginPath();
  for (const t of [1 / 3, 2 / 3]) {
    E.g.moveTo(a.x + w * t, a.y);
    E.g.lineTo(a.x + w * t, a.y + h);
    E.g.moveTo(a.x, a.y + h * t);
    E.g.lineTo(a.x + w, a.y + h * t);
  }
  E.g.stroke();
  E.g.strokeStyle = "#f4b749";
  E.g.lineWidth = 1.5;
  E.g.strokeRect(a.x, a.y, w, h);
  E.g.lineWidth = 1;
  for (const handle of cropHandles()) square(handle.at, "#f4b749");
}

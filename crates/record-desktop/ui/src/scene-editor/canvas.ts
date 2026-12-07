// The view and painting of the canvas.

import * as vdraw from "../vdraw";
import { token } from "../draw";
import { drawLayers, drawNow, placeOf, scene } from "../scene";
import type { Filter, Layer, Rect } from "../scene";
import { liveHost, pageFrames, placed, previewBox, recordBox, screenOnCanvas } from "../live";
import { area, byId, clamp, ed, locked, pickedLayers, primary } from "./state";
import type { Tool } from "./state";
import { boundsOf } from "./pointer";
import { updateStatus } from "./window";

// ---- The view. ----

function stageSize(): { width: number; height: number } {
  return { width: ed.stage?.clientWidth ?? 0, height: ed.stage?.clientHeight ?? 0 };
}

function pageBox(): Rect {
  const a = area();
  return { x: ed.panX, y: ed.panY, width: a.width * ed.zoom, height: a.height * ed.zoom };
}

export const toWorld = (x: number, y: number) => ({ x: (x - ed.panX) / ed.zoom, y: (y - ed.panY) / ed.zoom });
export const screenRect = (layer: Layer) => placeOf(placed(layer), pageBox());

export function fitView(): void {
  const size = stageSize();
  const a = area();
  if (!size.width || !size.height) return;
  const zoom = Math.max(0.02, Math.min((size.width - 64) / a.width, (size.height - 64) / a.height));
  ed.zoom = zoom;
  ed.panX = Math.round((size.width - a.width * zoom) / 2);
  ed.panY = Math.round((size.height - a.height * zoom) / 2);
  ed.fit = true;
}

export function setZoom(zoom: number, cx?: number, cy?: number): void {
  const size = stageSize();
  const x = cx ?? size.width / 2;
  const y = cy ?? size.height / 2;
  const world = toWorld(x, y);
  ed.zoom = clamp(zoom, 0.05, 8);
  ed.panX = x - world.x * ed.zoom;
  ed.panY = y - world.y * ed.zoom;
  ed.fit = false;
}

export function setTool(tool: Tool): void {
  ed.tool = tool;
  for (const [id, node] of ed.toolButtons) node.setAttribute("aria-pressed", String(id === tool));
  updateStatus();
}

// ---- Painting. ----

function sizeCanvas(canvas: HTMLCanvasElement, width: number, height: number, ratio: number): CanvasRenderingContext2D {
  const [w, hh] = [Math.max(1, Math.round(width * ratio)), Math.max(1, Math.round(height * ratio))];
  if (canvas.width !== w || canvas.height !== hh) {
    canvas.width = w;
    canvas.height = hh;
  }
  const g = canvas.getContext("2d")!;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, width, height);
  return g;
}

function checker(g: CanvasRenderingContext2D): CanvasPattern | null {
  if (ed.checker) return ed.checker;
  const tile = document.createElement("canvas");
  tile.width = tile.height = 16;
  const t = tile.getContext("2d")!;
  t.fillStyle = "#2a313d";
  t.fillRect(0, 0, 16, 16);
  t.fillStyle = "#1b212b";
  t.fillRect(0, 0, 8, 8);
  t.fillRect(8, 8, 8, 8);
  ed.checker = g.createPattern(tile, "repeat");
  return ed.checker;
}

/** Draws the live picture of the recorded area, as the viewer shows it. */
function drawCapture(g: CanvasRenderingContext2D, box: Rect): boolean {
  const { source } = liveHost();
  const picture = source.picture;
  const preview = previewBox();
  const record = recordBox();
  if (!picture || !preview || !record) return false;
  const scale = picture.width / preview.width;
  g.imageSmoothingQuality = "high";
  // The screen lands where its layer lies on the canvas; the rest is black.
  const a = area();
  const s = screenOnCanvas();
  const k = box.width / a.width;
  g.fillStyle = "#000";
  g.fillRect(box.x, box.y, box.width, box.height);
  g.drawImage(picture, (record.left - preview.left) * scale, (record.top - preview.top) * scale, record.width * scale, record.height * scale, box.x + s.x * k, box.y + s.y * k, s.width * k, s.height * k);
  return true;
}

export function paint(): void {
  const { stage, view, over } = ed;
  if (!stage || !view || !over) return;
  const size = stageSize();
  if (!size.width || !size.height) return;
  if (ed.fit) fitView();
  const ratio = window.devicePixelRatio || 1;
  const g = sizeCanvas(view, size.width, size.height, ratio);
  const box = pageBox();
  // The page lifts off the ground with a soft shadow.
  g.save();
  g.shadowColor = "rgb(0 0 0 / 0.6)";
  g.shadowBlur = 28;
  g.shadowOffsetY = 8;
  g.fillStyle = "#07090c";
  g.fillRect(box.x, box.y, box.width, box.height);
  g.restore();
  g.save();
  g.beginPath();
  g.rect(box.x, box.y, box.width, box.height);
  g.clip();
  if (ed.background === "check") {
    g.fillStyle = checker(g) ?? "#1b212b";
    g.fillRect(box.x, box.y, box.width, box.height);
  } else if (ed.background === "solid") {
    g.fillStyle = ed.solid;
    g.fillRect(box.x, box.y, box.width, box.height);
  } else if (!drawCapture(g, box)) {
    g.fillStyle = "#4a5568";
    g.font = `12px ${getComputedStyle(document.body).fontFamily}`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("No live picture yet", box.x + box.width / 2, box.y + box.height / 2);
  }
  drawLayers(g, box, { ...drawNow(liveHost().recording().seconds), ghost: true });
  g.restore();
  // Pages that only preview show in frames over the picture, as on the viewer.
  pageFrames(view, box);
  paintOver(size.width, size.height, ratio, box);
}

const handlePoints = (r: Rect): [vdraw.FrameHandle, number, number][] => [
  ["nw", r.x, r.y], ["n", r.x + r.width / 2, r.y], ["ne", r.x + r.width, r.y], ["e", r.x + r.width, r.y + r.height / 2],
  ["se", r.x + r.width, r.y + r.height], ["s", r.x + r.width / 2, r.y + r.height], ["sw", r.x, r.y + r.height], ["w", r.x, r.y + r.height / 2],
];

function drawHandles(g: CanvasRenderingContext2D, r: Rect, tone: string): void {
  for (const [handle, x, y] of handlePoints(r)) {
    const big = ed.hoverHandle === handle;
    const half = big ? 5 : 4;
    g.fillStyle = big ? tone : "#0c0c0c";
    g.strokeStyle = tone;
    g.lineWidth = 1;
    g.fillRect(Math.round(x - half), Math.round(y - half), half * 2, half * 2);
    g.strokeRect(Math.round(x - half) + 0.5, Math.round(y - half) + 0.5, half * 2 - 1, half * 2 - 1);
  }
}

function tag(g: CanvasRenderingContext2D, text: string, x: number, y: number, tone: string, page: Rect): void {
  g.font = `600 11px ${getComputedStyle(document.body).fontFamily}`;
  const width = g.measureText(text).width + 10;
  const top = y - 20 >= page.y - 22 ? y - 20 : y + 4;
  g.fillStyle = tone;
  g.fillRect(Math.round(x), Math.round(top), width, 16);
  g.fillStyle = "#0c0c0c";
  g.textBaseline = "middle";
  g.textAlign = "left";
  g.fillText(text, Math.round(x) + 5, Math.round(top) + 8.5);
}

/** The crop of a layer as a rectangle on the screen. */
export function cropRect(layer: Layer, filter: Filter | undefined): Rect {
  const r = screenRect(layer);
  const [l, t, rr, b] = [(filter?.left ?? 0) / 100, (filter?.top ?? 0) / 100, (filter?.right ?? 0) / 100, (filter?.bottom ?? 0) / 100];
  return { x: r.x + r.width * l, y: r.y + r.height * t, width: r.width * (1 - l - rr), height: r.height * (1 - t - b) };
}

export const cropFilter = (layer: Layer) => layer.filters?.find((one) => one.kind === "crop");

function paintOver(width: number, height: number, ratio: number, page: Rect): void {
  const g = sizeCanvas(ed.over!, width, height, ratio);
  const cyan = token("--cyan") || "#41d6e0";
  const purple = token("--purple") || "#ac7aff";
  const amber = token("--amber") || "#f4b749";
  // The edge of the page.
  g.strokeStyle = "rgb(255 255 255 / 0.12)";
  g.lineWidth = 1;
  g.strokeRect(Math.round(page.x) - 0.5, Math.round(page.y) - 0.5, Math.round(page.width) + 1, Math.round(page.height) + 1);
  const hover = byId(ed.hover);
  if (hover && !ed.picked.has(hover.id) && !ed.drag) {
    const r = screenRect(hover);
    g.strokeStyle = "rgb(65 214 224 / 0.55)";
    g.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.round(r.width) - 1, Math.round(r.height) - 1);
  }
  const picked = pickedLayers();
  const main = primary();
  for (const layer of picked) {
    const r = screenRect(layer);
    g.setLineDash(layer.locked || !layer.visible ? [3, 3] : []);
    g.strokeStyle = layer.id === scene.selected ? purple : "rgb(172 122 255 / 0.65)";
    g.lineWidth = layer.id === scene.selected ? 1.5 : 1;
    g.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.round(r.width) - 1, Math.round(r.height) - 1);
  }
  g.setLineDash([]);
  if (picked.length > 1) {
    const bounds = boundsOf(picked);
    const r = placeOf({ ...bounds } as Layer, page);
    g.setLineDash([5, 4]);
    g.strokeStyle = "rgb(172 122 255 / 0.5)";
    g.lineWidth = 1;
    g.strokeRect(Math.round(r.x) - 3.5, Math.round(r.y) - 3.5, Math.round(r.width) + 7, Math.round(r.height) + 7);
    g.setLineDash([]);
  }
  if (main && main.visible) {
    const r = screenRect(main);
    if (ed.tool === "crop" && picked.length === 1) {
      // The crop: what is trimmed darkens, and its edges take handles.
      const c = cropRect(main, cropFilter(main));
      g.fillStyle = "rgb(0 0 0 / 0.55)";
      g.beginPath();
      g.rect(r.x, r.y, r.width, r.height);
      g.rect(c.x, c.y, c.width, c.height);
      g.fill("evenodd");
      g.setLineDash([4, 3]);
      g.strokeStyle = "rgb(244 183 73 / 0.6)";
      g.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.round(r.width) - 1, Math.round(r.height) - 1);
      g.setLineDash([]);
      g.strokeStyle = amber;
      g.lineWidth = 1.5;
      g.strokeRect(Math.round(c.x) + 0.5, Math.round(c.y) + 0.5, Math.round(c.width) - 1, Math.round(c.height) - 1);
      if (!main.locked && !locked()) drawHandles(g, c, amber);
      const f = cropFilter(main);
      tag(g, f ? `Crop ${Math.round(f.left ?? 0)} ${Math.round(f.top ?? 0)} ${Math.round(f.right ?? 0)} ${Math.round(f.bottom ?? 0)} %` : "Drag an edge to crop", c.x, c.y, amber, page);
    } else if (picked.length === 1) {
      if (!main.locked && !locked() && ed.tool === "select") drawHandles(g, r, purple);
      const a = area();
      const sizeText = ed.drag && ed.drag.kind !== "pan" && ed.drag.kind !== "marquee" ? `${Math.round(main.w * a.width)} × ${Math.round(main.h * a.height)}  ${Math.round(main.x * a.width)}, ${Math.round(main.y * a.height)}` : main.name;
      tag(g, sizeText, r.x, r.y, purple, page);
    }
  }
  // Snap guides across the page.
  g.strokeStyle = "rgb(247 75 103 / 0.85)";
  g.lineWidth = 1;
  g.setLineDash([4, 3]);
  for (const x of ed.guides.x) {
    const sx = Math.round(page.x + x * page.width) + 0.5;
    g.beginPath();
    g.moveTo(sx, Math.min(page.y, 0));
    g.lineTo(sx, Math.max(page.y + page.height, height));
    g.stroke();
  }
  for (const y of ed.guides.y) {
    const sy = Math.round(page.y + y * page.height) + 0.5;
    g.beginPath();
    g.moveTo(Math.min(page.x, 0), sy);
    g.lineTo(Math.max(page.x + page.width, width), sy);
    g.stroke();
  }
  g.setLineDash([]);
  const drag = ed.drag;
  if (drag?.kind === "marquee" && drag.moved) {
    const [x0, y0, x1, y1] = [Math.min(drag.x0, drag.x1), Math.min(drag.y0, drag.y1), Math.max(drag.x0, drag.x1), Math.max(drag.y0, drag.y1)];
    const sx = ed.panX + x0 * ed.zoom;
    const sy = ed.panY + y0 * ed.zoom;
    g.fillStyle = "rgb(65 214 224 / 0.08)";
    g.fillRect(sx, sy, (x1 - x0) * ed.zoom, (y1 - y0) * ed.zoom);
    g.strokeStyle = cyan;
    g.strokeRect(Math.round(sx) + 0.5, Math.round(sy) + 0.5, Math.round((x1 - x0) * ed.zoom), Math.round((y1 - y0) * ed.zoom));
  }
}

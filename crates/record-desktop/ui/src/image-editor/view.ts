import { clamp } from "./geometry";
import { dirty } from "./history";
import { refreshStatus } from "./keys";
import type { Point } from "./model";
import { refreshPanels } from "./panels";
import { draw } from "./render";
import { E, within } from "./state";
import { placeTextBox } from "./tools";
import { withKeys } from "./dom";

// ---------------------------------------------------------------- view

export const dpr = () => window.devicePixelRatio || 1;
export const toImage = (sx: number, sy: number): Point => ({ x: (sx - E.panX) / E.zoom, y: (sy - E.panY) / E.zoom });
export const toScreen = (p: Point): Point => ({ x: p.x * E.zoom + E.panX, y: p.y * E.zoom + E.panY });
export const stageSize = () => ({ w: E.stage.clientWidth, h: E.stage.clientHeight });

export function eventPoint(event: MouseEvent): Point {
  const r = E.view.getBoundingClientRect();
  return { x: event.clientX - r.left, y: event.clientY - r.top };
}

export function setZoom(next: number, at?: Point): void {
  const { w, h } = stageSize();
  const anchor = at ?? { x: w / 2, y: h / 2 };
  const image = toImage(anchor.x, anchor.y);
  E.zoom = clamp(next, 0.02, 32);
  E.panX = anchor.x - image.x * E.zoom;
  E.panY = anchor.y - image.y * E.zoom;
  afterView();
}

export function zoomBy(factor: number, at?: Point): void {
  setZoom(E.zoom * factor, at);
}

export function fit(atMost: boolean): void {
  const { w, h } = stageSize();
  const pad = 32;
  const scale = Math.min((w - pad * 2) / E.baseCanvas.width, (h - pad * 2) / E.baseCanvas.height);
  E.zoom = clamp(atMost ? Math.min(1, scale) : scale, 0.02, 32);
  E.panX = Math.round((w - E.baseCanvas.width * E.zoom) / 2);
  E.panY = Math.round((h - E.baseCanvas.height * E.zoom) / 2);
  afterView();
}

export function afterView(): void {
  E.zoomLabel.textContent = `${Math.round(E.zoom * 100)}%`;
  if (E.editingId) placeTextBox();
  invalidate();
}

export function invalidate(doc = false): void {
  if (doc) E.compositeStale = true;
  if (E.frameRequested) return;
  E.frameRequested = true;
  const mine = E;
  requestAnimationFrame(() => within(mine, draw));
}

/** Runs after every change of the document. */
export function changed(doc = true): void {
  invalidate(doc);
  E.dirtyNode.hidden = !dirty();
  E.undoButton.disabled = E.cursor <= 0;
  E.redoButton.disabled = E.cursor >= E.steps.length - 1;
  E.undoButton.title = withKeys(E.cursor > 0 ? `Undo ${E.steps[E.cursor]!.label}` : "Undo", "imgUndo");
  E.redoButton.title = withKeys(E.cursor < E.steps.length - 1 ? `Redo ${E.steps[E.cursor + 1]!.label}` : "Redo", "imgRedo");
  E.sizeNode.textContent = `${E.baseCanvas.width} × ${E.baseCanvas.height}`;
  refreshPanels();
  refreshStatus();
}

export function resizeWork(): void {
  E.filtered.width = E.composite.width = E.baseCanvas.width;
  E.filtered.height = E.composite.height = E.baseCanvas.height;
  E.bgKey = "";
  E.layerCache.clear();
  E.compositeStale = true;
}

export const filterText = () =>
  `brightness(${1 + E.adjust.brightness / 100}) contrast(${1 + E.adjust.contrast / 100}) saturate(${1 + E.adjust.saturation / 100})`;

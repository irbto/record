// What a recording takes from the scene.

import { profile } from "./model";
import type { Layer } from "./model";
import { drawLayers, drawNow, drawsSomething, isLive, pictureOf, pictures, placeOf, reachOf } from "./draw";

// ---- The recording. ----

/** One rectangle of live layers, in pixels of the recorded area. */
export interface LiveRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The live layers inside it. */
  layers: Layer[];
}

/** Most live rectangles a recording sends, as the engine takes. */
export const regionLimit = 8;

/**
 * Groups the live layers into rectangles of the recorded area: each layer
 * with its shadow, and rectangles that touch merged, at most `regionLimit`.
 */
export function liveRegions(width: number, height: number): LiveRegion[] {
  const regions: LiveRegion[] = [];
  for (const layer of profile().layers) {
    if (!drawsSomething(layer) || !isLive(layer)) continue;
    const r = placeOf(layer, { x: 0, y: 0, width, height });
    const reach = reachOf(layer, height);
    const x0 = Math.max(0, Math.floor(r.x - reach));
    const y0 = Math.max(0, Math.floor(r.y - reach));
    const x1 = Math.min(width, Math.ceil(r.x + r.width + reach));
    const y1 = Math.min(height, Math.ceil(r.y + r.height + reach));
    if (x1 - x0 < 1 || y1 - y0 < 1) continue;
    regions.push({ x: x0, y: y0, width: x1 - x0, height: y1 - y0, layers: [layer] });
  }
  const union = (a: LiveRegion, b: LiveRegion): LiveRegion => {
    const x = Math.min(a.x, b.x);
    const y = Math.min(a.y, b.y);
    return { x, y, width: Math.max(a.x + a.width, b.x + b.width) - x, height: Math.max(a.y + a.height, b.y + b.height) - y, layers: [...a.layers, ...b.layers] };
  };
  // Only overlapping rectangles must merge: each holds the whole stack within it.
  const touch = (a: LiveRegion, b: LiveRegion) => a.x < b.x + b.width && b.x < a.x + a.width && a.y < b.y + b.height && b.y < a.y + a.height;
  // Merge until nothing touches, then the cheapest pairs until few enough.
  for (let merged = true; merged; ) {
    merged = false;
    for (let i = 0; i < regions.length && !merged; i++) {
      for (let j = i + 1; j < regions.length && !merged; j++) {
        if (touch(regions[i]!, regions[j]!)) {
          regions[i] = union(regions[i]!, regions[j]!);
          regions.splice(j, 1);
          merged = true;
        }
      }
    }
    if (!merged && regions.length > regionLimit) {
      let best = [0, 1];
      let cost = Infinity;
      for (let i = 0; i < regions.length; i++) {
        for (let j = i + 1; j < regions.length; j++) {
          const u = union(regions[i]!, regions[j]!);
          const extra = u.width * u.height - regions[i]!.width * regions[i]!.height - regions[j]!.width * regions[j]!.height;
          if (extra < cost) [cost, best] = [extra, [i, j]];
        }
      }
      regions[best[0]!] = union(regions[best[0]!]!, regions[best[1]!]!);
      regions.splice(best[1]!, 1);
      merged = true;
    }
  }
  return regions;
}

/**
 * The still part of the scene at the size of the recording, as a PNG: every
 * layer that does not change, with the live rectangles cut out, since each
 * of those is sent whole, with the still layers in it, while recording.
 * Null when nothing shows.
 */
export async function rasterizeStill(width: number, height: number, regions: LiveRegion[]): Promise<Uint8Array | null> {
  await picturesLoaded(profile().layers);
  return encodePng(drawStill(width, height, regions));
}

/** Waits until every older picture among `layers` is loaded, so it can be drawn. */
export async function picturesLoaded(layers: Layer[]): Promise<void> {
  await Promise.all(
    layers
      .filter((one) => one.kind === "image" && one.src && !one.media)
      .map((one) => {
        pictureOf(one.src!);
        const image = pictures.get(one.src!)!;
        return image.complete ? Promise.resolve() : new Promise<void>((done) => {
          image.addEventListener("load", () => done(), { once: true });
          image.addEventListener("error", () => done(), { once: true });
        });
      }),
  );
}

/** A canvas as PNG bytes; null for none. */
export async function encodePng(canvas: HTMLCanvasElement | null): Promise<Uint8Array | null> {
  if (!canvas) return null;
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  return blob ? new Uint8Array(await blob.arrayBuffer()) : null;
}

/**
 * Draws the still part of the working scene at once (its pictures loaded
 * before, see `picturesLoaded`); null when nothing shows.
 */
export function drawStill(width: number, height: number, regions: LiveRegion[]): HTMLCanvasElement | null {
  if (width < 2 || height < 2) return null;
  const live = new Set(regions.flatMap((one) => one.layers.map((layer) => layer.id)));
  const still = profile().layers.filter((one) => drawsSomething(one) && !live.has(one.id));
  if (!still.length) return null;
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(width);
  canvas.height = Math.round(height);
  const g = canvas.getContext("2d")!;
  drawLayers(g, { x: 0, y: 0, width: canvas.width, height: canvas.height }, drawNow(), (layer) => !live.has(layer.id));
  for (const region of regions) g.clearRect(region.x, region.y, region.width, region.height);
  return canvas;
}

/** Reads a picture file into a PNG no larger than 1600 pixels a side. */
export async function readPicture(file: File): Promise<{ blob: Blob; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const blob = await new Promise<Blob | null>((done) => canvas.toBlob(done, "image/png"));
  if (!blob) throw new Error("The picture could not be encoded");
  return { blob, width: canvas.width, height: canvas.height };
}

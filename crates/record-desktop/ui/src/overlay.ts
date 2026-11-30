// The live part of the scene while a video recording runs. The still layers
// went to the engine as one picture when the recording started; the live
// ones (cameras, videos, animations, pages, clocks) are drawn here into
// their rectangles at the size of the recording and sent as raw RGBA, each
// rectangle into a slot of its own, whenever its picture changes, at most
// `rate` times a second. The engine swaps a rectangle in at its next frame.

import type { Bridge } from "./types";
import { drawLayers, liveKey, placeOf, reachOf, type DrawOptions, type LiveRegion } from "./scene";
import { setRecordingPace } from "./media";

interface Slot {
  region: LiveRegion;
  canvas: HTMLCanvasElement;
  g: CanvasRenderingContext2D;
  seq: number;
  key: string;
  busy: boolean;
  last: number;
  /** Least time between two sends, longer for a large rectangle. */
  gap: number;
}

/** What the sender measured, for the developer tools: `recordLiveOverlay`. */
export const liveStats = { regions: 0, sent: 0, unchanged: 0, bytes: 0, drawMs: 0, sendMs: 0, since: 0 };
(window as unknown as { recordLiveOverlay: typeof liveStats }).recordLiveOverlay = liveStats;

/** Bytes a second the sender aims to stay under, across every rectangle. */
const byteBudget = 90_000_000;

let running: { stop(): void } | null = null;

export function stopLiveOverlay(): void {
  running?.stop();
  running = null;
}

/** Calls `tick` at a steady rate, from a worker so a hidden window keeps its pace. */
function metronome(rate: number, tick: () => void): () => void {
  const ms = Math.max(16, Math.round(1000 / rate));
  try {
    const code = `let t=setInterval(()=>postMessage(0),${ms});onmessage=()=>clearInterval(t);`;
    const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
    const worker = new Worker(url);
    URL.revokeObjectURL(url);
    worker.onmessage = tick;
    return () => {
      worker.postMessage(0);
      worker.terminate();
    };
  } catch {
    const timer = window.setInterval(tick, ms);
    return () => window.clearInterval(timer);
  }
}

/**
 * Starts sending the live rectangles of a recording of `width` × `height`.
 * The first pictures are sent before this returns, so they are in place
 * when the capture starts. The sender stops by itself once `state` says
 * that the recording ended.
 */
export async function startLiveOverlay(
  bridge: Bridge,
  regions: LiveRegion[],
  width: number,
  height: number,
  rate: number,
  state: () => { phase: string; seconds: number },
): Promise<void> {
  stopLiveOverlay();
  if (!regions.length) return;
  Object.assign(liveStats, { regions: regions.length, sent: 0, unchanged: 0, bytes: 0, drawMs: 0, sendMs: 0, since: performance.now() });
  const box = { x: 0, y: 0, width, height };
  const slots: Slot[] = regions.map((region) => {
    const canvas = document.createElement("canvas");
    canvas.width = region.width;
    canvas.height = region.height;
    const bytes = region.width * region.height * 4;
    return { region, canvas, g: canvas.getContext("2d", { willReadFrequently: true })!, seq: 0, key: "\u0000", busy: false, last: 0, gap: (bytes * 1000 * 2) / byteBudget };
  });
  // Each rectangle holds every layer that reaches into it, the still ones
  // too, so it covers the hole cut into the still picture exactly.
  const reaches = (slot: Slot) => {
    const { region } = slot;
    return (layer: Parameters<typeof reachOf>[0]) => {
      const r = placeOf(layer, box);
      const reach = reachOf(layer, height);
      return r.x - reach < region.x + region.width && r.x + r.width + reach > region.x && r.y - reach < region.y + region.height && r.y + r.height + reach > region.y;
    };
  };
  const filters = slots.map(reaches);

  const send = async (slot: Slot, index: number, options: DrawOptions, force: boolean): Promise<void> => {
    const key = slot.region.layers.map((layer) => liveKey(layer, options.time, options.now)).join("\u0001");
    if (!force && key === slot.key) {
      liveStats.unchanged++;
      return;
    }
    slot.key = key;
    const started = performance.now();
    const { g, region } = slot;
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, region.width, region.height);
    g.setTransform(1, 0, 0, 1, -region.x, -region.y);
    drawLayers(g, box, options, filters[index]);
    const rgba = new Uint8Array(g.getImageData(0, 0, region.width, region.height).data.buffer);
    const drawn = performance.now();
    liveStats.drawMs += drawn - started;
    slot.busy = true;
    slot.last = started;
    try {
      await bridge.updateVideoOverlay({ slot: index, seq: ++slot.seq, x: region.x, y: region.y, width: region.width, height: region.height, frameWidth: width, frameHeight: height, rgba });
      liveStats.sent++;
      liveStats.bytes += rgba.length;
    } catch {
      // A refused rectangle is sent again with its next change.
      slot.key = "\u0000";
    } finally {
      slot.busy = false;
      liveStats.sendMs += performance.now() - drawn;
    }
  };

  const optionsNow = (): DrawOptions => ({ ghost: false, time: { wall: Date.now(), recorded: state().seconds }, now: performance.now() });
  setRecordingPace(true);
  await Promise.all(slots.map((slot, index) => send(slot, index, optionsNow(), true)));

  const tick = () => {
    const { phase } = state();
    if (phase === "idle" || phase === "saving") {
      stopLiveOverlay();
      return;
    }
    // Paused frames are not recorded; nothing needs sending.
    if (phase === "paused") return;
    const options = optionsNow();
    slots.forEach((slot, index) => {
      if (slot.busy || options.now - slot.last < slot.gap) return;
      void send(slot, index, options, false);
    });
  };
  const stopTicks = metronome(rate, tick);
  running = {
    stop() {
      stopTicks();
      setRecordingPace(false);
    },
  };
}

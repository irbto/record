// The scenes kept ready in a running recording: every scene's still picture
// drawn at canvas size and sent with its layout once, when the recording
// starts and again when a scene changes, so a switch sends only an id.

import { canvasOf, drawStill, encodePng, ensureScenes, evenSize, liveRegions, picturesLoaded, profile, transitionInto, withScene } from "../scene";
import type { Layer, Scene } from "../scene";
import { syncMedia } from "../media";
import type { ScenePayload, SplitWindowEntry } from "../types";
import { host, recordBox, screenOnCanvas } from "./host";
import { hiddenOf, openWindows } from "./overview";

/** The content hash each scene was sent with, by id; `overBudget` ones too. */
const sent = new Map<string, { hash: string; ready: boolean }>();
/** What the last runs did, for the demo and for checks. */
export const sceneCacheStats = { runs: 0, drawn: 0, kept: 0, same: 0, overBudget: 0, lastMs: 0 };
(window as unknown as { recordSceneCache: typeof sceneCacheStats }).recordSceneCache = sceneCacheStats;

const recording = () => {
  const phase = host.recording().phase;
  return phase === "rec" || phase === "paused" || phase === "countdown" || phase === "starting";
};

/** The layers of every scene: the working copy for the program scene. */
export function allSceneLayers(): Layer[] {
  const current = profile();
  return ensureScenes(current).flatMap((one) => (one.id === current.scene ? current.layers : one.layers ?? []));
}

/** Whether the recorder holds a scene ready with its present content. */
export const sceneReady = (id: string) => sent.get(id)?.ready === true;

/** Forgets that a scene was sent, after the recorder said it lacks it. */
export const forgetScene = (id: string) => void sent.delete(id);

/** A short hash of text (FNV-1a, two lanes). */
function hashOf(text: string): string {
  let a = 0x811c9dc5;
  let b = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193);
    b = Math.imul(b ^ c, 0x5bd1e995) ^ (b >>> 15);
  }
  return `${(a >>> 0).toString(36)}${(b >>> 0).toString(36)}`;
}

/** Layers as text for the hash; a picture's data counts by its length and ends. */
const layersText = (layers: Layer[]) =>
  JSON.stringify(layers, (_key, value) => (typeof value === "string" && value.length > 256 ? `${value.length}:${value.slice(0, 64)}:${value.slice(-64)}` : value));

interface Prepared {
  id: string;
  hash: string;
  dynamic: number;
  layout: ScenePayload;
  draw: () => HTMLCanvasElement | null;
}

/** Runs `work` with the scene's capture area as the source, as switching to it would. */
function withCapture<T>(target: Scene, work: () => T): T {
  const { source } = host;
  if (target.id === profile().scene || !target.capture) return work();
  const keep = { useRegion: source.useRegion, region: source.region };
  source.useRegion = target.capture.useRegion && Boolean(target.capture.region);
  if (target.capture.region) source.region = { ...target.capture.region };
  try {
    return work();
  } finally {
    Object.assign(source, keep);
  }
}

/** The layout, live slots and content hash of one scene; drawing waits for `draw`. */
function prepare(target: Scene, windows: SplitWindowEntry[]): Prepared | null {
  return withScene(target.id, () =>
    withCapture(target, () => {
      const area = recordBox();
      if (!area) return null;
      const box = evenSize(canvasOf());
      const at = screenOnCanvas();
      const regions = liveRegions(box.width, box.height);
      const transition = transitionInto(target);
      const layout: ScenePayload = {
        id: target.id,
        name: target.name,
        screen: { left: at.x, top: at.y, width: at.width, height: at.height },
        region: { left: area.left, top: area.top, width: area.width, height: area.height },
        hidden: hiddenOf(windows),
        transition: transition.kind,
        durationMs: transition.kind === "cut" ? 0 : transition.ms,
      };
      const hash = hashOf(`${box.width}x${box.height}|${JSON.stringify(layout)}|${regions.map((r) => `${r.x},${r.y},${r.width},${r.height}`).join(";")}|${layersText(profile().layers)}`);
      // Drawn later, only when the content changed, in this scene again.
      const draw = () => withScene(target.id, () => withCapture(target, () => drawStill(box.width, box.height, regions)));
      return { id: target.id, hash, dynamic: regions.length, layout, draw };
    }),
  );
}

let running: Promise<void> | null = null;
let again = false;

/**
 * Sends every scene whose content changed to the running recording, and
 * the order of the scenes. `fresh` forgets what an earlier recording had.
 */
export function precacheScenes(fresh = false): Promise<void> {
  if (fresh) sent.clear();
  if (running) {
    again = true;
    return running;
  }
  running = (async () => {
    do {
      again = false;
      await precacheOnce();
    } while (again && recording());
  })().finally(() => {
    running = null;
  });
  return running;
}

async function precacheOnce(): Promise<void> {
  if (!recording()) return;
  const started = performance.now();
  const { bridge } = host;
  const current = profile();
  const list = ensureScenes(current);
  // Every scene's sources run while recording, so any of them can go on at once.
  const layers = allSceneLayers();
  syncMedia(layers);
  await picturesLoaded(layers);
  const windows = list.some((one) => (one.id === current.scene ? current.split?.hidden : one.hidden)?.length) ? await openWindows() : [];
  for (const target of ensureScenes(profile())) {
    const made = prepare(target, windows);
    if (!made) continue;
    if (sent.get(made.id)?.hash === made.hash) continue;
    const png = await encodePng(made.draw());
    sceneCacheStats.drawn++;
    const answer = await bridge.cacheVideoScene(made.id, made.hash, png, made.dynamic, made.layout);
    if (answer === "idle") return;
    sceneCacheStats[answer]++;
    sent.set(made.id, { hash: made.hash, ready: answer !== "overBudget" });
  }
  const order = ensureScenes(profile()).map((one) => one.id);
  for (const id of [...sent.keys()]) if (!order.includes(id)) sent.delete(id);
  await bridge.arrangeVideoScenes(order, profile().scene ?? order[0] ?? "");
  sceneCacheStats.runs++;
  sceneCacheStats.lastMs = Math.round(performance.now() - started);
}

let watchKey = "";
let watchTimer = 0;
/**
 * While recording, sends scenes again a moment after one changes. Cheap
 * when nothing did: the key holds the shape of the scenes, not pictures.
 */
export function watchSceneCache(): void {
  if (!recording()) {
    watchKey = "";
    return;
  }
  const current = profile();
  const key = `${current.scene}|${JSON.stringify(current.canvas)}|${host.source.region ? Object.values(host.source.region).join(",") : ""}|${host.source.useRegion}|${ensureScenes(current)
    .map((one) => `${one.id}:${one.name}:${JSON.stringify(one.transition ?? null)}:${JSON.stringify(one.capture ?? null)}:${(one.id === current.scene ? current.layers : one.layers ?? []).length}`)
    .join(";")}|${layersText(current.layers).length}|${hashOf(layersText(current.layers))}`;
  if (key === watchKey) return;
  watchKey = key;
  window.clearTimeout(watchTimer);
  watchTimer = window.setTimeout(() => void precacheScenes(), 300);
}

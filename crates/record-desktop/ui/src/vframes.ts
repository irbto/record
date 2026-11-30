// The pictures and the sound shapes of the files on the timeline. Pictures
// come from `sourceFrame` a few at a time, the one the viewer waits for
// first, then the frames ahead of the playhead, then the small pictures of
// the clips. A cache keeps the newest few hundred; a frame that has not come
// yet is drawn with the nearest one of the same file, so playback drops
// frames rather than stall.

import { dirty, ed } from "./vstate";

type Priority = 0 | 1 | 2;
interface Wanted {
  key: string;
  path: string;
  seconds: number;
  width: number;
  priority: Priority;
}

const cache = new Map<string, ImageBitmap>();
/** The times cached of each file and width, for the nearest frame. */
const times = new Map<string, Set<number>>();
const asked = new Set<string>();
const failed = new Set<string>();
let queue: Wanted[] = [];
let running = 0;
const most = 3;
const room = 360;

/** Rounds a time so that near requests share a picture. */
export const quantize = (seconds: number, step = 1 / 120) => Math.max(0, Math.round(seconds / step) * step);

/** The widths that pictures are asked in, so the cache is shared across sizes. */
export function bucket(width: number): number {
  for (const size of [160, 320, 640, 960, 1280]) if (width <= size) return size;
  return 1600;
}

const keyOf = (path: string, seconds: number, width: number) => `${width}|${seconds.toFixed(3)}|${path}`;
const familyOf = (path: string, width: number) => `${width}|${path}`;

/** A cached picture, or undefined. */
export function frameAt(path: string, seconds: number, width: number): ImageBitmap | undefined {
  const key = keyOf(path, seconds, width);
  const found = cache.get(key);
  if (found) {
    // The newest use goes last, so the oldest leaves first.
    cache.delete(key);
    cache.set(key, found);
  }
  return found;
}

/** The cached picture of the same file nearest to a time, within a few seconds. */
export function nearestFrame(path: string, seconds: number, width: number): ImageBitmap | undefined {
  for (const size of [width, ...[1280, 960, 640, 320, 160].filter((one) => one !== width)]) {
    const list = times.get(familyOf(path, size));
    if (!list?.size) continue;
    let best = -1;
    let distance = 4;
    for (const time of list) {
      // An earlier picture is better than a later one while playing forwards.
      const away = time <= seconds ? seconds - time : (time - seconds) * 1.5;
      if (away < distance) {
        distance = away;
        best = time;
      }
    }
    if (best >= 0) {
      const found = cache.get(keyOf(path, best, size));
      if (found) return found;
    }
  }
  return undefined;
}

/** Asks for a picture unless it is cached, asked already, or failed. */
export function want(path: string, seconds: number, width: number, priority: Priority): void {
  const key = keyOf(path, seconds, width);
  if (cache.has(key) || failed.has(key)) return;
  if (asked.has(key)) {
    // A frame the viewer waits for goes to the front.
    const waiting = queue.find((one) => one.key === key);
    if (waiting && waiting.priority > priority) waiting.priority = priority;
    return;
  }
  asked.add(key);
  queue.push({ key, path, seconds, width, priority });
  pump();
}

/** Forgets the requests of one priority that wait: the frames ahead after a seek. */
export function dropWaiting(priority: Priority): void {
  const keep: Wanted[] = [];
  for (const one of queue) {
    if (one.priority === priority) asked.delete(one.key);
    else keep.push(one);
  }
  queue = keep;
}

function pump(): void {
  while (running < most && queue.length) {
    queue.sort((first, second) => first.priority - second.priority);
    const next = queue.shift()!;
    running++;
    void load(next).finally(() => {
      running--;
      pump();
    });
  }
}

async function load(wanted: Wanted): Promise<void> {
  try {
    const blob = await ed.host.bridge.sourceFrame(wanted.path, wanted.seconds, wanted.width);
    const picture = await createImageBitmap(blob);
    cache.set(wanted.key, picture);
    const family = familyOf(wanted.path, wanted.width);
    let list = times.get(family);
    if (!list) times.set(family, (list = new Set()));
    list.add(Number(wanted.seconds.toFixed(3)));
    evict();
    dirty(wanted.priority === 2 ? "timeline" : "viewer", "clip");
    if (wanted.priority === 2) dirty("pool");
  } catch {
    failed.add(wanted.key);
  } finally {
    asked.delete(wanted.key);
  }
}

function evict(): void {
  while (cache.size > room) {
    const [key, picture] = cache.entries().next().value as [string, ImageBitmap];
    cache.delete(key);
    picture.close();
    const [width, seconds, ...rest] = key.split("|");
    times.get(`${width}|${rest.join("|")}`)?.delete(Number(seconds));
  }
}

/** Forgets every picture of one file: it was written again. */
export function forgetFile(path: string): void {
  for (const [key, picture] of [...cache]) {
    if (!key.endsWith(`|${path}`)) continue;
    picture.close();
    cache.delete(key);
  }
  for (const [family] of [...times]) if (family.endsWith(`|${path}`)) times.delete(family);
  for (const key of [...failed]) if (key.endsWith(`|${path}`)) failed.delete(key);
  waves.delete(path);
}

// ---- Sound shapes. ----

const waves = new Map<string, [number, number][] | "loading" | "none">();
/** Peaks over the whole file. */
export const waveBins = 4000;

/** The peaks of a file, or null while they load or when it has no sound. */
export function waveOf(path: string): [number, number][] | null {
  const known = waves.get(path);
  if (known === undefined) {
    waves.set(path, "loading");
    ed.host.bridge.sourceWaveform(path, waveBins).then(
      (bins) => {
        waves.set(path, bins.length ? bins : "none");
        dirty("timeline");
      },
      () => waves.set(path, "none"),
    );
    return null;
  }
  return typeof known === "string" ? null : known;
}

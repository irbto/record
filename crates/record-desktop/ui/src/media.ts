// The running side of the media sources of the scene: pictures and their
// animations, video files, cameras and web pages. A layer keeps only its
// settings; this module opens what it shows, keeps it while the layer
// shows, and hands the current picture to the one draw path of scene.ts,
// which the viewer and the recording share.
//
// Media files live in IndexedDB, not in the saved profiles: a layer keeps
// the key of its file, so a large animation or video never has to fit in
// the small store of the profiles.

import type { Bridge } from "./types";
import type { Layer } from "./scene";

// ---- The store of media files. ----

const dbName = "record-media";
const storeName = "files";
let opening: Promise<IDBDatabase> | null = null;

function database(): Promise<IDBDatabase> {
  opening ??= new Promise((resolve, reject) => {
    const request = indexedDB.open(dbName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(storeName);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
  return opening;
}

function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return database().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const request = work(db.transaction(storeName, mode).objectStore(storeName));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      }),
  );
}

/** Keeps a file and returns its key. */
export async function putMedia(blob: Blob): Promise<string> {
  const key = `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  await run("readwrite", (store) => store.put(blob, key));
  return key;
}

export async function getMedia(key: string): Promise<Blob | null> {
  const found = await run<unknown>("readonly", (store) => store.get(key));
  return found instanceof Blob ? found : null;
}

/** Deletes the files that no layer of any profile uses any more. */
export async function pruneMedia(keep: Set<string>): Promise<void> {
  try {
    const keys = await run("readonly", (store) => store.getAllKeys());
    // A file younger than a day stays: another window may have just picked it.
    const day = Date.now() - 86_400_000;
    for (const key of keys) {
      if (typeof key !== "string" || keep.has(key)) continue;
      const made = parseInt(key.slice(1, 9), 36);
      if (Number.isFinite(made) && made > day) continue;
      await run("readwrite", (store) => store.delete(key));
    }
  } catch {
    // Without a store there is nothing to prune.
  }
}

// ---- What a source shows. ----

/** The current picture of a source, and a key that changes when the picture does. */
export interface Frame {
  source: CanvasImageSource;
  width: number;
  height: number;
  key: string;
}

export type MediaState = "loading" | "ready" | "error" | "preview";

interface Runtime {
  /** The settings this runtime was opened for; a change opens a new one. */
  signature: string;
  state: MediaState;
  note: string;
  /** Counts the reloads of a page shown in a frame. */
  generation: number;
  /** Frames of an animation; 1 for a still picture. */
  frames: number;
  frame(now: number): Frame | null;
  restart(): void;
  reload(): void;
  dispose(): void;
}

const runtimes = new Map<string, Runtime>();
let changed: () => void = () => {};
let bridge: Bridge | null = null;
let recording = false;

/** Sets what runs when a source loads or fails, and the bridge for web pages. */
export function setupMedia(context: { bridge: Bridge; onChange: () => void }): void {
  bridge = context.bridge;
  changed = context.onChange;
}

/** Web pages are taken more often while a recording runs. */
export function setRecordingPace(on: boolean): void {
  recording = on;
}

/** The settings of a layer that its runtime depends on. */
function signatureOf(layer: Layer): string {
  switch (layer.kind) {
    case "image":
      return `image|${layer.media ?? ""}`;
    case "video":
      return `video|${layer.media ?? ""}`;
    case "camera":
      return `camera|${layer.device ?? ""}|${layer.resolution ?? "720p"}`;
    case "browser":
      return `browser|${layer.url ?? ""}|${layer.pageWidth ?? 1280}|${layer.pageHeight ?? 720}|${layer.css ?? ""}|${layer.refresh ?? 0}|${layer.hideScrollbars ?? true}`;
    default:
      return "";
  }
}

/** True for the kinds that this module runs. */
export const runsMedia = (layer: Layer) => (layer.kind === "image" && Boolean(layer.media)) || layer.kind === "video" || layer.kind === "camera" || layer.kind === "browser";

/** Opens the sources of the layers that show, and closes the rest. */
export function syncMedia(layers: Layer[]): void {
  const wanted = new Map<string, Layer>();
  for (const layer of layers) if (layer.visible && runsMedia(layer)) wanted.set(layer.id, layer);
  for (const [id, runtime] of runtimes) {
    const layer = wanted.get(id);
    if (!layer || signatureOf(layer) !== runtime.signature) {
      runtime.dispose();
      runtimes.delete(id);
    }
  }
  for (const [id, layer] of wanted) {
    if (runtimes.has(id)) continue;
    const signature = signatureOf(layer);
    const runtime =
      layer.kind === "image" ? openPicture(layer, signature) : layer.kind === "video" ? openVideo(layer, signature) : layer.kind === "camera" ? openCamera(layer, signature) : openPage(layer, signature);
    runtimes.set(id, runtime);
  }
}

export function frameOf(layer: Layer, now: number): Frame | null {
  const runtime = runtimes.get(layer.id);
  return runtime && runtime.state === "ready" ? runtime.frame(now) : null;
}

export function mediaStatus(layer: Layer): { state: MediaState | "none"; note: string; frames: number } {
  const runtime = runtimes.get(layer.id);
  if (!runtime) return { state: "none", note: "", frames: 0 };
  return { state: runtime.state, note: runtime.note, frames: runtime.frames };
}

/** True when the source changes over time in the recording. */
export function moves(layer: Layer): boolean {
  if (layer.kind === "video" || layer.kind === "camera" || layer.kind === "browser") return true;
  return layer.kind === "image" && (runtimes.get(layer.id)?.frames ?? 1) > 1;
}

export const restartMedia = (layer: Layer) => runtimes.get(layer.id)?.restart();
export const reloadMedia = (layer: Layer) => runtimes.get(layer.id)?.reload();

/** Waits until every source that shows has loaded or failed, at most `limit` milliseconds. */
export async function mediaSettled(limit = 4000): Promise<void> {
  const until = performance.now() + limit;
  while (performance.now() < until && [...runtimes.values()].some((one) => one.state === "loading")) await new Promise((done) => setTimeout(done, 50));
}

function base(signature: string): Runtime {
  return { signature, state: "loading", note: "", generation: 0, frames: 1, frame: () => null, restart() {}, reload() {}, dispose() {} };
}

const fail = (runtime: Runtime, note: string) => {
  runtime.state = "error";
  runtime.note = note;
  changed();
};

// ---- Pictures and animations. ----

/** Longest side of a decoded animation frame; larger ones are scaled down. */
const frameEdge = 1280;
/** Most frames kept of one animation. */
const frameLimit = 600;

interface DecodedImage {
  image: VideoFrame;
}
interface ImageDecoderLike {
  tracks: { ready: Promise<void>; selectedTrack: { frameCount: number } | null };
  completed: Promise<void>;
  decode(options: { frameIndex: number }): Promise<DecodedImage>;
  close(): void;
}
type ImageDecoderClass = { new (init: { data: ArrayBuffer | ReadableStream; type: string }): ImageDecoderLike; isTypeSupported(type: string): Promise<boolean> };

/** Decodes every frame of an animation with WebCodecs, or the first one only where that is missing. */
async function decodeFrames(blob: Blob): Promise<{ bitmaps: ImageBitmap[]; delays: number[] }> {
  const Decoder = (window as unknown as { ImageDecoder?: ImageDecoderClass }).ImageDecoder;
  const type = blob.type || "image/gif";
  if (Decoder && (await Decoder.isTypeSupported(type).catch(() => false))) {
    const decoder = new Decoder({ data: await blob.arrayBuffer(), type });
    try {
      await decoder.tracks.ready;
      await decoder.completed.catch(() => undefined);
      const count = Math.min(frameLimit, Math.max(1, decoder.tracks.selectedTrack?.frameCount ?? 1));
      const bitmaps: ImageBitmap[] = [];
      const delays: number[] = [];
      for (let index = 0; index < count; index++) {
        const { image } = await decoder.decode({ frameIndex: index });
        const scale = Math.min(1, frameEdge / Math.max(image.displayWidth, image.displayHeight));
        bitmaps.push(await createImageBitmap(image, scale < 1 ? { resizeWidth: Math.round(image.displayWidth * scale), resizeHeight: Math.round(image.displayHeight * scale), resizeQuality: "high" } : {}));
        // Browsers show a frame of 10 ms or less for 100 ms, as GIF players do.
        const ms = (image.duration ?? 0) / 1000;
        delays.push(ms > 10 ? ms : 100);
        image.close();
      }
      return { bitmaps, delays };
    } finally {
      decoder.close();
    }
  }
  return { bitmaps: [await createImageBitmap(blob)], delays: [0] };
}

function openPicture(layer: Layer, signature: string): Runtime {
  const runtime = base(signature);
  let bitmaps: ImageBitmap[] = [];
  let starts: number[] = [];
  let total = 0;
  let since = performance.now();
  let closed = false;
  void (async () => {
    try {
      const blob = await getMedia(layer.media!);
      if (!blob) return fail(runtime, "The file is gone; choose it again");
      const decoded = await decodeFrames(blob);
      if (closed) return decoded.bitmaps.forEach((one) => one.close());
      bitmaps = decoded.bitmaps;
      starts = [];
      total = 0;
      for (const delay of decoded.delays) {
        starts.push(total);
        total += delay;
      }
      runtime.frames = bitmaps.length;
      runtime.note = bitmaps.length > 1 ? `${bitmaps.length} frames · ${(total / 1000).toFixed(1)} s` : `${bitmaps[0]!.width} × ${bitmaps[0]!.height}`;
      runtime.state = "ready";
      since = performance.now();
      changed();
    } catch (error) {
      fail(runtime, `The picture could not be read: ${String(error)}`);
    }
  })();
  runtime.frame = (now) => {
    if (!bitmaps.length) return null;
    let index = 0;
    if (bitmaps.length > 1 && total > 0) {
      const at = (now - since) % total;
      // The frames are few; a search from the end is quick enough.
      for (index = starts.length - 1; index > 0 && starts[index]! > at; index--);
    }
    const bitmap = bitmaps[index]!;
    return { source: bitmap, width: bitmap.width, height: bitmap.height, key: String(index) };
  };
  runtime.restart = () => {
    since = performance.now();
  };
  runtime.dispose = () => {
    closed = true;
    bitmaps.forEach((one) => one.close());
    bitmaps = [];
  };
  return runtime;
}

// ---- Video files. ----

function openVideo(layer: Layer, signature: string): Runtime {
  const runtime = base(signature);
  const video = document.createElement("video");
  video.playsInline = true;
  video.preload = "auto";
  video.muted = true;
  let url = "";
  let closed = false;
  void (async () => {
    const blob = layer.media ? await getMedia(layer.media).catch(() => null) : null;
    if (closed) return;
    if (!blob) return fail(runtime, layer.media ? "The file is gone; choose it again" : "No video yet");
    url = URL.createObjectURL(blob);
    video.src = url;
  })();
  video.addEventListener("loadeddata", () => {
    runtime.state = "ready";
    runtime.note = `${video.videoWidth} × ${video.videoHeight} · ${Number.isFinite(video.duration) ? `${video.duration.toFixed(1)} s` : "stream"}`;
    void play();
    changed();
  });
  video.addEventListener("error", () => fail(runtime, "The video could not be played; MP4 (H.264) and WebM play"));
  const play = async () => {
    try {
      await video.play();
    } catch {
      // Sound needs a gesture first: play without it until the next one.
      if (!video.muted) {
        video.muted = true;
        runtime.note = "Muted until you click in the window";
        await video.play().catch(() => undefined);
      }
    }
  };
  runtime.frame = () => {
    // The settings apply as they change, without opening the file again.
    video.loop = layer.loop ?? true;
    const muted = layer.muted ?? true;
    if (video.muted !== muted && !(muted === false && runtime.note.startsWith("Muted until"))) video.muted = muted;
    if (video.paused && !video.ended && video.readyState >= 2) void play();
    if (video.readyState < 2 || !video.videoWidth) return null;
    return { source: video, width: video.videoWidth, height: video.videoHeight, key: video.currentTime.toFixed(3) };
  };
  runtime.restart = () => {
    video.currentTime = 0;
    void play();
  };
  runtime.dispose = () => {
    closed = true;
    video.pause();
    video.removeAttribute("src");
    video.load();
    if (url) URL.revokeObjectURL(url);
  };
  // A click anywhere lets a video with sound play it.
  window.addEventListener(
    "pointerdown",
    () => {
      if (!(layer.muted ?? true) && runtime.note.startsWith("Muted until")) {
        video.muted = false;
        runtime.note = "";
      }
    },
    { once: true },
  );
  return runtime;
}

// ---- Cameras. ----

export const resolutions: { id: string; label: string; width: number; height: number }[] = [
  { id: "480p", label: "480p", width: 854, height: 480 },
  { id: "720p", label: "720p", width: 1280, height: 720 },
  { id: "1080p", label: "1080p", width: 1920, height: 1080 },
];

/** The id of the stand-in camera of the demo, a moving test card. */
export const testCamera = "test-pattern";

/** The cameras of the computer; labels show once the camera was allowed. */
export async function listCameras(): Promise<{ id: string; label: string }[]> {
  const found: { id: string; label: string }[] = [];
  try {
    const devices = await navigator.mediaDevices.enumerateDevices();
    devices.filter((one) => one.kind === "videoinput" && one.deviceId).forEach((one, index) => found.push({ id: one.deviceId, label: one.label || `Camera ${index + 1}` }));
  } catch {
    // No media devices in this window.
  }
  if (bridge?.demo) found.push({ id: testCamera, label: "Test card (demo)" });
  return found;
}

/** A moving test card as a camera stream, for the demo without a camera. */
function testStream(width: number, height: number): MediaStream {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext("2d")!;
  const bars = ["#c0c0c0", "#c0c000", "#00c0c0", "#00c000", "#c000c0", "#c00000", "#0000c0"];
  let timer = 0;
  const drawCard = () => {
    const t = performance.now() / 1000;
    bars.forEach((color, index) => {
      g.fillStyle = color;
      g.fillRect((index * width) / bars.length, 0, width / bars.length + 1, height);
    });
    g.fillStyle = "#00b140";
    g.fillRect(0, height * 0.72, width, height * 0.28);
    g.fillStyle = "#101418";
    g.beginPath();
    g.arc(width / 2 + Math.sin(t * 1.3) * width * 0.3, height * 0.42, height * 0.16, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = "#ffffff";
    g.font = `700 ${Math.round(height * 0.08)}px "Segoe UI", sans-serif`;
    g.textAlign = "center";
    g.fillText(new Date().toLocaleTimeString(), width / 2, height * 0.88);
  };
  drawCard();
  const stream = canvas.captureStream(30);
  timer = window.setInterval(drawCard, 33);
  stream.getVideoTracks()[0]?.addEventListener("ended", () => clearInterval(timer));
  (stream as MediaStream & { stopCard?: () => void }).stopCard = () => clearInterval(timer);
  return stream;
}

function openCamera(layer: Layer, signature: string): Runtime {
  const runtime = base(signature);
  const video = document.createElement("video");
  video.playsInline = true;
  video.muted = true;
  let stream: MediaStream | null = null;
  let closed = false;
  let count = 0;
  const size = resolutions.find((one) => one.id === (layer.resolution ?? "720p")) ?? resolutions[1]!;
  const stopStream = () => {
    (stream as (MediaStream & { stopCard?: () => void }) | null)?.stopCard?.();
    stream?.getTracks().forEach((track) => track.stop());
    stream = null;
  };
  void (async () => {
    try {
      const device = layer.device ?? "";
      if (device === testCamera) stream = testStream(size.width, size.height);
      else if (!navigator.mediaDevices?.getUserMedia) throw new Error("This window has no camera access");
      else
        stream = await navigator.mediaDevices.getUserMedia({
          video: { deviceId: device ? { exact: device } : undefined, width: { ideal: size.width }, height: { ideal: size.height }, frameRate: { ideal: 30 } },
          audio: false,
        });
      if (closed) return stopStream();
      video.srcObject = stream;
      await video.play();
      const track = stream.getVideoTracks()[0];
      const settings = track?.getSettings();
      runtime.note = `${device === testCamera ? "Test card" : track?.label || "Camera"}${settings?.width ? ` · ${settings.width} × ${settings.height}` : ""}`;
      runtime.state = "ready";
      track?.addEventListener("ended", () => fail(runtime, "The camera stopped"));
      changed();
    } catch (error) {
      const name = (error as { name?: string }).name;
      fail(
        runtime,
        name === "NotAllowedError"
          ? "The camera is blocked: allow it in Windows Settings › Privacy › Camera"
          : name === "NotFoundError" || name === "OverconstrainedError"
            ? "That camera is not connected"
            : name === "NotReadableError"
              ? "Another program uses the camera"
              : `The camera did not start: ${(error as Error).message ?? String(error)}`,
      );
    }
  })();
  runtime.frame = () => {
    if (video.readyState < 2 || !video.videoWidth) return null;
    // A camera picture changes all the time; the key moves with each draw.
    return { source: video, width: video.videoWidth, height: video.videoHeight, key: String(++count) };
  };
  runtime.dispose = () => {
    closed = true;
    video.srcObject = null;
    stopStream();
  };
  return runtime;
}

// ---- Web pages. ----

/** How often a page is taken: in the viewer, and during a recording. */
const pageRate = { idle: 4, recording: 10 };

function openPage(layer: Layer, signature: string): Runtime {
  const runtime = base(signature);
  const id = layer.id.replace(/[^a-z0-9-]/gi, "").slice(0, 32) || "page";
  let picture: ImageBitmap | null = null;
  let seq = 0;
  let closed = false;
  let timer = 0;
  let refresher = 0;
  const url = (layer.url ?? "").trim();
  if (!/^https?:\/\//i.test(url)) {
    fail(runtime, "Type a web address that starts with https://");
    return runtime;
  }
  const take = async () => {
    if (closed || !bridge) return;
    try {
      const bitmap = await createImageBitmap(await bridge.browserSourceFrame(id));
      if (closed) return bitmap.close();
      picture?.close();
      picture = bitmap;
      seq++;
      if (runtime.state !== "ready") {
        runtime.state = "ready";
        runtime.note = `Captured · ${bitmap.width} × ${bitmap.height}`;
        changed();
      }
    } catch (error) {
      if (runtime.state === "loading" && seq === 0) {
        // No capture here: the viewer shows the page in a frame instead,
        // and says that the recording leaves it out.
        runtime.state = "preview";
        runtime.note = String(error);
        window.clearTimeout(timer);
        changed();
        return;
      }
    }
    if (!closed && runtime.state !== "preview") timer = window.setTimeout(take, 1000 / (recording ? pageRate.recording : pageRate.idle));
  };
  void (async () => {
    try {
      await bridge?.browserSourceOpen(id, url, layer.pageWidth ?? 1280, layer.pageHeight ?? 720, layer.css ?? "", layer.hideScrollbars ?? true);
      // The first load takes a moment.
      timer = window.setTimeout(take, 600);
    } catch (error) {
      fail(runtime, String(error));
    }
  })();
  if ((layer.refresh ?? 0) > 0) refresher = window.setInterval(() => runtime.reload(), Math.max(5, layer.refresh!) * 1000);
  runtime.frame = () => (picture ? { source: picture, width: picture.width, height: picture.height, key: String(seq) } : null);
  runtime.reload = () => {
    if (runtime.state === "preview") {
      // The frame in the viewer loads again.
      runtime.generation++;
      changed();
    } else void bridge?.browserSourceReload(id).catch(() => undefined);
  };
  runtime.restart = runtime.reload;
  runtime.dispose = () => {
    closed = true;
    window.clearTimeout(timer);
    window.clearInterval(refresher);
    picture?.close();
    void bridge?.browserSourceClose(id).catch(() => undefined);
  };
  return runtime;
}

/** The reload count of a page in preview, so its frame can load again. */
export function pageGeneration(layer: Layer): string {
  const runtime = runtimes.get(layer.id);
  return runtime ? `${runtime.signature}|${runtime.generation}` : "";
}

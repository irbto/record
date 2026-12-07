// The media and the projects of the video editor in the simulation: fake
// folders of files with their facts, pictures drawn on a canvas for any time
// of any file (a colour field, the name and a moving timecode), sound
// shapes, a folder of real files from Wikimedia Commons, and projects kept in the storage of the browser. Only the export
// needs the desktop program.

import { standInDesktop, standInSample } from "./draw";
import type { Bridge, MediaItem, VideoProject } from "./types";

type MediaBridge = Pick<Bridge, "pickMediaFolder" | "pickMediaFiles" | "listMedia" | "probeMedia" | "sourceFrame" | "sourceWaveform" | "saveProject" | "openProject" | "listProjects" | "exportTimeline" | "cancelExport" | "mediaFolders" | "playTimelineAudio" | "stopTimelineAudio">;

interface Recordings {
  folder: string;
  files: () => { path: string; name: string; modifiedMs: number; sizeBytes: number }[];
  /** The length of a take of this run, when it is known. */
  seconds: (path: string) => number | undefined;
  /** Whether a take split windows or sound out (it has a split manifest). */
  isSplit?: (path: string) => boolean;
  /** The window layers and own tracks beside split takes. */
  side?: (path: string) => MediaItem | null;
}

const seedOf = (text: string) => [...text].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 9973, 7);

type Spec = [name: string, kind: MediaItem["kind"], seconds: number, width: number, height: number, fps: number, audio: boolean];

// Real files from Wikimedia Commons, read straight from upload.wikimedia.org
// (it answers with `Access-Control-Allow-Origin: *`, so the pictures can be
// read back from a canvas). Offline, each falls back to the drawn stand-in.
//
// | File | Author | Licence | Source page |
// | --- | --- | --- | --- |
// | Geese-1280669, Dingle Peninsula (webm, 1920x1080, 12 s) | Maoileann | CC BY-SA 4.0 | https://commons.wikimedia.org/wiki/File:Geese-1280669,_Dingle_Peninsula,_Co._Kerry,_Ireland.webm |
// | Video of Sandhill Cranes Feeding (webm, 640x480, 26 s) | USFWS Mountain Prairie | Public domain | https://commons.wikimedia.org/wiki/File:Video_of_Sandhill_Cranes_Feeding_(6861065102).webm |
// | #TravelTuesday with My Public Lands (webm, 1920x1280, 7 s) | Bureau of Land Management (mypubliclands) | Public domain | https://commons.wikimedia.org/wiki/File:-TravelTuesday_with_My_Public_Lands_(23825649569).webm |
// | Gymnopedie No. 1 (ogg, 3:25) | Teknopazzo | CC0 | https://commons.wikimedia.org/wiki/File:Gymnopedie_No._1..ogg |
// | Example.ogg (ogg, 6 s) | JesseW (en.wikipedia) | CC BY-SA 3.0 | https://commons.wikimedia.org/wiki/File:Example.ogg |
// | Sunflower from Silesia2 (jpg, 2434x1697) | Pudelek (edit by Yzmo) | CC BY-SA 3.0 | https://commons.wikimedia.org/wiki/File:Sunflower_from_Silesia2.jpg |
// | Moon Earth Comparison (png, 650x460) | NASA | Public domain | https://commons.wikimedia.org/wiki/File:Moon_Earth_Comparison.png |
const commonsFolder = "C:\\Users\\you\\Videos\\Wikimedia Commons";
const upload = "https://upload.wikimedia.org/wikipedia/commons/";
const commons: { spec: Spec; url: string; bytes: number; credit: string }[] = [
  { spec: ["geese-dingle.webm", "video", 11.966, 1920, 1080, 30, false], url: `${upload}5/51/Geese-1280669%2C_Dingle_Peninsula%2C_Co._Kerry%2C_Ireland.webm`, bytes: 2780193, credit: "Maoileann, CC BY-SA 4.0" },
  { spec: ["sandhill-cranes.webm", "video", 26.432, 640, 480, 30, false], url: `${upload}4/43/Video_of_Sandhill_Cranes_Feeding_%286861065102%29.webm`, bytes: 4134236, credit: "USFWS Mountain Prairie, public domain" },
  { spec: ["public-lands.webm", "video", 7.132, 1920, 1280, 30, false], url: `${upload}4/40/-TravelTuesday_with_My_Public_Lands_%2823825649569%29.webm`, bytes: 3119954, credit: "Bureau of Land Management, public domain" },
  { spec: ["gymnopedie-1.ogg", "audio", 204.8, 0, 0, 0, true], url: `${upload}b/b7/Gymnopedie_No._1..ogg`, bytes: 6502597, credit: "Teknopazzo, CC0" },
  { spec: ["example.ogg", "audio", 6.104, 0, 0, 0, true], url: `${upload}c/c8/Example.ogg`, bytes: 104793, credit: "JesseW, CC BY-SA 3.0" },
  { spec: ["sunflower.jpg", "image", 0, 2434, 1697, 0, false], url: `${upload}4/41/Sunflower_from_Silesia2.jpg`, bytes: 2803917, credit: "Pudelek (edit by Yzmo), CC BY-SA 3.0" },
  { spec: ["moon-earth.png", "image", 0, 650, 460, 0, false], url: `${upload}f/f6/Moon_Earth_Comparison.png`, bytes: 373605, credit: "NASA, public domain" },
];
/** The web address of a real file, by its path in the simulation. */
const commonsUrl = new Map(commons.map((one) => [`${commonsFolder}\\${one.spec[0]}`, one.url]));

/** One hidden player per video file; seeks run one after another. */
const players = new Map<string, { video: HTMLVideoElement; ready: Promise<void>; queue: Promise<unknown> }>();
function player(url: string) {
  let one = players.get(url);
  if (!one) {
    const video = document.createElement("video");
    video.crossOrigin = "anonymous";
    video.muted = true;
    video.preload = "auto";
    video.src = url;
    const ready = new Promise<void>((resolve, reject) => {
      video.addEventListener("loadeddata", () => resolve(), { once: true });
      video.addEventListener("error", () => reject("The video cannot be loaded"), { once: true });
    });
    one = { video, ready, queue: Promise.resolve() };
    players.set(url, one);
  }
  return one;
}

const images = new Map<string, Promise<HTMLImageElement>>();
function picture(url: string) {
  let one = images.get(url);
  if (!one) {
    one = new Promise((resolve, reject) => {
      const image = new Image();
      image.crossOrigin = "anonymous";
      image.onload = () => resolve(image);
      image.onerror = () => reject("The picture cannot be loaded");
      image.src = url;
    });
    one.catch(() => images.delete(url));
    images.set(url, one);
  }
  return one;
}

function snap(source: CanvasImageSource, sourceWidth: number, sourceHeight: number, maxWidth: number): Promise<Blob> {
  const width = Math.max(16, Math.min(maxWidth, sourceWidth));
  const height = Math.max(16, Math.round(width * (sourceHeight / sourceWidth)));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  canvas.getContext("2d")!.drawImage(source, 0, 0, width, height);
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject("The picture is empty")), "image/jpeg", 0.82));
}

/** A real frame of a Commons file at a time, or null when it cannot be had. */
async function commonsFrame(item: MediaItem, seconds: number, maxWidth: number): Promise<Blob | null> {
  const url = commonsUrl.get(item.path);
  if (!url) return null;
  try {
    if (item.kind === "image") {
      const image = await picture(url);
      return await snap(image, image.naturalWidth, image.naturalHeight, maxWidth);
    }
    const one = player(url);
    const job = one.queue.then(async () => {
      await one.ready;
      const video = one.video;
      const at = Math.min(Math.max(0, seconds), Math.max(0, (video.duration || item.seconds) - 0.05));
      if (Math.abs(video.currentTime - at) > 0.001 || video.readyState < 2) {
        await new Promise<void>((resolve) => {
          video.addEventListener("seeked", () => resolve(), { once: true });
          video.currentTime = at;
        });
      }
      return snap(video, video.videoWidth || item.width, video.videoHeight || item.height, maxWidth);
    });
    one.queue = job.catch(() => undefined);
    return await job;
  } catch {
    return null;
  }
}

const peaksCache = new Map<string, Promise<Float32Array>>();
/** The sound of a Commons file as [low, high] pairs, or null when it cannot be had. */
async function commonsPeaks(path: string, bins: number): Promise<[number, number][] | null> {
  const url = commonsUrl.get(path);
  if (!url) return null;
  try {
    let samples = peaksCache.get(url);
    if (!samples) {
      samples = (async () => {
        const data = await (await fetch(url)).arrayBuffer();
        const context = new OfflineAudioContext(1, 1, 44100);
        const buffer = await context.decodeAudioData(data);
        return buffer.getChannelData(0);
      })();
      samples.catch(() => peaksCache.delete(url));
      peaksCache.set(url, samples);
    }
    const channel = await samples;
    const step = channel.length / bins;
    return Array.from({ length: bins }, (_, index): [number, number] => {
      let low = 0;
      let high = 0;
      const end = Math.min(channel.length, Math.floor((index + 1) * step));
      const stride = Math.max(1, Math.floor(step / 256));
      for (let at = Math.floor(index * step); at < end; at += stride) {
        const value = channel[at]!;
        if (value < low) low = value;
        if (value > high) high = value;
      }
      return [low, high];
    });
  } catch {
    return null;
  }
}

const commonsBytes = new Map(commons.map((one) => [`${commonsFolder}\\${one.spec[0]}`, one.bytes]));

const folders: { path: string; files: Spec[] }[] = [
  { path: commonsFolder, files: commons.map((one) => one.spec) },
  {
    path: "C:\\Users\\you\\Videos\\B-roll",
    files: [
      ["city-timelapse.mp4", "video", 12, 3840, 2160, 30, false],
      // Folders inside it: the scan reads one level down.
      ["Drone\\drone-coast.mp4", "video", 18.5, 1920, 1080, 60, true],
      ["Drone\\drone-ridge.mp4", "video", 24, 3840, 2160, 30, false],
      ["Interviews\\interview-a.mp4", "video", 42, 1920, 1080, 30, true],
      ["Interviews\\interview-b.mp4", "video", 37, 1920, 1080, 30, true],
      ["logo-sting.mov", "video", 4, 1920, 1080, 60, true],
      ["music-bed.mp3", "audio", 95, 0, 0, 0, true],
      ["title-card.png", "image", 0, 1920, 1080, 0, false],
    ],
  },
  {
    path: "D:\\Footage\\Phone",
    files: [
      ["April\\clip-0412.mp4", "video", 9.3, 1080, 1920, 30, true],
      ["April\\clip-0413.mp4", "video", 21.7, 1080, 1920, 30, true],
      ["May\\clip-0521.mp4", "video", 14.2, 1080, 1920, 30, true],
      ["voice-note.m4a", "audio", 33, 0, 0, 0, true],
    ],
  },
  {
    path: "C:\\Users\\you\\Pictures\\Stills",
    files: [
      ["sunset.jpg", "image", 0, 2400, 1600, 0, false],
      ["diagram.png", "image", 0, 1600, 1200, 0, false],
    ],
  },
];

const singles: Spec[][] = [
  [
    ["screen-share.mp4", "video", 27, 2560, 1440, 30, true],
    ["applause.wav", "audio", 6.5, 0, 0, 0, true],
  ],
  [["webcam.mp4", "video", 15, 1280, 720, 30, true]],
];
const downloads = "C:\\Users\\you\\Downloads";

function itemOf(folder: string, [name, kind, seconds, width, height, fps, audio]: Spec): MediaItem {
  const seed = seedOf(name);
  return {
    path: `${folder}\\${name}`,
    // A file in a folder inside: its own name, the place in the path.
    name: name.split("\\").pop() ?? name,
    kind,
    seconds,
    width,
    height,
    fps,
    hasAudio: audio,
    sizeBytes: commonsBytes.get(`${folder}\\${name}`) ?? Math.round(kind === "image" ? 4e5 + seed * 90 : (seconds || 1) * (kind === "audio" ? 4e4 : 9e5)),
    modifiedMs: Date.UTC(2026, 9, 1 + (seed % 28), seed % 24, seed % 60),
    folder,
  };
}

function guess(path: string): MediaItem | null {
  const name = path.split(/[\\/]/).pop() ?? path;
  const folder = path.slice(0, path.length - name.length - 1);
  const end = name.toLowerCase().split(".").pop() ?? "";
  if (["mp4", "mov", "mkv", "webm"].includes(end)) return itemOf(folder, [name, "video", 15, 1920, 1080, 60, true]);
  if (["mp3", "wav", "m4a", "flac", "ogg"].includes(end)) return itemOf(folder, [name, "audio", 30, 0, 0, 0, true]);
  if (["png", "jpg", "jpeg", "webp", "bmp", "gif"].includes(end)) return itemOf(folder, [name, "image", 0, 1920, 1080, 0, false]);
  return null;
}

const two = (value: number) => String(Math.floor(value)).padStart(2, "0");

/** A picture of a file at a time: its colour, its name, and the time moving. */
function draw(item: MediaItem, seconds: number, maxWidth: number, recording: boolean): Promise<Blob> {
  const width = Math.max(16, Math.min(maxWidth, item.width || 1920));
  const height = Math.max(16, Math.round(width * ((item.height || 1080) / (item.width || 1920))));
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const g = canvas.getContext("2d")!;
  const seed = seedOf(item.name);
  const hue = seed % 360;
  const unit = Math.min(width, height) / 100;
  if (recording) standInDesktop(g, width, height, seconds);
  else {
    const fill = g.createLinearGradient(0, 0, width, height);
    fill.addColorStop(0, `hsl(${hue} 48% 30%)`);
    fill.addColorStop(1, `hsl(${(hue + 50) % 360} 52% 13%)`);
    g.fillStyle = fill;
    g.fillRect(0, 0, width, height);
    // Bars that run with the time, so playback shows motion.
    g.fillStyle = `hsl(${(hue + 180) % 360} 60% 60% / 0.16)`;
    const run = item.kind === "image" ? 0 : seconds * 14 * unit;
    for (let x = -height; x < width + height; x += 18 * unit) {
      g.beginPath();
      g.moveTo(x + (run % (18 * unit)), 0);
      g.lineTo(x + (run % (18 * unit)) + 7 * unit, 0);
      g.lineTo(x + (run % (18 * unit)) + 7 * unit - height, height);
      g.lineTo(x + (run % (18 * unit)) - height, height);
      g.fill();
    }
    if (item.kind !== "image") {
      const angle = seconds * 1.3 + seed;
      g.fillStyle = `hsl(${(hue + 120) % 360} 70% 62% / 0.85)`;
      g.beginPath();
      g.arc(width / 2 + Math.cos(angle) * width * 0.3, height / 2 + Math.sin(angle * 0.8) * height * 0.25, 7 * unit, 0, Math.PI * 2);
      g.fill();
    }
  }
  g.fillStyle = "rgb(0 0 0 / 0.45)";
  g.fillRect(0, 0, width, 13 * unit);
  g.fillStyle = "#fff";
  g.textBaseline = "middle";
  g.font = `600 ${6 * unit}px Segoe UI, system-ui, sans-serif`;
  g.fillText(item.name, 4 * unit, 6.5 * unit, width - 8 * unit);
  if (item.kind !== "image") {
    const frames = Math.round((seconds % 1) * (item.fps || 30));
    const text = `${two(seconds / 60)}:${two(seconds % 60)}:${two(frames)}`;
    g.font = `700 ${14 * unit}px Cascadia Mono, Consolas, monospace`;
    g.textAlign = "center";
    g.fillStyle = "rgb(0 0 0 / 0.5)";
    g.fillText(text, width / 2 + unit, height * 0.62 + unit);
    g.fillStyle = "#fff";
    g.fillText(text, width / 2, height * 0.62);
  }
  return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject("The picture is empty")), "image/jpeg", 0.82));
}

export function demoMedia(recordings: Recordings): MediaBridge {
  const known = new Map<string, MediaItem>();
  let nextFolder = 0;
  let nextFiles = 0;
  const projectsKey = "record.demo.projects";

  const recordingItem = (file: { path: string; name: string; modifiedMs: number; sizeBytes: number }): MediaItem => {
    const seconds = recordings.seconds(file.path) ?? 20 + (seedOf(file.name) % 100);
    const split = recordings.isSplit?.(file.path) ? { split: true } : {};
    return { path: file.path, name: file.name, kind: "video", seconds, width: 1920, height: 1080, fps: 60, hasAudio: true, sizeBytes: file.sizeBytes, modifiedMs: file.modifiedMs, folder: recordings.folder, ...split };
  };
  const facts = (path: string): MediaItem | null => {
    const listed = known.get(path);
    if (listed) return listed;
    const take = recordings.files().find((file) => file.path === path);
    if (take) return recordingItem(take);
    const sideFile = recordings.side?.(path);
    if (sideFile) return sideFile;
    for (const folder of folders) for (const spec of folder.files) if (`${folder.path}\\${spec[0]}` === path) return itemOf(folder.path, spec);
    for (const set of singles) for (const spec of set) if (`${downloads}\\${spec[0]}` === path) return itemOf(downloads, spec);
    return guess(path);
  };
  const projects = (): Record<string, { json: string; modifiedMs: number }> | null => {
    try {
      return JSON.parse(localStorage.getItem(projectsKey) ?? "{}") as Record<string, { json: string; modifiedMs: number }>;
    } catch {
      return null;
    }
  };
  const keep = (all: Record<string, { json: string; modifiedMs: number }>) => {
    try {
      localStorage.setItem(projectsKey, JSON.stringify(all));
    } catch {
      // The projects last for this run.
    }
  };
  let memory: Record<string, { json: string; modifiedMs: number }> = projects() ?? {};
  // Another tab (window) may have written since: read the shared store again, like a disk.
  const fresh = () => (memory = projects() ?? memory);

  return {
    async pickMediaFolder() {
      await new Promise((resolve) => window.setTimeout(resolve, 150));
      const folder = folders[nextFolder++ % folders.length]!;
      return folder.path;
    },
    async pickMediaFiles() {
      await new Promise((resolve) => window.setTimeout(resolve, 150));
      const set = singles[nextFiles++ % singles.length]!;
      return set.map((spec) => `${downloads}\\${spec[0]}`);
    },
    async listMedia(folder) {
      if (folder === recordings.folder) return recordings.files().map(recordingItem);
      const found = folders.find((one) => one.path === folder);
      if (!found) throw `${folder} cannot be read`;
      const items = found.files.map((spec) => itemOf(folder, spec));
      for (const item of items) known.set(item.path, item);
      return items;
    },
    async probeMedia(path) {
      const item = facts(path);
      if (!item) throw `${path} is not a media file`;
      return item;
    },
    async sourceFrame(path, seconds, maxWidth) {
      const item = facts(path);
      if (!item) throw `${path} cannot be read`;
      const real = item.kind === "audio" ? null : await commonsFrame(item, seconds, maxWidth);
      if (real) return real;
      if (item.kind === "audio") {
        // A sound file has no picture; a dark card with its name stands in.
        return draw({ ...item, kind: "image", width: 1280, height: 720 }, 0, maxWidth, false);
      }
      return draw(item, Math.max(0, seconds), maxWidth, item.folder === recordings.folder);
    },
    async sourceWaveform(path, bins) {
      const item = facts(path);
      if (!item || !item.hasAudio || item.kind === "image") return [];
      const real = await commonsPeaks(path, bins);
      if (real) return real;
      const seed = seedOf(item.name);
      const length = Math.max(1, item.seconds);
      return Array.from({ length: bins }, (_, index): [number, number] => {
        const t = (index / bins) * length;
        let low = 0;
        let high = 0;
        for (let step = 0; step < 4; step++) {
          const value = standInSample(t + step * 0.003, seed % 7) * 0.9;
          low = Math.min(low, value);
          high = Math.max(high, value);
        }
        return [low, high];
      });
    },
    async saveProject(project: VideoProject, path) {
      fresh();
      let target = path;
      if (!target) {
        // The desktop program asks for a place; the simulation picks a free name.
        for (let count = 1; ; count++) {
          target = `${recordings.folder}\\${project.name}${count === 1 ? "" : ` ${count}`}.recproj`;
          if (!memory[target]) break;
        }
      }
      memory[target] = { json: JSON.stringify(project), modifiedMs: Date.now() };
      keep(memory);
      return target;
    },
    async openProject(path) {
      const saved = fresh()[path];
      if (!saved) throw `${path} was not found`;
      return JSON.parse(saved.json) as VideoProject;
    },
    async listProjects() {
      return Object.entries(fresh()).map(([path, saved]) => ({ path, name: (path.split("\\").pop() ?? path).replace(/\.recproj$/i, ""), modifiedMs: saved.modifiedMs }));
    },
    async exportTimeline(_project, _name, options) {
      await new Promise((resolve) => window.setTimeout(resolve, 250));
      const size = options ? ` · this would be ${options.width} × ${options.height} at ${options.fps} fps, ${(options.videoBitrate / 1e6).toFixed(1)} Mbps` : "";
      throw `Export runs in the desktop app${size}`;
    },
    async cancelExport() {
      return false;
    },
    async mediaFolders() {
      return [recordings.folder];
    },
    async playTimelineAudio() {
      return 0;
    },
    async stopTimelineAudio() {},
  };
}

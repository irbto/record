// The media and the projects of the video editor in the simulation: fake
// folders of files with their facts, pictures drawn on a canvas for any time
// of any file (a colour field, the name and a moving timecode), sound
// shapes, and projects kept in the storage of the browser. Only the export
// needs the desktop program.

import { standInDesktop, standInSample } from "./draw";
import type { Bridge, MediaItem, VideoProject } from "./types";

type MediaBridge = Pick<Bridge, "pickMediaFolder" | "pickMediaFiles" | "listMedia" | "probeMedia" | "sourceFrame" | "sourceWaveform" | "saveProject" | "openProject" | "listProjects" | "exportTimeline" | "cancelExport" | "mediaFolders" | "playTimelineAudio" | "stopTimelineAudio">;

interface Recordings {
  folder: string;
  files: () => { path: string; name: string; modifiedMs: number; sizeBytes: number }[];
  /** The length of a take of this run, when it is known. */
  seconds: (path: string) => number | undefined;
}

const seedOf = (text: string) => [...text].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 9973, 7);

type Spec = [name: string, kind: MediaItem["kind"], seconds: number, width: number, height: number, fps: number, audio: boolean];

const folders: { path: string; files: Spec[] }[] = [
  {
    path: "C:\\Users\\you\\Videos\\B-roll",
    files: [
      ["city-timelapse.mp4", "video", 12, 3840, 2160, 30, false],
      ["drone-coast.mp4", "video", 18.5, 1920, 1080, 60, true],
      ["interview-a.mp4", "video", 42, 1920, 1080, 30, true],
      ["logo-sting.mov", "video", 4, 1920, 1080, 60, true],
      ["music-bed.mp3", "audio", 95, 0, 0, 0, true],
      ["title-card.png", "image", 0, 1920, 1080, 0, false],
    ],
  },
  {
    path: "D:\\Footage\\Phone",
    files: [
      ["clip-0412.mp4", "video", 9.3, 1080, 1920, 30, true],
      ["clip-0413.mp4", "video", 21.7, 1080, 1920, 30, true],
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
    name,
    kind,
    seconds,
    width,
    height,
    fps,
    hasAudio: audio,
    sizeBytes: Math.round(kind === "image" ? 4e5 + seed * 90 : (seconds || 1) * (kind === "audio" ? 4e4 : 9e5)),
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
    return { path: file.path, name: file.name, kind: "video", seconds, width: 1920, height: 1080, fps: 60, hasAudio: true, sizeBytes: file.sizeBytes, modifiedMs: file.modifiedMs, folder: recordings.folder };
  };
  const facts = (path: string): MediaItem | null => {
    const listed = known.get(path);
    if (listed) return listed;
    const take = recordings.files().find((file) => file.path === path);
    if (take) return recordingItem(take);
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
      if (item.kind === "audio") {
        // A sound file has no picture; a dark card with its name stands in.
        return draw({ ...item, kind: "image", width: 1280, height: 720 }, 0, maxWidth, false);
      }
      return draw(item, Math.max(0, seconds), maxWidth, item.folder === recordings.folder);
    },
    async sourceWaveform(path, bins) {
      const item = facts(path);
      if (!item || !item.hasAudio || item.kind === "image") return [];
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

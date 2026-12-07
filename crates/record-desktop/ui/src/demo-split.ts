// The demo's split out: a fake desktop of windows, recordings that remember
// what they split out, and the tracks the program's import would make for
// them (the same placing as `timeline/split.rs`: each window lands where it
// was on a 1920 × 1080 canvas, front window on top, one track per app).

import type { AudioApp, Bridge, MediaItem, SplitImport, SplitRequest, TimelineClip, TimelineTrack } from "./types";
import { demoDesk, demoWindows as windows, type DemoWindow } from "./demo-windows";

const canvas = { width: demoDesk.width, height: demoDesk.height };

const plainClip = (id: string, source: string, seconds: number): TimelineClip => ({
  id,
  source,
  start: 0,
  inSeconds: 0,
  outSeconds: Math.max(0.001, seconds),
  enabled: true,
  speed: 1,
  cropLeft: 0,
  cropRight: 0,
  cropTop: 0,
  cropBottom: 0,
  fadeIn: 0,
  fadeOut: 0,
  opacity: [],
  volume: [],
  transform: { x: 0, y: 0, scale: 1, rotation: 0 },
});

const track = (id: string, kind: "video" | "audio", name: string, clip: TimelineClip): TimelineTrack => ({ id, kind, name, muted: false, locked: false, hidden: false, solo: false, clips: [clip] });

/** The split out of the demo: its bridge commands and its side files. */
export function demoSplit(apps: () => Promise<AudioApp[]>, seconds: (path: string) => number) {
  const requests = new Map<string, SplitRequest>();
  let next = 0;
  const id = () => `demo-split-${(next += 1)}`;
  const base = (path: string) => path.replace(/\.mp4$/i, "");
  const windowFile = (path: string, index: number) => `${base(path)}.window-${index + 1}.mp4`;
  const trackFile = (path: string, name: string) => `${base(path)} - ${name}.wav`;

  /** The side files of every split recording, as media items. */
  const side = (path: string): MediaItem | null => {
    for (const [video, request] of requests) {
      const length = seconds(video);
      const folder = video.slice(0, video.lastIndexOf("\\"));
      const facts = { seconds: length, sizeBytes: Math.round(length * 6e5), modifiedMs: Date.now(), folder };
      for (const [index, one] of request.windows.entries()) {
        const window = windows.find((open) => open.hwnd === one.hwnd);
        if (window && windowFile(video, index) === path) return { path, name: path.split("\\").pop()!, kind: "video", width: window.width, height: window.height, fps: 60, hasAudio: false, ...facts };
      }
      const names = [...request.apps.map((app) => app.name), ...(request.mic ? ["Microphone"] : [])];
      for (const name of names) if (trackFile(video, name) === path) return { path, name: path.split("\\").pop()!, kind: "audio", width: 0, height: 0, fps: 0, hasAudio: true, ...facts };
    }
    return null;
  };

  const bridge: Pick<Bridge, "splitSources" | "splitImport"> = {
    async splitSources() {
      return {
        windows: windows.map(({ kind: _kind, accent: _accent, ...window }) => ({ ...window })),
        apps: await apps(),
        windowCapture: true,
        appCapture: true,
        note: null,
      };
    },
    async splitImport(path, width, height) {
      const request = requests.get(path);
      if (!request) return null;
      const length = seconds(path);
      const fit = Math.min(width / canvas.width, height / canvas.height);
      // Back first: the demo stacks windows in their list order, the first in front.
      const video = request.windows
        .map((one, index) => ({ one, index, window: windows.find((open) => open.hwnd === one.hwnd) }))
        .filter((entry): entry is { one: SplitRequest["windows"][number]; index: number; window: DemoWindow } => Boolean(entry.window))
        .sort((first, second) => windows.indexOf(second.window) - windows.indexOf(first.window))
        .map(({ index, window }) => {
          const clip = plainClip(id(), windowFile(path, index), length);
          const layerFit = Math.min(width / window.width, height / window.height);
          clip.transform = {
            x: ((window.left - demoDesk.left + window.width / 2 - canvas.width / 2) * fit) / width,
            y: ((window.top - demoDesk.top + window.height / 2 - canvas.height / 2) * fit) / height,
            scale: (window.width * fit) / (window.width * layerFit),
            rotation: 0,
          };
          if (window.minimized) clip.opacity = [[0, 0, "hold"]];
          return track(id(), "video", `${window.process.replace(/\.exe$/i, "")} · ${window.title}`, clip);
        });
      const names = [...request.apps.map((app) => app.name), ...(request.mic ? ["Microphone"] : [])];
      const audio = names.map((name) => track(id(), "audio", name, plainClip(id(), trackFile(path, name), length)));
      return { video, audio, muteMix: audio.length > 0 } satisfies SplitImport;
    },
  };

  return {
    bridge,
    /** Keeps what a video recording splits out, under its path. */
    remember(path: string, request: SplitRequest | null | undefined): void {
      if (request && (request.windows.length || request.apps.length || request.mic)) requests.set(path, request);
    },
    /** Whether a recording split anything out. */
    isSplit: (path: string) => requests.has(path),
    side,
  };
}

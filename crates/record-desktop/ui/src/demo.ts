// A simulation of the engines for a plain browser. It lets the interface be
// viewed and tested without Windows. Nothing is recorded.

import { demoAudioDocBridge, openAudioEditor } from "./audio-editor";
import { demoMedia } from "./demo-media";
import { demoSplit } from "./demo-split";
import { demoDesktopPicture } from "./demo-windows";
import { demoMixer } from "./mixer-demo";
import { standInDesktop, standInSample } from "./draw";
import { comboOf } from "./keys";
import type { Bridge, CaptureKind, Events, FileEntry, HotkeyId, HotkeyInfo, Mode, Recorder, Region, ScenePayload, Snapshot, VideoInfo } from "./types";

declare global {
  interface Window {
    /** Presses one global hotkey of the simulation. */
    demoHotkey?: (id: HotkeyId) => void;
    /** Makes the next hotkey start, or the next discard, fail. */
    demoFail?: "start" | "discard" | null;
  }
}

const two = (value: number) => String(value).padStart(2, "0");

function stamp(): string {
  const now = new Date();
  return (
    `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}` +
    `-${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}`
  );
}

const folders: Record<Mode, string> = {
  audio: "C:\\Users\\you\\Music\\record",
  video: "C:\\Users\\you\\Videos\\record",
  screenshot: "C:\\Users\\you\\Pictures\\Screenshots",
};

/** One listed file. The time comes from the stamp in the name, or it is now. */
function entry(mode: Mode, name: string): FileEntry {
  const at = /(\d{4})(\d\d)(\d\d)-(\d\d)(\d\d)(\d\d)\.\w+$/.exec(name);
  const [year, month, day, hour, minute, second] = (at?.slice(1) ?? []).map(Number);
  const modifiedMs = at ? new Date(year!, month! - 1, day, hour, minute, second).getTime() : Date.now();
  // A size that looks like one of this kind of file and stays the same.
  const seed = [...name].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 9973, 7) / 9973;
  const sizeBytes = Math.round((mode === "video" ? 18e6 + seed * 140e6 : mode === "audio" ? 2e6 + seed * 30e6 : 3e5 + seed * 2.4e6));
  return { name, path: `${folders[mode]}\\${name}`, ageSeconds: 0, modifiedMs, sizeBytes };
}

/** One recording of the simulation. */
interface Session {
  mode: Recorder;
  name: string;
  path: string;
  timer: number;
  wait: number;
  frames: number;
  paused: boolean;
  started: boolean;
  parts: number;
  /** The files of the session that are listed already. */
  written: string[];
  /** The clock of a video take: when it started, and how long it was paused. */
  since: number;
  pausedAt: number;
  pausedFor: number;
}

/** What the live layers of the scene sent, for checks in the demo; `window.recordOverlay` shows it. */
const overlayStats = { scene: null as { png: number; bitrate: number; dynamic: number } | null, patches: 0, bytes: 0, last: null as Record<string, number> | null };
(window as unknown as { recordOverlay: typeof overlayStats }).recordOverlay = overlayStats;

/** Scene switches the demo recorder got, and its scene hotkeys; `window.recordScenes` shows them. */
const sceneStats = {
  switches: [] as { at: number; name: string; transition: string; durationMs: number; live: boolean; path?: string; latencyMs?: number }[],
  keys: [] as { id: string; keys: string }[],
  /** The scenes the demo recorder holds ready, as the desktop program's cache. */
  cache: new Map<string, { name: string; hash: string; bytes: number; transition: string; durationMs: number }>(),
  order: [] as string[],
  current: "",
  misses: 0,
};
(window as unknown as { recordScenes: typeof sceneStats }).recordScenes = sceneStats;
/** The memory the ready pictures may take, as in the desktop program. */
const sceneBudget = 512 * 1024 * 1024;

/** The scene a hotkey means: an id, or `next` / `previous` round the strip. */
function resolveScene(key: string): string | null {
  const { order, current } = sceneStats;
  if (key !== "next" && key !== "previous") return order.includes(key) ? key : null;
  if (!order.length) return null;
  const at = Math.max(0, order.indexOf(current));
  return order[(at + (key === "next" ? 1 : -1) + order.length) % order.length] ?? null;
}

export function demoBridge(): Bridge {
  const handlers: { [K in keyof Events]?: ((payload: Events[K]) => void)[] } = {};
  const emit = <K extends keyof Events>(event: K, payload: Events[K]) => {
    for (const handler of handlers[event] ?? []) handler(payload);
  };
  /** The other tabs of the preview, as the other windows of the program. */
  const tabs = "BroadcastChannel" in window ? new BroadcastChannel("record-demo-windows") : null;
  tabs?.addEventListener("message", (message: MessageEvent) => {
    const data = message.data as { event?: string; payload?: Events["projectSaved"] } | null;
    if (data?.event === "projectSaved" && data.payload) emit("projectSaved", data.payload);
  });
  // The audio mixer: fake programs, the stored mix, meters, own tracks.
  const mixer = demoMixer(emit);
  // Scene hotkeys: the page stands in for the whole desktop, so a key
  // pressed anywhere in it counts, before any other handler.
  document.addEventListener(
    "keydown",
    (event) => {
      if ((event.target as HTMLElement | null)?.closest?.("input, textarea, [contenteditable], #dialog")) return;
      const keys = comboOf(event);
      const hit = keys ? sceneStats.keys.find((one) => one.keys.toLowerCase() === keys.toLowerCase()) : undefined;
      if (!hit) return;
      event.preventDefault();
      event.stopPropagation();
      // As the desktop program does: a ready scene switches in the recorder
      // here, without the interface; the interface follows the event.
      const target = running.video?.started ? resolveScene(hit.id) : null;
      if (target && recorderSwitch(target, null, event.timeStamp, "hotkey")) emit("scene-switched", { id: target });
      else emit("scene-hotkey", hit.id);
    },
    true,
  );

  const state: Snapshot = {
    copy: true,
    save: true,
    upload: false,
    destination: "Catbox",
    destinations: [
      { id: "imgur", name: "Imgur", note: "needs a client ID", keyLabel: "client ID", keySource: "api.imgur.com/oauth2/addclient" },
      { id: "imgbb", name: "ImgBB", note: "needs an API key", keyLabel: "API key", keySource: "api.imgbb.com" },
      { id: "catbox", name: "Catbox", note: "no account", keyLabel: null, keySource: "" },
      { id: "litterbox", name: "Litterbox", note: "no account, deleted after 72 hours", keyLabel: null, keySource: "" },
    ],
    folder: folders.screenshot,
    format: "PNG",
    formats: ["PNG", "JPEG", "WebP", "BMP", "GIF", "TIFF"],
    closeToTray: true,
    audioFolder: folders.audio,
    videoFolder: folders.video,
    delaySeconds: 3,
    intervalSeconds: 5,
    primaryMonitor: false,
    sdrWhiteNits: null,
    autostart: false,
    hotkeys: [
      { id: "region", label: "Screenshot region", keys: "Ctrl+PrtSc", enabled: true, registered: true },
      { id: "fullscreen", label: "Screenshot fullscreen", keys: "PrtSc", enabled: true, registered: true },
      { id: "window", label: "Screenshot window", keys: "Alt+PrtSc", enabled: true, registered: true },
      { id: "videoRegion", label: "Record region", keys: "Ctrl+Shift+F8", enabled: true, registered: true },
      { id: "videoFullscreen", label: "Record fullscreen", keys: "Ctrl+Shift+F9", enabled: true, registered: true },
    ],
    countdownSeconds: 0,
    running: [],
    autoActive: false,
    engineError: null,
    version: "0.3.3",
  };
  const files: Record<Mode, FileEntry[]> = {
    audio: [
      entry("audio", "recording-20261116-162210.mp3"),
      entry("audio", "recording-20261114-201955.mp3"),
    ],
    video: [
      entry("video", "recording-20261116-174455.mp4"),
      entry("video", "recording-20261115-203310.mp4"),
      entry("video", "recording-20261113-110802.mp4"),
    ],
    screenshot: [
      entry("screenshot", "screenshot-20261116-184210.png"),
      entry("screenshot", "screenshot-20261116-181455.png"),
      entry("screenshot", "screenshot-20261116-173002.png"),
      entry("screenshot", "screenshot-20261115-221940.png"),
      entry("screenshot", "screenshot-20261115-140313.png"),
      entry("screenshot", "screenshot-20261114-095127.png"),
    ],
  };

  /** Screenshots that the image editor saved in this session. */
  const editedPictures = new Map<string, Blob>();
  const running: Partial<Record<Recorder, Session>> = {};
  /** The demo recorder's frame clock: 60 a second from the take's start. */
  const frameMs = 1000 / 60;
  /** Notes a switch as the recorder takes it, at its next frame after `asked`. */
  const pushSwitch = (name: string, transition: string, durationMs: number, asked: number, path: string) => {
    const session = running.video;
    const since = session?.since ?? asked;
    const applied = since + Math.ceil((asked - since) / frameMs) * frameMs;
    const at = session ? Math.max(0, (applied - session.since - session.pausedFor) / 1000) : 0;
    const latencyMs = Math.round((applied - asked) * 10) / 10;
    sceneStats.switches.push({ at: Math.round(at * 1000) / 1000, name, transition, durationMs: transition === "cut" ? 0 : durationMs, live: true, path, latencyMs });
    console.debug(`scenes (demo recorder): ${name} via ${path}, applied ${latencyMs} ms after the request`);
  };
  /** A switch to a ready scene, as the desktop program's cache does it; false on a miss. */
  const recorderSwitch = (id: string, scene: ScenePayload | null, asked: number, path: string): boolean => {
    const held = sceneStats.cache.get(id);
    if (!held) return false;
    sceneStats.current = id;
    pushSwitch(held.name, scene?.transition ?? held.transition, scene?.durationMs ?? held.durationMs, asked, path);
    return true;
  };
  let uiSettings = "{}";
  let signal = 21.4;
  let autoTimer = 0;
  let maximized = false;
  let playTimer = 0;
  let clipCount = 0;
  let editing: VideoInfo | null = null;
  /** The length of each video take of this run. */
  const takeSeconds = new Map<string, number>();
  const split = demoSplit(() => mixer.bridge.audioApps(), (path) => takeSeconds.get(path) ?? 20);
  const monitors = [
    { index: 0, width: 2560, height: 1440, primary: false, left: -2560, top: 0 },
    { index: 1, width: 1920, height: 1080, primary: true, left: 0, top: 0 },
  ];
  const wave = (bins: number, seed: number): [number, number][] =>
    Array.from({ length: bins }, (_, index) => {
      const level = Math.abs(standInSample(index / 14 + seed, seed)) * 0.8;
      return [-level, level];
    });
  const picture = (shape: number, time: number) => {
    desktop.height = Math.round(desktop.width / shape);
    standInDesktop(desktop.getContext("2d")!, desktop.width, desktop.height, time);
    return new Promise<Blob>((resolve, reject) => {
      desktop.toBlob((blob) => (blob ? resolve(blob) : reject("The preview is empty")), "image/jpeg", 0.8);
    });
  };
  const desktop = document.createElement("canvas");
  desktop.width = 640;
  desktop.height = 360;

  const finishCapture = () => {
    const extension = state.format === "JPEG" ? "jpg" : state.format.toLowerCase();
    const name = `screenshot-${stamp()}.${extension}`;
    if (state.save) files.screenshot.unshift(entry("screenshot", name));
    emit("shots", {
      kind: "finished",
      file: state.save ? name : null,
      path: state.save ? `${folders.screenshot}\\${name}` : null,
      width: 2560,
      height: 1440,
      url: state.upload ? "https://files.catbox.moe/k3v9qd.png" : null,
      copied: state.copy || state.upload,
      hdrNits: 240,
      error: null,
    });
  };

  const snapshot = async () => structuredClone({ ...state, running: (["audio", "video"] as const).filter((mode) => running[mode]?.started) });

  /** Starts one recording, as a command or a hotkey does. */
  const begin = (mode: Recorder, monitor = 1, fps = 60, region: Region | null = null, canvas: { width: number; height: number } | null = null): string => {
    if (running[mode]) throw mode === "audio" ? "An audio recording runs already" : "A video recording runs already";
    const name = mode === "audio" ? `recording-${stamp()}` : `recording-${stamp()}.mp4`;
    const session: Session = { mode, name, path: `${folders[mode]}\\${name}`, timer: 0, wait: 0, frames: 0, paused: false, started: false, parts: 0, written: [], since: 0, pausedAt: 0, pausedFor: 0 };
    running[mode] = session;
    let left = Math.round(state.countdownSeconds);
    if (mode === "audio") emit("sound", { kind: "starting", path: session.path, countdown: left });
    else emit("video", { kind: "starting", path: session.path, countdown: left, monitor, region });
    const launch = () => {
      session.started = true;
      session.since = performance.now();
      mixer.recording(mode === "audio" ? "audio" : "video", true);
      const screen = region ?? monitors.find((one) => one.index === monitor) ?? monitors[1]!;
      if (mode === "audio") emit("sound", { kind: "started", sampleRate: 48000, bitrate: 320000 });
      else emit("video", { kind: "started", width: canvas?.width ?? screen.width, height: canvas?.height ?? screen.height, fps });
      session.timer = window.setInterval(() => {
        if (session.paused) return;
        if (mode !== "audio") return;
        signal += 1024 / 48000;
        session.frames += 1024;
        const extent = (ear: number): [number, number] => {
          let low = 0;
          let high = 0;
          for (let step = 0; step < 8; step++) {
            const value = standInSample(signal + step * 0.0026, ear) * 0.62;
            low = Math.min(low, value);
            high = Math.max(high, value);
          }
          return [low, high];
        };
        const left = extent(0);
        const right = extent(1);
        const level = Math.max(-left[0], left[1], -right[0], right[1]);
        const bands = Array.from({ length: 24 }, (_, band) => {
          const tilt = Math.exp(-(((band - 6) / 7) ** 2)) * 0.9 + Math.exp(-(((band - 16) / 3.2) ** 2)) * 0.5;
          return Math.min(1, level * tilt * (0.6 + 0.4 * Math.abs(standInSample(signal * 9 + band, band))) * 1.2);
        });
        emit("sound", { kind: "block", left, right, seconds: session.frames / 48000, bands });
      }, 1000 / 47);
    };
    if (left > 0) {
      session.wait = window.setInterval(() => {
        left -= 1;
        if (left > 0) {
          emit(mode === "audio" ? "sound" : "video", { kind: "countdown", seconds: left });
          return;
        }
        window.clearInterval(session.wait);
        launch();
      }, 1000);
    } else session.wait = window.setTimeout(launch, 120);
    return session.path;
  };

  /** Ends one recording: saved, or with everything it wrote deleted. */
  const end = (mode: Recorder, discard: boolean) => {
    const session = running[mode];
    if (!session) return;
    const event = mode === "audio" ? "sound" : "video";
    window.clearInterval(session.timer);
    mixer.recording(mode === "audio" ? "audio" : "video", false);
    window.clearInterval(session.wait);
    window.clearTimeout(session.wait);
    if (discard && session.started && window.demoFail === "discard") {
      // The files stay when the delete fails.
      window.demoFail = null;
      delete running[mode];
      if (mode === "video") files.video.unshift(entry("video", session.name));
      emit(event, { kind: "stopped", file: session.name, path: session.path, error: "the file is open in another program", discarded: false });
      return;
    }
    if (discard || !session.started) {
      delete running[mode];
      files[mode] = files[mode].filter((file) => !session.written.includes(file.path));
      emit(event, { kind: "stopped", file: null, path: null, error: null, discarded: true });
      return;
    }
    emit(event, { kind: "finalizing" });
    window.setTimeout(() => {
      if (running[mode] !== session) return;
      delete running[mode];
      if (mode === "audio") {
        session.parts += 1;
        const part = `part-${String(session.parts).padStart(3, "0")}.mp3`;
        files.audio.unshift(entry("audio", `${session.name}\\${part}`));
        emit("sound", { kind: "saved", name: part, path: `${session.path}\\${part}`, clip: false, seconds: session.frames / 48000, editable: false });
      } else {
        files.video.unshift({ ...entry("video", session.name), modifiedMs: Date.now() });
        const paused = session.paused ? performance.now() - session.pausedAt : 0;
        takeSeconds.set(session.path, Math.max(0.5, (performance.now() - session.since - session.pausedFor - paused) / 1000));
      }
      // The own tracks of the mix come before the end, as the program sends them.
      mixer.finish(mode === "audio" ? "audio" : "video", session.path, mode === "audio" ? session.frames / 48000 : takeSeconds.get(session.path) ?? 1);
      emit(event, { kind: "stopped", file: session.name, path: session.path, error: null, discarded: false });
    }, 300);
  };

  const demoRegion: Region = { left: 320, top: 180, width: 1280, height: 720 };
  /** What a global hotkey does. The region selector answers after a moment. */
  const press = (id: HotkeyId) => {
    if (id === "videoRegion" || id === "videoFullscreen") {
      if (running.video) end("video", false);
      else if (window.demoFail === "start") {
        // A failed start from a hotkey comes without a `starting` event.
        window.demoFail = null;
        emit("video", { kind: "stopped", file: null, path: null, error: "the screen cannot be captured", discarded: false });
      }
      else if (id === "videoFullscreen") begin("video", 1, 60, null);
      else window.setTimeout(() => running.video || begin("video", 1, 60, demoRegion), 300);
      return;
    }
    emit("shots", { kind: "capturing" });
    window.setTimeout(finishCapture, 450);
  };
  window.demoHotkey = press;
  window.addEventListener("keydown", (event) => {
    if (document.querySelector("dialog[open]")) return;
    const keys = comboOf(event)?.toLowerCase();
    const hotkey = state.hotkeys.find((one) => one.enabled && one.registered && one.keys.toLowerCase() === keys);
    if (!hotkey) return;
    event.preventDefault();
    press(hotkey.id);
  });
  /** Keys that another program holds in the simulation. */
  const held = ["ctrl+shift+s"];
  const register = () => {
    for (const hotkey of state.hotkeys) hotkey.registered = hotkey.enabled && !held.includes(hotkey.keys.toLowerCase());
    emit("hotkeys", structuredClone(state.hotkeys) as HotkeyInfo[]);
  };

  /** A generated picture of one listed file. */
  const thumbnail = (path: string, edge: number): Promise<Blob> => {
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(16, edge);
    canvas.height = Math.round((canvas.width * 9) / 16);
    const g = canvas.getContext("2d")!;
    const { width, height } = canvas;
    const seed = [...path].reduce((sum, letter) => (sum * 31 + letter.charCodeAt(0)) % 997, 3);
    if (/\.mp4$/i.test(path)) standInDesktop(g, width, height, seed);
    else if (/\.mp3$/i.test(path)) {
      g.fillStyle = "#0c0c0c";
      g.fillRect(0, 0, width, height);
      g.fillStyle = "#41d6e0";
      for (let x = 2; x < width - 2; x += 3) {
        const reach = Math.abs(standInSample(x / 9 + seed, seed)) * height * 0.42 + 1;
        g.fillRect(x, height / 2 - reach, 2, reach * 2);
      }
    } else {
      const unit = width / 160;
      g.fillStyle = "#f3f4f1";
      g.fillRect(0, 0, width, height);
      g.fillStyle = "#dfe3e8";
      g.fillRect(0, 0, width, 9 * unit);
      g.fillStyle = "#c3cad4";
      for (let line = 0; line < 11; line++) g.fillRect(10 * unit, (18 + line * 6) * unit, (50 + ((seed * (line + 3)) % 80)) * unit, 2 * unit);
      g.strokeStyle = "#f74b67";
      g.lineWidth = 1.4 * unit;
      g.strokeRect(8 * unit, (27 + (seed % 3) * 12) * unit, 96 * unit, 15 * unit);
    }
    return new Promise((resolve, reject) => canvas.toBlob((blob) => (blob ? resolve(blob) : reject("The thumbnail is empty")), "image/png"));
  };

  // The audio editor can be tried from the console: __openAudioEditor().
  window.__openAudioEditor ??= (path = `${folders.audio}\\demo-20250101-120000.mp3`) =>
    openAudioEditor(path, {
      say: (text) => {
        const message = document.getElementById("message");
        if (message) message.textContent = text;
      },
      onSaved: (written) => console.info("saved", written),
    });

  const demoAudio = demoAudioDocBridge();
  return {
    demo: true,
    windowLabel: "main",
    // The tabs of the preview stand in for the windows: a saved project is announced to the others.
    async emitProjectSaved(saved) {
      tabs?.postMessage({ event: "projectSaved", payload: saved });
    },
    // Versions: placeholders; the demo audio engine below replaces them when it has its own.
    async audioDocVersions() {
      return [];
    },
    async audioDocSaveVersion() {
      return [];
    },
    async audioDocSwitchVersion() {
      throw "Versions run in the desktop app";
    },
    async audioDocRenameVersion() {
      return [];
    },
    async audioDocDeleteVersion() {
      return [];
    },
    // The audio workspace: editing, effects, live chains with automation, preview and analysis in memory.
    ...demoAudio,
    async audioDocSaveAs(path, format) {
      if (!/^[a-z]:\\/i.test(path)) throw "Choose a full path to save to";
      return `${path.replace(/\.[^.\\/]+$/, "")}.${format}`;
    },
    // The audio mixer.
    ...mixer.bridge,
    // The video project: fake folders, drawn pictures and sound shapes, and
    // projects in the storage of the browser. Export needs the desktop program.
    ...demoMedia({ folder: folders.video, files: () => files.video, seconds: (path) => takeSeconds.get(path), isSplit: split.isSplit, side: split.side }),
    // Split out: fake windows, and the layers and tracks of split takes.
    ...split.bridge,
    async audioDevices() {
      return [
        { id: "out:speakers", name: "Speakers (what plays)", kind: "output", isDefault: true, channels: 2, sampleRate: 48000 },
        { id: "out:headphones", name: "Headphones", kind: "output", isDefault: false, channels: 2, sampleRate: 48000 },
        { id: "in:mic", name: "Microphone", kind: "input", isDefault: true, channels: 1, sampleRate: 48000 },
      ];
    },
    async setAudioDevice() {},
    snapshot,
    async setFlag(name, value) {
      if (name === "upload" && value && !state.destination) throw "Choose an upload destination first";
      state[name] = value;
      if (!state.copy && !state.save) state[name === "copy" ? "save" : "copy"] = true;
      return snapshot();
    },
    async setSetting(name, value) {
      const text = value.trim();
      if (name === "folder") {
        if (!text) throw "Enter a folder path";
        state.folder = text;
      } else if (name === "format") {
        const format = state.formats.find((one) => one.toLowerCase() === text.toLowerCase());
        if (!format) throw `${text} is not an image format`;
        state.format = format;
      } else if (name === "sdrWhiteNits") {
        const nits = Number(text);
        if (text && text.toLowerCase() !== "auto" && !(nits >= 80 && nits <= 1000)) throw "enter a white level from 80 to 1000 nits, or leave it empty";
        state.sdrWhiteNits = text && text.toLowerCase() !== "auto" ? nits : null;
      } else if (name === "countdownSeconds") {
        const seconds = Number(text);
        if (!text || !(seconds >= 0 && seconds <= 60)) throw "enter a number of seconds from 0 to 60";
        state.countdownSeconds = Math.round(seconds);
      } else {
        const seconds = Number(text);
        if (!(seconds >= 0.25 && seconds <= 3600)) throw "enter a number of seconds from 0.25 to 3600";
        state[name] = seconds;
      }
      return snapshot();
    },
    async selectDestination(id) {
      if (id === null) {
        state.upload = false;
        return snapshot();
      }
      const destination = state.destinations.find((one) => one.id === id);
      if (!destination) throw `no upload destination named ${id}`;
      if (destination.keyLabel) throw `${destination.name} needs its ${destination.keyLabel}`;
      state.destination = destination.name;
      state.upload = true;
      return snapshot();
    },
    async saveKey(id, key) {
      const destination = state.destinations.find((one) => one.id === id);
      if (!destination) throw `${id} is not a built-in destination`;
      if (!/^[A-Za-z0-9_-]{6,128}$/.test(key.trim())) {
        throw `the ${destination.name} ${destination.keyLabel ?? "key"} has 6 to 128 letters, digits, and dashes`;
      }
      destination.keyLabel = null;
      destination.note = "ready";
      return this.selectDestination(id);
    },
    async importUploader(path) {
      const name = path.trim().replace(/^"|"$/g, "").split(/[\\/]/).pop()?.replace(/\.sxcu$/i, "") ?? "";
      if (!name || !/\.sxcu"?$/i.test(path.trim())) throw "Enter the path of a .sxcu file";
      if (!state.destinations.some((one) => one.id === name)) {
        state.destinations.push({ id: name, name, note: "custom uploader", keyLabel: null, keySource: "" });
      }
      return this.selectDestination(name);
    },
    async capture(_mode: CaptureKind, delayed) {
      emit("shots", { kind: "capturing" });
      window.setTimeout(finishCapture, delayed ? state.delaySeconds * 1000 : 450);
    },
    async toggleAuto() {
      state.autoActive = !state.autoActive;
      window.clearInterval(autoTimer);
      if (state.autoActive) autoTimer = window.setInterval(finishCapture, state.intervalSeconds * 1000);
      emit("shots", { kind: "auto", active: state.autoActive });
    },
    async monitors() {
      return monitors.map((monitor) => ({ ...monitor }));
    },
    async startRecording(mode, options = {}) {
      const region = options.region ?? null;
      if (region && (region.width < 32 || region.height < 32)) throw "the region is smaller than 32 x 32";
      const path = begin(mode, options.monitor, options.fps, region, options.canvas ?? null);
      if (mode === "video") split.remember(path, options.split);
      return path;
    },
    async stopRecording(mode) {
      end(mode, false);
    },
    async setPaused(mode, paused) {
      const session = running[mode];
      if (!session?.started) return false;
      if (paused && !session.paused) session.pausedAt = performance.now();
      if (!paused && session.paused) session.pausedFor += performance.now() - session.pausedAt;
      session.paused = paused;
      return paused;
    },
    async discardRecording(mode) {
      end(mode, true);
    },
    async selectRegion() {
      await new Promise((resolve) => window.setTimeout(resolve, 300));
      return { ...demoRegion };
    },
    async setHotkey(id, keys) {
      const hotkey = state.hotkeys.find((one) => one.id === id);
      if (!hotkey) throw `no hotkey named ${id}`;
      const parts = keys.split("+");
      const key = parts[parts.length - 1] ?? "";
      if (keys.toLowerCase() === "ctrl+alt+delete") throw "Windows keeps these keys";
      const typing = /^([A-Z0-9]|Space|Enter|Tab|Left|Right|Up|Down|Delete|Backspace)$/i.test(key);
      if (typing && !parts.some((part) => ["ctrl", "alt", "win"].includes(part.toLowerCase()))) throw `${key} types text: add Ctrl, Alt, or Win`;
      const other = state.hotkeys.find((one) => one.id !== id && one.enabled && one.keys.toLowerCase() === keys.toLowerCase());
      if (other) throw `${other.label} uses ${keys}`;
      hotkey.keys = keys;
      register();
      return snapshot();
    },
    async setHotkeyEnabled(id, enabled) {
      const hotkey = state.hotkeys.find((one) => one.id === id);
      if (!hotkey) throw `no hotkey named ${id}`;
      const other = state.hotkeys.find((one) => one.id !== id && one.enabled && one.keys.toLowerCase() === hotkey.keys.toLowerCase());
      if (enabled && other) throw `${other.label} uses ${hotkey.keys}`;
      hotkey.enabled = enabled;
      register();
      return snapshot();
    },
    async uiSettings() {
      return uiSettings;
    },
    async setUiSettings(json) {
      if (json.length > 65536) throw "the settings are larger than 64 KB";
      uiSettings = json;
    },
    async thumbnail(path, edge) {
      if (!Number.isInteger(edge) || edge < 16 || edge > 1024) throw "the edge is from 16 to 1024 pixels";
      if (!Object.values(files).some((list) => list.some((file) => file.path === path))) {
        // A part or a clip of the running session is not listed yet.
        if (!path.startsWith(folders.audio)) throw "not a listed file";
      }
      return thumbnail(path, edge);
    },
    async deleteFile(path) {
      let found = false;
      for (const mode of ["audio", "video", "screenshot"] as const) {
        const before = files[mode].length;
        files[mode] = files[mode].filter((file) => file.path !== path);
        found ||= files[mode].length !== before;
      }
      if (!found && !path.startsWith(folders.audio)) throw "not a listed file";
    },
    async monitorPreview(box) {
      // The stand-in desktop moves on its own clock, as a real one does.
      // The primary display shows the mock programs, the same windows the split-out panes list.
      if (box.left < 0) return demoDesktopPicture(box, performance.now() / 1000);
      return picture(box.width / box.height, performance.now() / 1000 + box.left / 64);
    },
    async files(mode) {
      return files[mode].map((file) => ({ ...file, ageSeconds: Math.max(0, Math.round((Date.now() - file.modifiedMs) / 1000)) }));
    },
    async picture(path) {
      const edited = editedPictures.get(path);
      if (edited) return edited;
      // The same stand-in as the thumbnail, so the preview and the browser agree.
      return files.screenshot.some((file) => file.path === path) ? thumbnail(path, 1280) : null;
    },
    async setVideoScene(png, bitrate, dynamic = 0) {
      overlayStats.scene = { png: png?.length ?? 0, bitrate, dynamic };
      overlayStats.patches = 0;
      overlayStats.bytes = 0;
    },
    async switchVideoScene(scene) {
      const asked = performance.now();
      const session = running.video;
      const live = Boolean(session?.started);
      if (!scene.name.trim()) throw "A scene name is 1 to 80 characters";
      if (scene.durationMs > 5000) throw "A transition is at most 5000 ms";
      if (!live) {
        sceneStats.switches.push({ at: 0, name: scene.name, transition: scene.transition, durationMs: scene.transition === "cut" ? 0 : scene.durationMs, live });
        return "idle";
      }
      if (scene.id && recorderSwitch(scene.id, scene, asked, "cached")) return "cached";
      if (scene.id && !sceneStats.cache.has(scene.id)) sceneStats.misses++;
      if (scene.cachedOnly) return "miss";
      if (scene.id) sceneStats.current = scene.id;
      pushSwitch(scene.name, scene.transition, scene.durationMs, asked, "sent");
      return "sent";
    },
    async cacheVideoScene(id, hash, png, dynamic, layout) {
      if (!running.video?.started) return "idle";
      const held = sceneStats.cache.get(id);
      if (held?.hash === hash) return "same";
      // The picture is held at its PNG size, as RGBA.
      const side = (at: number) => (png && png.length >= at + 4 ? ((png[at]! << 24) | (png[at + 1]! << 16) | (png[at + 2]! << 8) | png[at + 3]!) >>> 0 : 0);
      const bytes = side(16) * side(20) * 4;
      const others = [...sceneStats.cache.entries()].reduce((sum, [key, one]) => sum + (key === id ? 0 : one.bytes), 0);
      void dynamic;
      if (others + bytes > sceneBudget) {
        sceneStats.cache.delete(id);
        console.warn(`scenes: the ready pictures would pass ${sceneBudget / 1048576} MB; ${layout.name} switches on demand`);
        return "overBudget";
      }
      sceneStats.cache.set(id, { name: layout.name, hash, bytes, transition: layout.transition, durationMs: layout.durationMs });
      return "kept";
    },
    async arrangeVideoScenes(order, current) {
      if (!running.video?.started) return false;
      for (const id of [...sceneStats.cache.keys()]) if (!order.includes(id)) sceneStats.cache.delete(id);
      sceneStats.order = [...order];
      sceneStats.current = current;
      return true;
    },
    async setSceneHotkeys(keys) {
      sceneStats.keys = [];
      return keys.map((one) => {
        const taken = state.hotkeys.find((hotkey) => hotkey.enabled && hotkey.keys.toLowerCase() === one.keys.toLowerCase());
        const twice = sceneStats.keys.some((other) => other.keys.toLowerCase() === one.keys.toLowerCase());
        const registered = !taken && !twice && one.keys.includes("+");
        if (registered) sceneStats.keys.push({ ...one });
        return { id: one.id, registered, error: registered ? null : taken ? `${taken.label} uses ${one.keys}` : twice ? "Another scene uses these keys" : "Add Ctrl, Alt or Win" };
      });
    },
    async updateVideoOverlay(patch) {
      // The demo keeps a count, so the live layers can be checked without the engine.
      overlayStats.patches++;
      overlayStats.bytes += patch.rgba.length;
      overlayStats.last = { slot: patch.slot, seq: patch.seq, x: patch.x, y: patch.y, width: patch.width, height: patch.height };
      return patch.rgba.length === patch.width * patch.height * 4 || patch.rgba.length === 0;
    },
    async browserSourceOpen() {},
    async browserSourceFrame() {
      throw "Pages are captured by the desktop program only";
    },
    async browserSourceReload() {},
    async browserSourceClose() {},
    async savePicture(path, rgb, width, height, copy) {
      const at = files.screenshot.findIndex((file) => file.path === path);
      if (at < 0) throw `${path} is not a file of this program`;
      const canvas = document.createElement("canvas");
      canvas.width = width;
      canvas.height = height;
      const pixels = new ImageData(width, height);
      for (let index = 0, out = 0; index < rgb.length; index += 3, out += 4) {
        pixels.data[out] = rgb[index]!;
        pixels.data[out + 1] = rgb[index + 1]!;
        pixels.data[out + 2] = rgb[index + 2]!;
        pixels.data[out + 3] = 255;
      }
      canvas.getContext("2d")!.putImageData(pixels, 0, 0);
      const blob = await new Promise<Blob>((resolve, reject) =>
        canvas.toBlob((made) => (made ? resolve(made) : reject("The picture could not be encoded")), "image/png"),
      );
      let target = path;
      if (copy) {
        const [, stem = path, extension = ".png"] = /^(.*?)(\.\w+)?$/.exec(path) ?? [];
        for (let count = 1; ; count++) {
          target = `${stem}-edited${count === 1 ? "" : `-${count}`}${extension}`;
          if (!files.screenshot.some((file) => file.path === target)) break;
        }
        const name = target.split("\\").pop() ?? target;
        files.screenshot.splice(at, 0, { ...entry("screenshot", name), modifiedMs: Date.now(), sizeBytes: blob.size });
      } else {
        files.screenshot[at] = { ...files.screenshot[at]!, modifiedMs: Date.now(), sizeBytes: blob.size };
      }
      editedPictures.set(target, blob);
      return target;
    },
    async reveal() {},
    async openFile() {},
    async openFolder() {},
    async copyPicture() {},
    async editScreenshot(path) {
      emit("shots", { kind: "capturing" });
      window.setTimeout(() => emit("shots", { kind: "finished", file: path.split("\\").pop() ?? path, path, width: 2560, height: 1440, url: null, copied: state.copy, hdrNits: null, error: null }), 400);
    },
    async saveClip(name) {
      const session = running.audio;
      if (!session?.started) throw "No audio recording runs";
      const stem = name.trim().replace(/\.mp3$/i, "");
      if (!stem || /[\\/:*?"<>|]/.test(stem)) throw "the clip name is not a file name";
      clipCount += 1;
      session.parts += 1;
      const seconds = Math.max(1, session.frames / 48000);
      session.frames = 0;
      const listed = entry("audio", `${session.name}\\${stem}.mp3`);
      files.audio.unshift(listed);
      session.written.push(listed.path);
      emit("sound", { kind: "saved", name: `${stem}.mp3`, path: listed.path, clip: true, seconds, editable: true });
    },
    async clipWaveform() {
      return { left: wave(600, 1 + clipCount), right: wave(600, 7 + clipCount), seconds: 12 };
    },
    async playClip(_path, start, end) {
      window.clearTimeout(playTimer);
      playTimer = window.setTimeout(() => emit("played", null), (end - start) * 1000);
    },
    async stopClip() {
      window.clearTimeout(playTimer);
      emit("played", null);
    },
    async trimAudioClip(_path, start, end) {
      return end - start;
    },
    async openVideoEditor(path) {
      editing = { name: path.split("\\").pop() ?? path, path, width: 1920, height: 1080, fps: 60, frames: 1500 };
      return { ...editing };
    },
    async closeVideoEditor() {
      editing = null;
    },
    async editorFrame(seconds) {
      return picture(16 / 9, seconds);
    },
    async editorWaveform() {
      return wave(900, 3);
    },
    async exportVideo(edit) {
      const video = editing;
      if (!video) throw "No video is open";
      const total = edit.endFrame - edit.startFrame;
      emit("edit", { kind: "stage", name: "Preparing" });
      let done = 0;
      const timer = window.setInterval(() => {
        done = Math.min(total, done + Math.ceil(total / 12));
        emit("edit", { kind: "progress", done, total });
        if (done < total) return;
        window.clearInterval(timer);
        editing = { ...video, frames: total };
        emit("edit", { kind: "done", info: { ...editing }, error: null });
      }, 60);
    },
    async quit() {},
    async closeWindow() {},
    async minimize() {},
    async toggleMaximize() {
      maximized = !maximized;
      return maximized;
    },
    async isMaximized() {
      return maximized;
    },
    // A browser has no windows of the program: a screen opens in a tab of
    // its own, named after the screen, so a second open finds the same tab.
    async openScreenWindow(route, start = false) {
      const opened = window.open(`${location.pathname}${start ? "?rec" : ""}#/${route}`, `record-${route}`);
      if (!opened) location.hash = `/${route}`;
      return Boolean(opened);
    },
    async setWindowRoute(route, open) {
      return { label: "main", views: { main: { route, name: open?.name ?? "", path: open?.path ?? "", detail: open?.detail ?? "" } } };
    },
    async focusWindow() {},
    on(event, handler) {
      (handlers[event] ??= [] as never[]).push(handler as never);
    },
  };
}

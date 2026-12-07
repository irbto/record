// A stand-in for the audio mixer of the program, for the preview in a plain
// browser: fake programs, a stored mix, moving meters, and own-track files
// after a recording.

import { noteDemoAudioFile } from "./audio-editor";
import { standInSample } from "./draw";
import type { AudioApp, AudioMix, Bridge, Events, MixerLevel } from "./types";

type Emit = <K extends keyof Events>(event: K, payload: Events[K]) => void;

/** The mixer part of the demo bridge, and the hook that ends a recording. */
export function demoMixer(emit: Emit): {
  bridge: Pick<Bridge, "audioApps" | "getAudioMix" | "setAudioMix" | "setAudioSourceLevel" | "setAudioSourceEffects" | "setAudioMonitor">;
  /** Called when a demo recording starts and stops: meters run while it records. */
  recording(mode: "audio" | "video", on: boolean): void;
  /** Sends the own-track files of a recording that just ended. */
  finish(mode: "audio" | "video", folder: string, seconds: number): void;
} {
  const apps: AudioApp[] = [
    { pid: 8124, name: "Spotify", exe: "Spotify.exe", playing: true, title: "Spotify Premium" },
    { pid: 11540, name: "Discord", exe: "Discord.exe", playing: true, title: "#general - Discord" },
    { pid: 6020, name: "Google Chrome", exe: "chrome.exe", playing: false, title: "YouTube - Google Chrome" },
    { pid: 13144, name: "Steam", exe: "steam.exe", playing: false, title: null },
  ];
  let mix: AudioMix = {
    sources: [
      { id: "desk", kind: "output", target: null, name: "Desktop audio", gainDb: 0, muted: false, solo: false, pan: 0, ownTrack: false },
      { id: "mic", kind: "input", target: null, name: "Microphone", gainDb: -4, muted: false, solo: false, pan: 0, ownTrack: true },
      { id: "spotify", kind: "app", target: "Spotify.exe", name: "Spotify", gainDb: -12, muted: false, solo: false, pan: 0, ownTrack: true },
    ],
  };
  try {
    const saved = JSON.parse(localStorage.getItem("record.demo.mix") ?? "null") as AudioMix | null;
    if (saved && Array.isArray(saved.sources)) mix = { sources: saved.sources };
  } catch {
    // The default mix.
  }
  const keep = () => {
    try {
      localStorage.setItem("record.demo.mix", JSON.stringify({ sources: mix.sources }));
    } catch {
      // The mix lasts for this run only.
    }
  };
  let monitor = false;
  const live = new Set<string>();
  let timer = 0;
  const started = performance.now();
  // How loud each kind of source plays, before its fader.
  const loudness = (kind: string, target: string | null) => {
    if (kind === "input") return 0.42;
    if (kind === "app") return target?.toLowerCase().startsWith("spotify") ? 0.7 : target?.toLowerCase().startsWith("discord") ? 0.45 : 0.25;
    if (kind === "exceptApp") return 0.5;
    return 0.6;
  };
  const tick = () => {
    const t = (performance.now() - started) / 1000;
    const anySolo = mix.sources.some((s) => s.solo && !s.muted);
    const levels: MixerLevel[] = [];
    let sumPeak = [0, 0];
    let sumSquares = [0, 0];
    mix.sources.forEach((source, index) => {
      const on = !source.muted && (!anySolo || source.solo);
      const gain = source.gainDb <= -60 ? 0 : 10 ** (source.gainDb / 20);
      const pan = Math.max(-1, Math.min(1, source.pan));
      const sides = [pan > 0 ? Math.cos((pan * Math.PI) / 2) : 1, pan < 0 ? Math.cos((-pan * Math.PI) / 2) : 1];
      // A voice talks in bursts; music keeps going; the rest wanders.
      const envelope = source.kind === "input" ? Math.max(0, standInSample(t * 1.7, index + 3)) ** 0.6 : 0.65 + 0.35 * Math.abs(standInSample(t * 0.9, index + 7));
      const base = loudness(source.kind, source.target) * envelope * gain;
      const peak: [number, number] = [0, 0];
      const rms: [number, number] = [0, 0];
      for (const side of [0, 1] as const) {
        const jitter = 0.85 + 0.15 * Math.abs(standInSample(t * 11 + side, index + side * 5));
        const value = base * sides[side]! * jitter;
        peak[side] = source.muted ? 0 : value;
        rms[side] = source.muted ? 0 : value * 0.62;
        if (on) {
          sumPeak[side] = sumPeak[side]! + value * 0.8;
          sumSquares[side] = sumSquares[side]! + (value * 0.62) ** 2;
        }
      }
      levels.push({ id: source.id, peak, rms });
    });
    const knee = (x: number) => (x <= 0.9 ? x : Math.min(1, 0.9 + 0.1 * Math.tanh((x - 0.9) / 0.1)));
    levels.push({ id: "master", peak: [knee(sumPeak[0]!), knee(sumPeak[1]!)], rms: [Math.sqrt(sumSquares[0]!), Math.sqrt(sumSquares[1]!)] });
    sumPeak = [0, 0];
    sumSquares = [0, 0];
    const mode = live.has("audio") ? "audio" : live.has("video") ? "video" : "monitor";
    emit("mixer", { kind: "levels", mode, levels });
  };
  const run = () => {
    const want = monitor || live.size > 0;
    if (want && !timer) timer = window.setInterval(tick, 1000 / 30);
    else if (!want && timer) {
      window.clearInterval(timer);
      timer = 0;
    }
  };
  return {
    bridge: {
      async audioApps() {
        // Programs come and go: Chrome starts playing after a while.
        apps[2]!.playing = (performance.now() - started) / 1000 > 20;
        return apps.map((app) => ({ ...app }));
      },
      async getAudioMix() {
        return { sources: mix.sources.map((source) => ({ ...source })), appCapture: true, osBuild: 26200 };
      },
      async setAudioMix(next) {
        const ids = new Set<string>();
        for (const source of next.sources) {
          if (!source.id || source.id === "master" || ids.has(source.id)) throw "Every audio source needs its own id";
          if ((source.kind === "app" || source.kind === "exceptApp") && !source.target) throw `${source.name} has no application`;
          ids.add(source.id);
        }
        if (next.sources.length > 16) throw "A mix holds at most 16 sources";
        mix = { sources: next.sources.map((source) => ({ ...source })) };
        keep();
      },
      async setAudioSourceEffects(id, effects) {
        const source = mix.sources.find((one) => one.id === id);
        if (!source) throw "That audio source is not in the mix";
        source.effects = effects.map((effect) => ({ ...effect, params: { ...effect.params } }));
        keep();
      },
      async setAudioSourceLevel(id, gainDb, muted, pan, solo) {
        const source = mix.sources.find((one) => one.id === id);
        if (!source) throw "That audio source is not in the mix";
        source.gainDb = Math.max(-60, Math.min(12, gainDb));
        source.muted = muted;
        source.pan = Math.max(-1, Math.min(1, pan));
        if (solo !== undefined) source.solo = solo;
        keep();
      },
      async setAudioMonitor(on) {
        monitor = on;
        run();
      },
    },
    recording(mode, on) {
      if (on) live.add(mode);
      else live.delete(mode);
      run();
    },
    finish(mode, folder, seconds) {
      const stem = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "source";
      const tracks = mix.sources
        .filter((source) => source.ownTrack)
        .map((source) => {
          const path = mode === "audio" ? `${folder}\\track-${stem(source.name)}.wav` : `${folder.replace(/\.mp4$/i, "")}-${stem(source.name)}.wav`;
          noteDemoAudioFile(path, seconds);
          return { sourceId: source.id, name: source.name, path, seconds };
        });
      if (tracks.length) emit("mixer", { kind: "tracks", mode, tracks });
    },
  };
}

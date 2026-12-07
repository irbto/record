// The audio workspace: playback, recording and the events of the engine.

import { rendered, tick as chainTick } from "../audio-chain";
import type { AudioDocInfo, SoundUpdate } from "../types";
import { noteDemoAudioFile } from "../audio-editor";
import { hms, keep, reason, store } from "./core";
import { confirmWithCheck } from "../audio-dialogs";
import { options, rec, selTracks, ws } from "./state";
import { audioTracks, clampView, drawOverview, frameToX, hasRange, isLabel, placeHeads, rate, setSelection, toast, totalFrames, trackById } from "./view";
import { applyInfo, importOwnTracks, openProject, pushStep } from "./document";
import { buildRows, recordingNumber } from "./rows";
import { dirtyAll, invalidateTrack, requestDraw } from "./lanes";
import { refreshControls, refreshPosition } from "./toolbar";

// ---------------------------------------------------------------- playback

export async function togglePlay(loop = ws.loopOn): Promise<void> {
  if (!ws.doc) return;
  if (ws.host.phase() !== "idle") {
    ws.host.stopRecording();
    return;
  }
  if (ws.playing) return stopPlay(true);
  if (!audioTracks().length) return toast("Nothing to play yet", "bad");
  const from = Math.round(ws.selStart);
  const to = hasRange() ? Math.round(ws.selEnd) : ws.doc.frames;
  if (from >= to) return toast(from >= ws.doc.frames ? "The cursor is at the end" : "Nothing to play", "bad");
  try {
    const seconds = await ws.bridge.audioDocPlay(from, to);
    ws.playing = { from, to: Math.min(to, from + Math.round(seconds * rate())), at: performance.now(), loop };
    ws.playFrame = from;
    tick();
  } catch (error) {
    toast(`Could not play: ${reason(error)}`, "bad");
  }
  refreshControls();
}
let enginePlayhead: { frame: number; at: number } | null = null;

/** Where playback is: the engine's last position carried on by the clock, or the clock alone. */
export function playFrameNow(): number {
  if (!ws.playing) return ws.selStart;
  const now = performance.now();
  if (enginePlayhead && now - enginePlayhead.at < 300) return enginePlayhead.frame + ((now - enginePlayhead.at) / 1000) * rate();
  return ws.playing.from + ((now - ws.playing.at) / 1000) * rate();
}

function tick(): void {
  if (!ws.playing) return;
  ws.playFrame = playFrameNow();
  chainTick();
  if (ws.playFrame >= ws.playing.to) {
    const again = ws.playing.loop || ws.loopOn;
    stopPlay(false);
    if (again) void togglePlay(true);
    return;
  }
  const x = frameToX(ws.playFrame);
  if (options.follow && (x > ws.laneWidth || x < 0)) {
    ws.viewStart = ws.playFrame - ws.spp * ws.laneWidth * 0.05;
    clampView();
    dirtyAll();
  } else {
    drawOverview();
    placeHeads();
    refreshPosition();
  }
  ws.playTimer = requestAnimationFrame(tick);
}

export function stopPlay(ask: boolean): void {
  cancelAnimationFrame(ws.playTimer);
  if (!ws.playing) return;
  ws.playing = null;
  if (ask) void ws.bridge.audioDocStop().catch(() => {});
  dirtyAll();
}

// ---------------------------------------------------------------- recording

/** Whether Record asks before a take would land over audio; the answer of "Don't ask again" otherwise. */
export function askOverOn(): boolean {
  return store<string>("record.aw.recordOver", "ask") === "ask";
}
export function setAskOver(on: boolean): void {
  keep("record.aw.recordOver", on ? "ask" : "new");
}

/** Records into the project: a new track at the cursor, or appended to the selected track. */
export function record(append: boolean): void {
  if (ws.host.phase() !== "idle") return;
  stopPlay(true);
  if (append) {
    const focused = trackById(ws.focusTrack);
    const track = focused && !isLabel(focused) ? focused : audioTracks().find((t) => selTracks.has(t.id)) ?? audioTracks().at(-1);
    if (!track) return record(false);
    rec.intent = { mode: "append", track: track.id, at: track.frames };
    ws.host.startRecording();
    return;
  }
  const at = Math.round(ws.selStart);
  const focused = trackById(ws.focusTrack);
  // The take would land on audio of the track at the cursor: a new track, or over it?
  if (focused && !isLabel(focused) && focused.frames > at) {
    const remembered = store<string>("record.aw.recordOver", "ask");
    const go = (over: boolean) => {
      rec.intent = over ? { mode: "over", track: focused.id, at } : { mode: "new", track: null, at };
      ws.host.startRecording();
    };
    if (remembered === "new" || remembered === "over") return go(remembered === "over");
    void confirmWithCheck(`${focused.name} has audio at ${hms(at / rate())}. Record on a new track?`, [], "Don't ask again", [
      { id: "over", label: "No, record over it" },
      { id: "new", label: "Yes, a new track", tone: "primary" },
    ], "Record").then((answer) => {
      if (!answer) return;
      if (answer.checked) keep("record.aw.recordOver", answer.id);
      go(answer.id === "over");
    });
    return;
  }
  rec.intent = { mode: "new", track: null, at };
  ws.host.startRecording();
}

function resetSketch(): void {
  rec.lo = [[], []];
  rec.hi = [[], []];
  rec.pos = [];
  rec.frames = 0;
  rec.banked = 0;
  rec.last = 0;
  rec.saves = [];
}

/** Every update of the audio recorder of the program comes here too. */
export function workspaceSound(update: SoundUpdate): void {
  if (!ws.ready) return;
  switch (update.kind) {
    case "starting": {
      if (!ws.doc) void openProject("", false);
      const intent = rec.intent ?? { mode: "new" as const, track: null, at: Math.round(ws.selStart) };
      rec.intent = null;
      resetSketch();
      ws.ownTracks = [];
      rec.mode = intent.mode;
      rec.track = intent.track;
      rec.at = intent.at;
      rec.phase = "live";
      buildRows();
      dirtyAll();
      break;
    }
    case "block": {
      if (rec.phase !== "live") return;
      // A clip starts the seconds of the next file from zero.
      if (update.seconds + 0.05 < rec.last) rec.banked += rec.last;
      rec.last = update.seconds;
      const start = rec.frames;
      rec.pos.push(start);
      rec.lo[0]!.push(update.left[0]);
      rec.hi[0]!.push(update.left[1]);
      rec.lo[1]!.push(update.right[0]);
      rec.hi[1]!.push(update.right[1]);
      rec.frames = Math.round((rec.banked + update.seconds) * rate());
      // The view follows the head of the recording.
      const head = frameToX(rec.at + rec.frames);
      if (options.autoScroll && (head > ws.laneWidth * 0.92 || head < 0)) {
        if (ws.spp * ws.laneWidth < rate() * 4) ws.spp = rate() / 60;
        ws.viewStart = rec.at + rec.frames - ws.spp * ws.laneWidth * 0.6;
        clampView();
        dirtyAll();
      } else {
        const row = ws.rows.find((r) => (rec.mode === "new" ? r.id === -1 : r.id === rec.track));
        if (row) row.dirty = true;
        ws.rulerDirty = ws.rulerDirty || ws.spp * ws.laneWidth > totalFrames();
        requestDraw();
      }
      break;
    }
    case "saved":
      if (rec.phase === "idle") return;
      rec.saves.push(update);
      if (ws.bridge.demo) noteDemoAudioFile(update.path, update.seconds);
      break;
    case "stopped":
      if (rec.phase === "idle") return;
      if (update.discarded || update.error || !rec.saves.length) {
        rec.phase = "idle";
        resetSketch();
        ws.rowsKey = "";
        buildRows();
        dirtyAll();
        return;
      }
      void importRecording();
      break;
  }
  refreshControls();
}

/** Brings the saved files of a recording into the project; the decoded audio replaces the sketch. */
async function importRecording(): Promise<void> {
  rec.phase = "importing";
  buildRows();
  requestDraw();
  const saves = [...rec.saves];
  let track = rec.mode !== "new" ? rec.track : null;
  let at = rec.at;
  let made: number | null = null;
  let next: AudioDocInfo | null = null;
  let imported = 0;
  try {
    for (const save of saves) {
      // Over old audio, the take replaces what lies under it and crosses into what goes on after.
      next = await ws.bridge.audioDocEdit({ kind: "importFile", path: save.path, track, at, ...(rec.mode === "over" ? { mode: "overwrite" as const, crossfadeMs: 10 } : {}) });
      imported++;
      if (track === null) {
        track = next.made[0] ?? next.tracks.at(-1)?.id ?? null;
        made = track;
      }
      at = rec.mode === "over" ? at + Math.round(save.seconds * rate()) : (next.tracks.find((t) => t.id === track)?.frames ?? at);
    }
    if (made !== null && next) {
      const name = `Recording ${recordingNumber()}`;
      next = await ws.bridge.audioDocEdit({ kind: "setTrack", track: made, name });
    }
  } catch (error) {
    toast(`Could not bring the recording in: ${reason(error)}`, "bad");
  }
  const start = rec.at;
  const mode = rec.mode;
  rec.phase = "idle";
  resetSketch();
  ws.rowsKey = "";
  if (next) {
    // One step for each file the recording brought in, as the engine counts them, in the folder of its track.
    for (let i = 0; i < imported; i++) pushStep(`${mode === "append" ? "Record append" : "Record"}${imported > 1 ? ` (part ${i + 1})` : ""}`, track ?? made, saves[i]?.path ?? null);
    applyInfo(next, true);
    const id = track ?? made;
    if (id !== null) {
      const t = next.tracks.find((one) => one.id === id);
      setSelection(start, t?.frames ?? start, [id]);
    }
    toast(mode === "append" ? "Recording appended" : `Recorded into ${trackById(track)?.name ?? "a new track"}`, "good");
  } else {
    buildRows();
    dirtyAll();
  }
  // Sources with an own track come in beside the mix, each named after its source.
  const sources = ws.ownTracks;
  ws.ownTracks = [];
  if (sources.length) await importOwnTracks(sources, start, next ? made : null);
}

/**
 * The engine's events for the live chains, when it sends them: its playhead,
 * the parts it has rendered again, and dropouts. Without them the page keeps
 * its own clock and refreshes the processed waveform after each change.
 */
export function listenEngine(): void {
  const listen = ws.bridge.on.bind(ws.bridge) as unknown as (event: string, handler: (payload: unknown) => void) => void;
  const num = (value: unknown) => (typeof value === "number" && Number.isFinite(value) ? value : null);
  for (const name of ["audioPlayhead", "audioPosition", "audioDocPosition"]) {
    listen(name, (payload) => {
      const p = (payload ?? {}) as Record<string, unknown>;
      const seconds = num(p.seconds);
      const frame = num(p.frame) ?? (seconds !== null ? seconds * rate() : null);
      if (frame !== null) enginePlayhead = { frame, at: performance.now() };
    });
  }
  let renderTimer = 0;
  listen("audioRendered", (payload) => {
    const p = (payload ?? {}) as Record<string, unknown>;
    const track = num(p.track);
    if (track === null) return;
    ws.engineRenders = true;
    const length = (trackById(track)?.frames ?? 0) / rate();
    let to = num(p.to) ?? Infinity;
    // Seconds by the contract; a value far past the length in seconds is read as frames.
    if (Number.isFinite(to) && to > length + 1) to /= rate();
    rendered(track, to);
    window.clearTimeout(renderTimer);
    renderTimer = window.setTimeout(() => invalidateTrack(track), 120);
  });
  for (const name of ["audioUnderrun", "audioXrun", "audioDropout"]) listen(name, () => warnCpu());
}

function warnCpu(): void {
  if (!ws.cpuNode) return;
  ws.cpuNode.hidden = false;
  window.clearTimeout(ws.cpuTimer);
  ws.cpuTimer = window.setTimeout(() => (ws.cpuNode.hidden = true), 4000);
}

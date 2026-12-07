// What the bridge reports while it works: a recording that starts or stops,
// sound levels, video frames, and screenshots.

import type { Recorder, ShotUpdate, SoundUpdate, Stopped, VideoUpdate } from "../types";
import { takeCancelled, takeFinished, takeStarting } from "../video-editor";
import { workspaceSound } from "../audio-workspace";
import { forgetThumbnail } from "../files";
import { render } from "./chrome";
import { owns, refreshFiles } from "./routing";
import { editShot } from "./screenshot";
import { app, baseName, idleRec, mixTrace, number, say, tapeAudio, traces } from "./shared";
import { resetRecording } from "./transport";

/** The backend announces every start, also one from a hotkey or the tray. */
function onStarting(mode: Recorder, path: string, countdown: number): void {
  resetRecording(mode);
  const rec = app.rec[mode];
  rec.file = path;
  rec.countdown = countdown;
  rec.phase = countdown > 0 ? "countdown" : "starting";
  if (mode === "audio") app.saves = [];
  // The timeline shows where the take will land.
  // Only the window that owns the video screen marks the timeline.
  if (mode === "video" && owns("video")) takeStarting();
  render();
}

function onStarted(mode: Recorder, facts: string): void {
  const rec = app.rec[mode];
  rec.facts = facts;
  if (rec.phase !== "paused" && rec.phase !== "saving") {
    rec.phase = "rec";
    rec.since = performance.now();
  }
  if (!rec.startedAt) rec.startedAt = Date.now();
  render();
}

function onStopped(mode: Recorder, update: Stopped): void {
  const before = app.rec[mode];
  // A start from a hotkey or the tray that failed: there is no recording to end.
  if (before.phase === "idle" && update.error) {
    say(`Recording failed: ${update.error}`, "bad");
    return;
  }
  const path = update.path ?? before.file;
  app.rec[mode] = idleRec();
  if (mode === "audio") {
    app.bands = [];
    if (update.discarded) app.saves = [];
  }
  // A discard that could not delete leaves its files, so the path stays a link.
  if (update.error && before.discarding) say(`Discard failed: ${update.error}`, "bad");
  else if (update.error) say(`Recording failed: ${update.error}`, "bad");
  else if (update.discarded) say("Discarded");
  else if (update.file) say(`Saved ${update.file}`, "good", path || undefined);
  // A finished audio recording is selected in the Files page; the panel stays
  // on the page the user chose (the take is already a track above).
  if (mode === "audio" && !update.error && !update.discarded) {
    const newest = app.saves[app.saves.length - 1];
    if (newest) app.picked.audio = newest.path;
  }
  render();
  // A finished take goes to the Recordings bin and onto the timeline of the project.
  if (mode === "video") {
    // One window puts the take on the timeline and saves the project.
    if (!update.error && !update.discarded && path && owns("video")) void takeFinished(path);
    else takeCancelled();
  }
  void refreshFiles(mode);
}

export function onSound(update: SoundUpdate): void {
  const rec = app.rec.audio;
  switch (update.kind) {
    case "starting":
      onStarting("audio", update.path, update.countdown);
      break;
    case "countdown":
      rec.phase = "countdown";
      rec.countdown = update.seconds;
      render();
      break;
    case "started":
      traces.left.setRate(update.sampleRate);
      traces.right.setRate(update.sampleRate);
      mixTrace.setRate(update.sampleRate);
      onStarted("audio", `MP3 ${Math.round(update.bitrate / 1000)} kbps ${update.sampleRate / 1000} kHz`);
      break;
    case "block":
      traces.left.push(update.left);
      traces.right.push(update.right);
      mixTrace.push([Math.min(update.left[0], update.right[0]), Math.max(update.left[1], update.right[1])]);
      // The video timeline takes its audio from the video recorder's own "block".
      app.bands = update.bands;
      rec.seconds = update.seconds;
      break;
    case "finalizing":
      rec.phase = "saving";
      render();
      break;
    case "saved":
      app.saves.push({ name: update.name, path: update.path, clip: update.clip, seconds: update.seconds, editable: update.editable, at: Date.now() });
      if (update.clip) say(`Clip ${update.name}`, "good", update.path);
      render();
      break;
    case "notice":
      say(update.text);
      break;
    case "stopped":
      onStopped("audio", update);
      break;
  }
  // The audio workspace records into its tracks from the same updates, in
  // the one window that owns the audio screen.
  if (owns("audio")) workspaceSound(update);
}

export function onVideo(update: VideoUpdate): void {
  const rec = app.rec.video;
  switch (update.kind) {
    case "starting":
      // The preview follows what the recording captures.
      if (app.monitors.some((monitor) => monitor.index === update.monitor)) app.video.monitor = update.monitor;
      app.video.useRegion = update.region !== null;
      if (update.region) app.video.region = update.region;
      onStarting("video", update.path, update.countdown);
      break;
    case "countdown":
      rec.phase = "countdown";
      rec.countdown = update.seconds;
      render();
      break;
    case "started":
      onStarted("video", `${update.width}x${update.height} ${update.fps} fps H.264 AAC`);
      break;
    case "block":
      // The video recorder's own sound, for the audio track of its timeline.
      tapeAudio(update.left, update.right);
      break;
    case "finalizing":
      rec.phase = "saving";
      render();
      break;
    case "notice":
      say(update.text);
      break;
    case "stopped":
      onStopped("video", update);
      break;
  }
}

export function onShot(update: ShotUpdate): void {
  const shots = app.shots;
  switch (update.kind) {
    case "capturing":
      shots.busy = true;
      say("Capturing");
      break;
    case "finished": {
      shots.busy = false;
      const parts = [update.file ? `Saved ${update.file}` : "Copied", `${update.width}x${update.height}`];
      if (update.url) parts.splice(0, 2, `Uploaded ${update.url}`, update.copied ? "link copied" : "");
      else if (update.copied && update.file) parts.push("copied");
      if (update.hdrNits !== null) parts.push(`HDR at ${Math.round(update.hdrNits)} nits`);
      const linked = !update.error && !update.url && update.file && update.path;
      if (update.error) parts.unshift(update.error);
      say(parts.filter(Boolean).join(" · "), update.error ? "bad" : "good", linked ? (update.path ?? undefined) : undefined);
      shots.last = { path: update.path, text: parts.filter(Boolean).join(" · "), bad: Boolean(update.error), url: update.url, at: Date.now() };
      if (update.path) {
        const path = update.path;
        shots.meta.set(path, { width: update.width, height: update.height, url: update.url, hdrNits: update.hdrNits, copied: update.copied });
        // The new shot shows at once: selected, in the browser and in the
        // preview, before the folder has been read again.
        shots.picked = path;
        shots.fresh = path;
        const listed = app.files.screenshot.find((file) => file.path === path);
        if (listed) listed.modifiedMs = Date.now();
        else app.files.screenshot.unshift({ name: update.file ?? baseName(path), path, ageSeconds: 0, modifiedMs: Date.now(), sizeBytes: 0 });
        // An edited file keeps its name, so the picture must load again.
        forgetThumbnail(path);
        if (app.ui.editAfterCapture && !update.error && owns("screenshot")) editShot(path);
      }
      shots.shown = "";
      void refreshFiles("screenshot");
      break;
    }
    case "cancelled":
      shots.busy = false;
      say("Cancelled");
      break;
    case "failed":
      shots.busy = false;
      say(`Capture failed: ${update.error}`, "bad");
      break;
    case "auto":
      if (app.snapshot) app.snapshot.autoActive = update.active;
      say(update.active ? `Auto capture every ${number(app.snapshot?.intervalSeconds ?? 0)} s` : "Auto capture stopped");
      break;
  }
  render();
}

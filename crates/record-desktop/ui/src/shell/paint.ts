// The paint loop: the meters, scopes and clocks that move every frame.

import * as draw from "../draw";
import { workspaceMeter } from "../audio-workspace";
import { liveViewer, paintTake } from "../video-editor";
import { paintLive } from "../live";
import { renderBadges } from "./chrome";
import { $, app, clock, elapsed, levels, recorders, sampleTape, traces } from "./shared";
import { active, live } from "./transport";

// The drawings of the home cards. The one under the pointer or with the
// keyboard focus moves.
const arts: { id: string; paint: (canvas: HTMLCanvasElement, time?: number) => void }[] = [
  { id: "art-audio", paint: draw.audioArt },
  { id: "art-video", paint: draw.videoArt },
  { id: "art-shot", paint: draw.shotArt },
];
export const moving = new Map<string, number>();
const stillness = window.matchMedia("(prefers-reduced-motion: reduce)");

export function drawArt(): void {
  for (const art of arts) if (!moving.has(art.id)) art.paint($<HTMLCanvasElement>(art.id));
}

/** Draws what moves: the scopes, the spectrum, the live picture, the clocks. */
export function paint(): void {
  requestAnimationFrame(paint);
  if (document.hidden) return;
  const { route } = app;
  const now = performance.now();
  // The meters run wherever they show: on this screen and in the activity panel.
  const running = app.rec.audio.phase === "rec";
  levels.left.update(running ? traces.left.peak(2) : 0, now);
  levels.right.update(running ? traces.right.peak(2) : 0, now);
  const cyan = draw.token("--cyan");
  const green = draw.token("--green");
  sampleTape();
  if (route === "audio") {
    // Only the panels that show are drawn. Without new blocks the bars of
    // the spectrum fall on their own.
    const shows = (id: string) => (document.getElementById(id)?.offsetParent ?? null) !== null;
    const meter = workspaceMeter();
    if (meter) draw.miniMeters(meter, [
      { level: levels.left, color: cyan },
      { level: levels.right, color: green },
    ]);
    if (shows("spectrum")) draw.spectrum($<HTMLCanvasElement>("spectrum"), running ? app.bands : [], draw.token("--purple"), now);
    if (shows("meters")) draw.meters($<HTMLCanvasElement>("meters"), [
      { label: "L", level: levels.left, color: cyan },
      { label: "R", level: levels.right, color: green },
    ]);
  } else if (route === "video") {
    if (liveViewer()) paintLive();
    // The take grows on the timeline where it will land.
    if (active("video")) paintTake();
  } else if (route === "home" && moving.size && !stillness.matches) {
    for (const art of arts) {
      const since = moving.get(art.id);
      if (since !== undefined) art.paint($<HTMLCanvasElement>(art.id), (now - since) / 1000 + 0.01);
    }
  }
  const set = (id: string, text: string) => {
    const element = document.getElementById(id);
    if (element && element.textContent !== text) element.textContent = text;
  };
  for (const mode of recorders) {
    if (!active(mode)) continue;
    const text = clock(elapsed(mode));
    set(`clock-${mode}`, text);
    if (live(mode)) set(`activity-clock-${mode}`, text);
    if (app.activityOpen) set(`act-clock-${mode}`, text);
  }
  if (route === "home") renderBadges();
  const small = app.activityOpen ? document.getElementById("act-levels") : null;
  if (small instanceof HTMLCanvasElement) {
    draw.miniMeters(small, [
      { level: levels.left, color: cyan },
      { level: levels.right, color: green },
    ]);
  }
}

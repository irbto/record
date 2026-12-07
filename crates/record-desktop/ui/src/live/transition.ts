// The transition between two scenes on the viewer: the picture of the old
// scene, kept when the switch begins, laid over the new one as it is drawn.

import type { Transition } from "../scene";

const run = { from: null as HTMLCanvasElement | null, kind: "cut" as Transition["kind"], ms: 0, since: 0 };

/** Keeps the viewer as it is now; the next frames go from it to the new scene. */
export function beginViewerTransition(canvas: HTMLCanvasElement, transition: Transition): void {
  if (transition.kind === "cut" || transition.ms <= 0 || canvas.width < 2 || canvas.height < 2) {
    run.from = null;
    return;
  }
  const copy = document.createElement("canvas");
  copy.width = canvas.width;
  copy.height = canvas.height;
  copy.getContext("2d")!.drawImage(canvas, 0, 0);
  Object.assign(run, { from: copy, kind: transition.kind, ms: transition.ms, since: performance.now() });
}

/**
 * Starts the viewer's transition clock again now: called when the recorder
 * confirms it has the switch, which it takes at its next frame, so both
 * transitions run from the same moment.
 */
export function alignViewerTransition(): void {
  if (run.from) run.since = performance.now();
}

/** True while a transition runs on the viewer. */
export const viewerTransitioning = () => run.from !== null;

const ease = (t: number) => t * t * (3 - 2 * t);

/**
 * Mixes the old scene into the frame just drawn, as the recorder does:
 * a crossfade, a push to either side, or the new scene growing from the
 * centre.
 */
export function paintViewerTransition(canvas: HTMLCanvasElement): void {
  const from = run.from;
  if (!from) return;
  const t = Math.min(1, (performance.now() - run.since) / run.ms);
  if (t >= 1 || from.width !== canvas.width || from.height !== canvas.height) {
    run.from = null;
    return;
  }
  const p = ease(t);
  const g = canvas.getContext("2d")!;
  const { width, height } = canvas;
  g.save();
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.imageSmoothingQuality = "high";
  if (run.kind === "fade") {
    g.globalAlpha = 1 - p;
    g.drawImage(from, 0, 0);
  } else if (run.kind === "slideLeft" || run.kind === "slideRight") {
    const next = document.createElement("canvas");
    next.width = width;
    next.height = height;
    next.getContext("2d")!.drawImage(canvas, 0, 0);
    const shift = Math.round(p * width) * (run.kind === "slideLeft" ? -1 : 1);
    g.clearRect(0, 0, width, height);
    g.drawImage(from, shift, 0);
    g.drawImage(next, shift + (run.kind === "slideLeft" ? width : -width), 0);
  } else if (run.kind === "zoom") {
    const next = document.createElement("canvas");
    next.width = width;
    next.height = height;
    next.getContext("2d")!.drawImage(canvas, 0, 0);
    const s = Math.max(0.02, p);
    g.clearRect(0, 0, width, height);
    g.drawImage(from, 0, 0);
    g.drawImage(next, (width * (1 - s)) / 2, (height * (1 - s)) / 2, width * s, height * s);
  }
  g.restore();
}

// The timeline of the video editor, as the edit page of a finishing suite
// has it: a ruler with timecode and markers, video tracks over audio tracks
// with their headers, clips with picture strips and sound shapes, and a
// playhead. Two canvases share the lane: the tracks, drawn when something
// changes, and over them the playhead, the guides and the drag shapes,
// drawn as often as they move. Every hit test uses the same layout as the
// drawing.
//
// The parts live in vtimeline/: layout (the rows, the hit test, the state of
// a drag), drags (what a drag does to the project), pointer (the tools and
// the menus), clips and paint (the drawing), chrome (the track headers and
// the bar over the lane).

import { followTakeEnd } from "./vops";
import { dirty, ed, onPaint } from "./vstate";
import { barActions } from "./vtimeline/chrome";
import { setElements, fpsNow, clampScroll, drag, setHover, setHoverKey, hitAt } from "./vtimeline/layout";
import { paintMain, paintOver } from "./vtimeline/paint";
import { point, onDown, onMove, onUp, cancelDrag, onWheel, matchFrame, onContext } from "./vtimeline/pointer";

export { RULER, rows } from "./vtimeline/layout";
export { dragMedia } from "./vtimeline/drags";
export { matchFrame } from "./vtimeline/pointer";
export { toolIcons, setTool, barActions, buildBar } from "./vtimeline/chrome";

// ---- Setup. ----

export function setupTimeline(): void {
  const { h } = ed.host;
  const lane = document.getElementById("vt-lane")!;
  const main = document.getElementById("editor-timeline") as HTMLCanvasElement;
  const heads = document.getElementById("vt-heads")!;
  const bar = document.getElementById("editor-bar")!;
  const over = h("canvas", { id: "vt-over" });
  setElements({ lane, main, over, heads, bar });
  over.setAttribute("aria-label", "Timeline");
  lane.append(over);
  over.addEventListener("pointerdown", onDown);
  over.addEventListener("pointermove", onMove);
  over.addEventListener("pointerup", onUp);
  over.addEventListener("pointercancel", onUp);
  over.addEventListener("pointerleave", () => {
    if (drag) return;
    setHover(null);
    setHoverKey(null);
    dirty("over");
  });
  over.addEventListener("dblclick", (event) => {
    const { x, y } = point(event);
    const hit = hitAt(x, y);
    if (hit?.zone !== "clip" || ed.tool !== "select") return;
    // A sound clip opens in the audio workspace; a picture in the source viewer.
    if (hit.row.track.kind === "audio") barActions.editClipAudio(hit.clip.id);
    else matchFrame(hit.clip);
  });
  over.addEventListener("contextmenu", onContext);
  over.addEventListener("wheel", onWheel, { passive: false });
  heads.addEventListener("wheel", (event) => {
    event.preventDefault();
    ed.view.scrollY += event.deltaY;
    clampScroll();
    dirty("timeline", "over");
  }, { passive: false });
  onPaint("timeline", () => {
    paintMain();
    dirty("over");
  });
  onPaint("over", paintOver);
  if ("ResizeObserver" in window) new ResizeObserver(() => dirty("timeline", "over")).observe(lane);
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && cancelDrag()) {
      event.preventDefault();
      event.stopPropagation();
    }
  }, true);
}

/** Keeps the take in view while it records. */
export function followTake(): void {
  if (!ed.take) return;
  const end = ed.take.frame + ed.host.recording().seconds * fpsNow();
  followTakeEnd(ed.take.frame, end);
  dirty("over");
}

/** True while a drag runs: the keys wait. */
export const dragging = () => drag !== null;

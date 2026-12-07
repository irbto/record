// The viewer of the video editor. In Timeline it shows the program: every
// visible clip under the playhead, bottom track first, with its crop, its
// place in the frame (both may follow keyframes), its opacity, its fades and
// its transition. In Source it shows one file of the media pool, to mark the
// part that an insert takes. Playback runs on the clock of the window and
// draws whatever pictures have come; the frames ahead are asked for before
// they are needed, and the program plays the sound of the timeline.
//
// Over the program, the selected clip has an on-screen control as in a
// finishing suite: Transform (move, size, turn) or Crop (the edges). A drag
// keys the playhead where the property has keyframes, or with Auto key on.
//
// The parts live in vviewer/: program (compositing and painting), control
// (the on-screen tools), playback (the clock, the sound, the modes) and
// transport (the buttons under the viewer).

import { setupSources } from "./vsource";
import { dirty, ed, onPaint } from "./vstate";
import { setupPointer } from "./vviewer/control";
import { setupSound, openSource } from "./vviewer/playback";
import { canvas, setCanvas, paintViewer } from "./vviewer/program";

export { setShuttle, stopShuttle, playForward, playReverse, togglePlay, step, goToStart, goToEnd, mark, clearViewerMarks, openSource, setViewer } from "./vviewer/playback";
export { buildTransport, buildModeSwitch } from "./vviewer/transport";

export function setupViewer(): void {
  setCanvas(document.getElementById("editor-picture") as HTMLCanvasElement);
  try {
    const saved = localStorage.getItem("record.video.overlay");
    if (saved === "transform" || saved === "3d" || saved === "crop" || saved === "off") ed.overlay = saved;
  } catch {
    // Transform is the default control.
  }
  setupPointer();
  setupSources();
  // The dropdown asks for a file of the media pool.
  document.addEventListener("record:openSource", (event) => openSource(String((event as CustomEvent).detail)));
  onPaint("viewer", paintViewer);
  if ("ResizeObserver" in window) new ResizeObserver(() => dirty("viewer")).observe(canvas);
  setupSound();
}

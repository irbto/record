// Playback of the viewer: the sound of the timeline, the clock that moves
// the playhead at the shuttle speed, the steps and marks, and the mode the
// viewer shows.

import { noteMedia } from "../vsource";
import { dropWaiting } from "../vframes";
import { timelineEnd } from "../vmodel";
import { clearMarks, markIn, markOut, seek } from "../vops";
import { dirty, ed, probe, type ViewerMode } from "../vstate";
import { prefetch, sourceItem, sourceSeconds } from "./program";

// ---- The sound of the timeline. ----

/** The timeline seconds up to which the program plays sound now; null when it plays none. */
let soundUntil: number | null = null;
let soundAsking = false;

function stopSound(): void {
  if (soundUntil === null && !soundAsking) return;
  soundUntil = null;
  void ed.host.bridge.stopTimelineAudio().catch(() => undefined);
}

/** Plays the sound of the timeline from the playhead, for as long as the program mixes ahead. */
async function startSound(): Promise<void> {
  if (soundAsking) return;
  soundAsking = true;
  const from = ed.playhead / ed.project.fps;
  try {
    const seconds = await ed.host.bridge.playTimelineAudio(ed.project, from);
    // Silence there: ask again a little later in the playback.
    soundUntil = ed.shuttle === 1 && ed.viewer === "timeline" ? from + (seconds > 0 ? seconds : 2) : null;
    if (soundUntil === null) void ed.host.bridge.stopTimelineAudio().catch(() => undefined);
  } catch {
    soundUntil = null;
  }
  soundAsking = false;
}

/** Keeps the sound with the picture: asked again before it runs out, and after a jump. */
function keepSound(jumped: boolean): void {
  if (ed.shuttle !== 1 || ed.viewer !== "timeline") {
    stopSound();
    return;
  }
  const now = ed.playhead / ed.project.fps;
  if (jumped || soundUntil === null || now > soundUntil - 1.5) {
    if (!soundAsking) void startSound();
  }
}

/** Asks for more sound when what was mixed has played, while playback runs on. */
export function setupSound(): void {
  // The program's sound ended: ask for more while playback runs on.
  ed.host.bridge.on("timelinePlayed", () => {
    if (ed.shuttle === 1 && ed.viewer === "timeline" && soundUntil !== null && ed.playhead / ed.project.fps >= soundUntil - 0.25) {
      soundUntil = null;
      void startSound();
    }
  });
}

// ---- Playback. ----

let clockAt = 0;
let position = 0;
let ticking = 0;
/** The playhead the last tick left, to notice a jump made by hand. */
let lastFrame = 0;

export function setShuttle(speed: number): void {
  if (ed.viewer === "live") return;
  const end = ed.viewer === "source" ? sourceSeconds(sourceItem()) : timelineEnd(ed.project);
  const now = ed.viewer === "source" ? ed.source.seconds : ed.playhead;
  // A play from the very end starts again from the beginning.
  if (speed > 0 && now >= end - (ed.viewer === "source" ? 0.05 : 1)) {
    if (ed.viewer === "source") ed.source.seconds = ed.source.in ?? 0;
    else seek(ed.marks.in ?? 0);
  }
  ed.shuttle = speed;
  dropWaiting(1);
  // Sound plays at normal speed forwards only.
  if (speed === 1 && ed.viewer === "timeline") {
    stopSound();
    void startSound();
  } else stopSound();
  if (speed !== 0 && !ticking) {
    position = ed.viewer === "source" ? ed.source.seconds : ed.playhead;
    lastFrame = ed.playhead;
    clockAt = performance.now();
    ticking = requestAnimationFrame(tick);
  }
  dirty("viewer", "chrome");
  showShuttle();
}

function tick(now: number): void {
  ticking = 0;
  if (ed.shuttle === 0 || ed.viewer === "live" || !ed.host.shown()) {
    ed.shuttle = 0;
    stopSound();
    showShuttle();
    dirty("viewer");
    return;
  }
  const seconds = (now - clockAt) / 1000;
  clockAt = now;
  if (ed.viewer === "source") {
    const end = sourceSeconds(sourceItem());
    position += seconds * ed.shuttle;
    ed.source.seconds = Math.min(end, Math.max(0, position));
    if (position >= end || position <= 0) ed.shuttle = 0;
    dirty("viewer");
  } else {
    // A click on the ruler during playback moves the playback there.
    const jumped = ed.playhead !== lastFrame;
    if (jumped) position = ed.playhead;
    const end = ed.marks.out ?? timelineEnd(ed.project);
    position += seconds * ed.project.fps * ed.shuttle;
    if (position >= end || position <= 0) {
      seek(Math.min(end, Math.max(0, position)));
      ed.shuttle = 0;
    } else {
      seek(position);
      prefetch(ed.shuttle);
    }
    lastFrame = ed.playhead;
    keepSound(jumped);
  }
  if (ed.shuttle !== 0) ticking = requestAnimationFrame(tick);
  else {
    stopSound();
    showShuttle();
    dirty("viewer");
  }
}

export const stopShuttle = () => ed.shuttle !== 0 && setShuttle(0);
export const playForward = () => setShuttle(ed.shuttle > 0 ? Math.min(8, ed.shuttle * 2) : 1);
export const playReverse = () => setShuttle(ed.shuttle < 0 ? Math.max(-8, ed.shuttle * 2) : -1);
export const togglePlay = () => setShuttle(ed.shuttle === 0 ? 1 : 0);

/** Steps the viewer that shows by frames. */
export function step(frames: number): void {
  stopShuttle();
  if (ed.viewer === "source") {
    ed.source.seconds = Math.min(sourceSeconds(sourceItem()), Math.max(0, ed.source.seconds + frames / ed.project.fps));
    dirty("viewer");
  } else seek(ed.playhead + frames);
}

export function goToStart(): void {
  stopShuttle();
  if (ed.viewer === "source") {
    ed.source.seconds = 0;
    dirty("viewer");
  } else seek(0);
}

export function goToEnd(): void {
  stopShuttle();
  if (ed.viewer === "source") {
    ed.source.seconds = sourceSeconds(sourceItem());
    dirty("viewer");
  } else seek(Math.max(0, timelineEnd(ed.project) - 1));
}

/** Marks in or out on the viewer that shows: the file in Source, the timeline otherwise. */
export function mark(which: "in" | "out"): void {
  if (ed.viewer === "source") {
    if (which === "in") ed.source.in = ed.source.seconds;
    else ed.source.out = ed.source.seconds;
    if (ed.source.in !== null && ed.source.out !== null && ed.source.out <= ed.source.in) {
      if (which === "in") ed.source.out = null;
      else ed.source.in = null;
    }
    dirty("viewer");
    return;
  }
  if (which === "in") markIn();
  else markOut();
}

export function clearViewerMarks(): void {
  if (ed.viewer === "source") {
    ed.source.in = null;
    ed.source.out = null;
    dirty("viewer");
  } else clearMarks();
}

export function showShuttle(): void {
  const speed = document.getElementById("tr-speed");
  if (speed) {
    speed.textContent = ed.shuttle === 0 ? "" : `${ed.shuttle < 0 ? "◀" : "▶"} ${Math.abs(ed.shuttle)}x`;
    speed.classList.toggle("back", ed.shuttle < 0);
  }
  document.querySelector('#editor-transport [data-act="play"]')?.setAttribute("aria-pressed", String(ed.shuttle > 0));
  document.querySelector('#editor-transport [data-act="reverse"]')?.setAttribute("aria-pressed", String(ed.shuttle < 0));
}

/** Loads a file into the source viewer. */
export function openSource(path: string): void {
  if (ed.source.path !== path) ed.source = { path, seconds: 0, in: null, out: null };
  noteMedia(path);
  void probe(path);
  setViewer("source");
}

export function setViewer(mode: ViewerMode): void {
  if (ed.viewer === mode) return;
  stopShuttle();
  ed.viewer = mode;
  ed.host.render();
  dirty("viewer", "chrome");
}

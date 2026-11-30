// The trim dialog of one audio clip of the running audio session. The video
// editor lives in video-editor.ts and its parts (v*.ts).

import * as draw from "./draw";
import type { Bridge, ClipShape, Save } from "./types";

type Child = Node | string | null | false;

/** What the clip editor needs from the rest of the interface. */
export interface Host {
  bridge: Bridge;
  h<K extends keyof HTMLElementTagNameMap>(tag: K, props?: Partial<HTMLElementTagNameMap[K]> & { dataset?: Record<string, string> }, ...children: Child[]): HTMLElementTagNameMap[K];
  say(text: string, tone?: "" | "good" | "bad"): void;
  fail(error: unknown): void;
  openDialog(title: string, build: (body: HTMLElement) => void, submit?: (() => void) | null): void;
  closeDialog(): void;
  /** Called when a clip changed its length. */
  clipTrimmed(path: string, seconds: number): void;
}
let host: Host;
/** Runs when the clip that plays reaches its end. */
let played: (() => void) | null = null;

/** Formats seconds as minutes, seconds, and tenths. */
function stamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const minutes = Math.floor(safe / 60);
  return `${String(minutes).padStart(2, "0")}:${(safe - minutes * 60).toFixed(1).padStart(4, "0")}`;
}

/**
 * Lets the pointer move the two ends of a range on a canvas. A press near an
 * end moves that end. A press anywhere else reports a position.
 */
function dragRange(
  canvas: HTMLCanvasElement,
  range: () => [number, number],
  move: (end: 0 | 1, position: number) => void,
  point: (position: number) => void,
): void {
  let held: 0 | 1 | null = null;
  const at = (event: PointerEvent) => {
    const box = canvas.getBoundingClientRect();
    return Math.min(1, Math.max(0, (event.clientX - box.left) / Math.max(1, box.width)));
  };
  const act = (event: PointerEvent) => (held === null ? point(at(event)) : move(held, at(event)));
  canvas.addEventListener("pointerdown", (event) => {
    const box = canvas.getBoundingClientRect();
    const position = at(event);
    const [start, end] = range();
    const near = (edge: number) => Math.abs(position - edge) * box.width <= 9;
    // The end wins when both are close, so a short range can still grow.
    held = near(end) ? 1 : near(start) ? 0 : null;
    canvas.setPointerCapture(event.pointerId);
    canvas.dataset.down = "1";
    act(event);
  });
  canvas.addEventListener("pointermove", (event) => {
    if (canvas.dataset.down) act(event);
  });
  const release = () => {
    delete canvas.dataset.down;
    held = null;
  };
  canvas.addEventListener("pointerup", release);
  canvas.addEventListener("pointercancel", release);
}

// ---- Audio clip. ----

/** Opens the trim dialog of one clip of the running audio session. */
export async function openClipEditor(save: Save): Promise<void> {
  const { bridge, h } = host;
  let shape: ClipShape;
  try {
    shape = await bridge.clipWaveform(save.path);
  } catch (error) {
    host.fail(error);
    return;
  }
  let start = 0;
  let end = 1;
  let playing = false;
  const canvas = h("canvas", { className: "wave" });
  const range = h("p", { className: "hint" });
  const problem = h("p", { className: "problem" });
  const play = h("button", { className: "button", type: "button", textContent: "Play" });
  const redraw = () => {
    draw.lanes(canvas, [{ bins: shape.left, color: draw.token("--cyan") }, { bins: shape.right, color: draw.token("--green") }], start, end, null);
    range.textContent = `${stamp(start * shape.seconds)} to ${stamp(end * shape.seconds)} · ${stamp((end - start) * shape.seconds)}`;
    play.textContent = playing ? "Stop" : "Play";
  };
  const smallest = Math.min(1, 0.05 / Math.max(0.05, shape.seconds));
  dragRange(
    canvas,
    () => [start, end],
    (which, position) => {
      if (which === 0) start = Math.min(position, end - smallest);
      else end = Math.max(position, start + smallest);
      redraw();
    },
    () => undefined,
  );
  play.addEventListener("click", () => {
    const request = playing ? bridge.stopClip() : bridge.playClip(save.path, start * shape.seconds, end * shape.seconds);
    playing = !playing;
    redraw();
    request.catch((error: unknown) => {
      playing = false;
      problem.textContent = String(error);
      redraw();
    });
  });
  played = () => {
    playing = false;
    if (canvas.isConnected) redraw();
  };
  const reset = h("button", { className: "button", type: "button", textContent: "Reset" });
  reset.addEventListener("click", () => {
    start = 0;
    end = 1;
    redraw();
  });
  const close = h("button", { className: "button", type: "button", textContent: "Cancel" });
  close.addEventListener("click", () => {
    void bridge.stopClip();
    host.closeDialog();
  });
  const trim = async () => {
    if (start === 0 && end === 1) {
      host.closeDialog();
      return;
    }
    try {
      const seconds = await bridge.trimAudioClip(save.path, start * shape.seconds, end * shape.seconds);
      host.clipTrimmed(save.path, seconds);
      host.closeDialog();
      host.say(`Trimmed ${save.name}`, "good");
    } catch (error) {
      problem.textContent = String(error);
    }
  };
  const saveButton = h("button", { className: "button save", type: "submit", textContent: "Save" });
  host.openDialog(
    save.name,
    (body) => {
      body.append(canvas, range, problem, h("div", { className: "buttons" }, play, reset, close, saveButton));
    },
    () => void trim(),
  );
  redraw();
}

export function setupEditors(context: Host): void {
  host = context;
  host.bridge.on("played", () => played?.());
}
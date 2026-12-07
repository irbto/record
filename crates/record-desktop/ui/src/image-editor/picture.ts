import { refreshMenus } from "../menu";
import { refreshKeyTitles } from "./binds";
import { ask } from "./chrome";
import { fileName } from "./dom";
import { mapped } from "./geometry";
import { dirty, record, setBase } from "./history";
import type { IconKey } from "./icons";
import { onBlur, onKeyDown, onKeyUp } from "./keys";
import { closeMenu } from "./menu";
import { isBox } from "./model";
import type { BaseOp, Point } from "./model";
import { closePicker } from "./picker";
import { clipRect } from "./pointer";
import { compose } from "./render";
import { E, session, within } from "./state";
import { commitText, setTool } from "./tools";
import { changed, fit } from "./view";

// ---------------------------------------------------------------- picture operations

/** Changes the bitmap by one recipe step and moves every shape with it. */
function replaceBase(op: BaseOp, label: string, icon: IconKey, map: (p: Point) => Point, opts: { turn?: number; mirror?: boolean; sx?: number; sy?: number }): void {
  record(label, icon);
  const sx = opts.sx ?? 1;
  const sy = opts.sy ?? 1;
  E.shapes = E.shapes.map((orig) => {
    const shape = mapped(orig, map, sx, sy);
    if (isBox(shape.kind) && shape.kind !== "blur") {
      if (opts.turn) shape.rot += opts.turn;
      if (opts.mirror) shape.rot = -shape.rot;
    }
    if (shape.kind === "blur" && opts.turn) {
      // A redaction box stays upright: swap its sides about its centre.
      const cx = shape.x + shape.w / 2;
      const cy = shape.y + shape.h / 2;
      [shape.w, shape.h] = [shape.h, shape.w];
      shape.x = cx - shape.w / 2;
      shape.y = cy - shape.h / 2;
    }
    for (const f of shape.filters) if (f.kind === "shadow" && opts.turn) [f.dx, f.dy] = opts.turn > 0 ? [-f.dy, f.dx] : [f.dy, -f.dx];
    return shape;
  });
  setBase([...E.ops, op]);
  E.cropRect = null;
  changed();
  fit(true);
}

export function applyCrop(): void {
  const r = E.cropRect && clipRect(E.cropRect);
  if (!r || r.w < 1 || r.h < 1) return;
  replaceBase({ op: "crop", ...r }, "Crop", "crop", (p) => ({ x: p.x - r.x, y: p.y - r.y }), {});
  setTool("select");
  E.say(`Cropped to ${r.w} × ${r.h}`);
}

export function cancelCrop(): void {
  E.cropRect = null;
  changed(false);
}

export function turnPicture(direction: 1 | -1): void {
  commitText();
  const { width: w, height: h } = E.baseCanvas;
  replaceBase(
    { op: "turn", dir: direction },
    direction > 0 ? "Rotate canvas right" : "Rotate canvas left",
    direction > 0 ? "turnRight" : "turnLeft",
    direction > 0 ? (p) => ({ x: h - p.y, y: p.x }) : (p) => ({ x: p.y, y: w - p.x }),
    { turn: (direction * Math.PI) / 2 },
  );
}

export function flipPicture(horizontal: boolean): void {
  commitText();
  const { width: w, height: h } = E.baseCanvas;
  replaceBase(
    { op: "flip", horizontal },
    horizontal ? "Flip horizontal" : "Flip vertical",
    horizontal ? "flipH" : "flipV",
    horizontal ? (p) => ({ x: w - p.x, y: p.y }) : (p) => ({ x: p.x, y: h - p.y }),
    { mirror: true },
  );
}

export function resizePicture(w: number, h: number): void {
  w = Math.round(w);
  h = Math.round(h);
  if (!(w >= 1 && h >= 1 && w <= 16384 && h <= 16384)) return E.say("The size must be between 1 and 16384 pixels", "bad");
  if (w === E.baseCanvas.width && h === E.baseCanvas.height) return;
  const sx = w / E.baseCanvas.width;
  const sy = h / E.baseCanvas.height;
  replaceBase({ op: "resize", w, h }, `Image size ${w} × ${h}`, "resize", (p) => ({ x: p.x * sx, y: p.y * sy }), { sx, sy });
}

export function resizeCanvas(w: number, h: number, anchor: [number, number], color: string): void {
  w = Math.round(w);
  h = Math.round(h);
  if (!(w >= 1 && h >= 1 && w <= 16384 && h <= 16384)) return E.say("The size must be between 1 and 16384 pixels", "bad");
  if (w === E.baseCanvas.width && h === E.baseCanvas.height) return;
  const ox = Math.round((w - E.baseCanvas.width) * anchor[0]);
  const oy = Math.round((h - E.baseCanvas.height) * anchor[1]);
  replaceBase({ op: "canvas", w, h, ox, oy, color }, `Canvas size ${w} × ${h}`, "crop", (p) => ({ x: p.x + ox, y: p.y + oy }), {});
}

// ---------------------------------------------------------------- saving

/** The flattened picture at full resolution. */
function flattened(): HTMLCanvasElement {
  commitText();
  compose(false);
  return E.composite;
}

export async function save(copy: boolean): Promise<void> {
  if (E.busy || !E.ready) return;
  const mine = E;
  E.busy = true;
  E.root.classList.add("busy");
  try {
    const canvas = flattened();
    const { width, height } = canvas;
    const data = canvas.getContext("2d")!.getImageData(0, 0, width, height).data;
    const rgb = new Uint8Array(width * height * 3);
    for (let i = 0, o = 0; i < data.length; i += 4, o += 3) {
      // Transparent space (none today) goes on white, as a viewer shows it.
      const a = data[i + 3]! / 255;
      rgb[o] = Math.round(data[i]! * a + 255 * (1 - a));
      rgb[o + 1] = Math.round(data[i + 1]! * a + 255 * (1 - a));
      rgb[o + 2] = Math.round(data[i + 2]! * a + 255 * (1 - a));
    }
    const written = await E.bridge.savePicture(E.path, rgb, width, height, copy);
    within(mine, () => {
      E.savedVersion = E.version;
      E.say(`Saved ${fileName(written)}`, "good");
      E.options.onSaved(written);
      close();
    });
  } catch (error) {
    mine.say(`Could not save: ${String(error)}`, "bad");
  } finally {
    mine.busy = false;
    mine.root.classList.remove("busy");
  }
}

export async function copyToClipboard(): Promise<void> {
  if (!E.ready) return;
  const mine = E;
  try {
    const canvas = flattened();
    const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((made) => (made ? resolve(made) : reject("no picture")), "image/png"));
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    mine.say("Copied the picture", "good");
  } catch (error) {
    mine.say(`Could not copy the picture: ${String(error)}`, "bad");
  }
}

// ---------------------------------------------------------------- closing

export function requestClose(): void {
  commitText();
  if (!dirty()) return close();
  ask(`Discard the changes to ${fileName(E.path)}?`, [
    { label: "Keep editing", run: () => E.view.focus() },
    { label: "Discard", tone: "danger", run: () => close() },
    { label: "Save", tone: "primary", run: () => void save(false) },
  ]);
}

export function close(): void {
  if (!session.open) return;
  closeMenu();
  closePicker();
  session.open = false;
  window.removeEventListener("keydown", onKeyDown, true);
  window.removeEventListener("keyup", onKeyUp, true);
  window.removeEventListener("blur", onBlur);
  E.observer.disconnect();
  E.root.remove();
  document.body.classList.remove("ie-open");
  window.removeEventListener("record:binds", refreshKeyTitles);
  refreshMenus();
  if (E.returnFocus?.isConnected) E.returnFocus.focus();
}

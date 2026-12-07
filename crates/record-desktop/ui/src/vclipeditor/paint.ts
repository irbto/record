// The painting of the Pan/Crop editor's canvas: the source picture with the
// output frame, the crop and the masks over it, or the result in the program
// frame; and the small preview in the panel.

import { token } from "../draw";
import { GIZMO_RING, drawGizmo, type GizmoPart } from "../gizmo3d";
import type { TimelineClip } from "../types";
import { frameAt, nearestFrame, quantize, want } from "../vframes";
import { maskPointsAt, sourceAt, sourceLength } from "../vmodel";
import { clipStateAt, drawClipPicture, maskAlpha, traceMask, type ClipState } from "../vrender";
import { ed } from "../vstate";
import { type Handle, frameHandles, resultHandles, cropBox, maskHandlePoints, fracToCanvas, held } from "./tools";
import { type Point, ce, stage, preview, tilt, found, fps, timeIn, fit, geometry, toCanvas, computeFit, resultBox } from "./view";

// ---- Painting the canvas. ----

function sourcePicture(clip: TimelineClip, width: number): ImageBitmap | undefined {
  const item = ed.media.get(clip.source);
  const at = clip.start + Math.round(timeIn(clip) * fps());
  const longest = sourceLength(item);
  let seconds = item?.kind === "image" ? 0 : sourceAt(clip, at, fps());
  if (Number.isFinite(longest)) seconds = Math.min(seconds, Math.max(0, longest - 1 / fps()));
  seconds = quantize(seconds, 1 / Math.min(ed.shuttle ? 60 : 240, item?.fps || 30));
  const size = width <= 640 ? 640 : width <= 960 ? 960 : 1280;
  const picture = frameAt(clip.source, seconds, size);
  if (picture) return picture;
  want(clip.source, seconds, size, 0);
  return nearestFrame(clip.source, seconds, size);
}

let dim: HTMLCanvasElement | null = null;

// The canvas follows the pointer at once; the easing lives on the keyframe curves in the strip (strip.ts).
function glide(_clipId: string, target: ClipState): ClipState {
  return target;
}

// ---- The 3D gizmo in the panel. ----

export { GIZMO_RING };
export const gizmo = { hover: null as null | GizmoPart, dragging: null as null | GizmoPart };

export function paintGizmo(): void {
  const now = found();
  if (!now || !tilt || !tilt.isConnected) return;
  const [g, width, height] = fit(tilt as unknown as HTMLCanvasElement);
  const state = clipStateAt(now.clip, timeIn(now.clip));
  drawGizmo(g, width / 2, height / 2, Math.min(width, height) / 2 - 2, state, gizmo.dragging ?? gizmo.hover);
}


/** The Transform handles: the quad with its thirds, the corners, the rotate knob and the centre. */
function drawTransform(g: CanvasRenderingContext2D, frame: { quad: Point[]; centre: Point; rotate: Point; top: Point }, label: string, dashed = false): void {
  const cyan = token("--cyan");
  const lit = ce.hover ? (JSON.parse(ce.hover) as Handle) : null;
  const hot = ce.hotRow;
  const square = (x: number, y: number, size: number, on: boolean, tone: string) => {
    const s = on ? size + 4 : size;
    g.fillStyle = on ? "#fff" : tone;
    if (on) {
      g.shadowColor = tone;
      g.shadowBlur = 8;
    }
    g.fillRect(x - s / 2, y - s / 2, s, s);
    g.shadowBlur = 0;
};
  g.strokeStyle = cyan;
  g.lineWidth = 1.5;
  g.setLineDash(dashed ? [6, 4] : []);
  g.beginPath();
  frame.quad.forEach((one, index) => (index ? g.lineTo(one.x, one.y) : g.moveTo(one.x, one.y)));
  g.closePath();
  g.stroke();
  g.setLineDash([]);
  // Thirds, as a framing guide.
  g.strokeStyle = "rgb(65 214 224 / 0.25)";
  g.lineWidth = 1;
  const [a, b, c, d] = frame.quad as [Point, Point, Point, Point];
  for (const f of [1 / 3, 2 / 3]) {
    g.beginPath();
    g.moveTo(a.x + (b.x - a.x) * f, a.y + (b.y - a.y) * f);
    g.lineTo(d.x + (c.x - d.x) * f, d.y + (c.y - d.y) * f);
    g.moveTo(a.x + (d.x - a.x) * f, a.y + (d.y - a.y) * f);
    g.lineTo(b.x + (c.x - b.x) * f, b.y + (c.y - b.y) * f);
    g.stroke();
  }
  g.strokeStyle = cyan;
  g.beginPath();
  g.moveTo(frame.top.x, frame.top.y);
  g.lineTo(frame.rotate.x, frame.rotate.y);
  g.stroke();
  frame.quad.forEach((one, index) => square(one.x, one.y, 9, (lit?.kind === "frame-corner" && lit.index === index) || hot === "scale", cyan));
  const turning = lit?.kind === "frame-rotate" || hot === "rotation";
  g.fillStyle = turning ? "#fff" : cyan;
  if (turning) {
    g.shadowColor = cyan;
    g.shadowBlur = 8;
  }
  g.beginPath();
  g.arc(frame.rotate.x, frame.rotate.y, turning ? 7.5 : 5.5, 0, Math.PI * 2);
  g.fill();
  g.shadowBlur = 0;
  const moving = lit?.kind === "frame-move" || hot === "x" || hot === "y";
  g.fillStyle = moving ? "#fff" : cyan;
  const arm = moving ? 9 : 6;
  g.fillRect(frame.centre.x - arm, frame.centre.y - 0.75, arm * 2, 1.5);
  g.fillRect(frame.centre.x - 0.75, frame.centre.y - arm, 1.5, arm * 2);
  g.fillStyle = cyan;
  g.font = "700 10.5px Segoe UI, system-ui, sans-serif";
  g.fillText(label, frame.quad[0]!.x + 6, frame.quad[0]!.y + 14);
}

export function paintStage(): void {
  const now = found();
  if (!now) return;
  const { clip } = now;
  const [g, width, height] = fit(stage);
  // A fitted view stays fitted while the canvas changes size; a drag of the frame does not refit it.
  if (ce.fitted && !held) computeFit();
  const t = timeIn(clip);
  const state = glide(clip.id, clipStateAt(clip, t));
  const geo = geometry(clip);
  const picture = sourcePicture(clip, geo.srcW * ce.zoom * (window.devicePixelRatio || 1));
  g.fillStyle = "#090b10";
  g.fillRect(0, 0, width, height);
  if (ce.show === "result") {
    // The program frame as the export draws it, with this clip alone; what
    // lies past the frame stays visible, dimmed, so the view can zoom out to it.
    const { project } = ed;
    const box = resultBox();
    const fw = project.width * box.k;
    const fh = project.height * box.k;
    g.fillStyle = "#000";
    g.fillRect(box.x, box.y, fw, fh);
    // The picture follows the glide, as the handles do.
    const still: TimelineClip = { ...clip, keys: undefined, transform: { x: state.x, y: state.y, scale: state.scale, rotation: state.rotation, rotateX: state.rotateX, rotateY: state.rotateY, perspective: state.perspective }, cropLeft: state.cropLeft, cropRight: state.cropRight, cropTop: state.cropTop, cropBottom: state.cropBottom };
    const wanted = Math.max(geo.srcW * geo.fit * state.scale * box.k, 1) * (window.devicePixelRatio || 1);
    const big = sourcePicture(clip, wanted) ?? picture;
    drawClipPicture(g, big ?? null, big?.width ?? 0, big?.height ?? 0, still, ed.media.get(clip.source), project, box, t, { alpha: 1 });
    g.fillStyle = "rgb(9 11 16 / 0.62)";
    g.beginPath();
    g.rect(0, 0, width, height);
    g.rect(box.x + fw, box.y, -fw, fh);
    g.fill("evenodd");
    g.strokeStyle = token("--surface-9");
    g.lineWidth = 1;
    g.strokeRect(Math.round(box.x) - 0.5, Math.round(box.y) - 0.5, Math.round(fw) + 1, Math.round(fh) + 1);
    if (ce.tab === "transform") drawTransform(g, resultHandles(clip, state), "CLIP");
    return;
  }
  const origin = toCanvas({ x: 0, y: 0 });
  const sw = geo.srcW * ce.zoom;
  const sh = geo.srcH * ce.zoom;
  // The checkerboard shows where the picture is transparent.
  g.save();
  g.beginPath();
  g.rect(origin.x, origin.y, sw, sh);
  g.clip();
  const cell = 10;
  for (let y = Math.floor(origin.y / cell) * cell; y < origin.y + sh; y += cell) {
    for (let x = Math.floor(origin.x / cell) * cell; x < origin.x + sw; x += cell) {
      g.fillStyle = (x / cell + y / cell) % 2 === 0 ? "#1b212b" : "#141922";
      g.fillRect(x, y, cell, cell);
    }
  }
  if (picture) g.drawImage(picture, origin.x, origin.y, sw, sh);
  g.restore();
  // The masks: what they remove is dimmed.
  const masks = (clip.masks ?? []).filter((one) => one.enabled);
  if (masks.length) {
    const mw = Math.max(2, Math.min(900, Math.round(sw)));
    const mh = Math.max(2, Math.round((mw * geo.srcH) / geo.srcW));
    const featherScale = mw / geo.srcW / (geo.fit * state.scale);
    const alpha = maskAlpha(clip.masks ?? [], t, mw, mh, featherScale);
    if (alpha) {
      dim ??= document.createElement("canvas");
      dim.width = mw;
      dim.height = mh;
      const d = dim.getContext("2d")!;
      d.globalCompositeOperation = "source-over";
      d.fillStyle = ce.tab === "mask" ? "rgb(4 6 10 / 0.78)" : "rgb(4 6 10 / 0.6)";
      d.fillRect(0, 0, mw, mh);
      d.globalCompositeOperation = "destination-out";
      d.drawImage(alpha, 0, 0);
      g.drawImage(dim, origin.x, origin.y, sw, sh);
    }
  }
  // The crop: what it removes is shaded, its box has handles in Crop & Transform.
  const box = cropBox(clip, state);
  g.fillStyle = "rgb(4 6 10 / 0.55)";
  g.beginPath();
  g.rect(origin.x, origin.y, sw, sh);
  g.rect(box.right, box.top, box.left - box.right, box.bottom - box.top);
  g.fill("evenodd");
  const purple = token("--purple");
  const cyan = token("--cyan");
  // What the pointer is over, and the property row that is hot, light their handles.
  const lit = ce.hover ? (JSON.parse(ce.hover) as Handle) : null;
  const hot = ce.hotRow;
  const square = (x: number, y: number, size: number, on: boolean, tone: string) => {
    const s = on ? size + 4 : size;
    g.fillStyle = on ? "#fff" : tone;
    if (on) {
      g.shadowColor = tone;
      g.shadowBlur = 8;
    }
    g.fillRect(x - s / 2, y - s / 2, s, s);
    g.shadowBlur = 0;
  };
  if (ce.tab === "crop") {
    const cropHot = hot === "cropLeft" || hot === "cropRight" || hot === "cropTop" || hot === "cropBottom";
    g.strokeStyle = purple;
    g.lineWidth = cropHot || lit?.kind === "crop" ? 2.5 : 1.5;
    g.strokeRect(box.left, box.top, box.right - box.left, box.bottom - box.top);
    const midX = (box.left + box.right) / 2;
    const midY = (box.top + box.bottom) / 2;
    const sideOf: Record<string, string> = { cropLeft: "w", cropRight: "e", cropTop: "n", cropBottom: "s" };
    for (const [sides, x, y] of [["nw", box.left, box.top], ["ne", box.right, box.top], ["se", box.right, box.bottom], ["sw", box.left, box.bottom], ["n", midX, box.top], ["s", midX, box.bottom], ["w", box.left, midY], ["e", box.right, midY]] as const) {
      const on = (lit?.kind === "crop" && lit.sides === sides) || (hot !== null && sideOf[hot] !== undefined && sides.includes(sideOf[hot]!));
      square(x, y, 7, on, purple);
    }
  }
  if (ce.tab !== "transform") {
    // The output frame, faint, for reference: Transform owns its handles.
    const frame = frameHandles(clip, state);
    g.strokeStyle = cyan;
    g.globalAlpha = 0.3;
    g.lineWidth = 1;
    g.setLineDash([5, 4]);
    g.beginPath();
    frame.quad.forEach((one, index) => (index ? g.lineTo(one.x, one.y) : g.moveTo(one.x, one.y)));
    g.closePath();
    g.stroke();
    g.setLineDash([]);
    g.globalAlpha = 1;
  }
  if (ce.tab === "transform") {
    // The output frame on the source: the camera, so it moves the opposite way to the picture.
    drawTransform(g, frameHandles(clip, state), "CAMERA VIEW (INVERSE)", true);
  } else if (ce.tab === "mask") {
    const cyan = token("--green");
    for (const mask of clip.masks ?? []) {
      const on = mask.id === ce.mask;
      const warm = hot === `mask:${mask.id}` || (lit?.kind === "mask-pick" && lit.id === mask.id) || (on && lit?.kind === "mask-move");
      g.save();
      g.setTransform(window.devicePixelRatio || 1, 0, 0, window.devicePixelRatio || 1, 0, 0);
      traceMask(g, mask.shape, maskPointsAt(mask, t), sw, sh, origin.x, origin.y);
      g.strokeStyle = warm ? "#fff" : on ? cyan : "rgb(226 232 240 / 0.45)";
      g.lineWidth = warm ? 2.5 : on ? 1.5 : 1;
      g.setLineDash(mask.enabled ? [] : [4, 3]);
      g.stroke();
      g.restore();
      if (!on) continue;
      maskHandlePoints(mask, t).forEach((point, index) => {
        const at = fracToCanvas(clip, point);
        square(at.x, at.y, 8, lit?.kind === "mask-point" && lit.index === index, cyan);
      });
    }
    if (ce.placing) {
      g.strokeStyle = token("--amber");
      g.fillStyle = token("--amber");
      g.lineWidth = 1.5;
      g.beginPath();
      ce.placing.forEach((point, index) => {
        const at = fracToCanvas(clip, point);
        if (index) g.lineTo(at.x, at.y);
        else g.moveTo(at.x, at.y);
      });
      g.stroke();
      ce.placing.forEach((point, index) => {
        const at = fracToCanvas(clip, point);
        g.beginPath();
        g.arc(at.x, at.y, index === 0 ? 6 : 4, 0, Math.PI * 2);
        g.fill();
      });
    }
  }
}

export function paintPreview(): void {
  const now = found();
  if (!now || !preview) return;
  const { clip } = now;
  const [g, width, height] = fit(preview);
  const { project } = ed;
  const k = Math.min(width / project.width, height / project.height);
  const box = { x: (width - project.width * k) / 2, y: (height - project.height * k) / 2, k };
  g.fillStyle = "#000";
  g.fillRect(box.x, box.y, project.width * k, project.height * k);
  const picture = sourcePicture(clip, 640);
  g.save();
  g.beginPath();
  g.rect(box.x, box.y, project.width * k, project.height * k);
  g.clip();
  drawClipPicture(g, picture ?? null, picture?.width ?? 0, picture?.height ?? 0, clip, ed.media.get(clip.source), project, box, timeIn(clip), { alpha: 1 });
  g.restore();
}

// How one clip's picture becomes part of the program: the rules that the
// timeline viewer and the Pan/Crop editor share, and that the exporter
// follows. In order:
//
//   1. Crop: the sides of the source picture, in source pixels, are cut away.
//   2. Mask: the masks of the clip, in source fractions (before the crop),
//      keep or remove parts of what is left; the feather is a blur of the
//      mask edge whose radius is in pixels of the exported frame.
//   3. Transform: the source is fitted into the frame (its whole picture, so
//      a crop does not move what stays), scaled by `scale`, turned by
//      `rotation` about its centre, and moved by `x` and `y` frame fractions.
//   4. 3D: the scaled and turned picture is tilted by `rotateX` (top away)
//      and turned by `rotateY` (right side away), X first, about the clip's
//      own centre, and seen through a camera on the axis through that centre
//      at `perspective` frame widths.
//   5. Opacity: the opacity keyframes times the fades times a transition.
//
// The 3D picture is drawn as a grid of 12 × 12 cells, two triangles each,
// every one with its own affine mapping: close to a true perspective at a
// small cost.

import type { ClipMask, MediaItem, TimelineClip, VideoProject } from "./types";
import { defaultPerspective, maskPointsAt, propAt } from "./vmodel";

export interface ClipState {
  x: number;
  y: number;
  scale: number;
  rotation: number;
  rotateX: number;
  rotateY: number;
  perspective: number;
  cropLeft: number;
  cropRight: number;
  cropTop: number;
  cropBottom: number;
}

/** The transform and the crop of a clip at seconds from its start, keyframes applied. */
export function clipStateAt(clip: TimelineClip, seconds: number): ClipState {
  const t = Math.max(0, seconds);
  return {
    x: propAt(clip, "x", t),
    y: propAt(clip, "y", t),
    scale: Math.max(0.001, propAt(clip, "scale", t)),
    rotation: propAt(clip, "rotation", t),
    rotateX: propAt(clip, "rotateX", t),
    rotateY: propAt(clip, "rotateY", t),
    perspective: Math.max(0.05, propAt(clip, "perspective", t) || defaultPerspective),
    cropLeft: propAt(clip, "cropLeft", t),
    cropRight: propAt(clip, "cropRight", t),
    cropTop: propAt(clip, "cropTop", t),
    cropBottom: propAt(clip, "cropBottom", t),
  };
}

/** Where the project's frame sits on a canvas: its top left, and canvas pixels per frame pixel. */
export interface FrameBox {
  x: number;
  y: number;
  k: number;
}

export interface Geometry {
  srcW: number;
  srcH: number;
  /** Frame pixels per source pixel at scale 1: the whole source fits the frame. */
  fit: number;
}

export function geometryOf(item: MediaItem | undefined, project: VideoProject): Geometry {
  const srcW = item?.width || project.width;
  const srcH = item?.height || project.height;
  return { srcW, srcH, fit: Math.min(project.width / srcW, project.height / srcH) };
}

/**
 * Maps a point of the source (source pixels from its top left) to the
 * canvas, through the transform and the 3D turns.
 */
export function mapPoint(state: ClipState, geo: Geometry, project: VideoProject, box: FrameBox, sx: number, sy: number): { x: number; y: number; z: number; w: number } {
  const unit = geo.fit * state.scale;
  const lx = (sx - geo.srcW / 2) * unit;
  const ly = (sy - geo.srcH / 2) * unit;
  const turn = (state.rotation * Math.PI) / 180;
  let px = lx * Math.cos(turn) - ly * Math.sin(turn);
  let py = lx * Math.sin(turn) + ly * Math.cos(turn);
  let z = 0;
  let w = 1;
  if (state.rotateX || state.rotateY) {
    const ax = (state.rotateX * Math.PI) / 180;
    const ay = (state.rotateY * Math.PI) / 180;
    // Tilt about the horizontal axis: the top (negative y) goes away (positive z).
    const y1 = py * Math.cos(ax);
    const z1 = -py * Math.sin(ax);
    // Turn about the vertical axis: the right side (positive x) goes away.
    const x2 = px * Math.cos(ay) - z1 * Math.sin(ay);
    z = px * Math.sin(ay) + z1 * Math.cos(ay);
    const distance = state.perspective * project.width;
    // w: the depth the camera sees, 1 at the frame; at or below 0 the point is behind it.
    w = (distance + z) / distance;
    const seen = distance / Math.max(distance * 0.02, distance + z);
    px = x2 * seen;
    py = y1 * seen;
  }
  const cx = project.width / 2 + state.x * project.width;
  const cy = project.height / 2 + state.y * project.height;
  return { x: box.x + (cx + px) * box.k, y: box.y + (cy + py) * box.k, z, w };
}

// ---- Masks. ----

/** Canvases kept between frames, so drawing makes no garbage. */
const pool = new Map<string, HTMLCanvasElement>();
function scratch(name: string, width: number, height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  let canvas = pool.get(name);
  if (!canvas) pool.set(name, (canvas = document.createElement("canvas")));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const g = canvas.getContext("2d")!;
  g.setTransform(1, 0, 0, 1, 0, 0);
  g.globalAlpha = 1;
  g.globalCompositeOperation = "source-over";
  g.filter = "none";
  g.clearRect(0, 0, width, height);
  return [canvas, g];
}

/** Traces a mask's shape on a context, its points scaled to a width and a height. */
export function traceMask(g: CanvasRenderingContext2D, shape: ClipMask["shape"], points: [number, number][], width: number, height: number, offsetX = 0, offsetY = 0): void {
  g.beginPath();
  const at = (point: [number, number]) => [offsetX + point[0] * width, offsetY + point[1] * height] as const;
  if (shape === "path") {
    points.forEach((point, index) => {
      const [x, y] = at(point);
      if (index) g.lineTo(x, y);
      else g.moveTo(x, y);
    });
    g.closePath();
    return;
  }
  const a: [number, number] = points[0] ?? [0, 0];
  const b: [number, number] = points[1] ?? [1, 1];
  const [x0, y0] = at(a);
  const [x1, y1] = at(b);
  if (shape === "rectangle") g.rect(Math.min(x0, x1), Math.min(y0, y1), Math.abs(x1 - x0), Math.abs(y1 - y0));
  else g.ellipse((x0 + x1) / 2, (y0 + y1) / 2, Math.max(0.5, Math.abs(x1 - x0) / 2), Math.max(0.5, Math.abs(y1 - y0) / 2), 0, 0, Math.PI * 2);
}

/**
 * The alpha of the masks of a clip at a time, at a width and a height. Each
 * mask is its shape (or, inverted, everything but it) times its opacity,
 * blurred by its feather; the first adds, later ones add, subtract or
 * intersect as their mode says.
 */
export function maskAlpha(masks: ClipMask[], seconds: number, width: number, height: number, featherScale: number): HTMLCanvasElement | null {
  const used = masks.filter((mask) => mask.enabled && mask.points.length >= (mask.shape === "path" ? 3 : 2));
  if (!used.length) return null;
  const [all, acc] = scratch("mask-all", width, height);
  used.forEach((mask, index) => {
    const [one, g] = scratch("mask-one", width, height);
    const blur = mask.feather * featherScale;
    const points = maskPointsAt(mask, seconds);
    if (mask.invert) {
      g.globalAlpha = mask.opacity;
      g.fillStyle = "#fff";
      g.fillRect(0, 0, width, height);
      g.globalAlpha = 1;
      g.globalCompositeOperation = "destination-out";
    } else g.globalAlpha = mask.opacity;
    if (blur > 0.3) g.filter = `blur(${blur.toFixed(2)}px)`;
    traceMask(g, mask.shape, points, width, height);
    g.fillStyle = "#fff";
    g.fill();
    acc.globalCompositeOperation = index === 0 || mask.mode === "add" ? "source-over" : mask.mode === "subtract" ? "destination-out" : "destination-in";
    acc.drawImage(one, 0, 0);
  });
  acc.globalCompositeOperation = "source-over";
  return all;
}

// ---- Drawing. ----

export interface DrawOptions {
  /** The opacity to draw with: keyframes times fades times a transition. */
  alpha: number;
  /** Shown where the picture has not come yet. */
  placeholder?: string;
}

/** Draws one clip's picture on a canvas whose context is in CSS pixels. */
export function drawClipPicture(
  g: CanvasRenderingContext2D,
  picture: CanvasImageSource | null,
  pictureWidth: number,
  pictureHeight: number,
  clip: TimelineClip,
  item: MediaItem | undefined,
  project: VideoProject,
  box: FrameBox,
  seconds: number,
  options: DrawOptions,
): void {
  if (options.alpha <= 0.002) return;
  const state = clipStateAt(clip, seconds);
  const geo = geometryOf(item, project);
  const cw = Math.max(0, geo.srcW - state.cropLeft - state.cropRight);
  const ch = Math.max(0, geo.srcH - state.cropTop - state.cropBottom);
  if (cw <= 0 || ch <= 0) return;
  const masked = (clip.masks ?? []).some((mask) => mask.enabled);
  const flat = !state.rotateX && !state.rotateY;
  // The picture to place: the source itself, or the source cropped and masked.
  let image: CanvasImageSource | null = picture;
  let iw = pictureWidth || geo.srcW;
  let ih = pictureHeight || geo.srcH;
  if (masked || !flat) {
    const width = Math.max(2, Math.min(1600, Math.round(iw)));
    const height = Math.max(2, Math.round((width * geo.srcH) / geo.srcW));
    const bx = width / geo.srcW;
    const [layer, lg] = scratch("layer", width, height);
    if (picture) lg.drawImage(picture, (state.cropLeft / geo.srcW) * iw, (state.cropTop / geo.srcH) * ih, (cw / geo.srcW) * iw, (ch / geo.srcH) * ih, state.cropLeft * bx, state.cropTop * bx, cw * bx, ch * bx);
    else {
      lg.fillStyle = options.placeholder ?? "#151a22";
      lg.fillRect(state.cropLeft * bx, state.cropTop * bx, cw * bx, ch * bx);
    }
    if (masked) {
      // Feather in frame pixels becomes layer pixels.
      const featherScale = bx / (geo.fit * state.scale);
      const alpha = maskAlpha(clip.masks ?? [], seconds, width, height, featherScale);
      if (alpha) {
        lg.globalCompositeOperation = "destination-in";
        lg.drawImage(alpha, 0, 0);
        lg.globalCompositeOperation = "source-over";
      }
    }
    image = layer;
    iw = width;
    ih = height;
  }
  g.save();
  g.globalAlpha = Math.min(1, options.alpha);
  if (flat) {
    const unit = geo.fit * state.scale * box.k;
    g.translate(box.x + (project.width / 2 + state.x * project.width) * box.k, box.y + (project.height / 2 + state.y * project.height) * box.k);
    g.rotate((state.rotation * Math.PI) / 180);
    g.scale(unit, unit);
    const left = -geo.srcW / 2 + state.cropLeft;
    const top = -geo.srcH / 2 + state.cropTop;
    if (image) {
      const bx = iw / geo.srcW;
      const by = ih / geo.srcH;
      g.drawImage(image, state.cropLeft * bx, state.cropTop * by, cw * bx, ch * by, left, top, cw, ch);
    } else {
      g.fillStyle = options.placeholder ?? "#151a22";
      g.fillRect(left, top, cw, ch);
    }
    g.restore();
    return;
  }
  drawWarped(g, image!, iw / geo.srcW, (sx, sy) => mapPoint(state, geo, project, box, sx, sy), state.cropLeft, state.cropTop, cw, ch);
  g.restore();
}

const CELLS = 16;
/** Cells with a corner this near (or behind) the camera are left out: the near plane. */
const NEAR = 0.03;

/** Draws the part (x, y, w, h) of an image (in source pixels) through a mapping, as textured triangles. */
function drawWarped(g: CanvasRenderingContext2D, image: CanvasImageSource, per: number, map: (sx: number, sy: number) => { x: number; y: number; w: number }, x: number, y: number, w: number, h: number): void {
  const grid: { x: number; y: number; w: number }[][] = [];
  for (let row = 0; row <= CELLS; row++) {
    const line: { x: number; y: number; w: number }[] = [];
    for (let column = 0; column <= CELLS; column++) line.push(map(x + (w * column) / CELLS, y + (h * row) / CELLS));
    grid.push(line);
  }
  for (let row = 0; row < CELLS; row++) {
    for (let column = 0; column < CELLS; column++) {
      const u0 = (x + (w * column) / CELLS) * per;
      const u1 = (x + (w * (column + 1)) / CELLS) * per;
      const v0 = (y + (h * row) / CELLS) * per;
      const v1 = (y + (h * (row + 1)) / CELLS) * per;
      const a = grid[row]![column]!;
      const b = grid[row]![column + 1]!;
      const c = grid[row + 1]![column + 1]!;
      const d = grid[row + 1]![column]!;
      // Past the near plane: no cell, so nothing explodes; the back face draws mirrored by itself.
      if (a.w <= NEAR || b.w <= NEAR || c.w <= NEAR || d.w <= NEAR) continue;
      triangle(g, image, [u0, v0, u1, v0, u1, v1], [a, b, c], [u0, v0, u1 - u0, v1 - v0]);
      triangle(g, image, [u0, v0, u1, v1, u0, v1], [a, c, d], [u0, v0, u1 - u0, v1 - v0]);
    }
  }
}

/** One textured triangle: the affine map of three image points onto three canvas points. */
function triangle(g: CanvasRenderingContext2D, image: CanvasImageSource, uv: number[], to: { x: number; y: number }[], cell: number[]): void {
  const [u0, v0, u1, v1, u2, v2] = uv as [number, number, number, number, number, number];
  const [p0, p1, p2] = to as [{ x: number; y: number }, { x: number; y: number }, { x: number; y: number }];
  const denom = u0 * (v2 - v1) - u1 * v2 + u2 * v1 + (u1 - u2) * v0;
  if (Math.abs(denom) < 1e-9) return;
  const m11 = -(v0 * (p2.x - p1.x) - v1 * p2.x + v2 * p1.x + (v1 - v2) * p0.x) / denom;
  const m12 = (v1 * p2.y + v0 * (p1.y - p2.y) - v2 * p1.y + (v2 - v1) * p0.y) / denom;
  const m21 = (u0 * (p2.x - p1.x) - u1 * p2.x + u2 * p1.x + (u1 - u2) * p0.x) / denom;
  const m22 = -(u1 * p2.y + u0 * (p1.y - p2.y) - u2 * p1.y + (u2 - u1) * p0.y) / denom;
  const dx = (u0 * (v2 * p1.x - v1 * p2.x) + v0 * (u1 * p2.x - u2 * p1.x) + (u2 * v1 - u1 * v2) * p0.x) / denom;
  const dy = (u0 * (v2 * p1.y - v1 * p2.y) + v0 * (u1 * p2.y - u2 * p1.y) + (u2 * v1 - u1 * v2) * p0.y) / denom;
  // The clip grows a little past each edge, so the cells meet without seams.
  const cx = (p0.x + p1.x + p2.x) / 3;
  const cy = (p0.y + p1.y + p2.y) / 3;
  const grow = (point: { x: number; y: number }) => {
    const length = Math.hypot(point.x - cx, point.y - cy) || 1;
    return [point.x + ((point.x - cx) / length) * 0.4, point.y + ((point.y - cy) / length) * 0.4] as const;
  };
  g.save();
  g.beginPath();
  g.moveTo(...grow(p0));
  g.lineTo(...grow(p1));
  g.lineTo(...grow(p2));
  g.closePath();
  g.clip();
  g.transform(m11, m12, m21, m22, dx, dy);
  const [sx, sy, sw, sh] = cell as [number, number, number, number];
  g.drawImage(image, Math.max(0, sx - 1), Math.max(0, sy - 1), sw + 2, sh + 2, Math.max(0, sx - 1), Math.max(0, sy - 1), sw + 2, sh + 2);
  g.restore();
}

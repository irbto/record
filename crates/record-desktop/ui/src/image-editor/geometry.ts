import { FONT, LINE_HEIGHT, isBox } from "./model";
import type { Frame, Point, Rect, Shape, Style } from "./model";

// ---------------------------------------------------------------- geometry

export const rotate = (p: Point, angle: number): Point => {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: p.x * cos - p.y * sin, y: p.x * sin + p.y * cos };
};
export const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
export const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function segmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const t = length ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / length, 0, 1) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

export function normalize(r: Rect): Rect {
  return {
    x: Math.min(r.x, r.x + r.w),
    y: Math.min(r.y, r.y + r.h),
    w: Math.abs(r.w),
    h: Math.abs(r.h),
  };
}

export const intersects = (a: Rect, b: Rect) => a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;

export function union(rects: Rect[]): Rect | null {
  if (!rects.length) return null;
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const r of rects) {
    x0 = Math.min(x0, r.x);
    y0 = Math.min(y0, r.y);
    x1 = Math.max(x1, r.x + r.w);
    y1 = Math.max(y1, r.y + r.h);
  }
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}

/** Snaps the direction from `from` to `to` to steps of 45 degrees. */
export function snapAngle(from: Point, to: Point): Point {
  const angle = Math.round(Math.atan2(to.y - from.y, to.x - from.x) / (Math.PI / 4)) * (Math.PI / 4);
  const reach = distance(from, to);
  return { x: from.x + Math.cos(angle) * reach, y: from.y + Math.sin(angle) * reach };
}

const measure = document.createElement("canvas").getContext("2d")!;

/** Sets the box of a text or step shape from its content. */
export function layout(shape: Shape): void {
  if (shape.kind === "text") {
    measure.font = fontOf(shape);
    const lines = shape.text.split("\n");
    const pad = shape.fontSize * 0.25;
    const widest = Math.max(shape.fontSize * 0.5, ...lines.map((line) => measure.measureText(line).width));
    shape.w = widest + pad * 2;
    shape.h = lines.length * shape.fontSize * LINE_HEIGHT + pad * 2;
  } else if (shape.kind === "step") {
    const cx = shape.x + shape.w / 2;
    const cy = shape.y + shape.h / 2;
    const size = shape.fontSize * 1.7;
    shape.w = shape.h = size;
    shape.x = cx - size / 2;
    shape.y = cy - size / 2;
  }
}

export const fontOf = (shape: Style) => `${shape.bold ? 700 : 400} ${shape.fontSize}px ${FONT}`;

export function frameOf(shape: Shape): Frame {
  return { cx: shape.x + shape.w / 2, cy: shape.y + shape.h / 2, w: shape.w, h: shape.h, rot: shape.rot };
}

/** The upright bounds of a shape in image space, with its stroke. */
export function boundsOf(shape: Shape): Rect {
  if (isBox(shape.kind)) {
    const f = frameOf(shape);
    const pad = shape.kind === "rect" || shape.kind === "ellipse" ? shape.width / 2 : 0;
    const corners = [
      { x: -f.w / 2 - pad, y: -f.h / 2 - pad },
      { x: f.w / 2 + pad, y: -f.h / 2 - pad },
      { x: f.w / 2 + pad, y: f.h / 2 + pad },
      { x: -f.w / 2 - pad, y: f.h / 2 + pad },
    ].map((corner) => rotate(corner, f.rot));
    const xs = corners.map((c) => c.x + f.cx);
    const ys = corners.map((c) => c.y + f.cy);
    return { x: Math.min(...xs), y: Math.min(...ys), w: Math.max(...xs) - Math.min(...xs), h: Math.max(...ys) - Math.min(...ys) };
  }
  const pad = shape.kind === "arrow" ? arrowHead(shape) / 2 : shape.width / 2;
  const r = union(shape.pts.map((p) => ({ x: p.x, y: p.y, w: 0, h: 0 }))) ?? { x: 0, y: 0, w: 0, h: 0 };
  return { x: r.x - pad, y: r.y - pad, w: r.w + pad * 2, h: r.h + pad * 2 };
}

export const arrowHead = (shape: Shape) => Math.max(12, shape.width * 3.6);

/** Reports whether an image point touches a shape, within `tol` image pixels. */
export function hits(shape: Shape, p: Point, tol: number): boolean {
  if (isBox(shape.kind)) {
    const f = frameOf(shape);
    const local = rotate({ x: p.x - f.cx, y: p.y - f.cy }, -f.rot);
    const hw = f.w / 2;
    const hh = f.h / 2;
    if (shape.kind === "step") return Math.hypot(local.x, local.y) <= hw + tol;
    if (shape.kind === "ellipse") {
      const outer = shape.width / 2 + tol;
      const inOuter = (local.x / (hw + outer)) ** 2 + (local.y / (hh + outer)) ** 2 <= 1;
      if (!inOuter) return false;
      if (shape.fill) return true;
      const ix = hw - outer;
      const iy = hh - outer;
      return ix <= 0 || iy <= 0 || (local.x / ix) ** 2 + (local.y / iy) ** 2 >= 1;
    }
    const outer = (shape.kind === "rect" ? shape.width / 2 : 0) + tol;
    const inOuter = Math.abs(local.x) <= hw + outer && Math.abs(local.y) <= hh + outer;
    if (!inOuter) return false;
    if (shape.kind !== "rect" || shape.fill) return true;
    return Math.abs(local.x) >= hw - outer || Math.abs(local.y) >= hh - outer;
  }
  const reach = (shape.kind === "arrow" ? Math.max(shape.width / 2, arrowHead(shape) * 0.35) : shape.width / 2) + tol;
  const pts = shape.pts;
  if (pts.length === 1) return distance(p, pts[0]!) <= reach;
  for (let i = 1; i < pts.length; i++) if (segmentDistance(p, pts[i - 1]!, pts[i]!) <= reach) return true;
  return false;
}

/** Scales a copy of a shape by a map of image points. */
export function mapped(orig: Shape, map: (p: Point) => Point, sx: number, sy: number): Shape {
  const shape = structuredClone(orig);
  const average = Math.sqrt(Math.abs(sx * sy)) || 1;
  if (isBox(shape.kind)) {
    const c = map({ x: orig.x + orig.w / 2, y: orig.y + orig.h / 2 });
    if (shape.kind === "text" || shape.kind === "step") {
      shape.fontSize = Math.max(4, orig.fontSize * average);
      layout(shape);
    } else {
      shape.w = orig.w * Math.abs(sx);
      shape.h = orig.h * Math.abs(sy);
      shape.width = orig.width * average;
    }
    shape.x = c.x - shape.w / 2;
    shape.y = c.y - shape.h / 2;
  } else {
    shape.pts = orig.pts.map(map);
    shape.width = orig.width * average;
  }
  if (orig.mask) {
    const a = map({ x: orig.mask.x, y: orig.mask.y });
    const b = map({ x: orig.mask.x + orig.mask.w, y: orig.mask.y + orig.mask.h });
    shape.mask = { ...orig.mask, ...normalize({ x: a.x, y: a.y, w: b.x - a.x, h: b.y - a.y }), feather: orig.mask.feather * average };
  }
  return shape;
}

/** Moves a shape and its mask by an offset from a kept copy. */
export function shifted(shape: Shape, orig: Shape, dx: number, dy: number): void {
  shape.x = orig.x + dx;
  shape.y = orig.y + dy;
  shape.pts = orig.pts.map((q) => ({ x: q.x + dx, y: q.y + dy }));
  if (orig.mask && shape.mask) {
    shape.mask.x = orig.mask.x + dx;
    shape.mask.y = orig.mask.y + dy;
  }
}

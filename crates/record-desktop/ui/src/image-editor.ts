// The image editor: a full-window overlay that edits one saved screenshot.
//
// The picture stays a bitmap, and every mark on it stays a vector object in
// a list above it until the picture is saved. Saving flattens the list into
// the bitmap at full resolution and writes it in the format of the file.
//
// Everything is drawn in image space. One transform (zoom, pan, and the
// device pixel ratio) takes image space to the screen, and the same numbers
// take a pointer back, so what is hit is what is drawn.

import { desktopBridge } from "./bridge";
import { demoBridge } from "./demo";
import type { Bridge } from "./types";

export interface ImageEditorOptions {
  /** Called with the written path after a save. */
  onSaved(path: string): void;
  /** Shows a short message in the program. */
  say(text: string, tone?: "" | "good" | "bad"): void;
  /** The bridge of the program. A bridge of its own is made when absent. */
  bridge?: Bridge;
}

// ---------------------------------------------------------------- model

type Kind = "rect" | "ellipse" | "line" | "arrow" | "pen" | "highlight" | "text" | "step" | "blur";
type ToolId = "select" | Kind | "crop" | "eyedropper" | "hand" | "zoom";
type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "rot" | "p0" | "p1";

interface Point {
  x: number;
  y: number;
}

interface Style {
  stroke: string;
  /** Empty for no fill. */
  fill: string;
  width: number;
  opacity: number;
  radius: number;
  fontSize: number;
  bold: boolean;
  blur: "pixelate" | "blur";
  strength: number;
  /** How the layer mixes with what lies under it. */
  blend: Blend;
}

type Blend = GlobalCompositeOperation;

const BLENDS: [Blend, string][] = [
  ["source-over", "Normal"],
  ["multiply", "Multiply"],
  ["screen", "Screen"],
  ["overlay", "Overlay"],
  ["darken", "Darken"],
  ["lighten", "Lighten"],
  ["color-dodge", "Color dodge"],
  ["color-burn", "Color burn"],
  ["hard-light", "Hard light"],
  ["soft-light", "Soft light"],
  ["difference", "Difference"],
  ["exclusion", "Exclusion"],
  ["hue", "Hue"],
  ["saturation", "Saturation"],
  ["color", "Color"],
  ["luminosity", "Luminosity"],
];
const blendName = (blend: Blend) => BLENDS.find(([value]) => value === blend)?.[1] ?? "Normal";

type FilterKind = "blur" | "shadow" | "glow" | "brightness" | "contrast" | "saturate" | "hue" | "grayscale" | "sepia" | "invert" | "pixelate" | "noise";

/** One non-destructive filter of a layer. `amount` is the main value of its kind. */
interface Filter {
  id: number;
  kind: FilterKind;
  on: boolean;
  amount: number;
  dx: number;
  dy: number;
  /** The colour of a shadow or glow, #rrggbb or #rrggbbaa. */
  color: string;
}

const FILTERS: Record<FilterKind, { label: string; min: number; max: number; step: number; value: number; unit: string }> = {
  blur: { label: "Blur", min: 0, max: 100, step: 0.5, value: 4, unit: "px" },
  shadow: { label: "Drop shadow", min: 0, max: 100, step: 1, value: 10, unit: "px" },
  glow: { label: "Outer glow", min: 0, max: 100, step: 1, value: 10, unit: "px" },
  brightness: { label: "Brightness", min: 0, max: 300, step: 1, value: 130, unit: "%" },
  contrast: { label: "Contrast", min: 0, max: 300, step: 1, value: 130, unit: "%" },
  saturate: { label: "Saturation", min: 0, max: 300, step: 1, value: 160, unit: "%" },
  hue: { label: "Hue rotate", min: -180, max: 180, step: 1, value: 90, unit: "°" },
  grayscale: { label: "Grayscale", min: 0, max: 100, step: 1, value: 100, unit: "%" },
  sepia: { label: "Sepia", min: 0, max: 100, step: 1, value: 100, unit: "%" },
  invert: { label: "Invert", min: 0, max: 100, step: 1, value: 100, unit: "%" },
  pixelate: { label: "Pixelate", min: 2, max: 64, step: 1, value: 8, unit: "px" },
  noise: { label: "Noise", min: 0, max: 100, step: 1, value: 20, unit: "%" },
};
const FILTER_KINDS = Object.keys(FILTERS) as FilterKind[];

/** A shape mask in image space. It moves with its layer. */
interface Mask {
  kind: "rect" | "ellipse";
  x: number;
  y: number;
  w: number;
  h: number;
  feather: number;
  inverted: boolean;
  enabled: boolean;
}

/** One change of the bitmap, kept as a recipe so history needs no copies. */
type BaseOp =
  | { op: "crop"; x: number; y: number; w: number; h: number }
  | { op: "turn"; dir: 1 | -1 }
  | { op: "flip"; horizontal: boolean }
  | { op: "resize"; w: number; h: number }
  | { op: "canvas"; w: number; h: number; ox: number; oy: number; color: string };

interface Shape extends Style {
  id: number;
  kind: Kind;
  name: string;
  /** The box of a box shape, before its rotation about the box centre. */
  x: number;
  y: number;
  w: number;
  h: number;
  rot: number;
  /** The points of a path shape, in image space. */
  pts: Point[];
  text: string;
  num: number;
  hidden: boolean;
  locked: boolean;
  filters: Filter[];
  mask: Mask | null;
  /** The group the shape belongs to, 0 for none. */
  group: number;
}

/** A box in image space that turns by `rot` about its centre. */
interface Frame {
  cx: number;
  cy: number;
  w: number;
  h: number;
  rot: number;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface Adjust {
  brightness: number;
  contrast: number;
  saturation: number;
}

interface Snap {
  shapes: Shape[];
  ops: BaseOp[];
  adjust: Adjust;
  bgFilters: Filter[];
  version: number;
}

const BOX_KINDS: ReadonlySet<Kind> = new Set(["rect", "ellipse", "text", "step", "blur"]);
const isBox = (kind: Kind) => BOX_KINDS.has(kind);

const FONT = `"Segoe UI", system-ui, -apple-system, sans-serif`;
const LINE_HEIGHT = 1.25;
const HANDLE = 4.5;
const ROT_REACH = 26;
const TOLERANCE = 5;

const COLORS = ["#f74b67", "#f4b749", "#ffe14d", "#48d693", "#41d6e0", "#3b82f6", "#ac7aff", "#ffffff", "#7e8b9e", "#0c0c0c"];

const LABELS: Record<Kind, string> = {
  rect: "Rectangle",
  ellipse: "Ellipse",
  line: "Line",
  arrow: "Arrow",
  pen: "Pen",
  highlight: "Highlight",
  text: "Text",
  step: "Step",
  blur: "Redact",
};

const base = (stroke: string, width: number): Style => ({
  stroke,
  fill: "",
  width,
  opacity: 1,
  radius: 4,
  fontSize: 28,
  bold: true,
  blur: "pixelate",
  strength: 12,
  blend: "source-over",
});

const STYLE_KEYS: (keyof Style)[] = ["stroke", "fill", "width", "opacity", "radius", "fontSize", "bold", "blur", "strength", "blend"];
const STYLE_LABELS: Record<keyof Style, string> = {
  stroke: "Stroke colour",
  fill: "Fill colour",
  width: "Stroke width",
  opacity: "Opacity",
  radius: "Corners",
  fontSize: "Font size",
  bold: "Bold",
  blur: "Redact mode",
  strength: "Redact strength",
  blend: "Blend mode",
};

function defaultStyles(): Record<Kind, Style> {
  return {
    rect: base("#f74b67", 4),
    ellipse: base("#f74b67", 4),
    line: base("#f74b67", 4),
    arrow: base("#f74b67", 5),
    pen: base("#f74b67", 4),
    highlight: { ...base("#ffe14d", 22), blend: "multiply" },
    text: { ...base("#f74b67", 0), radius: 6 },
    step: { ...base("#f74b67", 0), fontSize: 22 },
    blur: base("#000000", 0),
  };
}

// ---------------------------------------------------------------- tools

interface ToolInfo {
  id: ToolId;
  label: string;
  key: string;
  icon: string;
  hint: string;
}

const svg = (d: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${d}"/></svg>`;

const ICONS = {
  select: svg("M4 2v11l3-3 2 4.5 1.6-.7-2-4.4H13z"),
  rect: svg("M2.5 3.5h11v9h-11z"),
  ellipse: svg("M8 3c3.3 0 5.5 2.2 5.5 5S11.3 13 8 13 2.5 10.8 2.5 8 4.7 3 8 3z"),
  line: svg("M3 13L13 3"),
  arrow: svg("M3 13L13 3M7.5 3H13v5.5"),
  pen: svg("M2.5 13.5c2-4 3.5-1 5.5-4s2.5-5.5 5.5-6.5"),
  highlight: svg("M5 11.5l6.5-6.5 2 2-6.5 6.5H5zM2 14.5h5"),
  text: svg("M3 3.5h10M8 3.5v9.5M6 13h4"),
  step: svg("M8 2.5a5.5 5.5 0 1 1 0 11 5.5 5.5 0 0 1 0-11zM7 6.2l1.3-1V11"),
  blur: svg("M2.5 2.5h11v11h-11zM6.2 2.5v11M9.8 2.5v11M2.5 6.2h11M2.5 9.8h11"),
  crop: svg("M4 1v11h11M1 4h11v11"),
  eyedropper: svg("M10.5 2l3.5 3.5-1.6 1.6-3.5-3.5zM9.6 5.4l-6 6V13h1.6l6-6"),
  hand: svg("M5 9V4.5a1 1 0 0 1 2 0V8M7 8V3.5a1 1 0 0 1 2 0V8M9 8V4.5a1 1 0 0 1 2 0V9M11 9V6.5a1 1 0 0 1 2 0V10c0 3-2 4.5-4.5 4.5S4.5 13 3.5 11l-1-2.5a1 1 0 0 1 1.8-.8L5 9"),
  zoom: svg("M7 2.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM10.3 10.3L14 14M5 7h4M7 5v4"),
  undo: svg("M5 3.5L2 6.5l3 3M2 6.5h7.5a3.5 3.5 0 0 1 0 7H7"),
  redo: svg("M11 3.5l3 3-3 3M14 6.5H6.5a3.5 3.5 0 0 0 0 7H9"),
  minus: svg("M3.5 8h9"),
  plus: svg("M3.5 8h9M8 3.5v9"),
  eye: svg("M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM8 6a2 2 0 1 1 0 4 2 2 0 0 1 0-4z"),
  eyeOff: svg("M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8zM2.5 2.5l11 11"),
  lock: svg("M4 7.5h8v6H4zM5.5 7.5V5a2.5 2.5 0 0 1 5 0v2.5"),
  unlock: svg("M4 7.5h8v6H4zM5.5 7.5V5a2.5 2.5 0 0 1 5 0"),
  trash: svg("M3 4h10M6 4V2h4v2M4 4l1 10h6l1-10"),
  turnLeft: svg("M2.5 2.5v4h4M3 6.5A5.5 5.5 0 1 1 4.5 11.5"),
  turnRight: svg("M13.5 2.5v4h-4M13 6.5A5.5 5.5 0 1 0 11.5 11.5"),
  flipH: svg("M8 1.5v13M6 4.5L2 12h4zM10 4.5l4 7.5h-4z"),
  flipV: svg("M1.5 8h13M4.5 6L12 2v4zM4.5 10l7.5 4v-4z"),
  alignLeft: svg("M2.5 2v12M4.5 4h8v3h-8zM4.5 9h5v3h-5z"),
  alignCenter: svg("M8 2v12M3.5 4h9v3h-9zM5 9h6v3H5z"),
  alignRight: svg("M13.5 2v12M3.5 4h8v3h-8zM6.5 9h5v3h-5z"),
  alignTop: svg("M2 2.5h12M4 4.5v8h3v-8zM9 4.5v5h3v-5z"),
  alignMiddle: svg("M2 8h12M4 3.5v9h3v-9zM9 5v6h3V5z"),
  alignBottom: svg("M2 13.5h12M4 3.5v8h3v-8zM9 6.5v5h3v-5z"),
  forward: svg("M3 6.5h7v7H3zM6 6.5V2.5h7.5V10H10"),
  backward: svg("M6 2.5h7.5V10H6zM6 6.5H2.5v7H10V10"),
  link: svg("M6.5 9.5l3-3M7 4.5l1.5-1.5a2.5 2.5 0 0 1 3.5 3.5L10.5 8M9 11.5L7.5 13A2.5 2.5 0 0 1 4 9.5L5.5 8"),
  open: svg("M2.5 3.5h11v9h-11zM2.5 10.5l3.5-3 3 2.5 2-1.5 2.5 2"),
  move: svg("M8 1.5v13M1.5 8h13M8 1.5L6.3 3.2M8 1.5l1.7 1.7M8 14.5l-1.7-1.7M8 14.5l1.7-1.7M1.5 8l1.7-1.7M1.5 8l1.7 1.7M14.5 8l-1.7-1.7M14.5 8l-1.7 1.7"),
  resize: svg("M2.5 9.5v4h4M13.5 6.5v-4h-4M2.5 13.5l5-5M13.5 2.5l-5 5"),
  rotate: svg("M13 8a5 5 0 1 1-1.5-3.6M13 2.5v2.5h-2.5"),
  mask: svg("M2.5 2.5h11v11h-11zM8 5a3 3 0 1 1 0 6 3 3 0 0 1 0-6z"),
  fx: svg("M6.5 13.5l1.5-11h3.5M5.5 7h4.5M10 9.5l3.5 4M13.5 9.5l-3.5 4"),
  blend: svg("M6 3a4 4 0 1 1 0 8 4 4 0 0 1 0-8zM10 5a4 4 0 1 1 0 8 4 4 0 0 1 0-8z"),
  group: svg("M2 2h3M11 2h3v3M14 11v3h-3M5 14H2v-3M2 2v3M4.5 4.5h4v4h-4zM7.5 7.5h4v4h-4z"),
  style: svg("M10 2.5l3.5 3.5-6 6H4v-3.5zM2 14.5h12"),
  adjust: svg("M8 4.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7zM8 1v1.5M8 13.5V15M1 8h1.5M13.5 8H15M3 3l1 1M12 12l1 1M3 13l1-1M12 4l1-1"),
  duplicate: svg("M5.5 5.5h8v8h-8zM10.5 5.5v-3h-8v8h3"),
  paste: svg("M5 3H3.5v11h9V3H11M6 2h4v2H6z"),
  rename: svg("M2.5 5.5h11v5h-11zM9 3.5v9M7.5 3.5h3M7.5 12.5h3"),
  check: svg("M3 8.5l3 3 7-7"),
  chevron: svg("M6 3.5l4.5 4.5L6 12.5"),
  history: svg("M2.5 8a5.5 5.5 0 1 0 1.7-4M2.5 2.5V5H5M8 5v3.5l2.5 1.5"),
};

type IconKey = keyof typeof ICONS;

const TOOLS: ToolInfo[] = [
  { id: "select", label: "Select", key: "V", icon: ICONS.select, hint: "Click or drag a box to select. Shift adds, Alt-drag duplicates, arrows nudge." },
  { id: "rect", label: "Rectangle", key: "M", icon: ICONS.rect, hint: "Drag to draw. Shift for a square, Alt from the centre." },
  { id: "ellipse", label: "Ellipse", key: "L", icon: ICONS.ellipse, hint: "Drag to draw. Shift for a circle, Alt from the centre." },
  { id: "line", label: "Line", key: "\\", icon: ICONS.line, hint: "Drag to draw. Shift keeps 45° steps." },
  { id: "arrow", label: "Arrow", key: "A", icon: ICONS.arrow, hint: "Drag from the tail to the head. Shift keeps 45° steps." },
  { id: "pen", label: "Pen", key: "P", icon: ICONS.pen, hint: "Drag to draw freehand. [ and ] change the width." },
  { id: "highlight", label: "Highlighter", key: "Y", icon: ICONS.highlight, hint: "Drag to mark. Shift draws a straight stroke." },
  { id: "text", label: "Text", key: "T", icon: ICONS.text, hint: "Click to type. Enter finishes, Shift+Enter starts a new line." },
  { id: "step", label: "Step marker", key: "N", icon: ICONS.step, hint: "Click to place the next number." },
  { id: "blur", label: "Redact", key: "R", icon: ICONS.blur, hint: "Drag over what to hide. Pixelate or blur in Properties." },
  { id: "crop", label: "Crop", key: "C", icon: ICONS.crop, hint: "Drag the area to keep. Enter applies, Esc cancels." },
  { id: "eyedropper", label: "Eyedropper", key: "I", icon: ICONS.eyedropper, hint: "Click to take the stroke color. Alt-click takes the fill." },
  { id: "hand", label: "Hand", key: "H", icon: ICONS.hand, hint: "Drag to pan. Space or the middle button pans from any tool." },
  { id: "zoom", label: "Zoom", key: "Z", icon: ICONS.zoom, hint: "Click to zoom in, Alt-click to zoom out. The wheel zooms anywhere." },
];

const TOOL_KEYS = new Map(TOOLS.map((tool) => [tool.key.toLowerCase(), tool.id]));

// ---------------------------------------------------------------- geometry

const rotate = (p: Point, angle: number): Point => {
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  return { x: p.x * cos - p.y * sin, y: p.x * sin + p.y * cos };
};
const clamp = (value: number, low: number, high: number) => Math.min(high, Math.max(low, value));
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);

function segmentDistance(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const length = dx * dx + dy * dy;
  const t = length ? clamp(((p.x - a.x) * dx + (p.y - a.y) * dy) / length, 0, 1) : 0;
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function normalize(r: Rect): Rect {
  return {
    x: Math.min(r.x, r.x + r.w),
    y: Math.min(r.y, r.y + r.h),
    w: Math.abs(r.w),
    h: Math.abs(r.h),
  };
}

const intersects = (a: Rect, b: Rect) => a.x <= b.x + b.w && b.x <= a.x + a.w && a.y <= b.y + b.h && b.y <= a.y + a.h;

function union(rects: Rect[]): Rect | null {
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
function snapAngle(from: Point, to: Point): Point {
  const angle = Math.round(Math.atan2(to.y - from.y, to.x - from.x) / (Math.PI / 4)) * (Math.PI / 4);
  const reach = distance(from, to);
  return { x: from.x + Math.cos(angle) * reach, y: from.y + Math.sin(angle) * reach };
}

const measure = document.createElement("canvas").getContext("2d")!;

/** Sets the box of a text or step shape from its content. */
function layout(shape: Shape): void {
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

const fontOf = (shape: Style) => `${shape.bold ? 700 : 400} ${shape.fontSize}px ${FONT}`;

function frameOf(shape: Shape): Frame {
  return { cx: shape.x + shape.w / 2, cy: shape.y + shape.h / 2, w: shape.w, h: shape.h, rot: shape.rot };
}

/** The upright bounds of a shape in image space, with its stroke. */
function boundsOf(shape: Shape): Rect {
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

const arrowHead = (shape: Shape) => Math.max(12, shape.width * 3.6);

/** Reports whether an image point touches a shape, within `tol` image pixels. */
function hits(shape: Shape, p: Point, tol: number): boolean {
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
function mapped(orig: Shape, map: (p: Point) => Point, sx: number, sy: number): Shape {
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
function shifted(shape: Shape, orig: Shape, dx: number, dy: number): void {
  shape.x = orig.x + dx;
  shape.y = orig.y + dy;
  shape.pts = orig.pts.map((q) => ({ x: q.x + dx, y: q.y + dy }));
  if (orig.mask && shape.mask) {
    shape.mask.x = orig.mask.x + dx;
    shape.mask.y = orig.mask.y + dy;
  }
}

// ---------------------------------------------------------------- canvases and filters

function blank(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, w);
  canvas.height = Math.max(1, h);
  const c = canvas.getContext("2d")!;
  c.imageSmoothingQuality = "high";
  return [canvas, c];
}

/** A colour as #rrggbb and an alpha from 0 to 1. */
function splitColor(color: string): { hex: string; alpha: number } {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color);
  if (!m) return { hex: "#000000", alpha: 1 };
  return { hex: `#${m[1]!.toLowerCase()}`, alpha: m[2] ? parseInt(m[2], 16) / 255 : 1 };
}

function hexToHsv(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1, 7), 16) || 0;
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return [(h * 60 + 360) % 360, max ? d / max : 0, max];
}

function hsvToHex(h: number, s: number, v: number): string {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255);
  };
  return `#${[f(5), f(3), f(1)].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

/** Colours chosen lately in the picker, newest first. They last while the program runs. */
const recentColors: string[] = [];

function joinColor(hex: string, alpha: number): string {
  const a = Math.round(clamp(alpha, 0, 1) * 255);
  return a >= 255 ? hex : `${hex}${a.toString(16).padStart(2, "0")}`;
}

/** How far a filter reaches past what it is given, in pixels. */
function filterReach(f: Filter): number {
  if (!f.on) return 0;
  if (f.kind === "blur") return f.amount * 2.5;
  if (f.kind === "shadow") return Math.max(Math.abs(f.dx), Math.abs(f.dy)) + f.amount * 2;
  if (f.kind === "glow") return f.amount * 2.5;
  return 0;
}

function filterCss(f: Filter): string {
  const a = f.amount;
  switch (f.kind) {
    case "blur":
      return `blur(${a / 2}px)`;
    case "shadow":
      return `drop-shadow(${f.dx}px ${f.dy}px ${a / 2}px ${f.color})`;
    case "glow":
      return `drop-shadow(0 0 ${a / 2}px ${f.color}) drop-shadow(0 0 ${a / 4}px ${f.color})`;
    case "brightness":
      return `brightness(${a / 100})`;
    case "contrast":
      return `contrast(${a / 100})`;
    case "saturate":
      return `saturate(${a / 100})`;
    case "hue":
      return `hue-rotate(${a}deg)`;
    case "grayscale":
      return `grayscale(${a / 100})`;
    case "sepia":
      return `sepia(${a / 100})`;
    case "invert":
      return `invert(${a / 100})`;
    default:
      return "none";
  }
}

/** Runs one filter over a canvas and returns a new canvas of the same size. */
function applyFilter(src: HTMLCanvasElement, f: Filter, ox = 0, oy = 0): HTMLCanvasElement {
  const { width: w, height: h } = src;
  const [out, c] = blank(w, h);
  if (f.kind === "pixelate") {
    // Blocks keep to the grid of the picture, wherever the layer starts.
    const b = Math.max(2, Math.round(f.amount));
    const sx = ((ox % b) + b) % b;
    const sy = ((oy % b) + b) % b;
    const [small, s] = blank(Math.ceil((w + sx) / b), Math.ceil((h + sy) / b));
    s.scale(1 / b, 1 / b);
    s.drawImage(src, sx, sy);
    c.imageSmoothingEnabled = false;
    c.drawImage(small, -sx, -sy, small.width * b, small.height * b);
  } else if (f.kind === "noise") {
    c.drawImage(src, 0, 0);
    const image = c.getImageData(0, 0, w, h);
    const d = image.data;
    const amount = f.amount * 2.55;
    let seed = (f.id * 2654435761) >>> 0 || 1;
    for (let i = 0; i < d.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      if (!d[i + 3]) continue;
      const n = ((seed >>> 8) / 16777216 - 0.5) * 2 * amount;
      d[i] = d[i]! + n;
      d[i + 1] = d[i + 1]! + n;
      d[i + 2] = d[i + 2]! + n;
    }
    c.putImageData(image, 0, 0);
  } else {
    c.filter = filterCss(f);
    c.drawImage(src, 0, 0);
  }
  return out;
}

/** The alpha of a mask over a region of the picture. */
function maskCanvas(mask: Mask, x0: number, y0: number, w: number, h: number): HTMLCanvasElement {
  const [m, c] = blank(w, h);
  c.translate(-x0, -y0);
  if (mask.feather > 0) c.filter = `blur(${mask.feather / 2}px)`;
  c.fillStyle = "#fff";
  c.beginPath();
  if (mask.kind === "rect") c.rect(mask.x, mask.y, mask.w, mask.h);
  else c.ellipse(mask.x + mask.w / 2, mask.y + mask.h / 2, mask.w / 2, mask.h / 2, 0, 0, Math.PI * 2);
  c.fill();
  if (!mask.inverted) return m;
  const [inv, i] = blank(w, h);
  i.fillStyle = "#fff";
  i.fillRect(0, 0, w, h);
  i.globalCompositeOperation = "destination-out";
  i.drawImage(m, 0, 0);
  return inv;
}

function applyOp(src: HTMLCanvasElement, op: BaseOp): HTMLCanvasElement {
  const { width: w, height: h } = src;
  switch (op.op) {
    case "crop": {
      const [next, c] = blank(op.w, op.h);
      c.drawImage(src, -op.x, -op.y);
      return next;
    }
    case "turn": {
      const [next, c] = blank(h, w);
      if (op.dir > 0) {
        c.translate(h, 0);
        c.rotate(Math.PI / 2);
      } else {
        c.translate(0, w);
        c.rotate(-Math.PI / 2);
      }
      c.drawImage(src, 0, 0);
      return next;
    }
    case "flip": {
      const [next, c] = blank(w, h);
      if (op.horizontal) c.setTransform(-1, 0, 0, 1, w, 0);
      else c.setTransform(1, 0, 0, -1, 0, h);
      c.drawImage(src, 0, 0);
      return next;
    }
    case "resize": {
      const [next, c] = blank(op.w, op.h);
      c.drawImage(src, 0, 0, op.w, op.h);
      return next;
    }
    case "canvas": {
      const [next, c] = blank(op.w, op.h);
      c.fillStyle = op.color;
      c.fillRect(0, 0, op.w, op.h);
      c.drawImage(src, op.ox, op.oy);
      return next;
    }
  }
}

// ---------------------------------------------------------------- painting

function luminance(hex: string): number {
  const value = parseInt(hex.slice(1, 7), 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function smoothPath(g: CanvasRenderingContext2D, pts: Point[]): void {
  const first = pts[0]!;
  g.moveTo(first.x, first.y);
  if (pts.length === 1) {
    g.lineTo(first.x + 0.01, first.y);
    return;
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i]!;
    const next = pts[i + 1]!;
    g.quadraticCurveTo(p.x, p.y, (p.x + next.x) / 2, (p.y + next.y) / 2);
  }
  const last = pts[pts.length - 1]!;
  g.lineTo(last.x, last.y);
}

const scratch = document.createElement("canvas");

/**
 * Draws one shape at full opacity on a context in image space. Opacity and
 * blending are applied when the layer is composited. Redaction reads what
 * lies under it from `source`, which is in image space.
 */
function paint(g: CanvasRenderingContext2D, shape: Shape, source: HTMLCanvasElement = g.canvas): void {
  g.save();
  g.globalAlpha = 1;
  g.lineCap = "round";
  g.lineJoin = "round";
  g.strokeStyle = shape.stroke;
  g.fillStyle = shape.fill || shape.stroke;
  g.lineWidth = shape.width;
  const f = frameOf(shape);
  if (isBox(shape.kind) && shape.kind !== "blur") {
    g.translate(f.cx, f.cy);
    g.rotate(f.rot);
  }
  switch (shape.kind) {
    case "rect": {
      g.beginPath();
      g.roundRect(-f.w / 2, -f.h / 2, f.w, f.h, Math.min(shape.radius, f.w / 2, f.h / 2));
      if (shape.fill) g.fill();
      if (shape.width > 0) g.stroke();
      break;
    }
    case "ellipse": {
      g.beginPath();
      g.ellipse(0, 0, f.w / 2, f.h / 2, 0, 0, Math.PI * 2);
      if (shape.fill) g.fill();
      if (shape.width > 0) g.stroke();
      break;
    }
    case "line":
    case "pen":
    case "highlight": {
      if (shape.kind === "highlight") g.lineCap = "square";
      g.beginPath();
      if (shape.kind === "line") {
        g.moveTo(shape.pts[0]!.x, shape.pts[0]!.y);
        g.lineTo(shape.pts[1]!.x, shape.pts[1]!.y);
      } else smoothPath(g, shape.pts);
      g.stroke();
      break;
    }
    case "arrow": {
      const [a, b] = shape.pts as [Point, Point];
      const reach = distance(a, b);
      const head = Math.min(arrowHead(shape), reach * 0.9);
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      const back = { x: b.x - Math.cos(angle) * head * 0.8, y: b.y - Math.sin(angle) * head * 0.8 };
      g.beginPath();
      g.moveTo(a.x, a.y);
      g.lineTo(back.x, back.y);
      g.stroke();
      g.fillStyle = shape.stroke;
      g.beginPath();
      const side = rotate({ x: -head, y: head * 0.5 }, angle);
      const other = rotate({ x: -head, y: -head * 0.5 }, angle);
      g.moveTo(b.x, b.y);
      g.lineTo(b.x + side.x, b.y + side.y);
      g.lineTo(b.x + other.x, b.y + other.y);
      g.closePath();
      g.fill();
      break;
    }
    case "text": {
      if (shape.fill) {
        g.fillStyle = shape.fill;
        g.beginPath();
        g.roundRect(-f.w / 2, -f.h / 2, f.w, f.h, Math.min(shape.radius, f.w / 2, f.h / 2));
        g.fill();
      }
      g.fillStyle = shape.stroke;
      g.font = fontOf(shape);
      g.textBaseline = "middle";
      const pad = shape.fontSize * 0.25;
      const line = shape.fontSize * LINE_HEIGHT;
      shape.text.split("\n").forEach((text, i) => g.fillText(text, -f.w / 2 + pad, -f.h / 2 + pad + line * i + line / 2));
      break;
    }
    case "step": {
      g.beginPath();
      g.arc(0, 0, f.w / 2, 0, Math.PI * 2);
      g.fillStyle = shape.stroke;
      g.fill();
      g.fillStyle = luminance(shape.stroke) > 0.6 ? "#0c0c0c" : "#ffffff";
      g.font = `700 ${shape.fontSize}px ${FONT}`;
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(String(shape.num), 0, shape.fontSize * 0.04);
      break;
    }
    case "blur": {
      const r = normalize({ x: shape.x, y: shape.y, w: shape.w, h: shape.h });
      const x = Math.floor(r.x);
      const y = Math.floor(r.y);
      const w = Math.ceil(r.w + r.x - x);
      const h = Math.ceil(r.h + r.y - y);
      if (w < 1 || h < 1) break;
      const block = Math.max(2, shape.strength);
      if (shape.blur === "pixelate") {
        scratch.width = Math.max(1, Math.ceil(w / block));
        scratch.height = Math.max(1, Math.ceil(h / block));
        const s = scratch.getContext("2d")!;
        s.imageSmoothingEnabled = true;
        s.drawImage(source, x, y, scratch.width * block, scratch.height * block, 0, 0, scratch.width, scratch.height);
        g.beginPath();
        g.rect(x, y, w, h);
        g.clip();
        g.imageSmoothingEnabled = false;
        g.drawImage(scratch, 0, 0, scratch.width, scratch.height, x, y, scratch.width * block, scratch.height * block);
      } else {
        const pad = block * 2;
        scratch.width = w + pad * 2;
        scratch.height = h + pad * 2;
        const s = scratch.getContext("2d")!;
        s.clearRect(0, 0, scratch.width, scratch.height);
        s.drawImage(source, x - pad, y - pad, w + pad * 2, h + pad * 2, 0, 0, w + pad * 2, h + pad * 2);
        g.beginPath();
        g.rect(x, y, w, h);
        g.clip();
        g.filter = `blur(${block / 2}px)`;
        g.drawImage(scratch, x - pad, y - pad);
      }
      break;
    }
  }
  g.restore();
}

// ---------------------------------------------------------------- dom helpers

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", html = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html) node.innerHTML = html;
  return node;
}

function button(className: string, html: string, title: string, onClick: (event: MouseEvent) => void): HTMLButtonElement {
  const node = el("button", className, html);
  node.type = "button";
  if (title) {
    node.title = title;
    // An icon button is named by its title; a text button keeps its text.
    const text = html.replace(/<[^>]*>/g, "").trim();
    if (!text || node.classList.contains("ie-tool")) node.setAttribute("aria-label", title.replace(/\s*\(.*\)$/, ""));
  }
  node.addEventListener("click", onClick);
  return node;
}

function box(title: string): { root: HTMLElement; body: HTMLElement } {
  const root = el("section", "ie-box");
  root.append(el("span", "ie-box-title", title));
  const body = el("div", "ie-box-body");
  root.append(body);
  return { root, body };
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

let open = false;
let fallbackBridge: Bridge | null = null;

// ---------------------------------------------------------------- editor

/** Opens the image editor over the program for one saved screenshot. */
export function openImageEditor(path: string, options: ImageEditorOptions): void {
  if (open) return;
  open = true;
  const bridge = options.bridge ?? (fallbackBridge ??= desktopBridge() ?? demoBridge());
  const say = options.say;
  const returnFocus = document.activeElement as HTMLElement | null;

  // ---- document state
  /** The picture as loaded. Every later bitmap is made from it by `ops`. */
  let original = document.createElement("canvas");
  let ops: BaseOp[] = [];
  let baseCanvas = original;
  /** Counts each new bitmap, so caches can tell them apart. */
  let baseId = 0;
  /** The last few bitmaps made from `ops`, newest last, so history jumps are quick. */
  const baseMemo = new Map<string, HTMLCanvasElement>();
  let shapes: Shape[] = [];
  let adjust: Adjust = { brightness: 0, contrast: 0, saturation: 0 };
  /** The filters of the Background layer. */
  let bgFilters: Filter[] = [];
  let selected = new Set<number>();
  /** The Background layer is the current layer. */
  let backgroundActive = false;
  let nextId = 1;
  let version = 0;
  let versionCounter = 0;
  let savedVersion = 0;
  /** History: one step per change. The current state is `steps[cursor]`. */
  interface Step {
    label: string;
    icon: IconKey;
    /** The state after the step; kept once the editor moves away from it. */
    snap: Snap | null;
  }
  const steps: Step[] = [{ label: "Open", icon: "open", snap: null }];
  let cursor = 0;
  let droppedSteps = 0;
  const HISTORY_CAP = 100;
  let lastRecord = { key: "", at: 0, step: -1 };
  const styles = defaultStyles();
  const nameCounts: Partial<Record<Kind, number>> = {};
  let clipboard: Shape[] = [];
  let styleClip: { style: Style; filters: Filter[] } | null = null;
  let pasteCount = 0;
  let ready = false;
  let busy = false;
  /** The shape whose mask is edited in the canvas, 0 for none. */
  let maskEdit = 0;
  /** A blend mode shown while the pointer rests on it in a menu. */
  let previewBlend: Blend | null = null;
  /** Set while the colour picker waits for a click on the picture. */
  let pickColor: ((hex: string) => void) | null = null;

  // ---- view state
  let zoom = 1;
  let panX = 0;
  let panY = 0;
  let tool: ToolId = "select";
  let spaceDown = false;
  let altDown = false;
  let hoverId = 0;
  let hoverHandle: Handle | null = null;
  let editingId = 0;
  let editPre: Snap | null = null;
  let cropRect: Rect | null = null;
  let pointer: Point | null = null;

  const filtered = document.createElement("canvas");
  const composite = document.createElement("canvas");
  let bgKey = "";
  let compositeStale = true;
  /** The rendered result of each layer, kept while its inputs stay the same. */
  const layerCache = new Map<number, { key: string; canvas: HTMLCanvasElement; x: number; y: number }>();
  let frameRequested = false;

  // ---- dom
  const top = Math.max(0, document.querySelector(".titlebar")?.getBoundingClientRect().bottom ?? 0);
  const root = el("div", "ie");
  root.setAttribute("role", "dialog");
  root.setAttribute("aria-modal", "true");
  root.setAttribute("aria-label", `Edit ${fileName(path)}`);
  root.style.top = `${top}px`;
  document.body.classList.add("ie-open");

  const bar = el("header", "ie-top");
  const fileBox = el("div", "ie-file");
  const nameNode = el("span", "ie-name", "");
  nameNode.textContent = fileName(path);
  const dirtyNode = el("span", "ie-dirty", "●");
  dirtyNode.title = "Unsaved changes";
  const sizeNode = el("span", "ie-dim", "");
  fileBox.append(nameNode, dirtyNode, sizeNode);

  const undoButton = button("ie-icon", ICONS.undo, "Undo (Ctrl+Z)", () => undo());
  const redoButton = button("ie-icon", ICONS.redo, "Redo (Ctrl+Shift+Z)", () => redo());
  const historyGroup = el("div", "ie-group");
  historyGroup.append(undoButton, redoButton);

  const zoomLabel = button("ie-zoom", "100%", "Fit to the window (Ctrl+0)", () => fit(false));
  const zoomGroup = el("div", "ie-group");
  zoomGroup.append(
    button("ie-icon", ICONS.minus, "Zoom out (Ctrl+-)", () => zoomBy(1 / 1.25)),
    zoomLabel,
    button("ie-icon", ICONS.plus, "Zoom in (Ctrl+=)", () => zoomBy(1.25)),
    button("ie-btn", "Fit", "Fit to the window (Ctrl+0)", () => fit(false)),
    button("ie-btn", "1:1", "Actual pixels (Ctrl+1)", () => setZoom(1)),
  );

  const actions = el("div", "ie-group ie-actions");
  const copyButton = button("ie-btn", "Copy", "Copy the picture to the clipboard (Ctrl+Shift+C)", () => void copyToClipboard());
  const saveCopyButton = button("ie-btn", "Save as copy", "Save to a new -edited file beside it (Ctrl+Shift+S)", () => void save(true));
  const saveButton = button("ie-btn primary", "Save", "Save over the file (Ctrl+S)", () => void save(false));
  actions.append(button("ie-btn", "Cancel", "Close without saving (Esc)", () => requestClose()), copyButton, saveCopyButton, saveButton);
  bar.append(fileBox, historyGroup, zoomGroup, el("div", "ie-spacer"), actions);

  const toolStrip = el("nav", "ie-tools");
  toolStrip.setAttribute("aria-label", "Tools");
  const toolButtons = new Map<ToolId, HTMLButtonElement>();
  TOOLS.forEach((info, index) => {
    if (index === 1 || index === 10 || index === 12) toolStrip.append(el("span", "ie-sep"));
    const node = button("ie-tool", `${info.icon}<kbd>${info.key}</kbd>`, `${info.label} (${info.key})`, () => setTool(info.id));
    toolButtons.set(info.id, node);
    toolStrip.append(node);
  });
  const swatch = el("div", "ie-swatch");
  swatch.title = "Stroke and fill of the current tool. X swaps them, D resets them.";
  const swatchStroke = el("span", "ie-swatch-stroke");
  const swatchFill = el("span", "ie-swatch-fill");
  swatch.append(swatchFill, swatchStroke);
  toolStrip.append(el("span", "ie-sep"), swatch);

  const stage = el("div", "ie-stage");
  const view = el("canvas", "ie-view");
  const textBox = el("textarea", "ie-textbox");
  textBox.spellcheck = false;
  textBox.hidden = true;
  const loading = el("div", "ie-loading", "Loading the picture…");
  stage.append(view, textBox, loading);
  const g = view.getContext("2d")!;

  const side = el("aside", "ie-side");
  const tabs = el("div", "ie-tabs");
  tabs.setAttribute("role", "tablist");
  const panes = {
    properties: el("div", "ie-pane scroll"),
    layers: el("div", "ie-pane scroll"),
    adjust: el("div", "ie-pane scroll"),
    history: el("div", "ie-pane scroll"),
  };
  const tabButtons = new Map<keyof typeof panes, HTMLButtonElement>();
  let activeTab: keyof typeof panes = "properties";
  for (const [id, label] of [
    ["properties", "Properties"],
    ["layers", "Layers"],
    ["adjust", "Adjust"],
    ["history", "History"],
  ] as const) {
    const node = button("ie-tab", label, "", () => showTab(id));
    node.setAttribute("role", "tab");
    tabButtons.set(id, node);
    tabs.append(node);
  }
  side.append(tabs, panes.properties, panes.layers, panes.adjust, panes.history);

  const status = el("footer", "ie-status");
  const statusHint = el("span", "ie-hint");
  const statusInfo = el("span", "ie-info");
  const statusPointer = el("span", "ie-info");
  status.append(statusHint, statusInfo, statusPointer);

  root.append(bar, toolStrip, stage, side, status);
  document.body.append(root);

  // ---- dialog
  let dialog: HTMLElement | null = null;
  function ask(text: string, choices: { label: string; tone?: string; run(): void }[]): void {
    dialog?.remove();
    const shade = el("div", "ie-shade");
    const panel = el("div", "ie-dialog");
    panel.setAttribute("role", "alertdialog");
    const message = el("p", "", "");
    message.textContent = text;
    const row = el("div", "ie-dialog-row");
    for (const choice of choices) {
      row.append(
        button(`ie-btn ${choice.tone ?? ""}`, choice.label, "", () => {
          closeDialog();
          choice.run();
        }),
      );
    }
    panel.append(message, row);
    shade.append(panel);
    root.append(shade);
    dialog = shade;
    (row.lastElementChild as HTMLButtonElement | null)?.focus();
  }
  function closeDialog(): void {
    dialog?.remove();
    dialog = null;
  }

  // ---------------------------------------------------------------- history

  const dirty = () => version !== savedVersion;

  // A snapshot holds the shapes (small) and the recipe of the bitmap, never a
  // copy of the bitmap: crops, turns, and resizes are made again from the
  // original picture when a step is shown, with the last few kept at hand.
  function snapshot(): Snap {
    return { shapes: structuredClone(shapes), ops, adjust: { ...adjust }, bgFilters: structuredClone(bgFilters), version };
  }

  function baseFor(list: BaseOp[]): HTMLCanvasElement {
    if (!list.length) return original;
    const key = JSON.stringify(list);
    const hit = baseMemo.get(key);
    if (hit) {
      baseMemo.delete(key);
      baseMemo.set(key, hit);
      return hit;
    }
    let canvas = original;
    let start = 0;
    for (let n = list.length - 1; n > 0; n--) {
      const prefix = baseMemo.get(JSON.stringify(list.slice(0, n)));
      if (prefix) {
        canvas = prefix;
        start = n;
        break;
      }
    }
    for (let i = start; i < list.length; i++) canvas = applyOp(canvas, list[i]!);
    baseMemo.set(key, canvas);
    while (baseMemo.size > 3) baseMemo.delete(baseMemo.keys().next().value!);
    return canvas;
  }

  function setBase(list: BaseOp[]): void {
    ops = list;
    const next = baseFor(list);
    if (next === baseCanvas) return;
    baseCanvas = next;
    baseId++;
    resizeWork();
  }

  function restore(snap: Snap): void {
    shapes = structuredClone(snap.shapes);
    setBase(snap.ops);
    adjust = { ...snap.adjust };
    bgFilters = structuredClone(snap.bgFilters);
    version = snap.version;
    for (const id of [...selected]) if (!shapes.some((s) => s.id === id)) selected.delete(id);
    changed(true);
  }

  /**
   * Starts a history step named `label` before a change. Changes with the same
   * key in a short time share one step; a key that starts with "g:" names one
   * gesture and shares its step however long the gesture takes.
   */
  function record(label: string, icon: IconKey, key = ""): void {
    const now = performance.now();
    const same = key && lastRecord.key === key && lastRecord.step === cursor && cursor === steps.length - 1;
    if (same && (key.startsWith("g:") || now - lastRecord.at < 900)) {
      lastRecord.at = now;
      steps[cursor]!.label = label;
      version = ++versionCounter;
      return;
    }
    pushStep(snapshot(), label, icon);
    lastRecord = { key, at: now, step: cursor };
  }

  /** Adds a step whose state before is `pre`. Later steps are dropped. */
  function pushStep(pre: Snap, label: string, icon: IconKey): void {
    steps[cursor]!.snap = pre;
    steps.length = cursor + 1;
    steps.push({ label, icon, snap: null });
    cursor++;
    while (steps.length > HISTORY_CAP + 1) {
      steps.shift();
      cursor--;
      droppedSteps++;
    }
    version = ++versionCounter;
  }

  /** Shows the state of one step. Later steps stay until a new change drops them. */
  function jumpTo(index: number): void {
    commitText();
    if (drag || index < 0 || index >= steps.length || index === cursor) return;
    steps[cursor]!.snap = snapshot();
    cursor = index;
    restore(steps[index]!.snap!);
    lastRecord = { key: "", at: 0, step: -1 };
  }

  const undo = () => jumpTo(cursor - 1);
  const redo = () => jumpTo(cursor + 1);

  // ---------------------------------------------------------------- view

  const dpr = () => window.devicePixelRatio || 1;
  const toImage = (sx: number, sy: number): Point => ({ x: (sx - panX) / zoom, y: (sy - panY) / zoom });
  const toScreen = (p: Point): Point => ({ x: p.x * zoom + panX, y: p.y * zoom + panY });
  const stageSize = () => ({ w: stage.clientWidth, h: stage.clientHeight });

  function eventPoint(event: MouseEvent): Point {
    const r = view.getBoundingClientRect();
    return { x: event.clientX - r.left, y: event.clientY - r.top };
  }

  function setZoom(next: number, at?: Point): void {
    const { w, h } = stageSize();
    const anchor = at ?? { x: w / 2, y: h / 2 };
    const image = toImage(anchor.x, anchor.y);
    zoom = clamp(next, 0.02, 32);
    panX = anchor.x - image.x * zoom;
    panY = anchor.y - image.y * zoom;
    afterView();
  }

  function zoomBy(factor: number, at?: Point): void {
    setZoom(zoom * factor, at);
  }

  function fit(atMost: boolean): void {
    const { w, h } = stageSize();
    const pad = 32;
    const scale = Math.min((w - pad * 2) / baseCanvas.width, (h - pad * 2) / baseCanvas.height);
    zoom = clamp(atMost ? Math.min(1, scale) : scale, 0.02, 32);
    panX = Math.round((w - baseCanvas.width * zoom) / 2);
    panY = Math.round((h - baseCanvas.height * zoom) / 2);
    afterView();
  }

  function afterView(): void {
    zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    if (editingId) placeTextBox();
    invalidate();
  }

  function invalidate(doc = false): void {
    if (doc) compositeStale = true;
    if (frameRequested) return;
    frameRequested = true;
    requestAnimationFrame(draw);
  }

  /** Runs after every change of the document. */
  function changed(doc = true): void {
    invalidate(doc);
    dirtyNode.hidden = !dirty();
    undoButton.disabled = cursor <= 0;
    redoButton.disabled = cursor >= steps.length - 1;
    undoButton.title = cursor > 0 ? `Undo ${steps[cursor]!.label} (Ctrl+Z)` : "Undo (Ctrl+Z)";
    redoButton.title = cursor < steps.length - 1 ? `Redo ${steps[cursor + 1]!.label} (Ctrl+Y)` : "Redo (Ctrl+Y)";
    sizeNode.textContent = `${baseCanvas.width} × ${baseCanvas.height}`;
    refreshPanels();
    refreshStatus();
  }

  function resizeWork(): void {
    filtered.width = composite.width = baseCanvas.width;
    filtered.height = composite.height = baseCanvas.height;
    bgKey = "";
    layerCache.clear();
    compositeStale = true;
  }

  const filterText = () =>
    `brightness(${1 + adjust.brightness / 100}) contrast(${1 + adjust.contrast / 100}) saturate(${1 + adjust.saturation / 100})`;

  // ---------------------------------------------------------------- rendering
  //
  // The screen and every save go through `compose`: the Background layer, then
  // each shape layer rendered on its own (paint, filters, mask) and composited
  // with its opacity and blend mode. A layer is rendered again only when its
  // inputs change; redaction reads what lies under it, so it is always fresh.

  /** The Background layer: the bitmap with its colour adjustment and filters. */
  function renderBackground(): void {
    const key = `${baseId}|${JSON.stringify(adjust)}|${JSON.stringify(bgFilters)}`;
    if (key === bgKey) return;
    let canvas = baseCanvas;
    if (adjust.brightness || adjust.contrast || adjust.saturation) {
      const [next, c] = blank(canvas.width, canvas.height);
      c.filter = filterText();
      c.drawImage(canvas, 0, 0);
      canvas = next;
    }
    for (const f of bgFilters) if (f.on) canvas = applyFilter(canvas, f);
    const fc = filtered.getContext("2d")!;
    fc.clearRect(0, 0, filtered.width, filtered.height);
    fc.drawImage(canvas, 0, 0);
    bgKey = key;
  }

  const cacheKeyOf = (shape: Shape) =>
    JSON.stringify(shape, (k, v) => (k === "name" || k === "hidden" || k === "locked" || k === "group" || k === "opacity" || k === "blend" ? undefined : v));

  /** The rendered pixels of one shape layer, before its opacity and blend. */
  function layerOf(shape: Shape, under: HTMLCanvasElement): { canvas: HTMLCanvasElement; x: number; y: number } | null {
    const reach = 2 + shape.filters.reduce((sum, f) => sum + filterReach(f), 0);
    const b = boundsOf(shape);
    const x0 = Math.max(0, Math.floor(b.x - reach));
    const y0 = Math.max(0, Math.floor(b.y - reach));
    const x1 = Math.min(baseCanvas.width, Math.ceil(b.x + b.w + reach));
    const y1 = Math.min(baseCanvas.height, Math.ceil(b.y + b.h + reach));
    if (x1 <= x0 || y1 <= y0) return null;
    const live = shape.kind === "blur";
    const key = live ? "" : `${x0},${y0},${x1},${y1}|${cacheKeyOf(shape)}`;
    const hit = layerCache.get(shape.id);
    if (hit && key && hit.key === key) return hit;
    let [canvas, c] = blank(x1 - x0, y1 - y0);
    c.translate(-x0, -y0);
    paint(c, shape, under);
    for (const f of shape.filters) if (f.on) canvas = applyFilter(canvas, f, x0, y0);
    if (shape.mask?.enabled) {
      const m = maskCanvas(shape.mask, x0, y0, canvas.width, canvas.height);
      const mc = canvas.getContext("2d")!;
      // The paint pass left the context in image space; the mask is in layer space.
      mc.setTransform(1, 0, 0, 1, 0, 0);
      mc.globalCompositeOperation = "destination-in";
      mc.drawImage(m, 0, 0);
      mc.globalCompositeOperation = "source-over";
    }
    const entry = { key, canvas, x: x0, y: y0 };
    layerCache.set(shape.id, entry);
    return entry;
  }

  /** Flattens the picture and every visible layer at full resolution. */
  function compose(skipEditing: boolean): void {
    renderBackground();
    const c = composite.getContext("2d")!;
    c.globalAlpha = 1;
    c.globalCompositeOperation = "source-over";
    c.clearRect(0, 0, composite.width, composite.height);
    c.drawImage(filtered, 0, 0);
    const seen = new Set<number>();
    for (const shape of shapes) {
      if (shape.hidden || (skipEditing && shape.id === editingId)) continue;
      seen.add(shape.id);
      const layer = layerOf(shape, composite);
      if (!layer) continue;
      c.globalAlpha = clamp(shape.opacity, 0, 1);
      c.globalCompositeOperation = (previewBlend && selected.has(shape.id) ? previewBlend : shape.blend) || "source-over";
      c.drawImage(layer.canvas, layer.x, layer.y);
      c.globalAlpha = 1;
      c.globalCompositeOperation = "source-over";
    }
    for (const id of [...layerCache.keys()]) if (!seen.has(id)) layerCache.delete(id);
    compositeStale = false;
  }

  function draw(): void {
    frameRequested = false;
    if (!open) return;
    const ratio = dpr();
    const { w, h } = stageSize();
    const pw = Math.max(1, Math.round(w * ratio));
    const ph = Math.max(1, Math.round(h * ratio));
    if (view.width !== pw || view.height !== ph) {
      view.width = pw;
      view.height = ph;
    }
    g.setTransform(1, 0, 0, 1, 0, 0);
    g.clearRect(0, 0, pw, ph);
    if (!ready) return;
    if (compositeStale) compose(true);

    // The picture, in image space.
    g.setTransform(ratio * zoom, 0, 0, ratio * zoom, ratio * panX, ratio * panY);
    g.imageSmoothingEnabled = zoom < 2;
    g.imageSmoothingQuality = "high";
    g.drawImage(composite, 0, 0);

    // Everything else in screen space, so lines stay one pixel wide.
    g.setTransform(ratio, 0, 0, ratio, 0, 0);
    const corner = toScreen({ x: 0, y: 0 });
    g.strokeStyle = "#374152";
    g.lineWidth = 1;
    g.strokeRect(Math.round(corner.x) - 0.5, Math.round(corner.y) - 0.5, Math.round(baseCanvas.width * zoom) + 1, Math.round(baseCanvas.height * zoom) + 1);

    if (tool === "crop" && cropRect) drawCrop(cropRect);

    const hover = shapes.find((s) => s.id === hoverId);
    if (hover && !selected.has(hover.id) && !drag) outline(hover, "rgba(65, 214, 224, 0.75)", 1);
    for (const shape of selectedShapes()) outline(shape, "#41d6e0", 1);
    const masked = maskTarget();
    // Handles take the pointer only in the select tool, so only it shows them.
    if (masked) drawMask(masked.mask!);
    else if (tool === "select" && (!drag || drag.type !== "create")) drawHandles();

    if (drag?.type === "marquee") {
      const r = normalize({ x: drag.start.x, y: drag.start.y, w: drag.now.x - drag.start.x, h: drag.now.y - drag.start.y });
      const a = toScreen(r);
      g.fillStyle = "rgba(65, 214, 224, 0.08)";
      g.fillRect(a.x, a.y, r.w * zoom, r.h * zoom);
      g.setLineDash([4, 3]);
      g.strokeStyle = "#41d6e0";
      g.strokeRect(a.x + 0.5, a.y + 0.5, r.w * zoom, r.h * zoom);
      g.setLineDash([]);
    }
  }

  /** Traces the outline of a shape on the screen. */
  function outline(shape: Shape, color: string, width: number): void {
    g.save();
    g.strokeStyle = color;
    g.lineWidth = width;
    g.beginPath();
    if (isBox(shape.kind)) {
      const f = frameOf(shape);
      const pts = [
        { x: -f.w / 2, y: -f.h / 2 },
        { x: f.w / 2, y: -f.h / 2 },
        { x: f.w / 2, y: f.h / 2 },
        { x: -f.w / 2, y: f.h / 2 },
      ].map((p) => toScreen({ x: rotate(p, f.rot).x + f.cx, y: rotate(p, f.rot).y + f.cy }));
      if (shape.kind === "ellipse" || shape.kind === "step") {
        const c = toScreen({ x: f.cx, y: f.cy });
        g.ellipse(c.x, c.y, (f.w / 2) * zoom, (f.h / 2) * zoom, f.rot, 0, Math.PI * 2);
      } else {
        pts.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
        g.closePath();
      }
    } else {
      shape.pts.forEach((p, i) => {
        const s = toScreen(p);
        if (i) g.lineTo(s.x, s.y);
        else g.moveTo(s.x, s.y);
      });
    }
    g.stroke();
    g.restore();
  }

  function drawCrop(r: Rect): void {
    const a = toScreen(r);
    const w = r.w * zoom;
    const h = r.h * zoom;
    const { w: sw, h: sh } = stageSize();
    g.fillStyle = "rgba(0, 0, 0, 0.6)";
    g.beginPath();
    g.rect(0, 0, sw, sh);
    g.rect(a.x, a.y, w, h);
    g.fill("evenodd");
    g.strokeStyle = "rgba(255, 255, 255, 0.35)";
    g.beginPath();
    for (const t of [1 / 3, 2 / 3]) {
      g.moveTo(a.x + w * t, a.y);
      g.lineTo(a.x + w * t, a.y + h);
      g.moveTo(a.x, a.y + h * t);
      g.lineTo(a.x + w, a.y + h * t);
    }
    g.stroke();
    g.strokeStyle = "#f4b749";
    g.lineWidth = 1.5;
    g.strokeRect(a.x, a.y, w, h);
    g.lineWidth = 1;
    for (const handle of cropHandles()) square(handle.at, "#f4b749");
  }

  /** The mask of the layer whose mask is edited in the canvas, while it is the only selection. */
  function maskTarget(): Shape | null {
    if (!maskEdit || tool !== "select" || selected.size !== 1 || !selected.has(maskEdit)) return null;
    const shape = shapes.find((s) => s.id === maskEdit);
    return shape?.mask ? shape : null;
  }

  function maskHandles(mask: Mask): { id: Handle; at: Point }[] {
    return HANDLE_SPOTS.map(([id, ux, uy]) => ({ id, at: toScreen({ x: mask.x + ((ux + 1) / 2) * mask.w, y: mask.y + ((uy + 1) / 2) * mask.h }) }));
  }

  function maskHandleAt(screen: Point): Handle | null {
    const shape = maskTarget();
    if (!shape) return null;
    const handle = maskHandles(shape.mask!).find((h) => Math.abs(screen.x - h.at.x) <= HANDLE + 3 && Math.abs(screen.y - h.at.y) <= HANDLE + 3);
    return handle?.id ?? null;
  }

  function insideMask(mask: Mask, p: Point): boolean {
    if (mask.kind === "rect") return p.x >= mask.x && p.x <= mask.x + mask.w && p.y >= mask.y && p.y <= mask.y + mask.h;
    const rx = mask.w / 2 || 1e-6;
    const ry = mask.h / 2 || 1e-6;
    return ((p.x - mask.x - rx) / rx) ** 2 + ((p.y - mask.y - ry) / ry) ** 2 <= 1;
  }

  function drawMask(mask: Mask): void {
    const purple = "#ac7aff";
    const trace = (grow: number) => {
      const a = toScreen({ x: mask.x - grow, y: mask.y - grow });
      const w = (mask.w + grow * 2) * zoom;
      const h = (mask.h + grow * 2) * zoom;
      g.beginPath();
      if (mask.kind === "rect") g.rect(a.x, a.y, w, h);
      else g.ellipse(a.x + w / 2, a.y + h / 2, Math.max(0, w / 2), Math.max(0, h / 2), 0, 0, Math.PI * 2);
      g.stroke();
    };
    g.save();
    g.strokeStyle = purple;
    g.setLineDash([5, 3]);
    trace(0);
    if (mask.feather > 0) {
      g.globalAlpha = 0.45;
      g.setLineDash([2, 3]);
      trace(mask.feather / 2);
      if (Math.min(mask.w, mask.h) > mask.feather) trace(-mask.feather / 2);
    }
    g.restore();
    for (const handle of maskHandles(mask)) square(handle.at, hoverHandle === handle.id ? "#ffffff" : purple);
  }

  function square(at: Point, color: string): void {
    g.fillStyle = "#0c0c0c";
    g.strokeStyle = color;
    g.fillRect(at.x - HANDLE, at.y - HANDLE, HANDLE * 2, HANDLE * 2);
    g.strokeRect(at.x - HANDLE + 0.5, at.y - HANDLE + 0.5, HANDLE * 2 - 1, HANDLE * 2 - 1);
  }

  function drawHandles(): void {
    if (editingId) return;
    const frame = selectionFrame();
    const list = selectionHandles();
    if (frame && list.length) {
      const corners = (["nw", "ne", "se", "sw"] as const).map((id) => list.find((h) => h.id === id)!.at);
      const many = selected.size > 1 || !isBox(selectedShapes()[0]!.kind);
      if (many) {
        g.setLineDash([3, 3]);
        g.strokeStyle = "#41d6e0";
        g.beginPath();
        corners.forEach((p, i) => (i ? g.lineTo(p.x, p.y) : g.moveTo(p.x, p.y)));
        g.closePath();
        g.stroke();
        g.setLineDash([]);
      }
      const rot = list.find((h) => h.id === "rot");
      if (rot) {
        const n = list.find((h) => h.id === "n")!.at;
        g.strokeStyle = "#41d6e0";
        g.beginPath();
        g.moveTo(n.x, n.y);
        g.lineTo(rot.at.x, rot.at.y);
        g.stroke();
      }
    }
    for (const handle of list) {
      if (handle.id === "rot") {
        g.fillStyle = hoverHandle === "rot" ? "#41d6e0" : "#0c0c0c";
        g.strokeStyle = "#41d6e0";
        g.beginPath();
        g.arc(handle.at.x, handle.at.y, HANDLE, 0, Math.PI * 2);
        g.fill();
        g.stroke();
      } else if (handle.id === "p0" || handle.id === "p1") {
        g.fillStyle = hoverHandle === handle.id ? "#41d6e0" : "#0c0c0c";
        g.strokeStyle = "#41d6e0";
        g.beginPath();
        g.arc(handle.at.x, handle.at.y, HANDLE + 0.5, 0, Math.PI * 2);
        g.fill();
        g.stroke();
      } else square(handle.at, hoverHandle === handle.id ? "#ffffff" : "#41d6e0");
    }
  }

  // ---------------------------------------------------------------- selection

  const selectedShapes = () => shapes.filter((s) => selected.has(s.id));
  const editable = (s: Shape) => !s.hidden && !s.locked;

  /** The frame that the handles of the selection sit on, in image space. */
  function selectionFrame(): Frame | null {
    const list = selectedShapes();
    if (!list.length) return null;
    const only = list.length === 1 ? list[0]! : null;
    if (only && (only.kind === "line" || only.kind === "arrow")) return null;
    if (only && isBox(only.kind)) return frameOf(only);
    const r = union(list.map(boundsOf))!;
    return { cx: r.x + r.w / 2, cy: r.y + r.h / 2, w: r.w, h: r.h, rot: 0 };
  }

  const HANDLE_SPOTS: [Handle, number, number][] = [
    ["nw", -1, -1],
    ["n", 0, -1],
    ["ne", 1, -1],
    ["e", 1, 0],
    ["se", 1, 1],
    ["s", 0, 1],
    ["sw", -1, 1],
    ["w", -1, 0],
  ];

  /** Every handle of the selection, in screen space. */
  function selectionHandles(): { id: Handle; at: Point }[] {
    const list = selectedShapes();
    if (!list.length || list.some((s) => s.locked)) return [];
    const only = list.length === 1 ? list[0]! : null;
    if (only && (only.kind === "line" || only.kind === "arrow")) {
      return [
        { id: "p0", at: toScreen(only.pts[0]!) },
        { id: "p1", at: toScreen(only.pts[1]!) },
      ];
    }
    const f = selectionFrame()!;
    const out: { id: Handle; at: Point }[] = [];
    const small = f.w * zoom < 24 || f.h * zoom < 24;
    for (const [id, ux, uy] of HANDLE_SPOTS) {
      if (small && (ux === 0 || uy === 0)) continue;
      const local = rotate({ x: (ux * f.w) / 2, y: (uy * f.h) / 2 }, f.rot);
      out.push({ id, at: toScreen({ x: f.cx + local.x, y: f.cy + local.y }) });
    }
    const turnable = !list.every((s) => s.kind === "blur");
    if (turnable) {
      const n = rotate({ x: 0, y: -f.h / 2 }, f.rot);
      const at = toScreen({ x: f.cx + n.x, y: f.cy + n.y });
      const up = rotate({ x: 0, y: -1 }, f.rot);
      out.push({ id: "rot", at: { x: at.x + up.x * ROT_REACH, y: at.y + up.y * ROT_REACH } });
    }
    return out;
  }

  function handleAt(screen: Point): Handle | null {
    const list = selectionHandles();
    // The last drawn handle is on top.
    for (let i = list.length - 1; i >= 0; i--) {
      const handle = list[i]!;
      if (Math.abs(screen.x - handle.at.x) <= HANDLE + 3 && Math.abs(screen.y - handle.at.y) <= HANDLE + 3) return handle.id;
    }
    return null;
  }

  function cropHandles(): { id: Handle; at: Point }[] {
    if (!cropRect) return [];
    const r = cropRect;
    return HANDLE_SPOTS.map(([id, ux, uy]) => ({ id, at: toScreen({ x: r.x + ((ux + 1) / 2) * r.w, y: r.y + ((uy + 1) / 2) * r.h }) }));
  }

  /** The top shape under an image point that takes the pointer. */
  function shapeAt(p: Point): Shape | null {
    const tol = TOLERANCE / zoom;
    for (let i = shapes.length - 1; i >= 0; i--) {
      const shape = shapes[i]!;
      if (editable(shape) && hits(shape, p, tol)) return shape;
    }
    return null;
  }

  function select(ids: Iterable<number>): void {
    commitText();
    selected = new Set(ids);
    backgroundActive = false;
    if (maskEdit && !selected.has(maskEdit)) maskEdit = 0;
    changed(false);
  }

  function selectBackground(): void {
    select([]);
    backgroundActive = true;
    changed(false);
  }

  /** The ids of a shape and every shape grouped with it. */
  function members(id: number): number[] {
    const shape = shapes.find((s) => s.id === id);
    if (!shape?.group) return [id];
    return shapes.filter((s) => s.group === shape.group && editable(s)).map((s) => s.id);
  }

  function cursorFor(handle: Handle, frameRot: number): string {
    if (handle === "rot") return "grab";
    if (handle === "p0" || handle === "p1") return "crosshair";
    const spot = HANDLE_SPOTS.find(([id]) => id === handle)!;
    const angle = Math.atan2(spot[2], spot[1]) + frameRot;
    const step = ((Math.round(angle / (Math.PI / 4)) % 4) + 4) % 4;
    return ["ew-resize", "nwse-resize", "ns-resize", "nesw-resize"][step]!;
  }

  function setCursor(screen: Point | null): void {
    let cursor = "default";
    if (spaceDown || tool === "hand") cursor = drag?.type === "pan" ? "grabbing" : "grab";
    else if (drag?.type === "pan") cursor = "grabbing";
    else if (drag?.type === "rotate") cursor = "grabbing";
    else if (tool === "zoom") cursor = altDown ? "zoom-out" : "zoom-in";
    else if (tool === "text") cursor = "text";
    else if (tool === "eyedropper") cursor = "copy";
    else if (tool === "crop") {
      cursor = "crosshair";
      if (screen && cropRect) {
        const handle = cropHandles().find((h) => Math.abs(screen.x - h.at.x) <= HANDLE + 3 && Math.abs(screen.y - h.at.y) <= HANDLE + 3);
        const p = toImage(screen.x, screen.y);
        if (handle) cursor = cursorFor(handle.id, 0);
        else if (p.x >= cropRect.x && p.x <= cropRect.x + cropRect.w && p.y >= cropRect.y && p.y <= cropRect.y + cropRect.h) cursor = "move";
      }
    } else if (tool !== "select") cursor = "crosshair";
    else if (screen) {
      const handle = hoverHandle;
      const masked = maskTarget();
      if (handle) cursor = cursorFor(handle, masked ? 0 : (selectionFrame()?.rot ?? 0));
      else if (masked && insideMask(masked.mask!, toImage(screen.x, screen.y))) cursor = "move";
      else if (hoverId) cursor = "move";
    }
    if (pickColor) cursor = "copy";
    view.style.cursor = cursor;
  }

  // ---------------------------------------------------------------- shapes

  function newShape(kind: Kind, extra: Partial<Shape> = {}): Shape {
    const count = (nameCounts[kind] = (nameCounts[kind] ?? 0) + 1);
    const shape: Shape = {
      ...structuredClone(styles[kind]),
      id: nextId++,
      kind,
      name: `${LABELS[kind]} ${count}`,
      x: 0,
      y: 0,
      w: 0,
      h: 0,
      rot: 0,
      pts: [],
      text: "",
      num: 0,
      hidden: false,
      locked: false,
      filters: [],
      mask: null,
      group: 0,
      ...extra,
    };
    if (kind === "step") shape.name = `Step ${shape.num}`;
    return shape;
  }

  function nextStep(): number {
    return shapes.reduce((most, s) => (s.kind === "step" ? Math.max(most, s.num) : most), 0) + 1;
  }

  const countLabel = (verb: string, list: Shape[]) => (list.length === 1 ? `${verb} ${list[0]!.name}` : `${verb} ${list.length} objects`);

  function deleteSelection(verb = "Delete"): void {
    if (!selected.size) return;
    record(countLabel(verb, selectedShapes()), "trash");
    shapes = shapes.filter((s) => !selected.has(s.id));
    selected.clear();
    hoverId = 0;
    changed();
  }

  function cloneShapes(list: Shape[], offset: number): Shape[] {
    const groups = new Map<number, number>();
    return list.map((orig) => {
      const shape = structuredClone(orig);
      shape.id = nextId++;
      shape.name = orig.name.endsWith(" copy") ? orig.name : `${orig.name} copy`;
      shifted(shape, orig, offset, offset);
      shape.filters = shape.filters.map((f) => ({ ...f, id: nextId++ }));
      if (orig.group) {
        if (!groups.has(orig.group)) groups.set(orig.group, nextId++);
        shape.group = groups.get(orig.group)!;
      }
      shape.locked = false;
      shape.hidden = false;
      return shape;
    });
  }

  function copySelection(): void {
    const list = selectedShapes();
    if (!list.length) return;
    clipboard = structuredClone(list);
    pasteCount = 0;
  }

  function paste(): void {
    if (!clipboard.length) return;
    record(clipboard.length === 1 ? `Paste ${clipboard[0]!.name}` : `Paste ${clipboard.length} objects`, "paste");
    pasteCount++;
    const copies = cloneShapes(clipboard, 12 * pasteCount);
    shapes.push(...copies);
    select(copies.map((s) => s.id));
    changed();
  }

  function duplicate(): void {
    const list = selectedShapes();
    if (!list.length) return;
    record(countLabel("Duplicate", list), "duplicate");
    const copies = cloneShapes(list, 12);
    shapes.push(...copies);
    select(copies.map((s) => s.id));
    changed();
  }

  function moveShapes(list: Shape[], dx: number, dy: number): void {
    for (const shape of list) shifted(shape, structuredClone(shape), dx, dy);
  }

  function nudge(dx: number, dy: number): void {
    const list = selectedShapes().filter((s) => !s.locked);
    if (!list.length) return;
    record("Nudge", "move", "nudge");
    moveShapes(list, dx, dy);
    changed();
  }

  /** Moves the selection in the stack: +1 forward, -1 backward, Infinity to the front, -Infinity to the back. */
  function arrange(step: number): void {
    if (!selected.size) return;
    const label = step === Infinity ? "Bring to front" : step === -Infinity ? "Send to back" : step > 0 ? "Bring forward" : "Send backward";
    record(label, step > 0 ? "forward" : "backward");
    const picked = shapes.filter((s) => selected.has(s.id));
    const rest = shapes.filter((s) => !selected.has(s.id));
    if (step === Infinity) shapes = [...rest, ...picked];
    else if (step === -Infinity) shapes = [...picked, ...rest];
    else {
      const order = [...shapes];
      const indexes = order.map((s, i) => (selected.has(s.id) ? i : -1)).filter((i) => i >= 0);
      if (step > 0) indexes.reverse();
      for (const index of indexes) {
        const target = index + step;
        if (target < 0 || target >= order.length || selected.has(order[target]!.id)) continue;
        [order[index], order[target]] = [order[target]!, order[index]!];
      }
      shapes = order;
    }
    changed();
  }

  type Where = "left" | "center" | "right" | "top" | "middle" | "bottom";
  const ALIGN: [Where, string, IconKey][] = [
    ["left", "Left", "alignLeft"],
    ["center", "Centre", "alignCenter"],
    ["right", "Right", "alignRight"],
    ["top", "Top", "alignTop"],
    ["middle", "Middle", "alignMiddle"],
    ["bottom", "Bottom", "alignBottom"],
  ];

  function align(where: Where, toCanvas = false): void {
    const list = selectedShapes().filter((s) => !s.locked);
    if (!list.length) return;
    const canvas = toCanvas || list.length === 1;
    const target = canvas ? { x: 0, y: 0, w: baseCanvas.width, h: baseCanvas.height } : union(list.map(boundsOf))!;
    const info = ALIGN.find(([w]) => w === where)!;
    record(`Align ${info[1].toLowerCase()}${canvas ? " to canvas" : ""}`, info[2]);
    for (const shape of list) {
      const b = boundsOf(shape);
      let dx = 0;
      let dy = 0;
      if (where === "left") dx = target.x - b.x;
      if (where === "center") dx = target.x + target.w / 2 - (b.x + b.w / 2);
      if (where === "right") dx = target.x + target.w - (b.x + b.w);
      if (where === "top") dy = target.y - b.y;
      if (where === "middle") dy = target.y + target.h / 2 - (b.y + b.h / 2);
      if (where === "bottom") dy = target.y + target.h - (b.y + b.h);
      moveShapes([shape], dx, dy);
    }
    changed();
  }

  // ---- layer commands: visibility, groups, blend, masks, filters, styles

  function setFlag(list: Shape[], key: "hidden" | "locked", value: boolean): void {
    if (!list.length) return;
    const verb = key === "hidden" ? (value ? "Hide" : "Show") : value ? "Lock" : "Unlock";
    record(countLabel(verb, list), key === "hidden" ? (value ? "eyeOff" : "eye") : value ? "lock" : "unlock");
    for (const shape of list) {
      const live = shapes.find((s) => s.id === shape.id);
      if (!live) continue;
      live[key] = value;
      if (value) selected.delete(live.id);
    }
    changed();
  }

  function groupSelection(): void {
    const list = selectedShapes();
    if (list.length < 2) return;
    record(`Group ${list.length} objects`, "group");
    const gid = nextId++;
    // A group keeps together in the stack, where its top member was.
    const top = shapes.indexOf(list[list.length - 1]!);
    const below = shapes.slice(0, top + 1).filter((s) => !selected.has(s.id));
    const above = shapes.slice(top + 1);
    for (const shape of list) shape.group = gid;
    shapes = [...below, ...list, ...above];
    changed();
  }

  function ungroupSelection(): void {
    const list = selectedShapes().filter((s) => s.group);
    if (!list.length) return;
    record("Ungroup", "group");
    for (const shape of list) shape.group = 0;
    changed();
  }

  function setBlend(list: Shape[], blend: Blend): void {
    if (!list.length) return;
    record(`Blend mode: ${blendName(blend)}`, "blend", "style:blend");
    for (const shape of list) shape.blend = blend;
    for (const kind of new Set(list.map((s) => s.kind))) styles[kind].blend = blend;
    changed();
  }

  function addMask(list: Shape[], kind: Mask["kind"]): void {
    if (!list.length) return;
    record(`Add ${kind === "rect" ? "rectangle" : "ellipse"} mask`, "mask");
    for (const shape of list) {
      const b = boundsOf(shape);
      shape.mask = { kind, x: b.x + b.w * 0.15, y: b.y + b.h * 0.15, w: b.w * 0.7, h: b.h * 0.7, feather: 12, inverted: false, enabled: true };
    }
    if (list.length === 1) maskEdit = list[0]!.id;
    changed();
  }

  function changeMask(list: Shape[], label: string, patch: (mask: Mask, shape: Shape) => void, key = ""): void {
    const masked = list.filter((s) => s.mask);
    if (!masked.length) return;
    record(label, "mask", key);
    for (const shape of masked) patch(shape.mask!, shape);
    changed();
  }

  function deleteMask(list: Shape[]): void {
    const masked = list.filter((s) => s.mask);
    if (!masked.length) return;
    record("Delete mask", "mask");
    for (const shape of masked) {
      shape.mask = null;
      if (maskEdit === shape.id) maskEdit = 0;
    }
    changed();
  }

  function toggleMaskEdit(id: number): void {
    maskEdit = maskEdit === id ? 0 : id;
    if (maskEdit) {
      if (tool !== "select") setTool("select");
      if (!selected.has(id) || selected.size !== 1) select([id]);
      maskEdit = id;
    }
    changed(false);
  }

  /** The id that stands for the Background layer in filter commands. */
  const BG = -1;

  function filtersOf(target: number): Filter[] | null {
    if (target === BG) return bgFilters;
    return shapes.find((s) => s.id === target)?.filters ?? null;
  }

  function newFilter(kind: FilterKind): Filter {
    const info = FILTERS[kind];
    return {
      id: nextId++,
      kind,
      on: true,
      amount: info.value,
      dx: kind === "shadow" ? 6 : 0,
      dy: kind === "shadow" ? 6 : 0,
      color: kind === "shadow" ? "#00000099" : kind === "glow" ? "#41d6e0" : "#000000",
    };
  }

  function addFilter(targets: number[], kind: FilterKind): void {
    if (!targets.length) return;
    record(`Add filter: ${FILTERS[kind].label}`, "fx");
    for (const target of targets) filtersOf(target)?.push(newFilter(kind));
    changed();
  }

  function changeFilter(target: number, id: number, label: string, patch: (f: Filter) => void, key = ""): void {
    const f = filtersOf(target)?.find((x) => x.id === id);
    if (!f) return;
    record(label, "fx", key);
    patch(f);
    changed();
  }

  function removeFilter(target: number, id: number): void {
    const list = filtersOf(target);
    const index = list?.findIndex((f) => f.id === id) ?? -1;
    if (!list || index < 0) return;
    record(`Remove filter: ${FILTERS[list[index]!.kind].label}`, "fx");
    list.splice(index, 1);
    changed();
  }

  function moveFilter(target: number, id: number, step: number): void {
    const list = filtersOf(target);
    const index = list?.findIndex((f) => f.id === id) ?? -1;
    if (!list || index < 0 || index + step < 0 || index + step >= list.length) return;
    record(`Reorder filter: ${FILTERS[list[index]!.kind].label}`, "fx");
    [list[index], list[index + step]] = [list[index + step]!, list[index]!];
    changed();
  }

  function clearFilters(targets: number[]): void {
    if (!targets.some((t) => filtersOf(t)?.length)) return;
    record("Clear filters", "fx");
    for (const target of targets) filtersOf(target)?.splice(0);
    changed();
  }

  function copyStyle(): void {
    const shape = selectedShapes()[0];
    if (!shape) return;
    const style = {} as Style;
    for (const key of STYLE_KEYS) (style as unknown as Record<string, unknown>)[key] = shape[key];
    styleClip = { style, filters: structuredClone(shape.filters) };
    say(`Copied the style of ${shape.name}`);
  }

  function pasteStyle(): void {
    const list = selectedShapes();
    if (!styleClip || !list.length) return;
    record(countLabel("Paste style to", list), "style");
    for (const shape of list) {
      for (const key of STYLE_KEYS) {
        if ((key === "fontSize" || key === "bold") && shape.kind !== "text" && shape.kind !== "step") continue;
        (shape as unknown as Record<string, unknown>)[key] = styleClip.style[key];
      }
      shape.filters = styleClip.filters.map((f) => ({ ...f, id: nextId++ }));
      layout(shape);
    }
    changed();
  }

  function renameShape(id: number): void {
    if (activeTab !== "layers") showTab("layers");
    layersKey = "";
    refreshPanels();
    const row = panes.layers.querySelector<HTMLElement>(`.ie-layer[data-id="${id}"]`);
    const name = row?.querySelector<HTMLElement>(".ie-layer-name");
    const shape = shapes.find((s) => s.id === id);
    if (row && name && shape) {
      row.scrollIntoView({ block: "nearest" });
      rename(shape, name);
    }
  }

  // ---------------------------------------------------------------- text editing

  function placeTextBox(): void {
    const shape = shapes.find((s) => s.id === editingId);
    if (!shape) return;
    const f = frameOf(shape);
    const at = toScreen({ x: f.cx, y: f.cy });
    const size = shape.fontSize * zoom;
    const width = Math.max(f.w * zoom, size) + 2;
    const height = f.h * zoom + 2;
    Object.assign(textBox.style, {
      left: `${at.x - width / 2}px`,
      top: `${at.y - height / 2}px`,
      width: `${width + size}px`,
      height: `${height}px`,
      font: `${shape.bold ? 700 : 400} ${size}px ${FONT}`,
      lineHeight: `${LINE_HEIGHT}`,
      padding: `${shape.fontSize * 0.25 * zoom}px`,
      color: shape.stroke,
      background: shape.fill || "transparent",
      borderRadius: `${Math.min(shape.radius, f.h / 2) * zoom}px`,
      transform: `rotate(${shape.rot}rad)`,
      transformOrigin: `${width / 2}px ${height / 2}px`,
      opacity: String(shape.opacity),
    });
  }

  function beginText(shape: Shape, pre: Snap): void {
    commitText();
    editingId = shape.id;
    editPre = pre;
    selected = new Set([shape.id]);
    textBox.value = shape.text;
    textBox.hidden = false;
    placeTextBox();
    compositeStale = true;
    changed(true);
    requestAnimationFrame(() => {
      textBox.focus();
      textBox.select();
    });
  }

  function commitText(): void {
    if (!editingId) return;
    const shape = shapes.find((s) => s.id === editingId);
    const pre = editPre;
    editingId = 0;
    editPre = null;
    textBox.hidden = true;
    if (shape) {
      shape.text = textBox.value.replace(/\s+$/, "");
      layout(shape);
      if (!shape.text.trim()) {
        shapes = shapes.filter((s) => s !== shape);
        selected.delete(shape.id);
      }
    }
    const before = pre?.shapes.find((s) => s.id === shape?.id);
    const same = before && shape && before.text === shape.text;
    if (pre && !same && (before || shapes.includes(shape!))) {
      const kept = shape && shapes.includes(shape);
      pushStep(pre, !before ? "Text" : kept ? "Text edit" : `Delete ${before.name}`, kept ? "text" : "trash");
    }
    if (root.contains(document.activeElement) && document.activeElement === textBox) view.focus();
    changed(true);
  }

  textBox.addEventListener("input", () => {
    const shape = shapes.find((s) => s.id === editingId);
    if (!shape) return;
    shape.text = textBox.value;
    layout(shape);
    placeTextBox();
    invalidate();
  });
  textBox.addEventListener("blur", () => commitText());

  // ---------------------------------------------------------------- pointer

  type Drag =
    | { type: "pan"; sx: number; sy: number; px: number; py: number }
    | { type: "move"; start: Point; orig: Shape[]; recorded: boolean; alt: boolean }
    | { type: "resize"; handle: Handle; frame: Frame; orig: Shape[]; recorded: boolean }
    | { type: "rotate"; center: Point; from: number; orig: Shape[]; recorded: boolean }
    | { type: "endpoint"; index: 0 | 1; orig: Shape; recorded: boolean }
    | { type: "marquee"; start: Point; now: Point; base: Set<number> }
    | { type: "create"; shape: Shape; start: Point; pre: Snap }
    | { type: "crop"; handle: Handle | "move" | "new"; start: Point; orig: Rect }
    | { type: "mask"; id: number; handle: Handle | "move"; start: Point; orig: Mask; recorded: boolean };
  let drag: Drag | null = null;

  view.tabIndex = -1;
  root.addEventListener("contextmenu", (event) => event.preventDefault());
  view.addEventListener("contextmenu", (event) => {
    event.preventDefault();
    if (!ready || busy || performance.now() - menuKeyAt < 600) return;
    const screen = eventPoint(event);
    const hit = shapeAt(toImage(screen.x, screen.y));
    if (hit) {
      if (!selected.has(hit.id)) select(members(hit.id));
      openMenu(shapeMenu(), event.clientX, event.clientY, false);
    } else {
      selectBackground();
      openMenu(backgroundMenu(), event.clientX, event.clientY, false);
    }
  });

  view.addEventListener("pointerdown", (event) => {
    if (!ready || busy) return;
    if (editingId) commitText();
    const screen = eventPoint(event);
    const p = toImage(screen.x, screen.y);
    if (pickColor && event.button === 0) {
      const take = pickColor;
      pickColor = null;
      const hex = colorAt(p);
      if (hex) take(hex);
      setCursor(screen);
      return;
    }
    view.setPointerCapture(event.pointerId);
    if (event.button === 1 || spaceDown || tool === "hand") {
      event.preventDefault();
      drag = { type: "pan", sx: screen.x, sy: screen.y, px: panX, py: panY };
      setCursor(screen);
      return;
    }
    if (event.button !== 0) return;
    switch (tool) {
      case "select":
        return pressSelect(event, screen, p);
      case "zoom":
        zoomBy(event.altKey ? 1 / 1.5 : 1.5, screen);
        return;
      case "eyedropper":
        return sample(p, event.altKey);
      case "crop":
        return pressCrop(screen, p);
      case "text": {
        const hit = shapeAt(p);
        const pre = snapshot();
        if (hit?.kind === "text") return beginText(hit, pre);
        const shape = newShape("text", { x: p.x, y: p.y - styles.text.fontSize * 0.6 });
        layout(shape);
        shapes.push(shape);
        beginText(shape, pre);
        return;
      }
      case "step": {
        const pre = snapshot();
        const num = nextStep();
        const shape = newShape("step", { num, x: p.x, y: p.y });
        layout(shape);
        shapes.push(shape);
        pushStep(pre, "Step marker", "step");
        selected = new Set([shape.id]);
        changed();
        return;
      }
      default: {
        const kind = tool as Kind;
        const pre = snapshot();
        const shape = newShape(kind, { x: p.x, y: p.y, pts: kind === "pen" || kind === "highlight" ? [p] : isBox(kind) ? [] : [p, { ...p }] });
        shapes.push(shape);
        selected = new Set([shape.id]);
        drag = { type: "create", shape, start: p, pre };
        changed();
      }
    }
  });

  function pressSelect(event: PointerEvent, screen: Point, p: Point): void {
    const masked = maskTarget();
    if (masked) {
      const mask = masked.mask!;
      const at = maskHandleAt(screen);
      if (at || insideMask(mask, p)) {
        drag = { type: "mask", id: masked.id, handle: at ?? "move", start: p, orig: { ...mask }, recorded: false };
        setCursor(screen);
        return;
      }
    }
    const handle = handleAt(screen);
    const list = selectedShapes();
    if (handle && list.length) {
      const orig = structuredClone(list);
      if (handle === "p0" || handle === "p1") {
        drag = { type: "endpoint", index: handle === "p0" ? 0 : 1, orig: orig[0]!, recorded: false };
      } else if (handle === "rot") {
        const f = selectionFrame()!;
        drag = { type: "rotate", center: { x: f.cx, y: f.cy }, from: Math.atan2(p.y - f.cy, p.x - f.cx), orig, recorded: false };
      } else {
        drag = { type: "resize", handle, frame: selectionFrame()!, orig, recorded: false };
      }
      setCursor(screen);
      return;
    }
    const hit = shapeAt(p);
    if (hit) {
      const group = members(hit.id);
      if (event.shiftKey) {
        const next = new Set(selected);
        const had = next.has(hit.id);
        for (const id of group) {
          if (had) next.delete(id);
          else next.add(id);
        }
        select(next);
        if (!next.has(hit.id)) return;
      } else if (!selected.has(hit.id)) select(group);
      drag = { type: "move", start: p, orig: structuredClone(selectedShapes()), recorded: false, alt: event.altKey };
      return;
    }
    const keep = event.shiftKey ? new Set(selected) : new Set<number>();
    if (!event.shiftKey) select([]);
    drag = { type: "marquee", start: p, now: p, base: keep };
  }

  function pressCrop(screen: Point, p: Point): void {
    const clampPoint = (q: Point) => ({ x: clamp(q.x, 0, baseCanvas.width), y: clamp(q.y, 0, baseCanvas.height) });
    if (cropRect) {
      const handle = cropHandles().find((h) => Math.abs(screen.x - h.at.x) <= HANDLE + 3 && Math.abs(screen.y - h.at.y) <= HANDLE + 3);
      if (handle) {
        drag = { type: "crop", handle: handle.id, start: p, orig: { ...cropRect } };
        return;
      }
      const r = cropRect;
      if (p.x >= r.x && p.x <= r.x + r.w && p.y >= r.y && p.y <= r.y + r.h) {
        drag = { type: "crop", handle: "move", start: p, orig: { ...cropRect } };
        return;
      }
    }
    const start = clampPoint(p);
    cropRect = { x: start.x, y: start.y, w: 0, h: 0 };
    drag = { type: "crop", handle: "new", start, orig: { ...cropRect } };
    refreshPanels();
  }

  view.addEventListener("pointermove", (event) => {
    const screen = eventPoint(event);
    const p = toImage(screen.x, screen.y);
    pointer = p;
    altDown = event.altKey;
    if (drag) {
      dragTo(event, screen, p);
    } else if (tool === "select" && ready) {
      const handle = maskTarget() ? maskHandleAt(screen) : handleAt(screen);
      const hit = handle ? null : shapeAt(p);
      if (handle !== hoverHandle || (hit?.id ?? 0) !== hoverId) {
        hoverHandle = handle;
        hoverId = hit?.id ?? 0;
        invalidate();
        highlightLayer();
      }
    }
    setCursor(screen);
    refreshStatus();
  });

  view.addEventListener("pointerleave", () => {
    pointer = null;
    if (hoverId || hoverHandle) {
      hoverId = 0;
      hoverHandle = null;
      invalidate();
      highlightLayer();
    }
    refreshStatus();
  });

  function dragTo(event: PointerEvent, screen: Point, p: Point): void {
    const d = drag!;
    switch (d.type) {
      case "pan":
        panX = d.px + screen.x - d.sx;
        panY = d.py + screen.y - d.sy;
        afterView();
        return;
      case "move": {
        let dx = p.x - d.start.x;
        let dy = p.y - d.start.y;
        if (!d.recorded) {
          if (Math.hypot(dx, dy) * zoom < 3) return;
          record(d.alt ? countLabel("Duplicate", d.orig) : countLabel("Move", d.orig), d.alt ? "duplicate" : "move");
          d.recorded = true;
          if (d.alt) {
            const copies = cloneShapes(d.orig, 0);
            shapes.push(...copies);
            d.orig = structuredClone(copies);
            selected = new Set(copies.map((s) => s.id));
          }
        }
        if (event.shiftKey) {
          if (Math.abs(dx) > Math.abs(dy)) dy = 0;
          else dx = 0;
        }
        for (const orig of d.orig) {
          const shape = shapes.find((s) => s.id === orig.id);
          if (!shape || shape.locked) continue;
          shifted(shape, orig, dx, dy);
        }
        changed();
        return;
      }
      case "mask": {
        const shape = shapes.find((s) => s.id === d.id);
        if (!shape?.mask) return;
        if (!d.recorded) {
          record("Edit mask", "mask");
          d.recorded = true;
        }
        const o = d.orig;
        let next: Rect;
        if (d.handle === "move") next = { x: o.x + p.x - d.start.x, y: o.y + p.y - d.start.y, w: o.w, h: o.h };
        else {
          let x0 = o.x;
          let y0 = o.y;
          let x1 = o.x + o.w;
          let y1 = o.y + o.h;
          if (d.handle.includes("w")) x0 = p.x;
          if (d.handle.includes("e")) x1 = p.x;
          if (d.handle.includes("n")) y0 = p.y;
          if (d.handle.includes("s")) y1 = p.y;
          next = normalize({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
        }
        Object.assign(shape.mask, next);
        statusInfo.textContent = `mask ${Math.round(next.w)} × ${Math.round(next.h)}`;
        changed();
        return;
      }
      case "resize":
        if (!d.recorded) {
          record(countLabel("Resize", d.orig), "resize");
          d.recorded = true;
        }
        resizeSelection(d, p, event.shiftKey, event.altKey);
        changed();
        return;
      case "rotate": {
        if (!d.recorded) {
          record(countLabel("Rotate", d.orig), "rotate");
          d.recorded = true;
        }
        let delta = Math.atan2(p.y - d.center.y, p.x - d.center.x) - d.from;
        const single = d.orig.length === 1 ? d.orig[0]! : null;
        if (event.shiftKey) {
          const step = Math.PI / 12;
          const startRot = single && isBox(single.kind) ? single.rot : 0;
          delta = Math.round((startRot + delta) / step) * step - startRot;
        }
        for (const orig of d.orig) {
          const shape = shapes.findIndex((s) => s.id === orig.id);
          if (shape < 0) continue;
          const turn = (q: Point) => {
            const r = rotate({ x: q.x - d.center.x, y: q.y - d.center.y }, delta);
            return { x: r.x + d.center.x, y: r.y + d.center.y };
          };
          const next = structuredClone(orig);
          if (isBox(orig.kind)) {
            const c = turn({ x: orig.x + orig.w / 2, y: orig.y + orig.h / 2 });
            next.x = c.x - orig.w / 2;
            next.y = c.y - orig.h / 2;
            if (orig.kind !== "blur") next.rot = orig.rot + delta;
          } else next.pts = orig.pts.map(turn);
          shapes[shape] = next;
        }
        statusInfo.textContent = `${Math.round((((single?.rot ?? 0) + delta) * 180) / Math.PI)}°`;
        changed();
        return;
      }
      case "endpoint": {
        if (!d.recorded) {
          record(`Move point of ${d.orig.name}`, "move");
          d.recorded = true;
        }
        const shape = shapes.find((s) => s.id === d.orig.id);
        if (!shape) return;
        const other = d.orig.pts[1 - d.index]!;
        shape.pts[d.index] = event.shiftKey ? snapAngle(other, p) : p;
        changed();
        return;
      }
      case "marquee": {
        d.now = p;
        const r = normalize({ x: d.start.x, y: d.start.y, w: p.x - d.start.x, h: p.y - d.start.y });
        const next = new Set(d.base);
        for (const shape of shapes) if (editable(shape) && intersects(r, boundsOf(shape))) for (const id of members(shape.id)) next.add(id);
        selected = next;
        changed(false);
        return;
      }
      case "create":
        shapeTo(d, p, event.shiftKey, event.altKey);
        changed();
        return;
      case "crop": {
        const q = { x: clamp(p.x, 0, baseCanvas.width), y: clamp(p.y, 0, baseCanvas.height) };
        const o = d.orig;
        if (d.handle === "new") {
          let w = q.x - d.start.x;
          let h = q.y - d.start.y;
          if (event.shiftKey) {
            const s = Math.max(Math.abs(w), Math.abs(h));
            w = Math.sign(w || 1) * s;
            h = Math.sign(h || 1) * s;
          }
          cropRect = normalize({ x: d.start.x, y: d.start.y, w, h });
        } else if (d.handle === "move") {
          const dx = clamp(p.x - d.start.x, -o.x, baseCanvas.width - o.x - o.w);
          const dy = clamp(p.y - d.start.y, -o.y, baseCanvas.height - o.y - o.h);
          cropRect = { x: o.x + dx, y: o.y + dy, w: o.w, h: o.h };
        } else {
          let x0 = o.x;
          let y0 = o.y;
          let x1 = o.x + o.w;
          let y1 = o.y + o.h;
          if (d.handle.includes("w")) x0 = q.x;
          if (d.handle.includes("e")) x1 = q.x;
          if (d.handle.includes("n")) y0 = q.y;
          if (d.handle.includes("s")) y1 = q.y;
          cropRect = normalize({ x: x0, y: y0, w: x1 - x0, h: y1 - y0 });
        }
        cropRect = clipRect(cropRect);
        invalidate();
        refreshPanels();
        refreshStatus();
        return;
      }
    }
  }

  function clipRect(r: Rect): Rect {
    const x = clamp(Math.round(r.x), 0, baseCanvas.width);
    const y = clamp(Math.round(r.y), 0, baseCanvas.height);
    return { x, y, w: clamp(Math.round(r.w), 0, baseCanvas.width - x), h: clamp(Math.round(r.h), 0, baseCanvas.height - y) };
  }

  function shapeTo(d: Extract<Drag, { type: "create" }>, p: Point, shift: boolean, alt: boolean): void {
    const shape = d.shape;
    const start = d.start;
    if (isBox(shape.kind)) {
      let w = p.x - start.x;
      let h = p.y - start.y;
      if (shift) {
        const s = Math.max(Math.abs(w), Math.abs(h));
        w = Math.sign(w || 1) * s;
        h = Math.sign(h || 1) * s;
      }
      const r = alt ? { x: start.x - w, y: start.y - h, w: w * 2, h: h * 2 } : { x: start.x, y: start.y, w, h };
      Object.assign(shape, normalize(r));
    } else if (shape.kind === "line" || shape.kind === "arrow") {
      shape.pts = [start, shift ? snapAngle(start, p) : p];
    } else if (shift) {
      shape.pts = [start, p];
    } else {
      const last = shape.pts[shape.pts.length - 1]!;
      if (distance(last, p) * zoom >= 1.5) shape.pts.push(p);
    }
  }

  function resizeSelection(d: Extract<Drag, { type: "resize" }>, p: Point, shift: boolean, alt: boolean): void {
    const f = d.frame;
    const handle = d.handle;
    const local = rotate({ x: p.x - f.cx, y: p.y - f.cy }, -f.rot);
    const only = d.orig.length === 1 ? d.orig[0]! : null;
    const uniform = shift || (only && (only.kind === "text" || only.kind === "step"));
    const w = Math.max(f.w, 1e-6);
    const h = Math.max(f.h, 1e-6);
    let x0 = -w / 2;
    let x1 = w / 2;
    let y0 = -h / 2;
    let y1 = h / 2;
    const west = handle.includes("w");
    const east = handle.includes("e");
    const north = handle.includes("n");
    const south = handle.includes("s");
    if (west) x0 = alt ? -Math.abs(local.x) : local.x;
    if (east) x1 = alt ? Math.abs(local.x) : local.x;
    if (north) y0 = alt ? -Math.abs(local.y) : local.y;
    if (south) y1 = alt ? Math.abs(local.y) : local.y;
    if (alt) {
      if (west) x1 = -x0;
      if (east) x0 = -x1;
      if (north) y1 = -y0;
      if (south) y0 = -y1;
    }
    if (uniform) {
      const horizontal = west || east;
      const vertical = north || south;
      let sx = (x1 - x0) / w;
      let sy = (y1 - y0) / h;
      const s = horizontal && vertical ? Math.max(Math.abs(sx), Math.abs(sy)) : horizontal ? Math.abs(sx) : Math.abs(sy);
      sx = Math.sign(sx || 1) * s;
      sy = Math.sign(sy || 1) * s;
      if (horizontal) {
        if (alt) [x0, x1] = [(-w * sx) / 2, (w * sx) / 2];
        else if (west) x0 = x1 - w * sx;
        else x1 = x0 + w * sx;
      } else [x0, x1] = [(-w * sx) / 2, (w * sx) / 2];
      if (vertical) {
        if (alt) [y0, y1] = [(-h * sy) / 2, (h * sy) / 2];
        else if (north) y0 = y1 - h * sy;
        else y1 = y0 + h * sy;
      } else [y0, y1] = [(-h * sy) / 2, (h * sy) / 2];
    }
    const sx = (x1 - x0) / w;
    const sy = (y1 - y0) / h;
    if (only && isBox(only.kind)) {
      const next = structuredClone(only);
      const centre = rotate({ x: (x0 + x1) / 2, y: (y0 + y1) / 2 }, f.rot);
      if (only.kind === "text" || only.kind === "step") {
        next.fontSize = Math.max(4, only.fontSize * Math.abs(sx));
        layout(next);
      } else {
        next.w = Math.abs(x1 - x0);
        next.h = Math.abs(y1 - y0);
      }
      next.x = f.cx + centre.x - next.w / 2;
      next.y = f.cy + centre.y - next.h / 2;
      replace(next);
      statusInfo.textContent = `${Math.round(next.w)} × ${Math.round(next.h)}`;
      return;
    }
    const map = (q: Point) => ({ x: f.cx + x0 + (q.x - (f.cx - w / 2)) * sx, y: f.cy + y0 + (q.y - (f.cy - h / 2)) * sy });
    for (const orig of d.orig) replace(mapped(orig, map, sx, sy));
    statusInfo.textContent = `${Math.round(Math.abs(x1 - x0))} × ${Math.round(Math.abs(y1 - y0))}`;
  }

  function replace(next: Shape): void {
    const index = shapes.findIndex((s) => s.id === next.id);
    if (index >= 0) shapes[index] = next;
  }

  function release(): void {
    const d = drag;
    drag = null;
    if (!d) return;
    if (d.type === "create") {
      const shape = d.shape;
      const b = boundsOf(shape);
      const tiny = isBox(shape.kind) ? Math.max(shape.w, shape.h) * zoom < 3 : shape.kind === "pen" || shape.kind === "highlight" ? false : distance(shape.pts[0]!, shape.pts[1]!) * zoom < 3;
      if (tiny || (shape.kind === "blur" && (shape.w < 1 || shape.h < 1)) || b.w <= 0) {
        shapes = shapes.filter((s) => s !== shape);
        selected.clear();
        nameCounts[shape.kind]!--;
      } else pushStep(d.pre, LABELS[shape.kind], shape.kind);
      changed();
    } else if (d.type === "crop") {
      if (cropRect && (cropRect.w < 2 || cropRect.h < 2)) cropRect = null;
      refreshPanels();
      invalidate();
    } else {
      changed(false);
    }
    statusInfo.textContent = "";
    refreshStatus();
  }

  view.addEventListener("pointerup", (event) => {
    if (view.hasPointerCapture(event.pointerId)) view.releasePointerCapture(event.pointerId);
    release();
    setCursor(eventPoint(event));
  });
  view.addEventListener("pointercancel", () => release());
  view.addEventListener("lostpointercapture", () => release());

  view.addEventListener("dblclick", (event) => {
    if (tool !== "select") return;
    const screen = eventPoint(event);
    const hit = shapeAt(toImage(screen.x, screen.y));
    if (hit?.kind === "text") beginText(hit, snapshot());
  });

  view.addEventListener(
    "wheel",
    (event) => {
      event.preventDefault();
      if (!ready) return;
      const screen = eventPoint(event);
      const scale = event.deltaMode === 1 ? 40 : event.deltaMode === 2 ? 800 : 1;
      const dy = event.deltaY * scale;
      const dx = event.deltaX * scale;
      if (!event.ctrlKey && Math.abs(dx) > Math.abs(dy)) {
        panX -= dx;
        afterView();
        return;
      }
      zoomBy(Math.exp(-dy * (event.ctrlKey ? 0.01 : 0.0018)), screen);
    },
    { passive: false },
  );

  /** The colour of the flattened picture at an image point. */
  function colorAt(p: Point): string | null {
    if (p.x < 0 || p.y < 0 || p.x >= composite.width || p.y >= composite.height) return null;
    if (compositeStale) compose(true);
    const [r = 0, gr = 0, b = 0] = composite.getContext("2d")!.getImageData(Math.floor(p.x), Math.floor(p.y), 1, 1).data;
    return `#${[r, gr, b].map((v) => v.toString(16).padStart(2, "0")).join("")}`;
  }

  function sample(p: Point, toFill: boolean): void {
    const hex = colorAt(p);
    if (!hex) return;
    setStyle(toFill ? "fill" : "stroke", hex);
    say(`Took ${hex} for the ${toFill ? "fill" : "stroke"}`);
  }

  // ---------------------------------------------------------------- tools

  function setTool(next: ToolId): void {
    commitText();
    if (tool === "crop" && next !== "crop") cropRect = null;
    tool = next;
    for (const [id, node] of toolButtons) node.classList.toggle("on", id === tool);
    hoverId = 0;
    hoverHandle = null;
    if (next === "crop") showTab("adjust");
    else if (activeTab === "adjust" && next !== "eyedropper" && next !== "hand" && next !== "zoom") showTab("properties");
    setCursor(null);
    changed(false);
  }

  /** The kinds whose style the property controls change now. */
  function styleTargets(): { shapes: Shape[]; kinds: Kind[] } {
    const list = selectedShapes();
    if (list.length) return { shapes: list, kinds: [...new Set(list.map((s) => s.kind))] };
    const kind = (BOX_KINDS.has(tool as Kind) || ["line", "arrow", "pen", "highlight"].includes(tool) ? tool : "rect") as Kind;
    return { shapes: [], kinds: [kind] };
  }

  /** Sets a style of the selection, or of the next shape. `gesture` names one picker drag. */
  function setStyle<K extends keyof Style>(key: K, value: Style[K], gesture = ""): void {
    const { shapes: list, kinds } = styleTargets();
    for (const kind of kinds) styles[kind][key] = value;
    if (list.length) {
      const label = key === "blend" ? `Blend mode: ${blendName(value as Blend)}` : STYLE_LABELS[key];
      const icon: IconKey = key === "blend" ? "blend" : key === "fontSize" || key === "bold" ? "text" : key === "opacity" ? "adjust" : "style";
      record(label, icon, gesture || `style:${key}`);
      for (const shape of list) {
        (shape as Style)[key] = value;
        layout(shape);
      }
      changed();
    } else changed(false);
  }

  // ---------------------------------------------------------------- panels

  let panelKey = "";
  let layersKey = "";
  let historyKey = "";
  const updaters: (() => void)[] = [];

  function showTab(id: keyof typeof panes): void {
    activeTab = id;
    for (const [key, node] of tabButtons) {
      node.classList.toggle("on", key === id);
      node.setAttribute("aria-selected", String(key === id));
    }
    for (const [key, pane] of Object.entries(panes)) pane.hidden = key !== id;
    panelKey = "";
    layersKey = "";
    historyKey = "";
    refreshPanels();
  }

  /** What decides the controls of Properties, beyond the values they show. */
  function structureKey(): string {
    const list = selectedShapes()
      .map((s) => `${s.id}:${s.kind}:${s.mask ? s.mask.kind : "-"}:${s.filters.map((f) => f.id).join(".")}:${s.group}`)
      .join(",");
    return `${+backgroundActive}|${maskEdit}|${list}|${bgFilters.map((f) => f.id).join(".")}`;
  }

  function refreshPanels(): void {
    swatchStroke.style.background = styleOf().stroke;
    const fill = styleOf().fill;
    swatchFill.style.background = fill || "transparent";
    swatchFill.classList.toggle("none", !fill);
    if (activeTab === "layers") {
      // Rebuilt only when the list changes, so a click and a double-click land on the same row.
      const layers =
        shapes
          .map(
            (s) =>
              `${s.id}:${s.name}:${+s.hidden}${+s.locked}:${s.stroke}:${s.kind === "text" ? s.text : ""}:${s.blend}:${s.filters.length}:${s.mask ? +s.mask.enabled : "-"}:${s.group}`,
          )
          .join("|") + `|bg:${bgFilters.length}`;
      if (layers !== layersKey) {
        layersKey = layers;
        buildLayers();
      }
      for (const row of panes.layers.querySelectorAll<HTMLElement>(".ie-layer")) {
        const id = Number(row.dataset.id);
        row.classList.toggle("on", id === BG ? backgroundActive : selected.has(id));
      }
      return;
    }
    if (activeTab === "history") {
      const key = `${droppedSteps}|${cursor}|${steps.map((s) => s.label).join("\u0001")}`;
      if (key !== historyKey) {
        historyKey = key;
        buildHistory();
      }
      return;
    }
    const key = `${activeTab}|${tool}|${[...selected].join(",")}|${shapes.length}|${cropRect ? 1 : 0}|${baseCanvas.width}x${baseCanvas.height}|${structureKey()}`;
    if (key !== panelKey) {
      panelKey = key;
      updaters.length = 0;
      const scroll = panes[activeTab].scrollTop;
      if (activeTab === "properties") buildProperties();
      else buildAdjust();
      panes[activeTab].scrollTop = scroll;
    }
    for (const update of updaters) update();
  }

  /** The style that the controls show: the first selected shape, or the tool. */
  function styleOf(): Shape | Style {
    const { shapes: list, kinds } = styleTargets();
    return list[0] ?? styles[kinds[0]!];
  }

  function field(label: string, control: HTMLElement): HTMLElement {
    const row = el("label", "ie-field");
    row.append(el("span", "ie-label", label), control);
    return row;
  }

  /** A button that shows a colour and opens the picker for it. */
  function colorWell(title: string, get: () => string, set: (value: string, gesture: string) => void, allowNone = false): HTMLButtonElement {
    const well = button("ie-well", "<span></span>", title, () => openPicker(well, { title, get, set, allowNone }));
    const inner = well.firstElementChild as HTMLElement;
    updaters.push(() => {
      const value = get();
      inner.style.background = value || "transparent";
      well.classList.toggle("none", !value);
    });
    return well;
  }

  function colorControl(key: "stroke" | "fill", allowNone: boolean): HTMLElement {
    const wrap = el("div", "ie-color");
    const well = colorWell(STYLE_LABELS[key], () => styleOf()[key], (value, gesture) => setStyle(key, value, gesture), allowNone);
    const swatches = el("div", "ie-swatches");
    if (allowNone) {
      const none = button("ie-chip none", "", "No fill", () => setStyle(key, ""));
      swatches.append(none);
    }
    for (const color of COLORS) {
      const chip = button("ie-chip", "", color, () => setStyle(key, color));
      chip.style.background = color;
      chip.dataset.color = color;
      swatches.append(chip);
    }
    wrap.append(well, swatches);
    updaters.push(() => {
      const value = styleOf()[key];
      for (const chip of swatches.children) (chip as HTMLElement).classList.toggle("on", (chip as HTMLElement).dataset.color === value || (!value && chip.classList.contains("none")));
    });
    return wrap;
  }

  function rangeControl(min: number, max: number, step: number, get: () => number, set: (value: number) => void, unit = ""): HTMLElement {
    const wrap = el("div", "ie-range");
    const range = el("input");
    range.type = "range";
    range.min = String(min);
    range.max = String(max);
    range.step = String(step);
    const number = el("input", "ie-number");
    number.type = "number";
    number.step = String(step);
    const tail = el("span", "ie-unit", unit);
    range.addEventListener("input", () => set(Number(range.value)));
    number.addEventListener("change", () => {
      const value = Number(number.value);
      if (Number.isFinite(value)) set(value);
    });
    wrap.append(range, number);
    if (unit) wrap.append(tail);
    updaters.push(() => {
      const value = get();
      if (document.activeElement !== range) range.value = String(value);
      if (document.activeElement !== number) number.value = String(Math.round(value * 100) / 100);
    });
    return wrap;
  }

  function numberInput(get: () => number, set: (value: number) => void): HTMLInputElement {
    const input = el("input", "ie-number");
    input.type = "number";
    input.addEventListener("change", () => {
      const value = Number(input.value);
      if (Number.isFinite(value)) set(value);
    });
    updaters.push(() => {
      if (document.activeElement !== input) input.value = String(Math.round(get() * 10) / 10);
    });
    return input;
  }

  function checkbox(get: () => boolean, set: (value: boolean) => void): HTMLInputElement {
    const input = el("input");
    input.type = "checkbox";
    input.addEventListener("change", () => set(input.checked));
    updaters.push(() => (input.checked = get()));
    return input;
  }

  function blendSelect(get: () => Blend, set: (value: Blend) => void): HTMLSelectElement {
    const select = el("select", "ie-select");
    for (const [value, label] of BLENDS) {
      const option = el("option");
      option.value = value;
      option.textContent = label;
      select.append(option);
    }
    select.addEventListener("change", () => set(select.value as Blend));
    updaters.push(() => {
      if (document.activeElement !== select) select.value = get();
    });
    return select;
  }

  function buildProperties(): void {
    const pane = panes.properties;
    pane.replaceChildren();
    const { shapes: list, kinds } = styleTargets();
    const has = (...wanted: Kind[]) => kinds.some((k) => wanted.includes(k));
    if (!list.length && backgroundActive) return buildBackground(pane);
    const head = el("div", "ie-pane-head");
    head.textContent = list.length
      ? list.length === 1
        ? list[0]!.name
        : `${list.length} objects`
      : `${TOOLS.find((t) => t.id === tool)?.label ?? ""} tool${tool === "select" ? "" : " — next shape"}`;
    pane.append(head);
    if (!list.length && (tool === "select" || tool === "hand" || tool === "zoom" || tool === "crop" || tool === "eyedropper")) {
      const note = el("p", "ie-note");
      note.textContent =
        tool === "crop"
          ? "Drag on the picture to choose the area to keep. Adjust holds the crop controls."
          : "Select an object to change it, or pick a drawing tool to set its style. Click Background in Layers for its filters.";
      pane.append(note);
      if (tool !== "crop") pane.append(shortcutsBox());
      return;
    }

    const layer = box("Layer");
    layer.body.append(
      field("Blend", blendSelect(() => styleOf().blend, (v) => (list.length ? setBlend(selectedShapes(), v) : setStyle("blend", v)))),
      field("Opacity", rangeControl(0, 100, 1, () => Math.round(styleOf().opacity * 100), (v) => setStyle("opacity", clamp(v, 0, 100) / 100), "%")),
    );
    pane.append(layer.root);

    if (!has("blur")) {
      const stroke = box(has("text") && kinds.length === 1 ? "Text colour" : has("step") && kinds.length === 1 ? "Colour" : "Stroke");
      stroke.body.append(colorControl("stroke", false));
      if (has("rect", "ellipse", "line", "arrow", "pen", "highlight"))
        stroke.body.append(field("Width", rangeControl(0, 60, 1, () => styleOf().width, (v) => setStyle("width", Math.max(0, v)), "px")));
      pane.append(stroke.root);
    }
    if (has("rect", "ellipse", "text")) {
      const fill = box(has("text") && kinds.length === 1 ? "Background" : "Fill");
      fill.body.append(colorControl("fill", true));
      if (has("rect", "text")) fill.body.append(field("Corners", rangeControl(0, 60, 1, () => styleOf().radius, (v) => setStyle("radius", Math.max(0, v)), "px")));
      pane.append(fill.root);
    }
    if (has("text", "step")) {
      const type = box("Type");
      type.body.append(field("Size", rangeControl(8, 160, 1, () => styleOf().fontSize, (v) => setStyle("fontSize", clamp(v, 4, 600)), "px")));
      if (has("text")) type.body.append(field("Bold", checkbox(() => styleOf().bold, (v) => setStyle("bold", v))));
      if (list.length === 1 && list[0]!.kind === "step") {
        const id = list[0]!.id;
        const current = () => shapes.find((s) => s.id === id);
        type.body.append(
          field(
            "Number",
            numberInput(
              () => current()?.num ?? 0,
              (v) => {
                const shape = current();
                if (!shape) return;
                record("Step number", "step", "num");
                shape.num = Math.max(0, Math.round(v));
                shape.name = `Step ${shape.num}`;
                changed();
              },
            ),
          ),
        );
      }
      if (list.length === 1 && list[0]!.kind === "text") {
        const id = list[0]!.id;
        type.body.append(
          button("ie-btn wide", "Edit text", "Edit the text (Enter)", () => {
            const shape = shapes.find((s) => s.id === id);
            if (shape) beginText(shape, snapshot());
          }),
        );
      }
      pane.append(type.root);
    }
    if (has("blur")) {
      const redact = box("Redact");
      const mode = el("div", "ie-seg");
      for (const [value, label] of [
        ["pixelate", "Pixelate"],
        ["blur", "Blur"],
      ] as const) {
        const node = button("ie-btn small", label, "", () => setStyle("blur", value));
        updaters.push(() => node.classList.toggle("on", styleOf().blur === value));
        mode.append(node);
      }
      redact.body.append(mode, field("Strength", rangeControl(2, 64, 1, () => styleOf().strength, (v) => setStyle("strength", clamp(v, 2, 200)), "px")));
      pane.append(redact.root);
    }
    if (list.length === 1) pane.append(maskBox(list[0]!));
    if (list.length) pane.append(filtersBox(list.map((s) => s.id)));
    if (list.length === 1) pane.append(transformBox(list[0]!));
    if (list.length) {
      const arrangeBox = box("Arrange");
      const alignRow = el("div", "ie-row");
      for (const [where, label, icon] of ALIGN) alignRow.append(button("ie-icon", ICONS[icon], `Align ${label.toLowerCase()}`, () => align(where)));
      const note = el("p", "ie-note", list.length > 1 ? "Aligns to the selection." : "Aligns to the picture.");
      const orderRow = el("div", "ie-row");
      orderRow.append(
        button("ie-btn small", "Front", "Bring to front (Ctrl+Shift+])", () => arrange(Infinity)),
        button("ie-icon", ICONS.forward, "Bring forward (Ctrl+])", () => arrange(1)),
        button("ie-icon", ICONS.backward, "Send backward (Ctrl+[)", () => arrange(-1)),
        button("ie-btn small", "Back", "Send to back (Ctrl+Shift+[)", () => arrange(-Infinity)),
      );
      if (list.length > 1) orderRow.append(button("ie-btn small", "Group", "Group (Ctrl+G)", () => groupSelection()));
      if (list.some((s) => s.group)) orderRow.append(button("ie-btn small", "Ungroup", "Ungroup (Ctrl+Shift+G)", () => ungroupSelection()));
      orderRow.append(button("ie-icon danger", ICONS.trash, "Delete (Del)", () => deleteSelection()));
      arrangeBox.body.append(alignRow, note, orderRow);
      pane.append(arrangeBox.root);
    }
  }

  function buildBackground(pane: HTMLElement): void {
    const head = el("div", "ie-pane-head", "Background");
    pane.append(head, filtersBox([BG]), colorBox());
    pane.append(el("p", "ie-note", "Crop, rotation, and size are in Adjust. Background filters run before every layer above them."));
  }

  function maskBox(shape: Shape): HTMLElement {
    const b = box("Mask");
    const id = shape.id;
    const live = () => shapes.filter((s) => s.id === id);
    const mask = () => shapes.find((s) => s.id === id)?.mask ?? null;
    if (!shape.mask) {
      const row = el("div", "ie-row");
      row.append(
        button("ie-btn small", `${ICONS.rect} Rectangle`, "Add a rectangle mask", () => addMask(live(), "rect")),
        button("ie-btn small", `${ICONS.ellipse} Ellipse`, "Add an ellipse mask", () => addMask(live(), "ellipse")),
      );
      b.body.append(row, el("p", "ie-note", "Shows the layer only inside the shape. Feather softens the edge."));
      return b.root;
    }
    const kind = el("div", "ie-seg");
    for (const [value, label] of [
      ["rect", "Rectangle"],
      ["ellipse", "Ellipse"],
    ] as const) {
      const node = button("ie-btn small", label, "", () => changeMask(live(), "Mask shape", (m) => (m.kind = value)));
      updaters.push(() => node.classList.toggle("on", mask()?.kind === value));
      kind.append(node);
    }
    const flags = el("div", "ie-row ie-flags");
    flags.append(
      field("Invert", checkbox(() => !!mask()?.inverted, (v) => changeMask(live(), v ? "Invert mask" : "Uninvert mask", (m) => (m.inverted = v)))),
      field("On", checkbox(() => !!mask()?.enabled, (v) => changeMask(live(), v ? "Enable mask" : "Disable mask", (m) => (m.enabled = v)))),
    );
    const actions = el("div", "ie-row");
    const edit = button("ie-btn small", `${ICONS.mask} Edit in canvas`, "Move and size the mask with handles in the canvas", () => toggleMaskEdit(id));
    updaters.push(() => edit.classList.toggle("on", maskEdit === id));
    actions.append(edit, button("ie-btn small danger", "Delete", "Delete the mask", () => deleteMask(live())));
    b.body.append(
      kind,
      field("Feather", rangeControl(0, 200, 1, () => mask()?.feather ?? 0, (v) => changeMask(live(), "Mask feather", (m) => (m.feather = clamp(v, 0, 1000)), "mask:feather"), "px")),
      flags,
      actions,
    );
    return b.root;
  }

  const UP = svg("M8 12.5v-9M4.5 7L8 3.5 11.5 7");
  const DOWN = svg("M8 3.5v9M4.5 9L8 12.5 11.5 9");

  /** The filter stack of one layer, or an Add menu for several. `BG` stands for the Background. */
  function filtersBox(targets: number[]): HTMLElement {
    const b = box("Filters");
    const add = el("select", "ie-select");
    add.setAttribute("aria-label", "Add a filter");
    const first = el("option", "", "Add a filter…");
    first.value = "";
    add.append(first);
    for (const kind of FILTER_KINDS) {
      const option = el("option");
      option.value = kind;
      option.textContent = FILTERS[kind].label;
      add.append(option);
    }
    add.addEventListener("change", () => {
      const kind = add.value as FilterKind;
      add.value = "";
      if (kind) addFilter(targets, kind);
    });
    if (targets.length !== 1) {
      b.body.append(add, el("p", "ie-note", "Adds the filter to every selected object. Select one to change its filters."));
      return b.root;
    }
    const target = targets[0]!;
    const list = filtersOf(target) ?? [];
    list.forEach((f, index) => {
      const info = FILTERS[f.kind];
      const live = () => filtersOf(target)?.find((x) => x.id === f.id);
      const row = el("div", "ie-filter");
      const head = el("div", "ie-filter-head");
      const eye = button("ie-icon small", ICONS.eye, "Hide the filter", () =>
        changeFilter(target, f.id, `${live()?.on ? "Hide" : "Show"} filter: ${info.label}`, (x) => (x.on = !x.on)),
      );
      updaters.push(() => {
        const on = live()?.on ?? true;
        eye.innerHTML = on ? ICONS.eye : ICONS.eyeOff;
        eye.title = on ? "Hide the filter" : "Show the filter";
        row.classList.toggle("off", !on);
      });
      const up = button("ie-icon small", UP, "Move up: runs earlier", () => moveFilter(target, f.id, -1));
      const down = button("ie-icon small", DOWN, "Move down: runs later", () => moveFilter(target, f.id, 1));
      up.disabled = index === 0;
      down.disabled = index === list.length - 1;
      head.append(eye, el("span", "ie-filter-name", info.label), up, down, button("ie-icon small danger", ICONS.trash, "Remove the filter", () => removeFilter(target, f.id)));
      row.append(head);
      const set = (label: string, key: string, patch: (x: Filter) => void) => changeFilter(target, f.id, `Filter: ${info.label}${label}`, patch, `filter:${f.id}:${key}`);
      const name = f.kind === "shadow" || f.kind === "glow" ? "Blur" : f.kind === "pixelate" ? "Block" : "Amount";
      row.append(field(name, rangeControl(info.min, info.max, info.step, () => live()?.amount ?? 0, (v) => set("", "amount", (x) => (x.amount = clamp(v, info.min, info.max))), info.unit)));
      if (f.kind === "shadow") {
        const grid = el("div", "ie-grid");
        grid.append(
          field("X", numberInput(() => live()?.dx ?? 0, (v) => set(" offset", "dx", (x) => (x.dx = clamp(v, -500, 500))))),
          field("Y", numberInput(() => live()?.dy ?? 0, (v) => set(" offset", "dy", (x) => (x.dy = clamp(v, -500, 500))))),
        );
        row.append(grid);
      }
      if (f.kind === "shadow" || f.kind === "glow")
        row.append(field("Colour", colorWell(`${info.label} colour`, () => live()?.color ?? "#000000", (v, gesture) => changeFilter(target, f.id, `Filter: ${info.label} colour`, (x) => (x.color = v), gesture))));
      b.body.append(row);
    });
    if (!list.length) b.body.append(el("p", "ie-note", "None yet. Filters run top to bottom and change nothing for good."));
    b.body.append(add);
    return b.root;
  }

  function transformBox(shape: Shape): HTMLElement {
    const t = box("Transform");
    const grid = el("div", "ie-grid");
    const current = () => shapes.find((s) => s.id === shape.id) ?? shape;
    const bounds = () => (isBox(current().kind) ? { x: current().x, y: current().y, w: current().w, h: current().h } : boundsOf(current()));
    const setBounds = (next: Partial<Rect>) => {
      const s = current();
      const b = bounds();
      const target = { ...b, ...next };
      if (target.w <= 0 || target.h <= 0) return;
      const moving = next.x !== undefined || next.y !== undefined;
      record(moving ? `Move ${s.name}` : `Resize ${s.name}`, moving ? "move" : "resize", "transform");
      if (isBox(s.kind)) {
        if (s.kind === "text" || s.kind === "step") {
          const scale = next.w !== undefined ? target.w / b.w : next.h !== undefined ? target.h / b.h : 1;
          s.fontSize = Math.max(4, s.fontSize * scale);
          layout(s);
          shifted(s, structuredClone(s), target.x - s.x, target.y - s.y);
        } else if (moving) shifted(s, structuredClone(s), target.x - s.x, target.y - s.y);
        else Object.assign(s, target);
      } else {
        const sx = target.w / Math.max(b.w, 1e-6);
        const sy = target.h / Math.max(b.h, 1e-6);
        replace(mapped(s, (q) => ({ x: target.x + (q.x - b.x) * sx, y: target.y + (q.y - b.y) * sy }), sx, sy));
      }
      changed();
    };
    grid.append(
      field("X", numberInput(() => bounds().x, (v) => setBounds({ x: v }))),
      field("Y", numberInput(() => bounds().y, (v) => setBounds({ y: v }))),
      field("W", numberInput(() => bounds().w, (v) => setBounds({ w: v }))),
      field("H", numberInput(() => bounds().h, (v) => setBounds({ h: v }))),
    );
    if (isBox(shape.kind) && shape.kind !== "blur") {
      grid.append(
        field(
          "Turn",
          numberInput(
            () => (current().rot * 180) / Math.PI,
            (v) => {
              record(`Rotate ${current().name}`, "rotate", "transform");
              current().rot = (v * Math.PI) / 180;
              changed();
            },
          ),
        ),
      );
    }
    t.body.append(grid);
    return t.root;
  }

  function shortcutsBox(): HTMLElement {
    const keys = box("Keys");
    const list = el("dl", "ie-keys");
    const rows: [string, string][] = [
      ["Ctrl+Z, Ctrl+Y", "Undo, redo"],
      ["Ctrl+C V X D", "Copy, paste, cut, duplicate"],
      ["Ctrl+A", "Select all"],
      ["Ctrl+G", "Group, Shift ungroups"],
      ["Del", "Delete"],
      ["Arrows", "Nudge 1 px, Shift 10 px"],
      ["Ctrl+] / [", "Forward / backward"],
      ["[ / ]", "Thinner / wider stroke"],
      ["Shift+F10", "Layer menu"],
      ["X / D", "Swap / reset colors"],
      ["Space-drag", "Pan"],
      ["Ctrl+0, Ctrl+1", "Fit, actual pixels"],
      ["Ctrl+S", "Save"],
      ["Esc", "Deselect, then close"],
    ];
    for (const [key, what] of rows) {
      const dt = el("dt");
      dt.textContent = key;
      const dd = el("dd");
      dd.textContent = what;
      list.append(dt, dd);
    }
    keys.body.append(list);
    return keys.root;
  }

  // ---- history

  function buildHistory(): void {
    const pane = panes.history;
    pane.replaceChildren();
    const head = el("div", "ie-pane-head");
    head.textContent = `${steps.length - 1 + droppedSteps} change${steps.length - 1 + droppedSteps === 1 ? "" : "s"} · step ${cursor + droppedSteps} shown`;
    const list = el("ol", "ie-history");
    if (droppedSteps) {
      const item = el("li", "ie-step dropped");
      item.textContent = `${droppedSteps} older step${droppedSteps === 1 ? "" : "s"} dropped`;
      list.append(item);
    }
    let current: HTMLElement | null = null;
    steps.forEach((step, index) => {
      const item = el("li");
      const row = button(`ie-step${index === cursor ? " on" : ""}${index > cursor ? " future" : ""}`, ICONS[step.icon], index === cursor ? "" : `Go back to: ${step.label}`, () => jumpTo(index));
      const label = el("span", "ie-step-label");
      label.textContent = step.label;
      row.append(label);
      if (index === cursor) {
        row.setAttribute("aria-current", "step");
        current = row;
      }
      item.append(row);
      list.append(item);
    });
    pane.append(head, list, el("p", "ie-note", `Click a step to show it. Later steps stay, dimmed, until the next change. The last ${HISTORY_CAP} steps are kept.`));
    (current as HTMLElement | null)?.scrollIntoView({ block: "nearest" });
  }

  // ---- layers

  let dragLayer = 0;
  let renaming = 0;

  function buildLayers(): void {
    const pane = panes.layers;
    if (renaming && pane.querySelector(".ie-rename")) return;
    const scroll = pane.scrollTop;
    pane.replaceChildren();
    const head = el("div", "ie-pane-head");
    head.textContent = `${shapes.length} object${shapes.length === 1 ? "" : "s"} · right-click for more`;
    pane.append(head);
    const listNode = el("ul", "ie-layers");
    const groupNames = new Map<number, number>();
    for (const shape of shapes) if (shape.group && !groupNames.has(shape.group)) groupNames.set(shape.group, groupNames.size + 1);
    for (const listed of [...shapes].reverse()) {
      const id = listed.id;
      // The rows outlive undo and transforms, which put new objects in the list.
      const live = () => shapes.find((s) => s.id === id) ?? listed;
      const shape = listed;
      const row = el("li", "ie-layer");
      row.dataset.id = String(shape.id);
      row.classList.toggle("on", selected.has(shape.id));
      row.classList.toggle("hidden", shape.hidden);
      row.classList.toggle("locked", shape.locked);
      row.classList.toggle("grouped", !!shape.group);
      row.draggable = !renaming;
      const eye = button("ie-icon small", shape.hidden ? ICONS.eyeOff : ICONS.eye, shape.hidden ? "Show" : "Hide", (event) => {
        event.stopPropagation();
        setFlag([live()], "hidden", !live().hidden);
      });
      const lock = button("ie-icon small", shape.locked ? ICONS.lock : ICONS.unlock, shape.locked ? "Unlock" : "Lock", (event) => {
        event.stopPropagation();
        setFlag([live()], "locked", !live().locked);
      });
      const kind = el("span", "ie-layer-kind", ICONS[shape.kind === "blur" ? "blur" : shape.kind]);
      if (shape.kind !== "blur") kind.style.color = shape.stroke;
      const name = el("span", "ie-layer-name");
      name.textContent = shape.kind === "text" && shape.text ? `${shape.name} · ${shape.text.split("\n")[0]}` : shape.name;
      name.title = "Double-click to rename";
      const tags = el("span", "ie-layer-tags");
      const tag = (text: string, title: string, cls = "") => {
        const node = el("span", cls, "");
        node.textContent = text;
        node.title = title;
        tags.append(node);
      };
      if (shape.group) tag(`G${groupNames.get(shape.group)}`, "In a group", "group");
      if (shape.blend !== "source-over" && !(shape.kind === "highlight" && shape.blend === "multiply")) tag(blendName(shape.blend).slice(0, 4), `Blend: ${blendName(shape.blend)}`);
      if (shape.mask) tag("M", shape.mask.enabled ? "Masked" : "Mask off", shape.mask.enabled ? "mask" : "mask off");
      if (shape.filters.length) tag("fx", `${shape.filters.length} filter${shape.filters.length === 1 ? "" : "s"}`, "fx");
      const remove = button("ie-icon small danger", ICONS.trash, "Delete", (event) => {
        event.stopPropagation();
        record(`Delete ${live().name}`, "trash");
        shapes = shapes.filter((s) => s.id !== id);
        selected.delete(id);
        changed();
      });
      row.append(eye, lock, kind, name, tags, remove);
      row.addEventListener("click", (event) => {
        if (live().hidden || live().locked) return;
        const group = members(shape.id);
        if (event.shiftKey || event.ctrlKey) {
          const next = new Set(selected);
          const had = next.has(shape.id);
          for (const one of group) {
            if (had) next.delete(one);
            else next.add(one);
          }
          select(next);
        } else select(group);
      });
      row.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        event.stopPropagation();
        if (performance.now() - menuKeyAt < 600) return;
        if (!selected.has(id)) select(live().hidden || live().locked ? [id] : members(id));
        openMenu(shapeMenu(), event.clientX, event.clientY, false);
      });
      row.addEventListener("dblclick", () => rename(shape, name));
      row.addEventListener("pointerenter", () => {
        hoverId = shape.hidden ? 0 : shape.id;
        invalidate();
      });
      row.addEventListener("pointerleave", () => {
        hoverId = 0;
        invalidate();
      });
      row.addEventListener("dragstart", (event) => {
        dragLayer = shape.id;
        event.dataTransfer?.setData("text/plain", String(shape.id));
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        row.classList.add("dragging");
      });
      row.addEventListener("dragend", () => {
        dragLayer = 0;
        row.classList.remove("dragging");
      });
      row.addEventListener("dragover", (event) => {
        if (!dragLayer || dragLayer === shape.id) return;
        event.preventDefault();
        const r = row.getBoundingClientRect();
        const above = event.clientY < r.top + r.height / 2;
        row.classList.toggle("drop-above", above);
        row.classList.toggle("drop-below", !above);
      });
      row.addEventListener("dragleave", () => row.classList.remove("drop-above", "drop-below"));
      row.addEventListener("drop", (event) => {
        event.preventDefault();
        const moving = shapes.find((s) => s.id === dragLayer);
        if (!moving || moving.id === id) return;
        const r = row.getBoundingClientRect();
        const above = event.clientY < r.top + r.height / 2;
        record(`Reorder ${moving.name}`, "forward");
        shapes = shapes.filter((s) => s !== moving);
        // The list shows the top first, so "above" in the list is later in the stack.
        const index = shapes.findIndex((s) => s.id === id);
        shapes.splice(above ? index + 1 : index, 0, moving);
        changed();
      });
      listNode.append(row);
    }
    const background = el("li", "ie-layer background");
    background.dataset.id = String(BG);
    background.classList.toggle("on", backgroundActive);
    const bgTags = el("span", "ie-layer-tags");
    if (bgFilters.length) {
      const fx = el("span", "fx", "fx");
      fx.title = `${bgFilters.length} filter${bgFilters.length === 1 ? "" : "s"}`;
      bgTags.append(fx);
    }
    background.append(el("span", "ie-icon small", ICONS.lock), el("span", "ie-layer-kind", ICONS.open), el("span", "ie-layer-name", "Background"), bgTags);
    background.title = "The picture. Click for its filters and colour.";
    background.addEventListener("click", () => selectBackground());
    background.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (performance.now() - menuKeyAt < 600) return;
      selectBackground();
      openMenu(backgroundMenu(), event.clientX, event.clientY, false);
    });
    listNode.append(background);
    pane.append(listNode);
    if (!shapes.length) pane.append(el("p", "ie-note", "Every shape you draw becomes a layer here. Drag rows to reorder them, right-click for blend, mask, and filters."));
    pane.scrollTop = scroll;
  }

  function highlightLayer(): void {
    if (activeTab !== "layers") return;
    for (const row of panes.layers.querySelectorAll<HTMLElement>(".ie-layer")) row.classList.toggle("hover", Number(row.dataset.id) === hoverId);
  }

  function rename(shape: Shape, name: HTMLElement): void {
    renaming = shape.id;
    const input = el("input", "ie-rename");
    input.value = shape.name;
    const row = name.closest<HTMLElement>(".ie-layer");
    if (row) row.draggable = false;
    name.replaceWith(input);
    input.focus();
    input.select();
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return;
      done = true;
      renaming = 0;
      renameFinish = null;
      const value = input.value.trim();
      const current = shapes.find((s) => s.id === shape.id);
      if (keep && current && value && value !== current.name) {
        record(`Rename to ${value}`, "rename");
        current.name = value;
      }
      layersKey = "";
      changed(false);
    };
    input.addEventListener("blur", () => finish(true));
    renameFinish = finish;
  }
  let renameFinish: ((keep: boolean) => void) | null = null;

  // ---- adjust

  /** Brightness, contrast, and saturation of the Background layer. */
  function colorBox(): HTMLElement {
    const tone = box("Colour");
    const names: Record<keyof Adjust, string> = { brightness: "brightness", contrast: "contrast", saturation: "saturation" };
    const setAdjust = (key: keyof Adjust) => (v: number) => {
      record(`Adjust ${names[key]}`, "adjust", `adjust:${key}`);
      adjust[key] = clamp(Math.round(v), -100, 100);
      changed();
    };
    tone.body.append(
      field("Brightness", rangeControl(-100, 100, 1, () => adjust.brightness, setAdjust("brightness"))),
      field("Contrast", rangeControl(-100, 100, 1, () => adjust.contrast, setAdjust("contrast"))),
      field("Saturation", rangeControl(-100, 100, 1, () => adjust.saturation, setAdjust("saturation"))),
      button("ie-btn wide", "Reset colour", "", () => {
        if (!adjust.brightness && !adjust.contrast && !adjust.saturation) return;
        record("Reset colour", "adjust");
        adjust = { brightness: 0, contrast: 0, saturation: 0 };
        changed();
      }),
    );
    return tone.root;
  }

  function buildAdjust(): void {
    const pane = panes.adjust;
    pane.replaceChildren();

    const crop = box("Crop");
    if (cropRect) {
      const info = el("p", "ie-note");
      updaters.push(() => {
        const r = cropRect && clipRect(cropRect);
        if (r) info.textContent = `${r.w} × ${r.h} at ${r.x}, ${r.y}`;
      });
      const row = el("div", "ie-row");
      row.append(button("ie-btn primary", "Apply crop", "Apply the crop (Enter)", () => applyCrop()), button("ie-btn", "Cancel", "Drop the crop (Esc)", () => cancelCrop()));
      crop.body.append(info, row);
    } else {
      const row = el("div", "ie-row");
      row.append(button(`ie-btn ${tool === "crop" ? "on" : ""}`, "Crop tool", "Crop tool (C)", () => setTool("crop")));
      crop.body.append(row, el("p", "ie-note", tool === "crop" ? "Drag on the picture to choose the area to keep." : "Pick the tool, then drag the area to keep."));
    }
    pane.append(crop.root);

    const turn = box("Rotate and flip");
    const row = el("div", "ie-row");
    row.append(
      button("ie-icon", ICONS.turnLeft, "Rotate 90° left", () => turnPicture(-1)),
      button("ie-icon", ICONS.turnRight, "Rotate 90° right", () => turnPicture(1)),
      button("ie-icon", ICONS.flipH, "Flip horizontally", () => flipPicture(true)),
      button("ie-icon", ICONS.flipV, "Flip vertically", () => flipPicture(false)),
    );
    turn.body.append(row);
    pane.append(turn.root);

    // Image size scales the picture and every object with it.
    const size = box("Image size");
    const sw = el("input", "ie-number");
    const sh = el("input", "ie-number");
    sw.type = sh.type = "number";
    sw.min = sh.min = "1";
    sw.value = String(baseCanvas.width);
    sh.value = String(baseCanvas.height);
    const link = el("input");
    link.type = "checkbox";
    link.checked = true;
    sw.addEventListener("input", () => link.checked && (sh.value = String(Math.max(1, Math.round((Number(sw.value) * baseCanvas.height) / baseCanvas.width)))));
    sh.addEventListener("input", () => link.checked && (sw.value = String(Math.max(1, Math.round((Number(sh.value) * baseCanvas.width) / baseCanvas.height)))));
    const percent = el("div", "ie-row");
    for (const p of [25, 50, 75, 200]) {
      percent.append(
        button("ie-btn small", `${p}%`, "", () => {
          sw.value = String(Math.max(1, Math.round((baseCanvas.width * p) / 100)));
          sh.value = String(Math.max(1, Math.round((baseCanvas.height * p) / 100)));
        }),
      );
    }
    const sizeGrid = el("div", "ie-grid");
    sizeGrid.append(field("W", sw), field("H", sh));
    size.body.append(sizeGrid, field("Keep ratio", link), percent, button("ie-btn wide", "Resize image", "", () => resizePicture(Number(sw.value), Number(sh.value))));
    pane.append(size.root);

    // Canvas size adds or cuts space around the picture.
    const canvasBox = box("Canvas size");
    const cw = el("input", "ie-number");
    const ch = el("input", "ie-number");
    cw.type = ch.type = "number";
    cw.min = ch.min = "1";
    cw.value = String(baseCanvas.width);
    ch.value = String(baseCanvas.height);
    let anchor: [number, number] = [0.5, 0.5];
    const anchors = el("div", "ie-anchors");
    const anchorButtons: HTMLButtonElement[] = [];
    for (let y = 0; y <= 2; y++)
      for (let x = 0; x <= 2; x++) {
        const node = button("ie-anchor", "", "Anchor", () => {
          anchor = [x / 2, y / 2];
          anchorButtons.forEach((b) => b.classList.toggle("on", b === node));
        });
        if (x === 1 && y === 1) node.classList.add("on");
        anchorButtons.push(node);
        anchors.append(node);
      }
    let padColor = "#ffffff";
    const color = colorWell("Canvas fill", () => padColor, (value) => {
      padColor = value;
      for (const update of updaters) update();
    });
    const canvasGrid = el("div", "ie-grid");
    canvasGrid.append(field("W", cw), field("H", ch));
    const pad = el("div", "ie-row");
    for (const amount of [16, 32, 64]) {
      pad.append(
        button("ie-btn small", `+${amount}`, `Add ${amount} px on every side`, () => {
          cw.value = String(baseCanvas.width + amount * 2);
          ch.value = String(baseCanvas.height + amount * 2);
          anchor = [0.5, 0.5];
          anchorButtons.forEach((b, i) => b.classList.toggle("on", i === 4));
        }),
      );
    }
    const anchorRow = el("div", "ie-row top");
    anchorRow.append(field("Anchor", anchors), field("Fill", color));
    canvasBox.body.append(canvasGrid, pad, anchorRow, button("ie-btn wide", "Change canvas", "", () => resizeCanvas(Number(cw.value), Number(ch.value), anchor, padColor)));
    pane.append(canvasBox.root);

    pane.append(colorBox());
    const more = el("div", "ie-row");
    more.append(
      button("ie-btn small", `${ICONS.fx} Background filters`, "Show the filters of the Background layer", () => {
        selectBackground();
        showTab("properties");
      }),
    );
    pane.append(more);
  }

  // ---------------------------------------------------------------- picture operations

  /** Changes the bitmap by one recipe step and moves every shape with it. */
  function replaceBase(op: BaseOp, label: string, icon: IconKey, map: (p: Point) => Point, opts: { turn?: number; mirror?: boolean; sx?: number; sy?: number }): void {
    record(label, icon);
    const sx = opts.sx ?? 1;
    const sy = opts.sy ?? 1;
    shapes = shapes.map((orig) => {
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
    setBase([...ops, op]);
    cropRect = null;
    changed();
    fit(true);
  }

  function applyCrop(): void {
    const r = cropRect && clipRect(cropRect);
    if (!r || r.w < 1 || r.h < 1) return;
    replaceBase({ op: "crop", ...r }, "Crop", "crop", (p) => ({ x: p.x - r.x, y: p.y - r.y }), {});
    setTool("select");
    say(`Cropped to ${r.w} × ${r.h}`);
  }

  function cancelCrop(): void {
    cropRect = null;
    changed(false);
  }

  function turnPicture(direction: 1 | -1): void {
    commitText();
    const { width: w, height: h } = baseCanvas;
    replaceBase(
      { op: "turn", dir: direction },
      direction > 0 ? "Rotate canvas right" : "Rotate canvas left",
      direction > 0 ? "turnRight" : "turnLeft",
      direction > 0 ? (p) => ({ x: h - p.y, y: p.x }) : (p) => ({ x: p.y, y: w - p.x }),
      { turn: (direction * Math.PI) / 2 },
    );
  }

  function flipPicture(horizontal: boolean): void {
    commitText();
    const { width: w, height: h } = baseCanvas;
    replaceBase(
      { op: "flip", horizontal },
      horizontal ? "Flip horizontal" : "Flip vertical",
      horizontal ? "flipH" : "flipV",
      horizontal ? (p) => ({ x: w - p.x, y: p.y }) : (p) => ({ x: p.x, y: h - p.y }),
      { mirror: true },
    );
  }

  function resizePicture(w: number, h: number): void {
    w = Math.round(w);
    h = Math.round(h);
    if (!(w >= 1 && h >= 1 && w <= 16384 && h <= 16384)) return say("The size must be between 1 and 16384 pixels", "bad");
    if (w === baseCanvas.width && h === baseCanvas.height) return;
    const sx = w / baseCanvas.width;
    const sy = h / baseCanvas.height;
    replaceBase({ op: "resize", w, h }, `Image size ${w} × ${h}`, "resize", (p) => ({ x: p.x * sx, y: p.y * sy }), { sx, sy });
  }

  function resizeCanvas(w: number, h: number, anchor: [number, number], color: string): void {
    w = Math.round(w);
    h = Math.round(h);
    if (!(w >= 1 && h >= 1 && w <= 16384 && h <= 16384)) return say("The size must be between 1 and 16384 pixels", "bad");
    if (w === baseCanvas.width && h === baseCanvas.height) return;
    const ox = Math.round((w - baseCanvas.width) * anchor[0]);
    const oy = Math.round((h - baseCanvas.height) * anchor[1]);
    replaceBase({ op: "canvas", w, h, ox, oy, color }, `Canvas size ${w} × ${h}`, "crop", (p) => ({ x: p.x + ox, y: p.y + oy }), {});
  }

  // ---------------------------------------------------------------- saving

  /** The flattened picture at full resolution. */
  function flattened(): HTMLCanvasElement {
    commitText();
    compose(false);
    return composite;
  }

  async function save(copy: boolean): Promise<void> {
    if (busy || !ready) return;
    busy = true;
    root.classList.add("busy");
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
      const written = await bridge.savePicture(path, rgb, width, height, copy);
      savedVersion = version;
      say(`Saved ${fileName(written)}`, "good");
      options.onSaved(written);
      close();
    } catch (error) {
      say(`Could not save: ${String(error)}`, "bad");
    } finally {
      busy = false;
      root.classList.remove("busy");
    }
  }

  async function copyToClipboard(): Promise<void> {
    if (!ready) return;
    try {
      const canvas = flattened();
      const blob = await new Promise<Blob>((resolve, reject) => canvas.toBlob((made) => (made ? resolve(made) : reject("no picture")), "image/png"));
      await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
      say("Copied the picture", "good");
    } catch (error) {
      say(`Could not copy the picture: ${String(error)}`, "bad");
    }
  }

  // ---------------------------------------------------------------- closing

  function requestClose(): void {
    commitText();
    if (!dirty()) return close();
    ask(`Discard the changes to ${fileName(path)}?`, [
      { label: "Keep editing", run: () => view.focus() },
      { label: "Discard", tone: "danger", run: () => close() },
      { label: "Save", tone: "primary", run: () => void save(false) },
    ]);
  }

  function close(): void {
    if (!open) return;
    closeMenu();
    closePicker();
    open = false;
    window.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("keyup", onKeyUp, true);
    window.removeEventListener("blur", onBlur);
    observer.disconnect();
    root.remove();
    document.body.classList.remove("ie-open");
    if (returnFocus?.isConnected) returnFocus.focus();
  }

  // ---------------------------------------------------------------- context menu
  //
  // A menu is a column of buttons, one per row, with nothing between them but
  // separators, so the area that takes a click is the row that is drawn.

  interface MenuItem {
    label?: string;
    icon?: string;
    keys?: string;
    run?: () => void;
    disabled?: boolean;
    /** Shows a check column state; undefined for a plain command. */
    checked?: boolean;
    sub?: () => MenuItem[];
    /** A blend mode to show on the selection while the row has focus. */
    preview?: Blend;
    sep?: boolean;
  }
  interface MenuLevel {
    node: HTMLElement;
    items: MenuItem[];
    rows: (HTMLButtonElement | null)[];
    open: number;
  }
  const SEP: MenuItem = { sep: true };
  let menus: MenuLevel[] = [];
  let menuKeyAt = -Infinity;

  function setPreview(mode: Blend | null): void {
    if (previewBlend === mode) return;
    previewBlend = mode;
    invalidate(true);
  }

  function openMenu(items: MenuItem[], x: number, y: number, focusFirst: boolean): void {
    closeMenu();
    closePicker();
    commitText();
    showLevel(items, x, y, null);
    window.addEventListener("pointerdown", menuOutside, true);
    const first = menus[0]!;
    if (focusFirst) focusRow(0, nextEnabled(first, -1, 1));
    else first.node.focus();
  }

  function showLevel(items: MenuItem[], x: number, y: number, beside: DOMRect | null): MenuLevel {
    const depth = menus.length;
    const node = el("div", "ie-menu");
    node.setAttribute("role", "menu");
    node.tabIndex = -1;
    const level: MenuLevel = { node, items, rows: [], open: -1 };
    items.forEach((item, i) => {
      if (item.sep) {
        node.append(el("div", "ie-menu-sep"));
        level.rows.push(null);
        return;
      }
      const row = el("button", "ie-menu-item");
      row.type = "button";
      row.tabIndex = -1;
      row.setAttribute("role", item.checked !== undefined ? "menuitemcheckbox" : "menuitem");
      if (item.checked !== undefined) row.setAttribute("aria-checked", String(item.checked));
      if (item.sub) row.setAttribute("aria-haspopup", "menu");
      row.disabled = !!item.disabled;
      row.innerHTML = `<span class="ie-menu-check">${item.checked ? ICONS.check : ""}</span><span class="ie-menu-icon">${item.icon ?? ""}</span><span class="ie-menu-label"></span><span class="ie-menu-keys">${item.keys ?? ""}</span><span class="ie-menu-more">${item.sub ? ICONS.chevron : ""}</span>`;
      row.querySelector(".ie-menu-label")!.textContent = item.label ?? "";
      row.addEventListener("pointerenter", () => {
        if (row.disabled) {
          closeFrom(depth + 1);
          return;
        }
        focusRow(depth, i);
        if (item.sub) openSub(depth, i);
      });
      row.addEventListener("click", () => activate(depth, i, false));
      node.append(row);
      level.rows.push(row);
    });
    root.append(node);
    menus.push(level);
    const r = node.getBoundingClientRect();
    let left = x;
    let top = y;
    if (beside) {
      left = beside.right - 2;
      if (left + r.width > innerWidth - 4) left = beside.left - r.width + 2;
      top = beside.top - 4;
    }
    node.style.left = `${clamp(left, 4, Math.max(4, innerWidth - r.width - 4))}px`;
    node.style.top = `${clamp(top, 4, Math.max(4, innerHeight - r.height - 4))}px`;
    return level;
  }

  function closeFrom(depth: number): void {
    while (menus.length > depth) menus.pop()!.node.remove();
    const parent = menus[depth - 1];
    if (parent) {
      if (parent.open >= 0) parent.rows[parent.open]?.setAttribute("aria-expanded", "false");
      parent.open = -1;
    }
  }

  function closeMenu(): void {
    if (!menus.length) return;
    closeFrom(0);
    window.removeEventListener("pointerdown", menuOutside, true);
    setPreview(null);
  }

  function menuOutside(event: PointerEvent): void {
    if (menus.some((level) => level.node.contains(event.target as Node))) return;
    closeMenu();
  }

  function nextEnabled(level: MenuLevel, from: number, dir: number): number {
    const n = level.rows.length;
    const start = from < 0 ? (dir > 0 ? -1 : n) : from;
    for (let k = 1; k <= n; k++) {
      const i = (((start + dir * k) % n) + n) % n;
      const row = level.rows[i];
      if (row && !row.disabled) return i;
    }
    return -1;
  }

  function focusRow(depth: number, i: number): void {
    const level = menus[depth];
    if (!level || i < 0) return;
    if (level.open !== i) closeFrom(depth + 1);
    level.rows[i]?.focus();
    setPreview(level.items[i]?.preview ?? null);
  }

  function openSub(depth: number, i: number): void {
    const level = menus[depth];
    const item = level?.items[i];
    if (!level || !item?.sub || level.open === i) return;
    closeFrom(depth + 1);
    level.open = i;
    level.rows[i]!.setAttribute("aria-expanded", "true");
    showLevel(item.sub(), 0, 0, level.rows[i]!.getBoundingClientRect());
  }

  function activate(depth: number, i: number, fromKeys: boolean): void {
    const item = menus[depth]?.items[i];
    if (!item || item.disabled) return;
    if (item.sub) {
      openSub(depth, i);
      if (fromKeys) focusRow(depth + 1, nextEnabled(menus[depth + 1]!, -1, 1));
      return;
    }
    closeMenu();
    item.run?.();
    const active = document.activeElement;
    if (!active || active === document.body || !root.contains(active)) view.focus();
  }

  function menuKey(event: KeyboardEvent): void {
    // Keys act on the menu that holds the focus; a submenu opened by the pointer may lie beyond it.
    let depth = menus.findIndex((level) => level.node.contains(document.activeElement));
    if (depth < 0) depth = menus.length - 1;
    const level = menus[depth]!;
    const current = level.rows.findIndex((row) => row !== null && row === document.activeElement);
    const key = event.key;
    event.preventDefault();
    if (key === "Escape" && depth < menus.length - 1) {
      closeFrom(depth + 1);
      return;
    }
    if (key === "ArrowDown" || key === "ArrowUp") return focusRow(depth, nextEnabled(level, current, key === "ArrowDown" ? 1 : -1));
    if (key === "Home") return focusRow(depth, nextEnabled(level, -1, 1));
    if (key === "End") return focusRow(depth, nextEnabled(level, -1, -1));
    if (key === "ArrowRight") {
      if (current >= 0 && level.items[current]?.sub) activate(depth, current, true);
      return;
    }
    if ((key === "ArrowLeft" || key === "Escape") && depth > 0) {
      const parent = menus[depth - 1]!;
      const index = parent.open;
      closeFrom(depth);
      focusRow(depth - 1, index);
      return;
    }
    if (key === "Escape" || key === "Tab" || key === "ContextMenu" || (key === "F10" && event.shiftKey)) {
      closeMenu();
      view.focus();
      return;
    }
    if ((key === "Enter" || key === " ") && current >= 0) activate(depth, current, true);
  }

  const BLEND_MENU: (Blend | "|")[] = [
    "source-over",
    "|",
    "darken",
    "multiply",
    "color-burn",
    "|",
    "lighten",
    "screen",
    "color-dodge",
    "|",
    "overlay",
    "soft-light",
    "hard-light",
    "|",
    "difference",
    "exclusion",
    "|",
    "hue",
    "saturation",
    "color",
    "luminosity",
  ];

  function blendMenu(): MenuItem[] {
    const list = selectedShapes();
    return BLEND_MENU.map((value) =>
      value === "|"
        ? SEP
        : { label: blendName(value), checked: list.length > 0 && list.every((s) => s.blend === value), preview: value, run: () => setBlend(selectedShapes(), value) },
    );
  }

  function maskMenu(): MenuItem[] {
    const list = selectedShapes();
    const one = list.length === 1 ? list[0]! : null;
    const masked = list.filter((s) => s.mask);
    const inverted = masked.length > 0 && masked.every((s) => s.mask!.inverted);
    const enabled = masked.length > 0 && masked.every((s) => s.mask!.enabled);
    return [
      { label: "Add rectangle mask", icon: ICONS.rect, disabled: !list.length, run: () => addMask(selectedShapes(), "rect") },
      { label: "Add ellipse mask", icon: ICONS.ellipse, disabled: !list.length, run: () => addMask(selectedShapes(), "ellipse") },
      SEP,
      { label: "Edit mask in canvas", icon: ICONS.mask, checked: !!one && maskEdit === one.id, disabled: !one?.mask, run: () => toggleMaskEdit(one!.id) },
      { label: "Invert mask", checked: inverted, disabled: !masked.length, run: () => changeMask(selectedShapes(), inverted ? "Uninvert mask" : "Invert mask", (m) => (m.inverted = !inverted)) },
      { label: "Enable mask", checked: enabled, disabled: !masked.length, run: () => changeMask(selectedShapes(), enabled ? "Disable mask" : "Enable mask", (m) => (m.enabled = !enabled)) },
      SEP,
      { label: "Delete mask", icon: ICONS.trash, disabled: !masked.length, run: () => deleteMask(selectedShapes()) },
    ];
  }

  function filterMenu(targets: number[]): MenuItem[] {
    return [
      ...FILTER_KINDS.map((kind): MenuItem => ({ label: FILTERS[kind].label, run: () => addFilter(targets, kind) })),
      SEP,
      {
        label: "Edit filters…",
        icon: ICONS.fx,
        run: () => {
          if (targets[0] === BG) selectBackground();
          showTab("properties");
        },
      },
      { label: "Clear filters", icon: ICONS.trash, disabled: !targets.some((t) => filtersOf(t)?.length), run: () => clearFilters(targets) },
    ];
  }

  function shapeMenu(): MenuItem[] {
    const list = selectedShapes();
    const any = list.length > 0;
    const one = list.length === 1 ? list[0]! : null;
    const hidden = any && list.every((s) => s.hidden);
    const locked = any && list.every((s) => s.locked);
    return [
      { label: "Rename…", icon: ICONS.rename, disabled: !one, run: () => renameShape(one!.id) },
      { label: "Duplicate", icon: ICONS.duplicate, keys: "Ctrl+D", disabled: !any, run: () => duplicate() },
      { label: "Delete", icon: ICONS.trash, keys: "Del", disabled: !any, run: () => deleteSelection() },
      SEP,
      { label: "Bring to front", keys: "Ctrl+Shift+]", disabled: !any, run: () => arrange(Infinity) },
      { label: "Bring forward", icon: ICONS.forward, keys: "Ctrl+]", disabled: !any, run: () => arrange(1) },
      { label: "Send backward", icon: ICONS.backward, keys: "Ctrl+[", disabled: !any, run: () => arrange(-1) },
      { label: "Send to back", keys: "Ctrl+Shift+[", disabled: !any, run: () => arrange(-Infinity) },
      SEP,
      { label: hidden ? "Show" : "Hide", icon: hidden ? ICONS.eye : ICONS.eyeOff, disabled: !any, run: () => setFlag(selectedShapes(), "hidden", !hidden) },
      { label: locked ? "Unlock" : "Lock", icon: locked ? ICONS.unlock : ICONS.lock, disabled: !any, run: () => setFlag(selectedShapes(), "locked", !locked) },
      { label: "Group selection", icon: ICONS.group, keys: "Ctrl+G", disabled: list.length < 2, run: () => groupSelection() },
      { label: "Ungroup", keys: "Ctrl+Shift+G", disabled: !list.some((s) => s.group), run: () => ungroupSelection() },
      SEP,
      { label: "Mask", icon: ICONS.mask, disabled: !any, sub: maskMenu },
      { label: "Blend mode", icon: ICONS.blend, keys: one ? blendName(one.blend) : "", disabled: !any, sub: blendMenu },
      { label: "Filters", icon: ICONS.fx, disabled: !any, sub: () => filterMenu(selectedShapes().map((s) => s.id)) },
      SEP,
      { label: "Copy style", icon: ICONS.style, disabled: !any, run: () => copyStyle() },
      { label: "Paste style", icon: ICONS.paste, disabled: !any || !styleClip, run: () => pasteStyle() },
      { label: "Align to canvas", icon: ICONS.alignCenter, disabled: !any, sub: () => ALIGN.map(([where, label, icon]): MenuItem => ({ label, icon: ICONS[icon], run: () => align(where, true) })) },
    ];
  }

  function backgroundMenu(): MenuItem[] {
    return [
      { label: "Filters", icon: ICONS.fx, sub: () => filterMenu([BG]) },
      {
        label: "Background properties",
        icon: ICONS.open,
        run: () => {
          selectBackground();
          showTab("properties");
        },
      },
      { label: "Crop, turn, and size…", icon: ICONS.adjust, run: () => showTab("adjust") },
      SEP,
      { label: "Paste", icon: ICONS.paste, keys: "Ctrl+V", disabled: !clipboard.length, run: () => paste() },
      { label: "Select all", keys: "Ctrl+A", disabled: !shapes.some(editable), run: () => select(shapes.filter(editable).map((s) => s.id)) },
    ];
  }

  /** Opens the menu of the current layer from the keyboard (menu key or Shift+F10). */
  function openMenuFromKeys(): void {
    menuKeyAt = performance.now();
    const list = selectedShapes();
    let row: HTMLElement | null = null;
    if (activeTab === "layers") {
      const id = list[0]?.id ?? (backgroundActive ? BG : null);
      if (id !== null) row = panes.layers.querySelector<HTMLElement>(`.ie-layer[data-id="${id}"]`);
    }
    const vr = view.getBoundingClientRect();
    let x = vr.left + vr.width / 2;
    let y = vr.top + vr.height / 2;
    if (row) {
      const r = row.getBoundingClientRect();
      x = r.left + 24;
      y = r.bottom;
    } else if (list.length) {
      const b = union(list.map(boundsOf))!;
      const s = toScreen({ x: b.x + b.w / 2, y: b.y + b.h / 2 });
      x = clamp(vr.left + s.x, vr.left, vr.right);
      y = clamp(vr.top + s.y, vr.top, vr.bottom);
    }
    openMenu(list.length ? shapeMenu() : backgroundMenu(), x, y, true);
  }

  // ---------------------------------------------------------------- colour picker

  interface PickerOptions {
    title: string;
    get(): string;
    /** Called on every change. Changes with one `gesture` share one history step. */
    set(value: string, gesture: string): void;
    allowNone?: boolean;
  }
  let picker: { node: HTMLElement; anchor: HTMLElement; close(): void } | null = null;
  let gestures = 0;

  function closePicker(): void {
    picker?.close();
  }

  function openPicker(anchor: HTMLElement, opts: PickerOptions): void {
    if (picker) {
      const same = picker.anchor === anchor;
      closePicker();
      if (same) return;
    }
    closeMenu();
    const start = opts.get();
    const first = splitColor(start || "#000000");
    let alpha = start ? first.alpha : 1;
    let [h, s, v] = hexToHsv(first.hex);
    let gesture = `g:pick${++gestures}`;
    const fresh = () => (gesture = `g:pick${++gestures}`);
    const value = () => joinColor(hsvToHex(h, s, v), alpha);

    const node = el("div", "ie-picker");
    node.setAttribute("role", "dialog");
    node.setAttribute("aria-label", opts.title);
    const head = el("div", "ie-picker-head");
    const title = el("span", "", "");
    title.textContent = opts.title;
    const now = el("span", "ie-picker-now");
    head.append(title, now);

    const SIZE = 168;
    const OUT = SIZE / 2 - 1;
    const IN = OUT - 14;
    const SQ = (IN - 5) * Math.SQRT2;
    const ratio = dpr();
    const wheel = el("canvas", "ie-wheel");
    wheel.width = SIZE * ratio;
    wheel.height = SIZE * ratio;
    wheel.style.width = wheel.style.height = `${SIZE}px`;
    wheel.title = "Ring: hue. Square: saturation across, brightness up.";

    const paintWheel = () => {
      const c = wheel.getContext("2d")!;
      c.setTransform(ratio, 0, 0, ratio, 0, 0);
      c.clearRect(0, 0, SIZE, SIZE);
      const cx = SIZE / 2;
      const ring = c.createConicGradient(-Math.PI / 2, cx, cx);
      for (let i = 0; i <= 12; i++) ring.addColorStop(i / 12, `hsl(${i * 30} 100% 50%)`);
      c.beginPath();
      c.arc(cx, cx, OUT, 0, Math.PI * 2);
      c.arc(cx, cx, IN, 0, Math.PI * 2, true);
      c.fillStyle = ring;
      c.fill();
      const x0 = cx - SQ / 2;
      c.fillStyle = `hsl(${h} 100% 50%)`;
      c.fillRect(x0, x0, SQ, SQ);
      const white = c.createLinearGradient(x0, 0, x0 + SQ, 0);
      white.addColorStop(0, "#fff");
      white.addColorStop(1, "rgb(255 255 255 / 0)");
      c.fillStyle = white;
      c.fillRect(x0, x0, SQ, SQ);
      const black = c.createLinearGradient(0, x0, 0, x0 + SQ);
      black.addColorStop(0, "rgb(0 0 0 / 0)");
      black.addColorStop(1, "#000");
      c.fillStyle = black;
      c.fillRect(x0, x0, SQ, SQ);
      const marker = (x: number, y: number, r: number) => {
        c.beginPath();
        c.arc(x, y, r, 0, Math.PI * 2);
        c.lineWidth = 3;
        c.strokeStyle = "#0c0c0c";
        c.stroke();
        c.lineWidth = 1.5;
        c.strokeStyle = "#ffffff";
        c.stroke();
      };
      const angle = (h / 180) * Math.PI - Math.PI / 2;
      marker(cx + Math.cos(angle) * ((OUT + IN) / 2), cx + Math.sin(angle) * ((OUT + IN) / 2), 5);
      marker(x0 + s * SQ, x0 + (1 - v) * SQ, 5);
    };

    const alphaRange = el("input", "ie-alpha");
    alphaRange.type = "range";
    alphaRange.min = "0";
    alphaRange.max = "100";
    alphaRange.setAttribute("aria-label", "Alpha");
    const alphaNumber = el("input", "ie-number");
    alphaNumber.type = "number";
    alphaNumber.min = "0";
    alphaNumber.max = "100";
    const alphaRow = el("div", "ie-picker-row");
    alphaRow.append(el("span", "ie-label", "Alpha"), alphaRange, alphaNumber);

    const hexInput = el("input", "ie-number ie-hex");
    hexInput.type = "text";
    hexInput.maxLength = 9;
    hexInput.spellcheck = false;
    hexInput.setAttribute("aria-label", "Hex");
    const hexRow = el("div", "ie-picker-row");
    const dropper = button("ie-icon small", ICONS.eyedropper, "Take a colour from the picture", () => {
      pickColor = (hex) => {
        [h, s, v] = hexToHsv(hex);
        fresh();
        emit();
      };
      dropper.classList.add("on");
      setCursor(null);
      say("Click the picture to take a colour");
    });
    hexRow.append(el("span", "ie-label", "Hex"), hexInput, dropper);
    if (opts.allowNone)
      hexRow.append(
        button("ie-btn small", "None", "No colour", () => {
          fresh();
          opts.set("", gesture);
          sync();
        }),
      );

    const swatchRow = (label: string, colors: string[]) => {
      const wrap = el("div", "ie-picker-swatches");
      wrap.append(el("span", "ie-label", label));
      const list = el("div", "ie-swatches");
      for (const color of colors) {
        const chip = button("ie-chip", "", color, () => {
          const parts = splitColor(color);
          [h, s, v] = hexToHsv(parts.hex);
          alpha = parts.alpha;
          fresh();
          emit();
        });
        chip.style.background = color;
        list.append(chip);
      }
      wrap.append(list);
      return wrap;
    };
    node.append(head, wheel, alphaRow, hexRow, swatchRow("Theme", COLORS));
    if (recentColors.length) node.append(swatchRow("Recent", recentColors));

    function sync(): void {
      const current = opts.get();
      now.style.background = current || "transparent";
      now.classList.toggle("none", !current);
      if (document.activeElement !== hexInput) hexInput.value = current || "none";
      const pct = String(Math.round(alpha * 100));
      if (document.activeElement !== alphaRange) alphaRange.value = pct;
      if (document.activeElement !== alphaNumber) alphaNumber.value = pct;
      alphaRange.style.setProperty("--solid", hsvToHex(h, s, v));
      dropper.classList.toggle("on", pickColor !== null);
      paintWheel();
    }
    function emit(): void {
      opts.set(value(), gesture);
      sync();
    }

    wheel.addEventListener("pointerdown", (event) => {
      const r = wheel.getBoundingClientRect();
      const at = (e: PointerEvent) => ({ x: e.clientX - r.left - SIZE / 2, y: e.clientY - r.top - SIZE / 2 });
      const p = at(event);
      const d = Math.hypot(p.x, p.y);
      const zone = d >= IN - 3 && d <= OUT + 3 ? "ring" : Math.abs(p.x) <= SQ / 2 + 4 && Math.abs(p.y) <= SQ / 2 + 4 ? "square" : null;
      if (!zone) return;
      event.preventDefault();
      fresh();
      wheel.setPointerCapture(event.pointerId);
      const move = (e: PointerEvent) => {
        const q = at(e);
        if (zone === "ring") h = (((Math.atan2(q.y, q.x) + Math.PI / 2) * 180) / Math.PI + 360) % 360;
        else {
          s = clamp((q.x + SQ / 2) / SQ, 0, 1);
          v = clamp(1 - (q.y + SQ / 2) / SQ, 0, 1);
        }
        emit();
      };
      move(event);
      const onMove = (e: PointerEvent) => move(e);
      const onUp = () => {
        wheel.removeEventListener("pointermove", onMove);
        wheel.removeEventListener("pointerup", onUp);
        wheel.removeEventListener("lostpointercapture", onUp);
      };
      wheel.addEventListener("pointermove", onMove);
      wheel.addEventListener("pointerup", onUp);
      wheel.addEventListener("lostpointercapture", onUp);
    });
    alphaRange.addEventListener("pointerdown", fresh);
    alphaRange.addEventListener("keydown", fresh);
    alphaRange.addEventListener("input", () => {
      alpha = Number(alphaRange.value) / 100;
      emit();
    });
    alphaNumber.addEventListener("change", () => {
      fresh();
      alpha = clamp(Number(alphaNumber.value) || 0, 0, 100) / 100;
      emit();
    });
    hexInput.addEventListener("change", () => {
      const text = hexInput.value.trim().replace(/^#?/, "#");
      const full = /^#[0-9a-f]{3}$/i.test(text) ? `#${[...text.slice(1)].map((c) => c + c).join("")}` : text;
      if (!/^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(full)) return sync();
      const parts = splitColor(full);
      [h, s, v] = hexToHsv(parts.hex);
      alpha = parts.alpha;
      fresh();
      emit();
    });

    const outside = (event: PointerEvent) => {
      const target = event.target as Node;
      if (node.contains(target) || anchor.contains(target)) return;
      if (pickColor && target === view) return;
      close();
    };
    function close(): void {
      node.remove();
      window.removeEventListener("pointerdown", outside, true);
      picker = null;
      pickColor = null;
      const final = opts.get();
      if (final && final !== start) {
        const index = recentColors.indexOf(final);
        if (index >= 0) recentColors.splice(index, 1);
        recentColors.unshift(final);
        recentColors.length = Math.min(recentColors.length, 10);
      }
      setCursor(null);
    }

    root.append(node);
    sync();
    const a = anchor.getBoundingClientRect();
    const r = node.getBoundingClientRect();
    let top = a.bottom + 6;
    if (top + r.height > innerHeight - 4) top = a.top - r.height - 6;
    node.style.left = `${clamp(a.left, 4, Math.max(4, innerWidth - r.width - 4))}px`;
    node.style.top = `${clamp(top, 4, Math.max(4, innerHeight - r.height - 4))}px`;
    window.addEventListener("pointerdown", outside, true);
    picker = { node, anchor, close };
  }

  for (const [part, key] of [
    [swatchStroke, "stroke"],
    [swatchFill, "fill"],
  ] as const) {
    part.addEventListener("click", () =>
      openPicker(part, { title: STYLE_LABELS[key], get: () => styleOf()[key], set: (value, gesture) => setStyle(key, value, gesture), allowNone: key === "fill" }),
    );
  }

  // ---------------------------------------------------------------- keys

  function onKeyDown(event: KeyboardEvent): void {
    // The editor owns the keyboard while it is open: no key reaches the program.
    event.stopPropagation();
    const key = event.key;
    const lower = key.length === 1 ? key.toLowerCase() : key;
    const ctrl = event.ctrlKey || event.metaKey;
    altDown = event.altKey;
    if (key === "Alt") event.preventDefault();

    if (dialog) {
      if (key === "Escape") {
        event.preventDefault();
        closeDialog();
        view.focus();
      }
      return;
    }
    if (menus.length) return menuKey(event);
    if (picker && key === "Escape") {
      event.preventDefault();
      const anchor = picker.anchor;
      if (pickColor) {
        pickColor = null;
        setCursor(null);
        return;
      }
      closePicker();
      if (anchor.isConnected) anchor.focus();
      else view.focus();
      return;
    }

    const target = event.target as HTMLElement | null;
    if (key === "ContextMenu" || (key === "F10" && event.shiftKey)) {
      event.preventDefault();
      if (target !== textBox && !target?.classList.contains("ie-rename") && ready) openMenuFromKeys();
      return;
    }
    if (target === textBox) {
      if (key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        commitText();
      } else if (key === "Escape") {
        event.preventDefault();
        commitText();
      }
      return;
    }
    const typing = target instanceof HTMLInputElement && !["checkbox", "range", "color", "button"].includes(target.type);
    if (typing || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
      if (target instanceof HTMLInputElement && target.classList.contains("ie-rename")) {
        if (key === "Enter" || key === "Escape") {
          event.preventDefault();
          renameFinish?.(key === "Enter");
        }
        return;
      }
      if (key === "Enter") {
        target.dispatchEvent(new Event("change"));
        target.blur();
      } else if (key === "Escape") target.blur();
      return;
    }

    if (ctrl) {
      const handled = ctrlKey(lower, event.shiftKey, event.code);
      if (handled) event.preventDefault();
      return;
    }
    if (!ready) {
      if (key === "Escape") close();
      return;
    }

    switch (key) {
      case " ":
        event.preventDefault();
        if (!spaceDown) {
          spaceDown = true;
          setCursor(null);
        }
        return;
      case "Escape":
        event.preventDefault();
        if (drag) return;
        if (tool === "crop" && cropRect) return cancelCrop();
        if (maskEdit) {
          maskEdit = 0;
          return changed(false);
        }
        if (selected.size || backgroundActive) return select([]);
        return requestClose();
      case "Enter": {
        if (target instanceof HTMLButtonElement) return;
        event.preventDefault();
        if (tool === "crop" && cropRect) return applyCrop();
        const only = selectedShapes();
        if (only.length === 1 && only[0]!.kind === "text") beginText(only[0]!, snapshot());
        return;
      }
      case "Delete":
      case "Backspace":
        event.preventDefault();
        return deleteSelection();
      case "ArrowLeft":
      case "ArrowRight":
      case "ArrowUp":
      case "ArrowDown": {
        event.preventDefault();
        const step = event.shiftKey ? 10 : 1;
        if (tool === "crop" && cropRect) {
          const dx = key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0;
          const dy = key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0;
          cropRect = clipRect({ ...cropRect, x: clamp(cropRect.x + dx, 0, baseCanvas.width - cropRect.w), y: clamp(cropRect.y + dy, 0, baseCanvas.height - cropRect.h) });
          changed(false);
          return;
        }
        return nudge(key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0, key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0);
      }
      case "[":
      case "]": {
        event.preventDefault();
        const s = styleOf();
        const kinds = styleTargets().kinds;
        if (kinds.some((k) => k === "text" || k === "step")) setStyle("fontSize", clamp(s.fontSize + (key === "]" ? 2 : -2), 6, 600));
        else if (kinds.includes("blur")) setStyle("strength", clamp(s.strength + (key === "]" ? 2 : -2), 2, 200));
        else setStyle("width", clamp(s.width + (key === "]" ? 1 : -1), 0, 200));
        return;
      }
    }
    if (event.altKey || event.repeat) return;
    if (lower === "x") {
      const s = styleOf();
      const kinds = styleTargets().kinds;
      if (kinds.some((k) => k === "rect" || k === "ellipse" || k === "text") && s.fill) {
        const stroke = s.stroke;
        const gesture = `g:swap${++gestures}`;
        setStyle("stroke", s.fill, gesture);
        setStyle("fill", stroke, gesture);
      }
      return;
    }
    if (lower === "d") {
      const kinds = styleTargets().kinds;
      const fresh = defaultStyles();
      const gesture = `g:reset${++gestures}`;
      setStyle("stroke", fresh[kinds[0]!].stroke, gesture);
      setStyle("fill", "", gesture);
      return;
    }
    const next = TOOL_KEYS.get(lower);
    if (next) {
      event.preventDefault();
      setTool(next);
    }
  }

  function ctrlKey(lower: string, shift: boolean, code: string): boolean {
    if (lower === "z") {
      if (shift) redo();
      else undo();
      return true;
    }
    if (lower === "y") return redo(), true;
    if (lower === "s") return void save(shift), true;
    if (!ready) return lower === "a" || lower === "c";
    if (lower === "c" && shift) return void copyToClipboard(), true;
    if (lower === "c") return copySelection(), true;
    if (lower === "x") {
      copySelection();
      deleteSelection("Cut");
      return true;
    }
    if (lower === "v") return paste(), true;
    if (lower === "d") return duplicate(), true;
    if (lower === "a") return select(shapes.filter(editable).map((s) => s.id)), true;
    if (lower === "0") return fit(false), true;
    if (lower === "1") return setZoom(1), true;
    if (lower === "=" || lower === "+" || code === "NumpadAdd") return zoomBy(1.25), true;
    if (lower === "-" || code === "NumpadSubtract") return zoomBy(1 / 1.25), true;
    if (code === "BracketRight") return arrange(shift ? Infinity : 1), true;
    if (code === "BracketLeft") return arrange(shift ? -Infinity : -1), true;
    if (lower === "g") return shift ? ungroupSelection() : groupSelection(), true;
    // Keep the browser's own Ctrl keys (reload, print, find) away from the program.
    return ["r", "p", "f", "g", "u", "j", "h", "o", "n", "t", "w"].includes(lower);
  }

  function onKeyUp(event: KeyboardEvent): void {
    event.stopPropagation();
    altDown = event.altKey;
    if (event.key === " " && spaceDown) {
      spaceDown = false;
      setCursor(null);
    }
    if (event.key === "Alt") event.preventDefault();
    if (tool === "zoom") setCursor(null);
  }

  function onBlur(): void {
    spaceDown = false;
    altDown = false;
  }

  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("blur", onBlur);

  // ---------------------------------------------------------------- status

  function refreshStatus(): void {
    statusHint.textContent = TOOLS.find((t) => t.id === tool)?.hint ?? "";
    const parts: string[] = [];
    if (pointer && ready) parts.push(`${Math.floor(pointer.x)}, ${Math.floor(pointer.y)} px`);
    statusPointer.textContent = parts.join("  ");
    if (!drag) {
      const list = selectedShapes();
      if (tool === "crop" && cropRect) statusInfo.textContent = `crop ${cropRect.w} × ${cropRect.h}`;
      else if (list.length) {
        const b = union(list.map(boundsOf))!;
        statusInfo.textContent = `${list.length} selected · ${Math.round(b.w)} × ${Math.round(b.h)}`;
      } else statusInfo.textContent = "";
    }
  }

  // ---------------------------------------------------------------- start

  const observer = new ResizeObserver(() => {
    if (!ready) return invalidate();
    afterView();
  });
  observer.observe(stage);

  setTool("select");
  showTab("properties");
  changed(false);
  void (async () => {
    try {
      const blob = await bridge.picture(path);
      let source: CanvasImageSource & { width: number; height: number };
      if (blob) source = await createImageBitmap(blob);
      else {
        // The program draws a stand-in when it has no picture to show.
        const [stand, c] = blank(1280, 720);
        c.fillStyle = "#f3f4f1";
        c.fillRect(0, 0, 1280, 720);
        c.fillStyle = "#7e8b9e";
        c.font = `24px ${FONT}`;
        c.fillText(fileName(path), 40, 60);
        source = stand;
      }
      if (!open) return;
      const [canvas, c] = blank(source.width, source.height);
      c.drawImage(source, 0, 0);
      if ("close" in source && typeof source.close === "function") source.close();
      original = baseCanvas = canvas;
      baseId++;
      resizeWork();
      ready = true;
      loading.remove();
      fit(true);
      changed(true);
      view.focus();
    } catch (error) {
      loading.textContent = `Could not open the picture: ${String(error)}`;
      loading.classList.add("bad");
      say(`Could not open ${fileName(path)}: ${String(error)}`, "bad");
    }
  })();
}

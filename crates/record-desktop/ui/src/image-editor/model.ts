import type { Bridge } from "../types";

export interface ImageEditorOptions {
  /** Called with the written path after a save. */
  onSaved(path: string): void;
  /** Shows a short message in the program. */
  say(text: string, tone?: "" | "good" | "bad"): void;
  /** The bridge of the program. A bridge of its own is made when absent. */
  bridge?: Bridge;
  /** Stores the key binds after one was changed in the editor. */
  saveBinds?(): void;
  /** Opens the Key binds dialog of the program. */
  openKeyBinds?(): void;
}

// ---------------------------------------------------------------- model

export type Kind = "rect" | "ellipse" | "line" | "arrow" | "pen" | "highlight" | "text" | "step" | "blur";
export type ToolId = "select" | Kind | "crop" | "eyedropper" | "hand" | "zoom";
export type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w" | "rot" | "p0" | "p1";

export interface Point {
  x: number;
  y: number;
}

export interface Style {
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

export type Blend = GlobalCompositeOperation;

export const BLENDS: [Blend, string][] = [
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
export const blendName = (blend: Blend) => BLENDS.find(([value]) => value === blend)?.[1] ?? "Normal";

export type FilterKind = "blur" | "shadow" | "glow" | "brightness" | "contrast" | "saturate" | "hue" | "grayscale" | "sepia" | "invert" | "pixelate" | "noise";

/** One non-destructive filter of a layer. `amount` is the main value of its kind. */
export interface Filter {
  id: number;
  kind: FilterKind;
  on: boolean;
  amount: number;
  dx: number;
  dy: number;
  /** The colour of a shadow or glow, #rrggbb or #rrggbbaa. */
  color: string;
}

export const FILTERS: Record<FilterKind, { label: string; min: number; max: number; step: number; value: number; unit: string }> = {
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
export const FILTER_KINDS = Object.keys(FILTERS) as FilterKind[];

/** A shape mask in image space. It moves with its layer. */
export interface Mask {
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
export type BaseOp =
  | { op: "crop"; x: number; y: number; w: number; h: number }
  | { op: "turn"; dir: 1 | -1 }
  | { op: "flip"; horizontal: boolean }
  | { op: "resize"; w: number; h: number }
  | { op: "canvas"; w: number; h: number; ox: number; oy: number; color: string };

export interface Shape extends Style {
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
export interface Frame {
  cx: number;
  cy: number;
  w: number;
  h: number;
  rot: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Adjust {
  brightness: number;
  contrast: number;
  saturation: number;
}

export interface Snap {
  shapes: Shape[];
  ops: BaseOp[];
  adjust: Adjust;
  bgFilters: Filter[];
  version: number;
}

export const BOX_KINDS: ReadonlySet<Kind> = new Set(["rect", "ellipse", "text", "step", "blur"]);
export const isBox = (kind: Kind) => BOX_KINDS.has(kind);

export const FONT = `"Segoe UI", system-ui, -apple-system, sans-serif`;
export const LINE_HEIGHT = 1.25;
export const HANDLE = 4.5;
export const ROT_REACH = 26;
export const TOLERANCE = 5;

export const COLORS = ["#f74b67", "#f4b749", "#ffe14d", "#48d693", "#41d6e0", "#3b82f6", "#ac7aff", "#ffffff", "#7e8b9e", "#0c0c0c"];

export const LABELS: Record<Kind, string> = {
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

export const STYLE_KEYS: (keyof Style)[] = ["stroke", "fill", "width", "opacity", "radius", "fontSize", "bold", "blur", "strength", "blend"];
export const STYLE_LABELS: Record<keyof Style, string> = {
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

export function defaultStyles(): Record<Kind, Style> {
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

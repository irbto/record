import type { ImageCommand } from "../keys";
import type { ToolId } from "./model";

// ---------------------------------------------------------------- tools

interface ToolInfo {
  id: ToolId;
  label: string;
  /** The command of the key binds that picks the tool; its keys are in `keysOf`. */
  command: ImageCommand;
  icon: string;
  hint: string;
}

/** An icon on the 16 grid: a path, or markup when it starts with `<`. Class `f` fills, `t` tints. */
export const svg = (d: string) => `<svg viewBox="0 0 16 16" aria-hidden="true">${d.startsWith("<") ? d : `<path d="${d}"/>`}</svg>`;

export const ICONS = {
  select: svg('<path class="t" d="M4 2.5v10.3l2.8-2.6 1.9 4.3 1.9-.8-1.9-4.2h3.8z"/>'),
  rect: svg('<rect class="t" x="2.5" y="3.5" width="11" height="9" rx="1.5"/>'),
  ellipse: svg('<ellipse class="t" cx="8" cy="8" rx="5.5" ry="4.5"/>'),
  line: svg('<path d="M4 12L12 4"/><circle class="f" cx="3.5" cy="12.5" r="1.4"/><circle class="f" cx="12.5" cy="3.5" r="1.4"/>'),
  arrow: svg('<path d="M3 13l9-9"/><path class="f" d="M13.5 2.5l-1.2 5.2-4-4z"/>'),
  pen: svg('<path class="t" d="M10.6 2.4l3 3-7.8 7.8-3.6.6.6-3.6z"/><path d="M9 4l3 3"/>'),
  highlight: svg('<path class="t" d="M9.8 2.2l4 4-5.3 5.3H5v-3.5z"/><path d="M2.5 14h11" stroke-width="2" stroke-opacity=".55"/>'),
  text: svg('<path d="M3 4.8V3h10v1.8M8 3v10M6 13h4"/>'),
  step: svg('<circle class="t" cx="8" cy="8" r="5.8"/><path d="M6.9 6.2l1.4-1V11"/>'),
  blur: svg('<rect x="2.5" y="2.5" width="11" height="11" rx="1.5"/><path class="f" d="M2.5 4a1.5 1.5 0 0 1 1.5-1.5h2.7v4.2H2.5zM6.7 6.7h2.6v2.6H6.7zM9.3 9.3h4.2V12a1.5 1.5 0 0 1-1.5 1.5H9.3zM9.3 2.5h1.4v1.4H9.3zM2.5 9.3h1.4v1.4H2.5z" opacity=".7"/>'),
  crop: svg('<path d="M4.5 1.5v10h10M1.5 4.5h10v10"/><rect class="f" x="4.5" y="4.5" width="7" height="7" opacity=".18"/>'),
  eyedropper: svg('<path class="t" d="M10.3 3.7l2 2-6.6 6.6-2.4.4.4-2.4z"/><path d="M9.5 2.9l3.6 3.6M11 1.9a1.8 1.8 0 0 1 2.5 0l.6.6a1.8 1.8 0 0 1 0 2.5l-1.4 1.4L9.6 3.3z"/>'),
  hand: svg("M5 9V4.5a1 1 0 0 1 2 0V8M7 8V3.5a1 1 0 0 1 2 0V8M9 8V4.5a1 1 0 0 1 2 0V9M11 9V6.5a1 1 0 0 1 2 0V10c0 3-2 4.5-4.5 4.5S4.5 13 3.5 11l-1-2.5a1 1 0 0 1 1.8-.8L5 9"),
  zoom: svg('<circle class="t" cx="7" cy="7" r="4.6"/><path d="M10.4 10.4L14 14M5 7h4M7 5v4"/>'),
  fit: svg("M2.5 6V2.5H6M10 2.5h3.5V6M13.5 10v3.5H10M6 13.5H2.5V10"),
  keyboard: svg('<rect x="1.5" y="4" width="13" height="8.5" rx="1.5"/><path d="M4 6.8h.01M6.5 6.8h.01M9 6.8h.01M11.5 6.8h.01M5 10h6" stroke-width="1.6"/>'),
  close: svg("M4 4l8 8M12 4l-8 8"),
  save: svg('<path d="M3 2.5h8l2.5 2.5v8.5h-11z"/><path d="M5.5 2.5v3h4.5v-3M5 13.5v-4h6v4"/>'),
  saveCopy: svg('<path d="M5 4.5h6l2.5 2.5v7H5z"/><path d="M5 2.5V2h-.5M3 2.5v9.5h2"/><path d="M7.5 14v-3h4v3"/>'),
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

export type IconKey = keyof typeof ICONS;

export const TOOLS: ToolInfo[] = [
  { id: "select", label: "Select", command: "imgSelect", icon: ICONS.select, hint: "Click or drag a box to select. Shift adds, Alt-drag duplicates, arrows nudge." },
  { id: "rect", label: "Rectangle", command: "imgRect", icon: ICONS.rect, hint: "Drag to draw. Shift for a square, Alt from the centre." },
  { id: "ellipse", label: "Ellipse", command: "imgEllipse", icon: ICONS.ellipse, hint: "Drag to draw. Shift for a circle, Alt from the centre." },
  { id: "line", label: "Line", command: "imgLine", icon: ICONS.line, hint: "Drag to draw. Shift keeps 45° steps." },
  { id: "arrow", label: "Arrow", command: "imgArrow", icon: ICONS.arrow, hint: "Drag from the tail to the head. Shift keeps 45° steps." },
  { id: "pen", label: "Pen", command: "imgPen", icon: ICONS.pen, hint: "Drag to draw freehand. [ and ] change the width." },
  { id: "highlight", label: "Highlighter", command: "imgHighlight", icon: ICONS.highlight, hint: "Drag to mark. Shift draws a straight stroke." },
  { id: "text", label: "Text", command: "imgText", icon: ICONS.text, hint: "Click to type. Enter finishes, Shift+Enter starts a new line." },
  { id: "step", label: "Step marker", command: "imgStep", icon: ICONS.step, hint: "Click to place the next number." },
  { id: "blur", label: "Redact", command: "imgBlur", icon: ICONS.blur, hint: "Drag over what to hide. Pixelate or blur in Properties." },
  { id: "crop", label: "Crop", command: "imgCrop", icon: ICONS.crop, hint: "Drag the area to keep. Enter applies, Esc cancels." },
  { id: "eyedropper", label: "Eyedropper", command: "imgEyedropper", icon: ICONS.eyedropper, hint: "Click to take the stroke color. Alt-click takes the fill." },
  { id: "hand", label: "Hand", command: "imgHand", icon: ICONS.hand, hint: "Drag to pan. Space or the middle button pans from any tool." },
  { id: "zoom", label: "Zoom", command: "imgZoom", icon: ICONS.zoom, hint: "Click to zoom in, Alt-click to zoom out. The wheel zooms anywhere." },
];

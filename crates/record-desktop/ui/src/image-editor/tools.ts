import { frameOf, layout } from "./geometry";
import { pushStep, record } from "./history";
import type { IconKey } from "./icons";
import { BOX_KINDS, FONT, LINE_HEIGHT, STYLE_LABELS, blendName } from "./model";
import type { Blend, Kind, Shape, Snap, Style, ToolId } from "./model";
import { showTab } from "./panels";
import { selectedShapes, setCursor } from "./selection";
import { E } from "./state";
import { changed, invalidate, toScreen } from "./view";

// ---------------------------------------------------------------- text editing

export function placeTextBox(): void {
  const shape = E.shapes.find((s) => s.id === E.editingId);
  if (!shape) return;
  const f = frameOf(shape);
  const at = toScreen({ x: f.cx, y: f.cy });
  const size = shape.fontSize * E.zoom;
  const width = Math.max(f.w * E.zoom, size) + 2;
  const height = f.h * E.zoom + 2;
  Object.assign(E.textBox.style, {
    left: `${at.x - width / 2}px`,
    top: `${at.y - height / 2}px`,
    width: `${width + size}px`,
    height: `${height}px`,
    font: `${shape.bold ? 700 : 400} ${size}px ${FONT}`,
    lineHeight: `${LINE_HEIGHT}`,
    padding: `${shape.fontSize * 0.25 * E.zoom}px`,
    color: shape.stroke,
    background: shape.fill || "transparent",
    borderRadius: `${Math.min(shape.radius, f.h / 2) * E.zoom}px`,
    transform: `rotate(${shape.rot}rad)`,
    transformOrigin: `${width / 2}px ${height / 2}px`,
    opacity: String(shape.opacity),
  });
}

export function beginText(shape: Shape, pre: Snap): void {
  commitText();
  E.editingId = shape.id;
  E.editPre = pre;
  E.selected = new Set([shape.id]);
  E.textBox.value = shape.text;
  E.textBox.hidden = false;
  placeTextBox();
  E.compositeStale = true;
  changed(true);
  const mine = E;
  requestAnimationFrame(() => {
    mine.textBox.focus();
    mine.textBox.select();
  });
}

export function commitText(): void {
  if (!E.editingId) return;
  const shape = E.shapes.find((s) => s.id === E.editingId);
  const pre = E.editPre;
  E.editingId = 0;
  E.editPre = null;
  E.textBox.hidden = true;
  if (shape) {
    shape.text = E.textBox.value.replace(/\s+$/, "");
    layout(shape);
    if (!shape.text.trim()) {
      E.shapes = E.shapes.filter((s) => s !== shape);
      E.selected.delete(shape.id);
    }
  }
  const before = pre?.shapes.find((s) => s.id === shape?.id);
  const same = before && shape && before.text === shape.text;
  if (pre && !same && (before || E.shapes.includes(shape!))) {
    const kept = shape && E.shapes.includes(shape);
    pushStep(pre, !before ? "Text" : kept ? "Text edit" : `Delete ${before.name}`, kept ? "text" : "trash");
  }
  if (E.root.contains(document.activeElement) && document.activeElement === E.textBox) E.view.focus();
  changed(true);
}

// ---------------------------------------------------------------- tools

export function setTool(next: ToolId): void {
  commitText();
  if (E.tool === "crop" && next !== "crop") E.cropRect = null;
  E.tool = next;
  for (const [id, node] of E.toolButtons) {
    node.classList.toggle("on", id === E.tool);
    node.classList.toggle("dither", id === E.tool);
  }
  E.hoverId = 0;
  E.hoverHandle = null;
  if (next === "crop") showTab("adjust");
  else if (E.activeTab === "adjust" && next !== "eyedropper" && next !== "hand" && next !== "zoom") showTab("properties");
  setCursor(null);
  changed(false);
}

/** The kinds whose style the property controls change now. */
export function styleTargets(): { shapes: Shape[]; kinds: Kind[] } {
  const list = selectedShapes();
  if (list.length) return { shapes: list, kinds: [...new Set(list.map((s) => s.kind))] };
  const kind = (BOX_KINDS.has(E.tool as Kind) || ["line", "arrow", "pen", "highlight"].includes(E.tool) ? E.tool : "rect") as Kind;
  return { shapes: [], kinds: [kind] };
}

/** Sets a style of the selection, or of the next shape. `gesture` names one picker drag. */
export function setStyle<K extends keyof Style>(key: K, value: Style[K], gesture = ""): void {
  const { shapes: list, kinds } = styleTargets();
  for (const kind of kinds) E.styles[kind][key] = value;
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

export function initTools(): void {
  E.textBox.addEventListener("input", () => {
    const shape = E.shapes.find((s) => s.id === E.editingId);
    if (!shape) return;
    shape.text = E.textBox.value;
    layout(shape);
    placeTextBox();
    invalidate();
  });
  E.textBox.addEventListener("blur", () => commitText());
}

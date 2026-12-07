import { boundsOf, clamp, union } from "./geometry";
import { ICONS } from "./icons";
import { BG, addFilter, addMask, changeMask, clearFilters, copyStyle, deleteMask, filtersOf, groupSelection, pasteStyle, renameShape, setBlend, setFlag, toggleMaskEdit, ungroupSelection } from "./layer-ops";
import { SEP, openMenu } from "./menu";
import type { MenuItem } from "./menu";
import { FILTERS, FILTER_KINDS, blendName } from "./model";
import type { Blend } from "./model";
import { showTab } from "./panels";
import { editable, select, selectBackground, selectedShapes } from "./selection";
import { ALIGN, align, arrange, deleteSelection, duplicate, paste } from "./shapes";
import { E } from "./state";
import { toScreen } from "./view";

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
    { label: "Edit mask in canvas", icon: ICONS.mask, checked: !!one && E.maskEdit === one.id, disabled: !one?.mask, run: () => toggleMaskEdit(one!.id) },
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

export function shapeMenu(): MenuItem[] {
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
    { label: "Paste style", icon: ICONS.paste, disabled: !any || !E.styleClip, run: () => pasteStyle() },
    { label: "Align to canvas", icon: ICONS.alignCenter, disabled: !any, sub: () => ALIGN.map(([where, label, icon]): MenuItem => ({ label, icon: ICONS[icon], run: () => align(where, true) })) },
  ];
}

export function backgroundMenu(): MenuItem[] {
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
    { label: "Paste", icon: ICONS.paste, keys: "Ctrl+V", disabled: !E.clipboard.length, run: () => paste() },
    { label: "Select all", keys: "Ctrl+A", disabled: !E.shapes.some(editable), run: () => select(E.shapes.filter(editable).map((s) => s.id)) },
  ];
}

/** Opens the menu of the current layer from the keyboard (menu key or Shift+F10). */
export function openMenuFromKeys(): void {
  E.menuKeyAt = performance.now();
  const list = selectedShapes();
  let row: HTMLElement | null = null;
  if (E.activeTab === "layers") {
    const id = list[0]?.id ?? (E.backgroundActive ? BG : null);
    if (id !== null) row = E.panes.layers.querySelector<HTMLElement>(`.ie-layer[data-id="${id}"]`);
  }
  const vr = E.view.getBoundingClientRect();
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

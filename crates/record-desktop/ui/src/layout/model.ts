// The layout model: a tree of sections whose leaves are tab groups of panels
// (and the one main pane), plus floating windows. Pure data and the edits
// that move panels around in it; layout/index.ts draws it.

export type Dir = "row" | "col";
export type Side = "left" | "right" | "top" | "bottom";

/** A tab group of panels, docked in the tree. */
export interface GroupNode {
  kind: "group";
  id: string;
  panels: string[];
  active: string;
  /** Folded to its tab strip. */
  collapsed?: boolean;
  /** Its length along the split it sits in, in pixels (a weight when no sibling holds the main pane). */
  size?: number;
}

/** The main pane of the screen (the tracks, the timeline): always there, never moved. */
export interface MainNode {
  kind: "main";
  size?: number;
}

/** Sections side by side ("row") or stacked ("col"). */
export interface SplitNode {
  kind: "split";
  dir: Dir;
  children: LayoutNode[];
  size?: number;
}

export type LayoutNode = GroupNode | MainNode | SplitNode;

/** A floating window: a tab group of its own at a place on the screen. */
export interface FloatWin {
  id: string;
  panels: string[];
  active: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayoutState {
  v: 1;
  root: LayoutNode;
  floats: FloatWin[];
}

/** Where a dragged panel lands. */
export type DropTarget =
  | { type: "tab"; group: string; index: number }
  | { type: "side"; node: string; side: Side; size: number; length: number }
  | { type: "root"; side: Side; size: number; length: number; half?: "start" | "end"; halfLength?: number }
  | { type: "none" };

/** The length of a tab strip: a folded group keeps only that. */
export const STRIP = 30;
/** The width of a folded group standing in a row: its tabs as a column of icons. */
export const STRIP_SIDE = 34;
/** The width of a splitter between two sections. */
export const HANDLE = 8;

export const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

let counter = 0;
export function newId(state: LayoutState, prefix: string): string {
  const used = new Set<string>([...groups(state.root).map((group) => group.id), ...state.floats.map((win) => win.id)]);
  let id = "";
  do id = `${prefix}${++counter}`;
  while (used.has(id));
  return id;
}

/** Every docked group, in tree order. */
export function groups(node: LayoutNode): GroupNode[] {
  if (node.kind === "group") return [node];
  if (node.kind === "split") return node.children.flatMap(groups);
  return [];
}

/** The id a node is found by: the group id, or "main". */
export const nodeKey = (node: LayoutNode): string => (node.kind === "group" ? node.id : node.kind === "main" ? "main" : "");

export function containsMain(node: LayoutNode): boolean {
  if (node.kind === "main") return true;
  return node.kind === "split" && node.children.some(containsMain);
}

/** The node with this key and the split it sits in. */
export function find(root: LayoutNode, key: string, parent: SplitNode | null = null): { node: LayoutNode; parent: SplitNode | null } | null {
  if (nodeKey(root) === key) return { node: root, parent };
  if (root.kind === "split") {
    for (const child of root.children) {
      const found = find(child, key, root);
      if (found) return found;
    }
  }
  return null;
}

/** Where a panel is: its docked group or its floating window. */
export function locate(state: LayoutState, panel: string): { group?: GroupNode; float?: FloatWin } {
  const group = groups(state.root).find((each) => each.panels.includes(panel));
  if (group) return { group };
  const float = state.floats.find((each) => each.panels.includes(panel));
  return float ? { float } : {};
}

/** The smallest length a section can take along `dir`. */
export function minSize(node: LayoutNode, dir: Dir, parentDir: Dir | null = null): number {
  if (node.kind === "main") return dir === "row" ? 360 : 280;
  if (node.kind === "group") {
    if (node.collapsed && parentDir === dir) return dir === "row" ? STRIP_SIDE : STRIP;
    return dir === "row" ? 150 : 96;
  }
  const sizes = node.children.map((child) => minSize(child, dir, node.dir));
  return node.dir === dir ? sizes.reduce((sum, each) => sum + each, 0) + HANDLE * (sizes.length - 1) : Math.max(0, ...sizes);
}

/** Tidies the tree: no empty groups, no split of one, no split inside a split of its own direction. */
export function normalize(node: LayoutNode): LayoutNode | null {
  if (node.kind === "group") {
    node.panels = [...new Set(node.panels)];
    if (!node.panels.length) return null;
    if (!node.panels.includes(node.active)) node.active = node.panels[0]!;
    return node;
  }
  if (node.kind === "main") return node;
  const children: LayoutNode[] = [];
  for (const child of node.children) {
    const kept = normalize(child);
    if (!kept) continue;
    if (kept.kind === "split" && kept.dir === node.dir) children.push(...kept.children);
    else children.push(kept);
  }
  if (!children.length) return null;
  if (children.length === 1) {
    const only = children[0]!;
    only.size = node.size;
    return only;
  }
  node.children = children;
  return node;
}

/** Takes panels out of wherever they are. */
export function removePanels(state: LayoutState, panels: string[]): void {
  const drop = new Set(panels);
  for (const group of groups(state.root)) group.panels = group.panels.filter((panel) => !drop.has(panel));
  for (const win of state.floats) win.panels = win.panels.filter((panel) => !drop.has(panel));
  state.floats = state.floats.filter((win) => win.panels.length);
  for (const win of state.floats) if (!win.panels.includes(win.active)) win.active = win.panels[0]!;
  state.root = normalize(state.root) ?? { kind: "main" };
}

/** Puts `group` beside the node with `key`, on `side`. */
function insertBeside(state: LayoutState, key: string, side: Side, group: GroupNode, length: number): void {
  const dir: Dir = side === "left" || side === "right" ? "row" : "col";
  const before = side === "left" || side === "top";
  const found = find(state.root, key);
  if (!found) return;
  const { node, parent } = found;
  if (parent && parent.dir === dir) {
    const index = parent.children.indexOf(node);
    // Without the main pane among them, sizes are weights: the others keep the pixels they show.
    parent.children.splice(before ? index : index + 1, 0, group);
    if (!containsMain(node) && node.size !== undefined && length > 0) node.size = Math.max(40, length - (group.size ?? 0));
    return;
  }
  const split: SplitNode = { kind: "split", dir, children: before ? [group, node] : [node, group], size: node.size };
  if (length > 0) node.size = Math.max(40, length - (group.size ?? 0));
  if (parent) parent.children[parent.children.indexOf(node)] = split;
  else state.root = split;
}

/** Docks `panels` (already taken out) at `target`. */
export function dock(state: LayoutState, panels: string[], active: string, target: DropTarget): void {
  if (target.type === "none") return;
  if (target.type === "tab") {
    const group = groups(state.root).find((each) => each.id === target.group);
    if (!group) return;
    group.panels.splice(Math.max(0, Math.min(target.index, group.panels.length)), 0, ...panels);
    group.active = active;
    group.collapsed = false;
    return;
  }
  const group: GroupNode = { kind: "group", id: newId(state, "g"), panels: [...panels], active, size: Math.round(target.size) };
  if (target.type === "side") return insertBeside(state, target.node, target.side, group, target.length);
  // A quadrant: half of the column (or row) at that edge, when one is there already.
  if (target.half && state.root.kind === "split") {
    const dir: Dir = target.side === "left" || target.side === "right" ? "row" : "col";
    const root = state.root;
    const edge = root.dir === dir ? root.children[target.side === "left" || target.side === "top" ? 0 : root.children.length - 1] : null;
    if (edge && !containsMain(edge)) {
      const key = edge.kind === "group" ? edge.id : groups(edge)[target.half === "start" ? 0 : groups(edge).length - 1]?.id;
      const across: Side = dir === "row" ? (target.half === "start" ? "top" : "bottom") : target.half === "start" ? "left" : "right";
      if (key) {
        group.size = Math.round((target.halfLength ?? target.length) / 2);
        insertBeside(state, key, across, group, edge.kind === "group" ? target.halfLength ?? 0 : 0);
        return;
      }
    }
  }
  const dir: Dir = target.side === "left" || target.side === "right" ? "row" : "col";
  const before = target.side === "left" || target.side === "top";
  const root = state.root;
  if (root.kind === "split" && root.dir === dir) {
    if (before) root.children.unshift(group);
    else root.children.push(group);
  } else {
    state.root = { kind: "split", dir, children: before ? [group, root] : [root, group] };
  }
}

/**
 * Checks a saved layout against the panels the screen has: every panel
 * exactly once, the main pane present. Returns null when it cannot be used.
 */
export function validate(raw: unknown, panels: string[]): LayoutState | null {
  if (!raw || typeof raw !== "object") return null;
  const state = raw as LayoutState;
  if (state.v !== 1 || !state.root || !Array.isArray(state.floats)) return null;
  const known = new Set(panels);
  const seen = new Set<string>();
  let mains = 0;
  const walk = (node: LayoutNode): boolean => {
    if (!node || typeof node !== "object") return false;
    if (node.kind === "main") return ++mains === 1;
    if (node.kind === "group") {
      if (typeof node.id !== "string" || !Array.isArray(node.panels)) return false;
      node.panels = node.panels.filter((panel) => known.has(panel) && !seen.has(panel));
      for (const panel of node.panels) seen.add(panel);
      return true;
    }
    if (node.kind === "split") return (node.dir === "row" || node.dir === "col") && Array.isArray(node.children) && node.children.every(walk);
    return false;
  };
  if (!walk(state.root) || mains !== 1) return null;
  state.floats = state.floats.filter((win) => win && typeof win.id === "string" && Array.isArray(win.panels) && [win.x, win.y, win.w, win.h].every(Number.isFinite));
  for (const win of state.floats) {
    win.panels = win.panels.filter((panel) => known.has(panel) && !seen.has(panel));
    for (const panel of win.panels) seen.add(panel);
  }
  state.floats = state.floats.filter((win) => win.panels.length);
  for (const win of state.floats) if (!win.panels.includes(win.active)) win.active = win.panels[0]!;
  state.root = normalize(state.root) ?? { kind: "main" };
  // A panel the save does not know (new in this version) joins the first group.
  const missing = panels.filter((panel) => !seen.has(panel));
  if (missing.length) {
    const first = groups(state.root)[0];
    if (first) first.panels.push(...missing);
    else return null;
  }
  return state;
}

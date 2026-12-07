// Dockable panels: a screen's panels sit in tab groups laid out as a tree
// of sections around the main pane, or float in windows of their own.
//
// A screen adopts it with createLayout(): it hands over its main pane and
// its panels (a tab button and a page each, moved here as they are, ids
// kept), and a default layout. The "Edit layout" button of the title bar
// shows while such a screen is on: in that mode every tab drags, out to a
// floating window or onto a snap target to dock it; Reset layout brings the
// default back. Splitters and floating windows work in either mode. Each
// screen's layout is kept in localStorage under record.layout.<key>.

import {
  clone,
  containsMain,
  dock,
  type DropTarget,
  type FloatWin,
  find,
  type GroupNode,
  groups,
  HANDLE,
  type LayoutNode,
  type LayoutState,
  locate,
  minSize,
  newId,
  removePanels,
  type Side,
  type SplitNode,
  STRIP,
  STRIP_SIDE,
  validate,
} from "./model";

export type { LayoutState, LayoutNode, Side } from "./model";

/** One panel: its tab button and its page, both moved into the layout as they are. */
export interface PanelDef {
  id: string;
  tab: HTMLElement;
  pane: HTMLElement;
}

export interface LayoutConfig {
  /** Names the saved layout: localStorage record.layout.<key>. */
  key: string;
  /** The screen. Floating windows live in it, and the Edit layout button shows while it is on. */
  view: HTMLElement;
  /** The element the layout fills; emptied first. */
  root: HTMLElement;
  /** The main pane (tracks, timeline): the centre of the layout, never moved out. */
  main: HTMLElement;
  panels: PanelDef[];
  defaults: LayoutState;
  /** Other names that open a panel, as openPanel("effects") opening "chain". */
  aliases?: Record<string, string>;
  /** Where a floating panel goes back to when its window has no group of its own left to join. */
  home?: Record<string, Side>;
  /** Adjusts the default layout the first time (for example, from an older setting). */
  migrate?: (state: LayoutState) => void;
}

export interface Layout {
  /** Shows a panel: its tab picked, its group unfolded, or its window brought to the front. */
  open(panel: string): void;
  /** The default layout again. */
  reset(): void;
  /** Fits the sections and windows to their room again (after the screen shows). */
  refresh(): void;
  readonly state: LayoutState;
}

const FLOAT_W = 380;
const FLOAT_H = 320;
const FLOAT_MIN_W = 220;
const FLOAT_MIN_H = 140;
const EDGE = 4;
/** The top a window may reach: under the title bar of the program, which moves the window. */
const ceiling = () => Math.round(document.querySelector(".titlebar")?.getBoundingClientRect().bottom ?? 0) + EDGE;

const svg = (body: string, size = 16) => `<svg class="lay-ic" viewBox="0 0 ${size} ${size}" aria-hidden="true">${body}</svg>`;
const ICONS = {
  grip: svg('<circle cx="6" cy="4" r="1.1"/><circle cx="10" cy="4" r="1.1"/><circle cx="6" cy="8" r="1.1"/><circle cx="10" cy="8" r="1.1"/><circle cx="6" cy="12" r="1.1"/><circle cx="10" cy="12" r="1.1"/>'),
  fold: svg('<path d="M4.5 6.5L8 10l3.5-3.5"/>'),
  dock: svg('<rect x="2" y="2.5" width="12" height="11" rx="1.5"/><path d="M2.5 10h11"/><path d="M8 4.5v3.5M6.3 6.4L8 8.1l1.7-1.7"/>'),
};

let editing = false;
const registry: LayoutImpl[] = [];

function el(tag: string, className: string): HTMLElement {
  const element = document.createElement(tag);
  element.className = className;
  return element;
}

function button(className: string, icon: string, title: string): HTMLButtonElement {
  const element = el("button", className) as HTMLButtonElement;
  element.type = "button";
  element.innerHTML = icon;
  element.title = title;
  element.setAttribute("aria-label", title);
  return element;
}

const clamp = (value: number, low: number, high: number) => Math.max(low, Math.min(high, value));

type Drag =
  | { kind: "panel"; panels: string[]; active: string; x: number; y: number; started: boolean; label: string }
  | { kind: "float"; win: FloatWin; dx: number; dy: number; x: number; y: number; started: boolean }
  | { kind: "resize"; win: FloatWin; edge: string; x: number; y: number; rect: { x: number; y: number; w: number; h: number } }
  | { kind: "split"; split: SplitNode; index: number; start: number; lengths: number[] };

class LayoutImpl implements Layout {
  state: LayoutState;
  readonly cfg: LayoutConfig;
  private readonly panels = new Map<string, PanelDef>();
  private readonly nodeEls = new Map<LayoutNode, HTMLElement>();
  private readonly floatEls = new Map<FloatWin, HTMLElement>();
  private readonly floatLayer: HTMLElement;
  private drag: Drag | null = null;
  private overlay: HTMLElement | null = null;
  private ghost: HTMLElement | null = null;
  private target: DropTarget | null = null;
  private swallowClick = false;

  constructor(cfg: LayoutConfig) {
    this.cfg = cfg;
    for (const panel of cfg.panels) {
      this.panels.set(panel.id, panel);
      panel.tab.classList.add("lay-tab");
      panel.tab.dataset.layPanel = panel.id;
      panel.tab.hidden = false;
      if (!panel.tab.querySelector(".lay-grip")) panel.tab.insertAdjacentHTML("afterbegin", `<span class="lay-grip">${ICONS.grip}</span>`);
    }
    this.state = this.load();
    cfg.root.classList.add("lay-root");
    cfg.root.replaceChildren();
    this.floatLayer = el("div", "lay-floats");
    cfg.view.append(this.floatLayer);
    this.listen();
    this.rebuild();
  }

  // ---- Saving.

  private storageKey(): string {
    return `record.layout.${this.cfg.key}`;
  }

  private load(): LayoutState {
    try {
      const saved = validate(JSON.parse(localStorage.getItem(this.storageKey()) ?? "null"), [...this.panels.keys()]);
      if (saved) return saved;
    } catch {
      // A broken save: the default instead.
    }
    const state = clone(this.cfg.defaults);
    this.cfg.migrate?.(state);
    return state;
  }

  private save(): void {
    try {
      localStorage.setItem(this.storageKey(), JSON.stringify(this.state));
    } catch {
      // The layout lasts for this run only.
    }
  }

  // ---- The public calls.

  open(name: string): void {
    const id = this.cfg.aliases?.[name] ?? name;
    const { group, float } = locate(this.state, id);
    if (group) {
      group.active = id;
      group.collapsed = false;
      this.syncGroup(group);
      this.fit();
    } else if (float) {
      float.active = id;
      this.syncGroup(float);
      this.front(float);
    } else return;
    this.save();
  }

  reset(): void {
    this.state = clone(this.cfg.defaults);
    this.rebuild();
    this.save();
  }

  refresh(): void {
    this.fit();
    this.clampFloats();
  }

  // ---- Drawing.

  /** Builds the sections and the windows again, moving the panes into them. */
  private rebuild(): void {
    this.nodeEls.clear();
    this.cfg.root.replaceChildren(this.build(this.state.root, null));
    for (const element of this.floatEls.values()) element.remove();
    this.floatEls.clear();
    for (const win of this.state.floats) this.floatLayer.append(this.buildFloat(win));
    this.restack();
    this.fit();
    this.clampFloats();
    this.cfg.view.dispatchEvent(new CustomEvent("layout:change", { detail: { key: this.cfg.key } }));
  }

  private build(node: LayoutNode, parent: SplitNode | null): HTMLElement {
    let element: HTMLElement;
    if (node.kind === "main") {
      element = el("div", "lay-node lay-main");
      element.dataset.key = "main";
      element.append(this.cfg.main);
    } else if (node.kind === "group") {
      element = this.buildGroup(node, true);
      element.classList.add("lay-node");
      element.classList.toggle("in-row", parent?.dir === "row");
    } else {
      element = el("div", `lay-node lay-split lay-${node.dir}`);
      node.children.forEach((child, index) => {
        if (index) element.append(this.buildHandle(node, index));
        element.append(this.build(child, node));
      });
    }
    this.nodeEls.set(node, element);
    return element;
  }

  private buildGroup(group: GroupNode | FloatWin, docked: boolean): HTMLElement {
    const element = el("div", docked ? "lay-group" : "lay-group lay-float-group");
    element.dataset[docked ? "group" : "float"] = group.id;
    const strip = el("div", "lay-strip");
    strip.setAttribute("role", "tablist");
    for (const id of group.panels) {
      const panel = this.panels.get(id);
      if (panel) strip.append(panel.tab);
    }
    strip.append(el("span", "lay-spacer"));
    if (docked) {
      const fold = button("lay-btn lay-fold", ICONS.fold, "Fold the panel to its tabs");
      fold.dataset.act = "fold";
      strip.append(fold);
    } else {
      const back = button("lay-btn lay-dock", ICONS.dock, "Dock the panel again");
      back.dataset.act = "dock";
      strip.append(back);
    }
    const body = el("div", "lay-body");
    for (const id of group.panels) {
      const panel = this.panels.get(id);
      if (panel) body.append(panel.pane);
    }
    element.append(strip, body);
    this.syncGroup(group, element);
    return element;
  }

  /** Marks the picked tab and shows its page, without moving anything. */
  private syncGroup(group: GroupNode | FloatWin, element = this.groupEl(group)): void {
    if (!element) return;
    const folded = "kind" in group && Boolean(group.collapsed);
    element.classList.toggle("collapsed", folded);
    for (const id of group.panels) {
      const panel = this.panels.get(id);
      if (!panel) continue;
      const on = id === group.active;
      panel.tab.setAttribute("aria-selected", String(on));
      panel.tab.tabIndex = on ? 0 : -1;
      panel.pane.hidden = !on;
    }
    const fold = element.querySelector<HTMLButtonElement>(".lay-fold");
    if (fold) {
      fold.title = folded ? "Show the panel" : "Fold the panel to its tabs";
      fold.setAttribute("aria-label", fold.title);
      fold.setAttribute("aria-expanded", String(!folded));
    }
  }

  private groupEl(group: GroupNode | FloatWin): HTMLElement | undefined {
    if ("kind" in group) return this.nodeEls.get(group);
    return this.floatEls.get(group)?.querySelector<HTMLElement>(".lay-group") ?? undefined;
  }

  private buildHandle(split: SplitNode, index: number): HTMLElement {
    const handle = el("div", `lay-handle lay-${split.dir}`);
    handle.setAttribute("role", "separator");
    handle.setAttribute("aria-orientation", split.dir === "row" ? "vertical" : "horizontal");
    handle.tabIndex = 0;
    handle.title = "Drag to resize · double-click resets";
    handle.setAttribute("aria-label", "Resize the sections");
    const near = [split.children[index - 1]!, split.children[index]!];
    if (near.some((node) => node.kind === "group" && node.collapsed)) handle.classList.add("off");
    handle.addEventListener("pointerdown", (event) => {
      if (event.button !== 0 || handle.classList.contains("off")) return;
      event.preventDefault();
      const lengths = split.children.map((child) => this.length(child, split.dir));
      this.drag = { kind: "split", split, index, start: split.dir === "row" ? event.clientX : event.clientY, lengths };
      handle.classList.add("dragging");
      document.documentElement.classList.add(split.dir === "row" ? "lay-cursor-ew" : "lay-cursor-ns");
    });
    handle.addEventListener("dblclick", () => {
      if (handle.classList.contains("off")) return;
      const hasMain = split.children.some(containsMain);
      if (hasMain) {
        for (const node of near) if (!containsMain(node)) node.size = split.dir === "row" ? 280 : 250;
      } else {
        const lengths = near.map((node) => this.length(node, split.dir));
        const half = (lengths[0]! + lengths[1]!) / 2;
        for (const child of split.children) child.size = this.length(child, split.dir);
        near[0]!.size = half;
        near[1]!.size = half;
      }
      this.fit();
      this.save();
    });
    handle.addEventListener("keydown", (event) => {
      const back = split.dir === "row" ? "ArrowLeft" : "ArrowUp";
      const forth = split.dir === "row" ? "ArrowRight" : "ArrowDown";
      if (event.key !== back && event.key !== forth) return;
      event.preventDefault();
      const lengths = split.children.map((child) => this.length(child, split.dir));
      this.moveSplit(split, index, lengths, event.key === forth ? 20 : -20);
      this.save();
    });
    return handle;
  }

  private length(node: LayoutNode, dir: "row" | "col"): number {
    const rect = this.nodeEls.get(node)?.getBoundingClientRect();
    return rect ? (dir === "row" ? rect.width : rect.height) : 0;
  }

  /** Moves the splitter before child `index` by `delta` pixels from `lengths`. */
  private moveSplit(split: SplitNode, index: number, lengths: number[], delta: number): void {
    const a = split.children[index - 1];
    const b = split.children[index];
    if (!a || !b) return;
    const la = lengths[index - 1] ?? 0;
    const lb = lengths[index] ?? 0;
    const d = clamp(delta, minSize(a, split.dir, split.dir) - la, lb - minSize(b, split.dir, split.dir));
    if (split.children.some(containsMain)) {
      if (containsMain(a)) b.size = lb - d;
      else if (containsMain(b)) a.size = la + d;
      else {
        a.size = la + d;
        b.size = lb - d;
      }
    } else {
      split.children.forEach((child, i) => (child.size = lengths[i] ?? child.size));
      a.size = la + d;
      b.size = lb - d;
    }
    this.fit();
  }

  /**
   * Sizes every section to its room. Beside the main pane a section keeps
   * its pixels (shrunk, down to its least, when the room runs short); the
   * main pane takes the rest. Elsewhere sizes share the room as weights.
   */
  private fit(): void {
    const walk = (node: LayoutNode) => {
      if (node.kind !== "split") return;
      const element = this.nodeEls.get(node);
      if (!element) return;
      const row = node.dir === "row";
      const room = row ? element.clientWidth : element.clientHeight;
      const kids = node.children;
      const mins = kids.map((child) => minSize(child, node.dir, node.dir));
      const strip = row ? STRIP_SIDE : STRIP;
      const folded = kids.map((child) => child.kind === "group" && Boolean(child.collapsed));
      const style = (child: LayoutNode, flex: string, min: number) => {
        const target = this.nodeEls.get(child);
        if (!target) return;
        target.style.flex = flex;
        target.style.minWidth = row ? `${min}px` : "0";
        target.style.minHeight = row ? "0" : `${min}px`;
      };
      const mainAt = kids.findIndex(containsMain);
      if (mainAt >= 0) {
        const fallback = row ? 280 : 250;
        const want = kids.map((child, i) => (i === mainAt ? 0 : folded[i] ? strip : (child.size ?? fallback)));
        const handles = HANDLE * (kids.length - 1);
        const fixed = want.reduce((sum, each) => sum + each, 0);
        const spare = room ? room - handles - mins[mainAt]! : Infinity;
        let scale = 1;
        if (fixed > spare) {
          const foldedSum = want.reduce((sum, each, i) => sum + (folded[i] ? each : 0), 0);
          const open = fixed - foldedSum;
          scale = open > 0 ? Math.max(0, spare - foldedSum) / open : 1;
        }
        kids.forEach((child, i) => {
          if (i === mainAt) style(child, "1 1 0", 0);
          else {
            const length = folded[i] ? strip : Math.max(mins[i]!, Math.round(want[i]! * scale));
            style(child, `0 0 ${length}px`, folded[i] ? strip : 0);
          }
        });
      } else {
        const known = kids.filter((child) => child.size !== undefined).map((child) => child.size as number);
        const usual = known.length ? known.reduce((sum, each) => sum + each, 0) / known.length : 1;
        kids.forEach((child, i) => {
          if (folded[i]) style(child, `0 0 ${strip}px`, strip);
          else style(child, `${Math.max(0.01, child.size ?? usual)} 1 0`, mins[i]!);
        });
      }
      for (const child of kids) walk(child);
    };
    const top = this.nodeEls.get(this.state.root);
    if (top) {
      top.style.flex = "1 1 0";
      top.style.minWidth = "0";
      top.style.minHeight = "0";
    }
    walk(this.state.root);
  }

  // ---- Floating windows.

  private buildFloat(win: FloatWin): HTMLElement {
    const element = el("div", "lay-float");
    element.dataset.float = win.id;
    element.setAttribute("role", "dialog");
    element.append(this.buildGroup(win, false));
    for (const edge of ["n", "s", "e", "w", "ne", "nw", "se", "sw"]) {
      const grip = el("div", `lay-rz ${edge}`);
      grip.dataset.edge = edge;
      element.append(grip);
    }
    this.floatEls.set(win, element);
    this.placeFloat(win);
    return element;
  }

  private placeFloat(win: FloatWin): void {
    const element = this.floatEls.get(win);
    if (!element) return;
    element.style.left = `${win.x}px`;
    element.style.top = `${win.y}px`;
    element.style.width = `${win.w}px`;
    element.style.height = `${win.h}px`;
  }

  /** Keeps a window on the screen, smaller if the screen is. */
  private clampFloat(win: FloatWin): boolean {
    const width = window.innerWidth;
    const height = window.innerHeight;
    const before = `${win.x},${win.y},${win.w},${win.h}`;
    win.w = Math.round(clamp(win.w, Math.min(FLOAT_MIN_W, width - 2 * EDGE), width - 2 * EDGE));
    const top = ceiling();
    win.h = Math.round(clamp(win.h, Math.min(FLOAT_MIN_H, height - top - EDGE), height - top - EDGE));
    win.x = Math.round(clamp(win.x, EDGE, width - win.w - EDGE));
    win.y = Math.round(clamp(win.y, top, height - win.h - EDGE));
    return before !== `${win.x},${win.y},${win.w},${win.h}`;
  }

  private clampFloats(): void {
    if (!window.innerWidth || !window.innerHeight) return;
    let moved = false;
    for (const win of this.state.floats) {
      if (this.clampFloat(win)) moved = true;
      this.placeFloat(win);
    }
    if (moved) this.save();
  }

  private restack(): void {
    this.state.floats.forEach((win, index) => {
      const element = this.floatEls.get(win);
      if (element) element.style.zIndex = String(30 + index);
    });
  }

  private front(win: FloatWin): void {
    const list = this.state.floats;
    if (list[list.length - 1] !== win) {
      list.splice(list.indexOf(win), 1);
      list.push(win);
      this.restack();
    }
  }

  private floatOf(element: Element): FloatWin | undefined {
    const id = element.closest<HTMLElement>(".lay-float")?.dataset.float;
    return this.state.floats.find((win) => win.id === id);
  }

  /** Docks a window's panels back: with a group that holds its default company, or at its side. */
  private dockBack(win: FloatWin): void {
    const panels = [...win.panels];
    const active = win.active;
    removePanels(this.state, panels);
    const company = groups(this.cfg.defaults.root).find((group) => group.panels.includes(active))?.panels ?? [];
    const join = groups(this.state.root).find((group) => group.panels.some((panel) => company.includes(panel)));
    const room = this.cfg.root.getBoundingClientRect();
    const side = this.cfg.home?.[active] ?? "bottom";
    const across = side === "left" || side === "right";
    const target: DropTarget = join
      ? { type: "tab", group: join.id, index: join.panels.length }
      : { type: "root", side, size: across ? Math.min(280, room.width / 3) : Math.min(250, room.height / 3), length: across ? room.width : room.height };
    dock(this.state, panels, active, target);
    this.rebuild();
    this.save();
  }

  // ---- Pointer and keys.

  private owns(element: Element): boolean {
    return this.cfg.root.contains(element) || this.floatLayer.contains(element);
  }

  private listen(): void {
    const view = this.cfg.view;
    view.addEventListener("pointerdown", (event) => this.down(event));
    view.addEventListener(
      "click",
      (event) => {
        if (!this.swallowClick) return;
        this.swallowClick = false;
        event.stopPropagation();
        event.preventDefault();
      },
      true,
    );
    view.addEventListener("click", (event) => {
      const target = event.target as Element;
      if (!this.owns(target)) return;
      const act = target.closest<HTMLElement>(".lay-btn");
      if (act) {
        const groupEl = act.closest<HTMLElement>(".lay-group");
        if (act.dataset.act === "fold") {
          const group = groups(this.state.root).find((each) => each.id === groupEl?.dataset.group);
          if (!group) return;
          group.collapsed = !group.collapsed;
          this.rebuild();
          this.save();
        } else if (act.dataset.act === "dock") {
          const win = this.floatOf(act);
          if (win) this.dockBack(win);
        }
        return;
      }
      const tab = target.closest<HTMLElement>(".lay-tab");
      if (tab?.dataset.layPanel) this.open(tab.dataset.layPanel);
    });
    view.addEventListener("keydown", (event) => {
      const tab = (event.target as Element).closest<HTMLElement>(".lay-tab");
      if (!tab || !this.owns(tab) || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
      const tabs = [...(tab.parentElement?.querySelectorAll<HTMLElement>(".lay-tab") ?? [])];
      const next = tabs[(tabs.indexOf(tab) + (event.key === "ArrowRight" ? 1 : tabs.length - 1)) % tabs.length];
      event.preventDefault();
      event.stopPropagation();
      if (next?.dataset.layPanel) {
        this.open(next.dataset.layPanel);
        next.focus();
      }
    });
    window.addEventListener("pointermove", (event) => this.move(event));
    window.addEventListener("pointerup", (event) => this.up(event));
    window.addEventListener("pointercancel", () => this.cancel());
    window.addEventListener("blur", () => this.cancel());
    window.addEventListener("resize", () => {
      this.clampFloats();
      this.fit();
    });
    new ResizeObserver(() => this.fit()).observe(this.cfg.root);
  }

  private down(event: PointerEvent): void {
    if (event.button !== 0) return;
    const target = event.target as Element;
    if (!this.owns(target)) return;
    const win = this.floatOf(target);
    if (win) this.front(win);
    const resize = target.closest<HTMLElement>(".lay-rz");
    if (resize && win) {
      event.preventDefault();
      this.drag = { kind: "resize", win, edge: resize.dataset.edge ?? "se", x: event.clientX, y: event.clientY, rect: { x: win.x, y: win.y, w: win.w, h: win.h } };
      document.documentElement.classList.add(`lay-cursor-${resize.dataset.edge}`);
      return;
    }
    const strip = target.closest<HTMLElement>(".lay-strip");
    if (!strip || target.closest(".lay-btn")) return;
    const tab = target.closest<HTMLElement>(".lay-tab");
    if (tab && editing && tab.dataset.layPanel) {
      // A tab drags its panel out, in layout mode only.
      event.preventDefault();
      const id = tab.dataset.layPanel;
      const label = tab.querySelector(".tab-name")?.textContent ?? id;
      this.drag = { kind: "panel", panels: [id], active: id, x: event.clientX, y: event.clientY, started: false, label };
      return;
    }
    if (win && (!tab || !editing)) {
      // The title bar of a window moves it; a tab in it still picks its page on a click.
      if (!tab) event.preventDefault();
      this.drag = { kind: "float", win, dx: event.clientX - win.x, dy: event.clientY - win.y, x: event.clientX, y: event.clientY, started: false };
    }
  }

  private move(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag) return;
    if (drag.kind === "split") {
      const at = drag.split.dir === "row" ? event.clientX : event.clientY;
      this.moveSplit(drag.split, drag.index, drag.lengths, at - drag.start);
      return;
    }
    if (drag.kind === "resize") {
      const { rect, edge, win } = drag;
      const dx = event.clientX - drag.x;
      const dy = event.clientY - drag.y;
      let { x, y, w, h } = rect;
      if (edge.includes("e")) w = Math.max(FLOAT_MIN_W, rect.w + dx);
      if (edge.includes("s")) h = Math.max(FLOAT_MIN_H, rect.h + dy);
      if (edge.includes("w")) {
        w = Math.max(FLOAT_MIN_W, rect.w - dx);
        x = rect.x + rect.w - w;
      }
      if (edge.includes("n")) {
        h = Math.max(FLOAT_MIN_H, rect.h - dy);
        y = rect.y + rect.h - h;
      }
      // Never past the screen's edges.
      if (x < EDGE) {
        w -= EDGE - x;
        x = EDGE;
      }
      if (y < ceiling()) {
        h -= ceiling() - y;
        y = ceiling();
      }
      w = Math.min(w, window.innerWidth - EDGE - x);
      h = Math.min(h, window.innerHeight - EDGE - y);
      Object.assign(win, { x: Math.round(x), y: Math.round(y), w: Math.round(w), h: Math.round(h) });
      this.placeFloat(win);
      return;
    }
    if (!drag.started) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 5) return;
      drag.started = true;
      this.swallowClick = true;
      document.documentElement.classList.add("lay-cursor-grabbing");
      if (drag.kind === "panel" || editing) this.showOverlay(drag.kind === "panel" ? drag.label : "");
    }
    if (drag.kind === "float") {
      drag.win.x = event.clientX - drag.dx;
      drag.win.y = event.clientY - drag.dy;
      this.clampFloat(drag.win);
      this.placeFloat(drag.win);
    }
    if (this.overlay) this.track(event.clientX, event.clientY, drag.kind === "panel" ? drag.panels : drag.win.panels);
    if (this.ghost) {
      this.ghost.style.left = `${event.clientX + 12}px`;
      this.ghost.style.top = `${event.clientY + 10}px`;
    }
  }

  private up(event: PointerEvent): void {
    const drag = this.drag;
    if (!drag) return;
    const target = this.target;
    this.end();
    if (drag.kind === "split" || drag.kind === "resize") {
      this.save();
      return;
    }
    if (!drag.started) return;
    if (drag.kind === "float") {
      if (target && target.type !== "none") {
        const panels = [...drag.win.panels];
        removePanels(this.state, panels);
        dock(this.state, panels, drag.win.active, target);
        this.rebuild();
      }
      this.save();
      return;
    }
    // A panel: docked where the snap target says, or out in a window of its own.
    if (target?.type === "none") return;
    removePanels(this.state, drag.panels);
    if (target) dock(this.state, drag.panels, drag.active, target);
    else {
      const win: FloatWin = { id: newId(this.state, "f"), panels: drag.panels, active: drag.active, x: event.clientX - 60, y: event.clientY - 14, w: FLOAT_W, h: FLOAT_H };
      this.clampFloat(win);
      this.state.floats.push(win);
    }
    this.rebuild();
    this.save();
  }

  private cancel(): void {
    if (this.drag) this.end();
  }

  private end(): void {
    if (this.drag?.kind === "split") for (const handle of this.cfg.root.querySelectorAll(".lay-handle.dragging")) handle.classList.remove("dragging");
    this.drag = null;
    this.target = null;
    this.overlay?.remove();
    this.overlay = null;
    this.ghost?.remove();
    this.ghost = null;
    const classes = document.documentElement.classList;
    for (const name of [...classes]) if (name.startsWith("lay-cursor-")) classes.remove(name);
    // The click that ends a drag picks nothing.
    setTimeout(() => (this.swallowClick = false), 0);
  }

  // ---- Snap targets.

  private showOverlay(label: string): void {
    this.overlay = el("div", "lay-overlay");
    document.body.append(this.overlay);
    if (label) {
      this.ghost = el("div", "lay-ghost dither");
      this.ghost.textContent = label;
      document.body.append(this.ghost);
    }
  }

  /** The room of the layout, split into the sections a drop can make. */
  private rootZones(): { rect: DOMRect; bandX: number; bandY: number } {
    const rect = this.cfg.root.getBoundingClientRect();
    return { rect, bandX: clamp(rect.width * 0.05, 26, 48), bandY: clamp(rect.height * 0.07, 26, 48) };
  }

  /** Finds the drop target under the pointer and draws the grid of targets with it. */
  private track(x: number, y: number, dragged: string[]): void {
    const overlay = this.overlay;
    if (!overlay) return;
    const { rect: room, bandX, bandY } = this.rootZones();
    const boxes: { x: number; y: number; w: number; h: number; on?: boolean; label?: string; kind: string }[] = [];
    const inside = x >= room.left && x <= room.right && y >= room.top && y <= room.bottom;
    let target: DropTarget | null = null;
    let preview: { x: number; y: number; w: number; h: number; label: string } | null = null;

    // The bands along the edges of the whole layout, and its corners.
    const sideW = Math.min(280, room.width / 3);
    const sideH = Math.min(250, room.height / 3);
    const edgeBox = (side: Side) =>
      side === "left"
        ? { x: room.left, y: room.top, w: sideW, h: room.height }
        : side === "right"
          ? { x: room.right - sideW, y: room.top, w: sideW, h: room.height }
          : side === "top"
            ? { x: room.left, y: room.top, w: room.width, h: sideH }
            : { x: room.left, y: room.bottom - sideH, w: room.width, h: sideH };
    const names: Record<Side, string> = { left: "Left column", right: "Right column", top: "Top row", bottom: "Bottom row" };
    boxes.push(
      { kind: "band", x: room.left, y: room.top + bandY, w: bandX, h: room.height - 2 * bandY },
      { kind: "band", x: room.right - bandX, y: room.top + bandY, w: bandX, h: room.height - 2 * bandY },
      { kind: "band", x: room.left + bandX, y: room.top, w: room.width - 2 * bandX, h: bandY },
      { kind: "band", x: room.left + bandX, y: room.bottom - bandY, w: room.width - 2 * bandX, h: bandY },
      { kind: "corner", x: room.left, y: room.top, w: bandX, h: bandY },
      { kind: "corner", x: room.right - bandX, y: room.top, w: bandX, h: bandY },
      { kind: "corner", x: room.left, y: room.bottom - bandY, w: bandX, h: bandY },
      { kind: "corner", x: room.right - bandX, y: room.bottom - bandY, w: bandX, h: bandY },
    );

    // The tabs of a strip under the pointer win over the bands along the edges.
    const onStrip = groups(this.state.root).some((group) => {
      const element = this.nodeEls.get(group);
      const strip = element?.querySelector(":scope > .lay-strip")?.getBoundingClientRect();
      const tabs = [...(element?.querySelectorAll(":scope > .lay-strip > .lay-tab") ?? [])].map((tab) => tab.getBoundingClientRect());
      const last = Math.max(0, ...tabs.map((tab) => tab.right));
      return strip && !this.isOnly(group, dragged) && x >= strip.left && x <= Math.min(strip.right, last + 24) && y >= strip.top && y <= strip.bottom;
    });
    const left = !onStrip && x < room.left + bandX;
    const right = !onStrip && x > room.right - bandX;
    const top = !onStrip && y < room.top + bandY;
    const bottom = !onStrip && y > room.bottom - bandY;
    if (inside && (left || right) && (top || bottom)) {
      // A corner: half of the column (or row) at that side.
      const side: Side = left ? "left" : "right";
      const half = top ? "start" : "end";
      const root = this.state.root;
      const edge = root.kind === "split" && root.dir === "row" ? root.children[left ? 0 : root.children.length - 1] : null;
      const column = edge && !containsMain(edge) && !this.isOnly(edge, dragged) ? this.nodeEls.get(edge)?.getBoundingClientRect() : null;
      const box = column ? { x: column.left, y: column.top, w: column.width, h: column.height } : edgeBox(side);
      target = { type: "root", side, size: sideW, length: room.width, half, halfLength: column?.height };
      preview = { ...box, h: column ? box.h / 2 : box.h, y: column && !top ? box.y + box.h / 2 : box.y, label: `${names[side]}, ${top ? "upper" : "lower"} half` };
    } else if (inside && (left || right || top || bottom)) {
      const side: Side = left ? "left" : right ? "right" : top ? "top" : "bottom";
      const across = side === "left" || side === "right";
      target = { type: "root", side, size: across ? sideW : sideH, length: across ? room.width : room.height };
      preview = { ...edgeBox(side), label: names[side] };
    } else if (inside) {
      // A section: its edges split it, its middle and its tabs join its group.
      const sections: LayoutNode[] = [...groups(this.state.root), find(this.state.root, "main")!.node];
      for (const node of sections) {
        const element = this.nodeEls.get(node);
        if (!element) continue;
        const box = element.getBoundingClientRect();
        boxes.push({ kind: "section", x: box.left, y: box.top, w: box.width, h: box.height });
        if (x < box.left || x > box.right || y < box.top || y > box.bottom) continue;
        const only = this.isOnly(node, dragged);
        const strip = element.querySelector(":scope > .lay-strip")?.getBoundingClientRect();
        const name = node.kind === "group" ? (this.panels.get(node.active)?.tab.querySelector(".tab-name")?.textContent ?? "the group") : "the main pane";
        if (node.kind === "group" && strip && y <= strip.bottom && !only) {
          const tabs = [...element.querySelectorAll<HTMLElement>(":scope > .lay-strip > .lay-tab")].filter((tab) => !dragged.includes(tab.dataset.layPanel ?? ""));
          const upright = element.classList.contains("in-row") && Boolean(node.collapsed);
          const index = tabs.filter((tab) => {
            const r = tab.getBoundingClientRect();
            return upright ? r.top + r.height / 2 < y : r.left + r.width / 2 < x;
          }).length;
          target = { type: "tab", group: node.id, index };
          preview = { x: box.left, y: box.top, w: box.width, h: box.height, label: `Tab with ${name}` };
          break;
        }
        const u = (x - box.left) / box.width;
        const v = (y - box.top) / box.height;
        const edges: [Side, number][] = [
          ["left", u],
          ["right", 1 - u],
          ["top", v],
          ["bottom", 1 - v],
        ];
        edges.sort((a, b) => a[1] - b[1]);
        const [side, distance] = edges[0]!;
        const across = side === "left" || side === "right";
        const length = across ? box.width : box.height;
        const size = Math.min(across ? 280 : 250, length / 2);
        const zones: [Side, { x: number; y: number; w: number; h: number }][] = [
          ["left", { x: box.left, y: box.top, w: size, h: box.height }],
          ["right", { x: box.right - size, y: box.top, w: size, h: box.height }],
          ["top", { x: box.left, y: box.top, w: box.width, h: Math.min(250, box.height / 2) }],
          ["bottom", { x: box.left, y: box.bottom - Math.min(250, box.height / 2), w: box.width, h: Math.min(250, box.height / 2) }],
        ];
        if (only) {
          target = { type: "none" };
          break;
        }
        if (distance < (node.kind === "main" ? 0.22 : 0.3)) {
          target = { type: "side", node: node.kind === "group" ? node.id : "main", side, size, length };
          const zone = zones.find(([each]) => each === side)![1];
          preview = { ...zone, label: `${side.charAt(0).toUpperCase()}${side.slice(1)} of ${name}` };
        } else if (node.kind === "group") {
          target = { type: "tab", group: node.id, index: node.panels.length };
          preview = { x: box.left, y: box.top, w: box.width, h: box.height, label: `Tab with ${name}` };
        }
        break;
      }
    }
    this.target = target;
    if (!target) preview = dragged.length && this.drag?.kind === "panel" ? { x: x - 60, y: y - 14, w: Math.min(FLOAT_W, window.innerWidth - 2 * EDGE), h: Math.min(FLOAT_H, window.innerHeight - 2 * EDGE), label: "Floating window" } : null;

    overlay.replaceChildren();
    for (const box of boxes) {
      const zone = el("div", `lay-zone ${box.kind}`);
      Object.assign(zone.style, { left: `${box.x}px`, top: `${box.y}px`, width: `${box.w}px`, height: `${box.h}px` });
      overlay.append(zone);
    }
    if (preview) {
      const shown = el("div", "lay-preview");
      Object.assign(shown.style, { left: `${preview.x + 2}px`, top: `${preview.y + 2}px`, width: `${Math.max(0, preview.w - 4)}px`, height: `${Math.max(0, preview.h - 4)}px` });
      shown.append(Object.assign(el("span", "lay-preview-label"), { textContent: preview.label }));
      overlay.append(shown);
    }
    if (this.ghost) this.ghost.dataset.where = target ? (target.type === "none" ? "Stays here" : (preview?.label ?? "")) : "Floating window";
  }

  /** True when the section holds nothing but the panels being dragged (so it cannot be a target). */
  private isOnly(node: LayoutNode, dragged: string[]): boolean {
    const own = groups(node).flatMap((group) => group.panels);
    return node.kind !== "main" && !containsMain(node) && own.length > 0 && own.every((panel) => dragged.includes(panel));
  }
}

// ---- The Edit layout button of the title bar, shared by every layout.

let menu: HTMLElement | null = null;

function toggleButton(): HTMLButtonElement | null {
  return document.getElementById("layout-toggle") as HTMLButtonElement | null;
}

function showing(): LayoutImpl[] {
  return registry.filter((layout) => layout.cfg.view.classList.contains("on"));
}

function placeMenu(): void {
  const toggle = toggleButton();
  if (!menu || !toggle) return;
  const box = toggle.getBoundingClientRect();
  menu.style.top = `${Math.round(box.bottom + 8)}px`;
  menu.style.right = `${Math.max(8, Math.round(window.innerWidth - box.right))}px`;
}

function setEditing(on: boolean): void {
  editing = on;
  const toggle = toggleButton();
  toggle?.setAttribute("aria-pressed", String(on));
  toggle?.classList.toggle("on", on);
  for (const layout of registry) layout.cfg.view.classList.toggle("lay-editing", on);
  if (on && !menu) {
    menu = el("div", "lay-menu");
    menu.setAttribute("role", "dialog");
    menu.setAttribute("aria-label", "Edit layout");
    menu.innerHTML =
      '<span class="lay-menu-title">Edit layout</span>' +
      '<span class="lay-menu-hint">Drag a tab by its grip: drop it on a highlighted section to dock it, on a tab strip to join that group, or anywhere else to float it.</span>' +
      '<div class="lay-menu-row"><button type="button" class="lay-menu-btn" data-act="reset">Reset layout</button><button type="button" class="lay-menu-btn go" data-act="done">Done</button></div>';
    menu.addEventListener("click", (event) => {
      const act = (event.target as Element).closest<HTMLElement>("[data-act]")?.dataset.act;
      if (act === "reset") for (const layout of showing()) layout.reset();
      if (act === "done") setEditing(false);
    });
    document.body.append(menu);
    placeMenu();
  } else if (!on && menu) {
    menu.remove();
    menu = null;
  }
}

function syncToggle(): void {
  const toggle = toggleButton();
  const shown = showing();
  if (toggle) toggle.hidden = !shown.length;
  if (!shown.length && editing) setEditing(false);
  for (const layout of shown) layout.refresh();
  placeMenu();
}

let wired = false;
function wireToggle(): void {
  if (wired) return;
  wired = true;
  toggleButton()?.addEventListener("click", () => setEditing(!editing));
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && editing && !event.defaultPrevented) setEditing(false);
  });
  window.addEventListener("resize", placeMenu);
}

/** Lays out a screen's panels around its main pane; see the top of this file. */
export function createLayout(config: LayoutConfig): Layout {
  wireToggle();
  const layout = new LayoutImpl(config);
  registry.push(layout);
  if (editing) config.view.classList.add("lay-editing");
  // The button shows while a screen with a layout is on; the layout fits itself when the screen shows.
  let wasOn = config.view.classList.contains("on");
  new MutationObserver(() => {
    const on = config.view.classList.contains("on");
    if (on === wasOn) return;
    wasOn = on;
    setTimeout(syncToggle, 0);
  }).observe(config.view, { attributes: true, attributeFilter: ["class"] });
  syncToggle();
  return layout;
}

/** Whether the layout mode is on (tabs drag, snap targets show). */
export function layoutEditing(): boolean {
  return editing;
}

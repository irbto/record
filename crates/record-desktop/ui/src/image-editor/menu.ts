import { el } from "./dom";
import { clamp } from "./geometry";
import { ICONS } from "./icons";
import type { Blend } from "./model";
import { closePicker } from "./picker";
import { E } from "./state";
import { commitText } from "./tools";
import { invalidate } from "./view";

// ---------------------------------------------------------------- context menu
//
// A menu is a column of buttons, one per row, with nothing between them but
// separators, so the area that takes a click is the row that is drawn.

export interface MenuItem {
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
export interface MenuLevel {
  node: HTMLElement;
  items: MenuItem[];
  rows: (HTMLButtonElement | null)[];
  open: number;
}
export const SEP: MenuItem = { sep: true };

function setPreview(mode: Blend | null): void {
  if (E.previewBlend === mode) return;
  E.previewBlend = mode;
  invalidate(true);
}

export function openMenu(items: MenuItem[], x: number, y: number, focusFirst: boolean): void {
  closeMenu();
  closePicker();
  commitText();
  showLevel(items, x, y, null);
  window.addEventListener("pointerdown", menuOutside, true);
  const first = E.menus[0]!;
  if (focusFirst) focusRow(0, nextEnabled(first, -1, 1));
  else first.node.focus();
}

function showLevel(items: MenuItem[], x: number, y: number, beside: DOMRect | null): MenuLevel {
  const depth = E.menus.length;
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
  E.root.append(node);
  E.menus.push(level);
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
  while (E.menus.length > depth) E.menus.pop()!.node.remove();
  const parent = E.menus[depth - 1];
  if (parent) {
    if (parent.open >= 0) parent.rows[parent.open]?.setAttribute("aria-expanded", "false");
    parent.open = -1;
  }
}

export function closeMenu(): void {
  if (!E.menus.length) return;
  closeFrom(0);
  window.removeEventListener("pointerdown", menuOutside, true);
  setPreview(null);
}

function menuOutside(event: PointerEvent): void {
  if (E.menus.some((level) => level.node.contains(event.target as Node))) return;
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
  const level = E.menus[depth];
  if (!level || i < 0) return;
  if (level.open !== i) closeFrom(depth + 1);
  level.rows[i]?.focus();
  setPreview(level.items[i]?.preview ?? null);
}

function openSub(depth: number, i: number): void {
  const level = E.menus[depth];
  const item = level?.items[i];
  if (!level || !item?.sub || level.open === i) return;
  closeFrom(depth + 1);
  level.open = i;
  level.rows[i]!.setAttribute("aria-expanded", "true");
  showLevel(item.sub(), 0, 0, level.rows[i]!.getBoundingClientRect());
}

function activate(depth: number, i: number, fromKeys: boolean): void {
  const item = E.menus[depth]?.items[i];
  if (!item || item.disabled) return;
  if (item.sub) {
    openSub(depth, i);
    if (fromKeys) focusRow(depth + 1, nextEnabled(E.menus[depth + 1]!, -1, 1));
    return;
  }
  closeMenu();
  item.run?.();
  const active = document.activeElement;
  if (!active || active === document.body || !E.root.contains(active)) E.view.focus();
}

export function menuKey(event: KeyboardEvent): void {
  // Keys act on the menu that holds the focus; a submenu opened by the pointer may lie beyond it.
  let depth = E.menus.findIndex((level) => level.node.contains(document.activeElement));
  if (depth < 0) depth = E.menus.length - 1;
  const level = E.menus[depth]!;
  const current = level.rows.findIndex((row) => row !== null && row === document.activeElement);
  const key = event.key;
  event.preventDefault();
  if (key === "Escape" && depth < E.menus.length - 1) {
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
    const parent = E.menus[depth - 1]!;
    const index = parent.open;
    closeFrom(depth);
    focusRow(depth - 1, index);
    return;
  }
  if (key === "Escape" || key === "Tab" || key === "ContextMenu" || (key === "F10" && event.shiftKey)) {
    closeMenu();
    E.view.focus();
    return;
  }
  if ((key === "Enter" || key === " ") && current >= 0) activate(depth, current, true);
}

export function initMenu(): void {
  E.menus = [];
  E.menuKeyAt = -Infinity;
}

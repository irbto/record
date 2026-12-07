// Icons, small controls and the menu that drops from a button.

import { host } from "./host";
import type { Child } from "./host";

/** Small line icons of the side panels, drawn on a 16 unit grid. */
const icons: Record<string, string> = {
  display: '<rect x="1.5" y="2.5" width="13" height="9" rx="1"/><path d="M5.5 14.5h5M8 11.5v3"/>',
  region: '<path d="M1.5 5V2.5a1 1 0 0 1 1-1H5M11 1.5h2.5a1 1 0 0 1 1 1V5M14.5 11v2.5a1 1 0 0 1-1 1H11M5 14.5H2.5a1 1 0 0 1-1-1V11"/><rect x="5" y="5" width="6" height="6" rx=".5"/>',
  select: '<path d="M2.5 2.5l4.2 11 1.6-4.6 4.6-1.6z"/>',
  eye: '<path d="M1 8s2.6-4.5 7-4.5S15 8 15 8s-2.6 4.5-7 4.5S1 8 1 8z"/><circle cx="8" cy="8" r="2"/>',
  hidden: '<path d="M2 2l12 12M6.4 3.8A7 7 0 0 1 8 3.5C12.4 3.5 15 8 15 8a12 12 0 0 1-2 2.5M10.2 12A7 7 0 0 1 8 12.5C3.6 12.5 1 8 1 8a12 12 0 0 1 2.6-3"/>',
  lock: '<rect x="3" y="7" width="10" height="7.5" rx="1"/><path d="M5 7V5a3 3 0 0 1 6 0v2"/>',
  unlock: '<rect x="3" y="7" width="10" height="7.5" rx="1"/><path d="M5 7V5a3 3 0 0 1 5.8-1"/>',
  text: '<path d="M3 3.5h10M8 3.5v10M6 13.5h4"/>',
  image: '<rect x="1.5" y="2.5" width="13" height="11" rx="1"/><circle cx="5.5" cy="6" r="1.3"/><path d="M1.5 12l4-4 3 3 2-2 4 4"/>',
  shape: '<rect x="2.5" y="2.5" width="11" height="11" rx="2"/>',
  up: '<path d="M8 13V3M3.5 7.5L8 3l4.5 4.5"/>',
  down: '<path d="M8 3v10M3.5 8.5L8 13l4.5-4.5"/>',
  copy: '<rect x="5" y="5" width="9" height="9" rx="1"/><path d="M11 5V3a1 1 0 0 0-1-1H3a1 1 0 0 0-1 1v7a1 1 0 0 0 1 1h2"/>',
  trash: '<path d="M2.5 4.5h11M6 4.5V2.5h4v2M4 4.5l.8 9.2a1 1 0 0 0 1 .8h4.4a1 1 0 0 0 1-.8l.8-9.2"/>',
  plus: '<path d="M8 2.5v11M2.5 8h11"/>',
  rename: '<path d="M10.5 2.5l3 3-8 8H2.5v-3z"/>',
  grip: '<circle cx="6" cy="4" r=".9"/><circle cx="10" cy="4" r=".9"/><circle cx="6" cy="8" r=".9"/><circle cx="10" cy="8" r=".9"/><circle cx="6" cy="12" r=".9"/><circle cx="10" cy="12" r=".9"/>',
  profile: '<path d="M2 4.5h12M2 8h12M2 11.5h12"/><circle cx="5" cy="4.5" r="1.4"/><circle cx="11" cy="8" r="1.4"/><circle cx="7" cy="11.5" r="1.4"/>',
  caret: '<path d="M5 6.5l3 3 3-3"/>',
  "caret-right": '<path d="M6.5 5l3 3-3 3"/>',
  key: '<rect x="1.5" y="4" width="13" height="8" rx="1.5"/><path d="M4 7h.01M6.5 7h.01M9 7h.01M11.5 7h.01M5 9.5h6"/>',
  transition: '<rect x="1.5" y="3.5" width="7" height="9" rx="1"/><path d="M11 3.5h2.5a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H11M9.5 8h3M11 6.5L12.5 8 11 9.5"/>',
  check: '<path d="M3.5 8.5l3 3 6-7"/>',
  camera: '<rect x="1.5" y="4" width="9.5" height="8" rx="1.5"/><path d="M11 7l3.5-2v6L11 9"/>',
  gif: '<rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M6.5 6v4l3.5-2z"/>',
  film: '<rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M4.5 2.5v11M11.5 2.5v11M1.5 6h3M1.5 10h3M11.5 6h3M11.5 10h3"/>',
  globe: '<circle cx="8" cy="8" r="6.5"/><path d="M1.5 8h13M8 1.5c2 2 2.8 4.2 2.8 6.5S10 12.5 8 14.5M8 1.5C6 3.5 5.2 5.7 5.2 8S6 12.5 8 14.5"/>',
  lower: '<rect x="1.5" y="9.5" width="13" height="4" rx="1"/><path d="M3.5 11.5h6"/>',
  clock: '<circle cx="8" cy="8" r="6.5"/><path d="M8 4.5V8l2.5 1.5"/>',
  timer: '<circle cx="8" cy="9" r="5.5"/><path d="M6.5 1.5h3M8 9V6.2M12.2 4.8l1-1"/>',
  hourglass: '<path d="M4 1.5h8M4 14.5h8M5 1.5c0 3.5 6 3.5 6 6.5s-6 3-6 6.5M11 1.5c0 3.5-6 3.5-6 6.5s6 3 6 6.5"/>',
  fill: '<rect x="1.5" y="2.5" width="13" height="11" rx="1" fill="currentColor" fill-opacity=".35"/>',
  gradient: '<rect x="1.5" y="2.5" width="13" height="11" rx="1"/><path d="M5 2.5v11M8 2.5v11M11 2.5v11" stroke-dasharray="1 1.5"/>',
  border: '<rect x="1.5" y="2.5" width="13" height="11"/><rect x="4" y="5" width="8" height="6" stroke-dasharray="1.5 1.5"/>',
  frame: '<rect x="1.5" y="2.5" width="13" height="11" rx="3"/>',
  filter: '<path d="M2 3h12l-4.5 5.5V13l-3-1.5v-3z"/>',
  refresh: '<path d="M13.5 8a5.5 5.5 0 1 1-1.6-3.9M13.5 2v3.5H10"/>',
  pencil: '<path d="M10.8 2.7l2.5 2.5-7.8 7.8-3.2.7.7-3.2z"/><path d="M9.3 4.2l2.5 2.5"/>',
};

export function icon(name: string): SVGSVGElement {
  const template = document.createElement("template");
  template.innerHTML = `<svg class="lic" viewBox="0 0 16 16" aria-hidden="true">${icons[name] ?? ""}</svg>`;
  return template.content.firstElementChild as SVGSVGElement;
}

/** A small button with an icon, for the bars of the panels. */
export function iconButton(id: string, name: string, title: string, enabled: boolean, action: () => void, pressed?: boolean): HTMLButtonElement {
  const button = host.h("button", { type: "button", className: "icon", disabled: !enabled, title, dataset: { id } }, icon(name));
  button.setAttribute("aria-label", title);
  if (pressed !== undefined) button.setAttribute("aria-pressed", String(pressed));
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    action();
  });
  return button;
}

/** A labelled number field that commits on Enter or when it loses the focus. */
export function numberField(id: string, label: string, value: number, enabled: boolean, commit: (value: number) => void, options: { min?: number; max?: number; step?: number; unit?: string } = {}): HTMLElement {
  const { h } = host;
  const input = h("input", { type: "number", value: String(Math.round(value)), disabled: !enabled, dataset: { id } });
  if (options.min !== undefined) input.min = String(options.min);
  if (options.max !== undefined) input.max = String(options.max);
  input.step = String(options.step ?? 1);
  input.setAttribute("aria-label", label);
  input.addEventListener("change", () => {
    const number = Number(input.value);
    if (Number.isFinite(number)) commit(number);
  });
  input.addEventListener("keydown", (event) => {
    if (event.key === "Enter") input.blur();
  });
  return h("label", { className: "num-field" }, h("span", { textContent: label }), input, options.unit ? h("i", { textContent: options.unit }) : null);
}

// ---- A small menu that drops from a button. ----

export interface MenuItem {
  label: string;
  icon?: string;
  hint?: string;
  checked?: boolean;
  danger?: boolean;
  disabled?: boolean;
  /** Keeps the menu open after the item runs. */
  stay?: boolean;
  run?: () => void;
}
export type MenuEntry = MenuItem | "-" | { heading: string };

let closeMenu: (() => void) | null = null;

/** True while a menu of this module is open. */
export const menuOpen = () => closeMenu !== null;

/** Opens a menu under a button. Arrow keys move, Enter runs, Esc closes. */
export function popMenu(anchor: HTMLElement, entries: MenuEntry[] | (() => MenuEntry[])): void {
  if (closeMenu) {
    const wasMine = anchor.getAttribute("aria-expanded") === "true";
    closeMenu();
    if (wasMine) return;
  }
  const { h } = host;
  const list = () => (typeof entries === "function" ? entries() : entries);
  const menu = h("div", { className: "pop-menu", role: "menu" });
  const build = () => {
    menu.replaceChildren();
    for (const entry of list()) {
      if (entry === "-") {
        menu.append(h("div", { className: "pop-sep", role: "separator" }));
        continue;
      }
      if ("heading" in entry) {
        menu.append(h("div", { className: "pop-head", role: "presentation", textContent: entry.heading }));
        continue;
      }
      const item = h(
        "button",
        { type: "button", className: `pop-item${entry.danger ? " danger" : ""}${entry.checked ? " checked" : ""}`, disabled: Boolean(entry.disabled), role: "menuitem" },
        h("span", { className: "pop-ic" }, entry.checked ? icon("check") : entry.icon ? icon(entry.icon) : ""),
        h("span", { className: "pop-label", textContent: entry.label }),
        entry.hint ? h("span", { className: "pop-hint", textContent: entry.hint }) : null,
      );
      item.addEventListener("click", () => {
        entry.run?.();
        if (entry.stay) build();
        else close();
      });
      menu.append(item);
    }
  };
  build();
  document.body.append(menu);
  const place = anchor.getBoundingClientRect();
  const box = menu.getBoundingClientRect();
  const fitsRight = place.left + box.width <= window.innerWidth - 8;
  const left = Math.max(8, fitsRight ? place.left : place.right - box.width);
  const below = place.bottom + 4 + box.height <= window.innerHeight - 8;
  menu.style.left = `${left}px`;
  menu.style.top = `${below ? place.bottom + 4 : Math.max(8, place.top - box.height - 4)}px`;
  anchor.setAttribute("aria-expanded", "true");
  const items = () => [...menu.querySelectorAll<HTMLButtonElement>(".pop-item:enabled")];
  items()[0]?.focus();
  const onKey = (event: KeyboardEvent) => {
    const all = items();
    const at = all.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "Escape") {
      close();
      anchor.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      all[(at + (event.key === "ArrowDown" ? 1 : -1) + all.length) % all.length]?.focus();
    } else if (event.key === "Home") all[0]?.focus();
    else if (event.key === "End") all[all.length - 1]?.focus();
    else if (event.key === "Tab") close();
    else return;
    event.preventDefault();
    event.stopPropagation();
  };
  const onPointer = (event: PointerEvent) => {
    if (!menu.contains(event.target as Node) && !anchor.contains(event.target as Node)) close();
  };
  function close(): void {
    menu.remove();
    anchor.setAttribute("aria-expanded", "false");
    document.removeEventListener("keydown", onKey, true);
    document.removeEventListener("pointerdown", onPointer, true);
    window.removeEventListener("resize", close);
    closeMenu = null;
  }
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("pointerdown", onPointer, true);
  window.addEventListener("resize", close);
  closeMenu = close;
}

/** A box with its title set into the top edge, as the panels of the program. */
export function box(title: string, ...children: Child[]): HTMLElement {
  const { h } = host;
  return h("section", { className: "lbox" }, h("span", { className: "lbox-title", textContent: title }), h("div", { className: "lbox-body" }, ...children));
}

/** Opens one page of the live dock. */
export function openPane(pane: string): void {
  document.querySelector<HTMLButtonElement>(`#dock .dock-tab[data-pane="${pane}"]`)?.click();
}

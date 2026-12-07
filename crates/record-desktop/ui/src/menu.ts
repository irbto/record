// The menu bar of the title bar. It is part of the page, so it keeps the
// look of the program and works the same on every system. The names of the
// menus can change with the screen (the audio workspace has the menus of an
// audio editor), and an entry can open a submenu to its side.
//
// Submenus open on hover, after a short pause when another submenu of the
// same list is open (so the pointer can cross other items on its way), and
// with the arrow keys. Each list is placed inside the window.

export type MenuEntry =
  | {
      label: string;
      key?: string;
      enabled?: boolean;
      checked?: boolean;
      /** Shown as a tooltip; for a disabled entry, the reason. */
      title?: string;
      run?: () => void;
      /** Makes the entry open a submenu. Asked each time the submenu opens. */
      submenu?: () => MenuEntry[];
    }
  | "separator";

let bar: HTMLElement | null = null;
let namesOf: () => string[] = () => [];
let names: string[] = [];
let entriesOf: (menu: string) => MenuEntry[] = () => [];
let open: number | null = null;
/** The open submenus, outermost first: the item that opened each one, and its list. */
let stack: { owner: HTMLButtonElement; list: HTMLElement }[] = [];
let hoverTimer = 0;
/** Menus of the bar that run one action instead of opening a list. */
const actions = new Map<string, () => void>();

/** Makes a menu of the bar run an action when it is clicked or opened with the keys (null: a list again). */
export function setMenuAction(name: string, run: (() => void) | null): void {
  if (run) actions.set(name, run);
  else actions.delete(name);
}

function parts(index: number): { wrap: HTMLElement; button: HTMLButtonElement; items: HTMLElement } | null {
  const wrap = bar?.children[index] as HTMLElement | undefined;
  if (!wrap) return null;
  return { wrap, button: wrap.children[0] as HTMLButtonElement, items: wrap.children[1] as HTMLElement };
}

/** Closes the submenus from this depth on (1 is the first submenu). */
function closeFrom(depth: number): void {
  while (stack.length >= depth && stack.length > 0) {
    const last = stack.pop()!;
    last.owner.setAttribute("aria-expanded", "false");
    last.owner.classList.remove("open");
    last.list.remove();
  }
}

/** Closes the open menu, if there is one. */
export function closeMenus(): void {
  window.clearTimeout(hoverTimer);
  closeFrom(1);
  if (open === null) return;
  const menu = parts(open);
  menu?.wrap.classList.remove("open");
  menu?.button.setAttribute("aria-expanded", "false");
  menu?.items.replaceChildren();
  open = null;
}

/** True while a menu of the bar is open. */
export function menuOpen(): boolean {
  return open !== null;
}

const usable = (item: Element) => item.getAttribute("aria-disabled") !== "true";

/** Fills one list with entries. `depth` is 0 for the menu, 1 for its first submenu. */
function fill(list: HTMLElement, entries: MenuEntry[], depth: number): void {
  for (const entry of entries) {
    if (entry === "separator") {
      // No two separators in a row, and none at the edges.
      if (list.lastElementChild && list.lastElementChild.tagName !== "HR") list.append(document.createElement("hr"));
      continue;
    }
    const item = document.createElement("button");
    item.type = "button";
    item.className = entry.submenu ? "item sub" : "item";
    item.setAttribute("role", entry.checked === undefined ? "menuitem" : "menuitemcheckbox");
    if (entry.checked !== undefined) item.setAttribute("aria-checked", String(entry.checked));
    if (entry.submenu) {
      item.setAttribute("aria-haspopup", "menu");
      item.setAttribute("aria-expanded", "false");
    }
    const off = entry.enabled === false;
    // A disabled entry keeps its pointer events, so its tooltip tells why.
    if (off) item.setAttribute("aria-disabled", "true");
    if (entry.title) item.title = entry.title;
    const tick = document.createElement("span");
    tick.className = "tick";
    tick.textContent = entry.checked ? "●" : "";
    const label = document.createElement("span");
    label.className = "label";
    label.textContent = entry.label;
    const key = document.createElement("kbd");
    key.textContent = entry.submenu ? "" : (entry.key ?? "");
    item.append(tick, label, key);
    if (entry.submenu) item.insertAdjacentHTML("beforeend", '<svg class="arrow" viewBox="0 0 8 8" aria-hidden="true"><path d="M2.5 1l3 3-3 3"/></svg>');
    item.addEventListener("click", (event) => {
      event.stopPropagation();
      if (off) return;
      if (entry.submenu) {
        window.clearTimeout(hoverTimer);
        openSub(item, entry.submenu, depth + 1, true);
        return;
      }
      closeMenus();
      entry.run?.();
    });
    // The pointer moves the focus, so the lit item is always the one under
    // it. Its submenu opens; another one that is open closes after a pause.
    item.addEventListener("pointerenter", () => {
      if (document.activeElement !== item) item.focus({ preventScroll: true });
      window.clearTimeout(hoverTimer);
      const owner = stack[depth]?.owner;
      if (owner === item) return;
      const wait = stack.length > depth ? 220 : 90;
      hoverTimer = window.setTimeout(() => {
        if (!item.isConnected) return;
        closeFrom(depth + 1);
        if (entry.submenu && !off) openSub(item, entry.submenu, depth + 1, false);
      }, wait);
    });
    list.append(item);
  }
  if (list.lastElementChild?.tagName === "HR") list.lastElementChild.remove();
  // The pointer reached a submenu: what it crossed on the way does not count.
  if (depth > 0) list.addEventListener("pointerenter", () => window.clearTimeout(hoverTimer));
}

/** Places a list inside the window: at its anchor, flipped or moved when it would leave. */
function place(list: HTMLElement, x: number, y: number, flipX: number): void {
  list.style.maxHeight = `${window.innerHeight - 8}px`;
  const width = list.offsetWidth;
  const height = list.offsetHeight;
  let left = x;
  if (left + width > window.innerWidth - 4) left = flipX - width;
  left = Math.max(4, Math.min(left, window.innerWidth - width - 4));
  const top = Math.max(4, Math.min(y, window.innerHeight - height - 4));
  list.style.left = `${Math.round(left)}px`;
  list.style.top = `${Math.round(top)}px`;
}

function openSub(owner: HTMLButtonElement, entries: () => MenuEntry[], depth: number, focusFirst: boolean): void {
  if (stack[depth - 1]?.owner === owner) {
    if (focusFirst) step(1, true);
    return;
  }
  closeFrom(depth);
  const host = open === null ? null : parts(open);
  if (!host) return;
  const list = document.createElement("div");
  list.className = "items sub-items";
  list.setAttribute("role", "menu");
  list.setAttribute("aria-label", owner.querySelector(".label")?.textContent ?? "");
  fill(list, entries(), depth);
  host.wrap.append(list);
  owner.setAttribute("aria-expanded", "true");
  owner.classList.add("open");
  stack.push({ owner, list });
  // The first item lines up with the item that opened the list.
  const box = owner.getBoundingClientRect();
  place(list, box.right + 2, box.top - 5, box.left - 2);
  if (focusFirst) step(1, true);
}

function openMenu(index: number, focusFirst = false, hovered = false): void {
  closeMenus();
  const menu = parts(index);
  const name = names[index];
  if (!menu || name === undefined) return;
  // A menu with an action (the audio Controls) opens its own panel instead of a list; not on a pass-over.
  const action = actions.get(name);
  if (action) {
    if (!hovered) action();
    return;
  }
  fill(menu.items, entriesOf(name), 0);
  menu.items.onpointerleave = (event) => {
    // Leaving towards a submenu keeps the focus where it is.
    if (stack.some((one) => one.list.contains(event.relatedTarget as Node))) return;
    if (open === index && menu.items.contains(document.activeElement) && !stack.length) menu.button.focus({ preventScroll: true });
  };
  menu.wrap.classList.add("open");
  menu.button.setAttribute("aria-expanded", "true");
  open = index;
  // The list stays inside the window.
  menu.items.style.left = "";
  menu.items.style.maxHeight = `${window.innerHeight - menu.items.getBoundingClientRect().top - 8}px`;
  const box = menu.items.getBoundingClientRect();
  if (box.right > window.innerWidth - 4) menu.items.style.left = `${Math.round(window.innerWidth - 4 - box.right)}px`;
  if (focusFirst) step(1, true);
  else menu.button.focus();
}

/** The list that holds the focus: the deepest open one that contains it, or the menu. */
function currentList(): { list: HTMLElement; depth: number } | null {
  if (open === null) return null;
  for (let depth = stack.length; depth >= 1; depth--) {
    const list = stack[depth - 1]!.list;
    if (list.contains(document.activeElement)) return { list, depth };
  }
  const items = parts(open)?.items;
  if (!items) return null;
  // After a submenu opened with the keys, the focus moves into it.
  if (stack.length && !items.contains(document.activeElement)) return { list: stack[stack.length - 1]!.list, depth: stack.length };
  return { list: items, depth: 0 };
}

/** Moves the focus to the next or the previous usable item of the current list. */
function step(direction: 1 | -1, fromEdge = false): void {
  const at = currentList();
  if (!at) return;
  // A submenu that just opened takes the focus.
  const list = fromEdge && stack.length ? stack[stack.length - 1]!.list : at.list;
  const items = [...list.querySelectorAll<HTMLButtonElement>(":scope > .item")].filter(usable);
  if (!items.length) return;
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  const next = fromEdge || index < 0 ? (direction === 1 ? 0 : items.length - 1) : (index + direction + items.length) % items.length;
  items[next]?.focus();
}

function onKey(event: KeyboardEvent): void {
  if (!bar) return;
  if (event.key === "Alt") {
    bar.classList.add("keys");
    return;
  }
  const dialogOpen = document.querySelector("dialog[open], .aw-modal") !== null;
  if (event.altKey && !event.ctrlKey && !dialogOpen && event.key.length === 1) {
    const index = names.findIndex((name) => name[0]?.toLowerCase() === event.key.toLowerCase());
    if (index >= 0) {
      event.preventDefault();
      event.stopPropagation();
      openMenu(index, true);
    }
    return;
  }
  if (open === null) return;
  const active = document.activeElement as HTMLElement | null;
  const at = currentList();
  const depth = at?.depth ?? 0;
  const moves: Record<string, () => void> = {
    Escape: () => {
      if (depth > 0) {
        const owner = stack[depth - 1]!.owner;
        closeFrom(depth);
        owner.focus();
        return;
      }
      const button = parts(open ?? 0)?.button;
      closeMenus();
      button?.blur();
    },
    ArrowDown: () => step(1),
    ArrowUp: () => step(-1),
    Home: () => step(1, true),
    End: () => step(-1, true),
    ArrowRight: () => {
      if (active?.classList.contains("sub") && usable(active)) {
        active.click();
        return;
      }
      openMenu(((open ?? 0) + 1) % names.length, true);
    },
    ArrowLeft: () => {
      if (depth > 0) {
        const owner = stack[depth - 1]!.owner;
        closeFrom(depth);
        owner.focus();
        return;
      }
      openMenu(((open ?? 0) - 1 + names.length) % names.length, true);
    },
  };
  const move = moves[event.key];
  if (move) {
    event.preventDefault();
    event.stopPropagation();
    move();
    return;
  }
  // Keys that run an entry belong to the menu while it is open.
  if (event.key === "Enter" || event.key === " ") event.stopPropagation();
}

/** Builds the buttons of the bar for the names of now. */
function build(): void {
  if (!bar) return;
  closeMenus();
  const element = bar;
  element.replaceChildren();
  element.classList.toggle("wide", names.length > 4);
  names.forEach((name, index) => {
    const wrap = document.createElement("div");
    wrap.className = "menu";
    const button = document.createElement("button");
    button.type = "button";
    button.setAttribute("role", "menuitem");
    button.setAttribute("aria-haspopup", "menu");
    button.setAttribute("aria-expanded", "false");
    const first = document.createElement("u");
    first.textContent = name.slice(0, 1);
    button.append(first, name.slice(1));
    button.addEventListener("click", () => (open === index ? closeMenus() : openMenu(index)));
    button.addEventListener("mouseenter", () => {
      if (open !== null && open !== index) openMenu(index, false, true);
    });
    const items = document.createElement("div");
    items.className = "items";
    items.setAttribute("role", "menu");
    items.setAttribute("aria-label", name);
    wrap.append(button, items);
    element.append(wrap);
  });
}

/** Asks the names again and rebuilds the bar when they changed. */
export function refreshMenus(): void {
  const next = namesOf();
  if (next.join("|") === names.join("|")) return;
  names = next;
  build();
}

/** Builds the menu bar. `entries` is asked each time a menu opens; `menuNames` each time the screen changes. */
export function setupMenus(element: HTMLElement, menuNames: string[] | (() => string[]), entries: (menu: string) => MenuEntry[]): void {
  bar = element;
  namesOf = typeof menuNames === "function" ? menuNames : () => menuNames;
  names = namesOf();
  entriesOf = entries;
  build();
  document.addEventListener("pointerdown", (event) => {
    if (open !== null && !element.contains(event.target as Node)) closeMenus();
  });
  document.addEventListener("keydown", onKey, true);
  document.addEventListener("keyup", (event) => {
    if (event.key === "Alt") element.classList.remove("keys");
  });
  window.addEventListener("blur", () => {
    element.classList.remove("keys");
    closeMenus();
  });
  window.addEventListener("resize", closeMenus);
}

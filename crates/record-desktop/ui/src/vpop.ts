// A menu at the pointer, for a right-click on a clip, a track or a file. It
// takes the entries of the menu bar, closes on a click outside, on Esc, on a
// scroll and when the window loses the focus.

import type { MenuEntry } from "./menu";

let open: HTMLElement | null = null;

export function closePop(): void {
  open?.remove();
  open = null;
}

export function popMenu(x: number, y: number, entries: MenuEntry[]): void {
  closePop();
  const menu = document.createElement("div");
  menu.className = "pop-menu vpop";
  menu.setAttribute("role", "menu");
  for (const entry of entries) {
    if (entry === "separator") {
      if (menu.lastElementChild && !menu.lastElementChild.classList.contains("pop-sep")) menu.append(Object.assign(document.createElement("div"), { className: "pop-sep" }));
      continue;
    }
    const item = document.createElement("button");
    item.type = "button";
    item.className = `pop-item${entry.checked ? " checked" : ""}`;
    item.setAttribute("role", "menuitem");
    item.disabled = entry.enabled === false;
    if (entry.title) item.title = entry.title;
    const tick = document.createElement("span");
    tick.className = "pop-ic";
    tick.textContent = entry.checked ? "●" : "";
    const label = document.createElement("span");
    label.className = "pop-label";
    label.textContent = entry.label;
    const keys = document.createElement("span");
    keys.className = "pop-hint";
    keys.textContent = entry.key ?? "";
    item.append(tick, label, keys);
    item.addEventListener("click", () => {
      closePop();
      entry.run?.();
    });
    menu.append(item);
  }
  if (menu.lastElementChild?.classList.contains("pop-sep")) menu.lastElementChild.remove();
  document.body.append(menu);
  const box = menu.getBoundingClientRect();
  menu.style.left = `${Math.round(Math.max(4, Math.min(x, window.innerWidth - box.width - 4)))}px`;
  menu.style.top = `${Math.round(Math.max(4, Math.min(y, window.innerHeight - box.height - 4)))}px`;
  open = menu;
  menu.querySelector<HTMLButtonElement>(".pop-item:enabled")?.focus({ preventScroll: true });
  menu.addEventListener("keydown", (event) => {
    const items = [...menu.querySelectorAll<HTMLButtonElement>(".pop-item:enabled")];
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      items[(at + (event.key === "ArrowDown" ? 1 : items.length - 1)) % items.length]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closePop();
    }
    // The keys of the menu stay in the menu.
    event.stopPropagation();
  });
}

document.addEventListener("pointerdown", (event) => {
  if (open && !open.contains(event.target as Node)) closePop();
}, true);
window.addEventListener("blur", closePop);
window.addEventListener("resize", closePop);
document.addEventListener("wheel", (event) => {
  if (open && !open.contains(event.target as Node)) closePop();
}, true);

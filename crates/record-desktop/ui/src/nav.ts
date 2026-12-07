// The screens menu: the button at the left of the title bar and the small
// modal it opens. It holds a card for each screen, with its moving dot art,
// its keys, a badge while it records, and a second way to open it: in a
// window of its own, or in this window.

import * as draw from "./draw";
import { dotIcons } from "./icons";
import type { Route } from "./types";

/** How a screen opens: as the setting says, in this window, or in a window of its own. */
export type OpenHow = "auto" | "here" | "window";

export interface NavHost {
  /** The screen this window shows. */
  current(): Route;
  /** True when the main action of a card opens the screen in a window of its own. */
  opensWindow(route: Route): boolean;
  /** The second action of a card, or `null` when it has none. */
  other(route: Route): "here" | "window" | null;
  /** What a screen does now, for its badge. `null` when it rests. */
  badge(route: Route): { text: string; tone: string } | null;
  /** The keys of the screens menu. */
  navKeys(): string;
  /** The keys of a screen. */
  keys(route: Route): string;
  open(route: Route, how: OpenHow): void;
  /** The setting "Open screens in new windows". */
  windowsOn(): boolean;
  setWindowsOn(on: boolean): void;
}

interface Card {
  route: Route;
  name: string;
  about: string;
  tone: string;
  paint: (canvas: HTMLCanvasElement, time?: number) => void;
}

const cards: Card[] = [
  { route: "home", name: "Home", about: "Files, stats, hotkeys", tone: "", paint: draw.homeArt },
  { route: "audio", name: "Record audio", about: "System audio, mics, apps", tone: "cyan", paint: draw.audioArt },
  { route: "video", name: "Record video", about: "Screen capture, editor", tone: "green", paint: draw.videoArt },
  { route: "screenshot", name: "Screenshot", about: "Capture, mark up, share", tone: "purple", paint: draw.shotArt },
];

const svg = (path: string) => `<svg class="line" viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
const marks = {
  /** This window shows the screen. */
  current: svg("M3.5 8.5l3 3 6-7"),
  /** The screen opens in this window. */
  here: svg("M3 8h9M8.5 4.5L12 8l-3.5 3.5"),
  /** The screen opens in a window of its own. */
  window: svg("M2.5 4.5h7v8h-7zM6.5 2.5h7v8M2.5 6.5h7"),
};

interface Parts {
  root: HTMLElement;
  main: HTMLButtonElement;
  alt: HTMLButtonElement;
  canvas: HTMLCanvasElement;
  mark: HTMLElement;
  badge: HTMLElement;
  keys: HTMLElement;
}

let host: NavHost;
const parts = new Map<Route, Parts>();
/** The cards that move, since when: the one under the pointer or with the focus. */
const moving = new Map<Route, number>();
let frame = 0;
const stillness = window.matchMedia("(prefers-reduced-motion: reduce)");

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const layer = () => $("nav");

export const navOpen = (): boolean => !layer().hidden;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ""): HTMLElementTagNameMap[K] {
  const element = document.createElement(tag);
  element.className = className;
  if (text) element.textContent = text;
  return element;
}

function build(): void {
  const list = $("nav-cards");
  for (const card of cards) {
    const root = el("div", `nav-card ${card.tone}`.trim());
    root.dataset.route = card.route;
    const main = el("button", "nav-main");
    main.type = "button";
    main.setAttribute("role", "option");
    main.dataset.id = `nav-${card.route}`;
    const canvas = el("canvas", "nav-art");
    canvas.setAttribute("aria-hidden", "true");
    const title = el("span", "nav-title");
    title.insertAdjacentHTML("afterbegin", dotIcons[card.route]);
    title.append(el("strong", "", card.name));
    const text = el("span", "nav-text");
    text.append(title, el("span", "nav-about", card.about));
    const keys = el("kbd", "nav-kbd");
    const mark = el("span", "nav-mark");
    const badge = el("span", "badge");
    badge.hidden = true;
    main.append(canvas, badge, text, keys, mark);
    const alt = el("button", "nav-alt");
    alt.type = "button";
    alt.dataset.id = `nav-alt-${card.route}`;
    root.append(main, alt);
    list.append(root);
    parts.set(card.route, { root, main, alt, canvas, mark, badge, keys });

    main.addEventListener("click", () => host.open(card.route, "auto"));
    alt.addEventListener("click", () => {
      const other = host.other(card.route);
      if (other) host.open(card.route, other);
    });
    const move = () => moving.has(card.route) || moving.set(card.route, performance.now());
    const rest = () =>
      window.setTimeout(() => {
        if (root.matches(":hover") || root.contains(document.activeElement)) return;
        moving.delete(card.route);
        card.paint(canvas);
      });
    root.addEventListener("pointerenter", move);
    root.addEventListener("focusin", move);
    root.addEventListener("pointerleave", rest);
    root.addEventListener("focusout", rest);
  }
}

/** Brings the cards up to date: the open screen, the actions, the keys, the badges. */
export function renderNav(): void {
  const button = $<HTMLButtonElement>("nav-button");
  const keys = [host.navKeys(), "Alt+Home"].filter(Boolean).join(", ");
  const open = button.dataset.open;
  button.title = open ? `${open}\nScreens · ${keys}` : `Screens · ${keys}`;
  if (!navOpen()) return;
  const current = host.current();
  $<HTMLInputElement>("nav-windows").checked = host.windowsOn();
  for (const card of cards) {
    const part = parts.get(card.route)!;
    const here = card.route === current;
    const windowed = host.opensWindow(card.route);
    part.root.classList.toggle("current", here);
    part.main.setAttribute("aria-selected", String(here));
    const mark = here ? "current" : windowed ? "window" : "here";
    if (part.mark.dataset.mark !== mark) {
      part.mark.dataset.mark = mark;
      part.mark.innerHTML = marks[mark];
    }
    const keys = host.keys(card.route);
    if (part.keys.textContent !== keys) part.keys.textContent = keys;
    part.main.title = here ? `${card.name}: open now` : `${windowed ? "Open in its window" : "Open here"} · ${keys}`;
    const other = here ? null : host.other(card.route);
    part.alt.hidden = other === null;
    if (other) {
      const label = other === "window" ? "Open in new window" : "Open here";
      if (part.alt.dataset.other !== other) {
        part.alt.dataset.other = other;
        part.alt.innerHTML = marks[other];
        part.alt.append(el("span", "", label));
      }
      part.alt.title = `${label} · Shift+Enter`;
      part.alt.setAttribute("aria-label", `${card.name}: ${label}`);
    }
  }
  renderBadges();
}

function renderBadges(): void {
  for (const card of cards) {
    const part = parts.get(card.route)!;
    const now = host.badge(card.route);
    part.badge.hidden = now === null;
    part.root.classList.toggle("busy", now !== null);
    if (!now) continue;
    if (part.badge.textContent !== now.text) part.badge.textContent = now.text;
    const className = `badge ${now.tone}`.trim();
    if (part.badge.className !== className) part.badge.className = className;
  }
}

function paint(now: number): void {
  if (!navOpen()) {
    frame = 0;
    return;
  }
  frame = requestAnimationFrame(paint);
  renderBadges();
  if (stillness.matches) return;
  for (const card of cards) {
    const since = moving.get(card.route);
    if (since !== undefined) card.paint(parts.get(card.route)!.canvas, (now - since) / 1000 + 0.01);
  }
}

export function openNav(): void {
  if (navOpen()) return;
  layer().hidden = false;
  $("nav-button").setAttribute("aria-expanded", "true");
  renderNav();
  for (const card of cards) card.paint(parts.get(card.route)!.canvas);
  // The open screen has the focus first, so Enter keeps it and the arrows move from it.
  const start = parts.get(host.current()) ?? parts.get("home")!;
  start.main.focus();
  if (!frame) frame = requestAnimationFrame(paint);
}

export function closeNav(focusButton = false): void {
  if (!navOpen()) return;
  const inside = layer().contains(document.activeElement);
  layer().hidden = true;
  moving.clear();
  $("nav-button").setAttribute("aria-expanded", "false");
  if (focusButton || inside) $("nav-button").focus();
}

export function toggleNav(): void {
  if (navOpen()) closeNav(true);
  else openNav();
}

/** Moves the focus over the 2 by 2 grid of cards. */
function step(from: Route, key: string): void {
  const index = cards.findIndex((card) => card.route === from);
  const columns = 2;
  let next = index;
  if (key === "ArrowLeft") next = index % columns === 0 ? index + columns - 1 : index - 1;
  else if (key === "ArrowRight") next = index % columns === columns - 1 ? index - columns + 1 : index + 1;
  else if (key === "ArrowUp") next = (index - columns + cards.length) % cards.length;
  else if (key === "ArrowDown") next = (index + columns) % cards.length;
  else if (key === "Home") next = 0;
  else if (key === "End") next = cards.length - 1;
  parts.get(cards[next]!.route)?.main.focus();
}

export function setupNav(navHost: NavHost): void {
  host = navHost;
  build();
  const button = $<HTMLButtonElement>("nav-button");
  button.addEventListener("click", toggleNav);
  const root = layer();
  // A press outside the sheet closes it.
  root.addEventListener("pointerdown", (event) => {
    if (!(event.target as Element).closest(".nav-sheet")) {
      event.preventDefault();
      closeNav();
    }
  });
  root.addEventListener("keydown", (event) => {
    const card = (event.target as Element).closest<HTMLElement>(".nav-card");
    const route = card?.dataset.route as Route | undefined;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeNav(true);
      return;
    }
    // Ctrl and Alt keys go on to the window: Ctrl+1 opens a screen, Ctrl+Space closes this.
    if (event.ctrlKey || event.altKey || event.metaKey) return;
    event.stopPropagation();
    if (route && /^(Arrow(Left|Right|Up|Down)|Home|End)$/.test(event.key)) {
      event.preventDefault();
      step(route, event.key);
    } else if (route && event.key === "Enter") {
      event.preventDefault();
      const other = host.other(route);
      if (event.shiftKey && other && route !== host.current()) host.open(route, other);
      else host.open(route, "auto");
    }
  });
  // The focus stays inside while it is open.
  root.addEventListener("focusout", (event) => {
    const next = event.relatedTarget as Node | null;
    if (next && !root.contains(next) && next !== button) closeNav();
  });
  $<HTMLInputElement>("nav-windows").addEventListener("change", (event) => {
    host.setWindowsOn((event.target as HTMLInputElement).checked);
    renderNav();
  });
  // Alt+Home opens it too, beside its bind (Ctrl+Space by default).
  document.addEventListener(
    "keydown",
    (event) => {
      if (event.key !== "Home" || !event.altKey || event.ctrlKey || event.shiftKey || event.metaKey) return;
      if (document.querySelector("dialog[open]")) return;
      event.preventDefault();
      event.stopPropagation();
      toggleNav();
    },
    true,
  );
  window.addEventListener("resize", () => {
    if (navOpen()) for (const card of cards) if (!moving.has(card.route)) card.paint(parts.get(card.route)!.canvas);
  });
}

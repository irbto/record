import { keysOf, type Command } from "../keys";

// ---------------------------------------------------------------- dom helpers

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", html = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (html) node.innerHTML = html;
  return node;
}

export function button(className: string, html: string, title: string, onClick: (event: MouseEvent) => void): HTMLButtonElement {
  const node = el("button", className, html);
  node.type = "button";
  if (title) {
    node.title = title;
    // An icon button is named by its title; a text button keeps its text.
    const text = html.replace(/<[^>]*>/g, "").trim();
    if (!text || node.classList.contains("ie-tool")) node.setAttribute("aria-label", title.replace(/\s*\(.*\)$/, ""));
  }
  node.addEventListener("click", onClick);
  return node;
}

export function box(title: string): { root: HTMLElement; body: HTMLElement } {
  const root = el("section", "ie-box");
  root.append(el("span", "ie-box-title", title));
  const body = el("div", "ie-box-body");
  root.append(body);
  return { root, body };
}

export function fileName(path: string): string {
  return path.split(/[\\/]/).pop() ?? path;
}

/** A title with the current keys of a command after it. */
export function withKeys(text: string, command: Command): string {
  const keys = keysOf(command);
  return keys ? `${text} (${keys})` : text;
}

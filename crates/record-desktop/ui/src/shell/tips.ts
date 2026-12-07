// Tooltips.

import { h } from "./shared";

// ---- Tooltips. ----

/** Keys as the key binds write them, such as Ctrl+Shift+R, F1 or Space. */
const keysPattern = /^(?:(?:Ctrl|Alt|Shift|Win)\+)*(?:[A-Z0-9]|F\d{1,2}|Space|Esc|Enter|Tab|Delete|Backspace|Insert|Home|End|PageUp|PageDown|Left|Right|Up|Down|PrtSc|Pause|Numpad\w+|[,./;'[\]\\=`-])$/;

/**
 * Shows the title of a control in a tooltip of the program after a short
 * rest of the pointer. A title that ends in ` · keys` shows the keys as a
 * key cap, so every shortcut can be found where its control is. The title
 * moves to `data-tip`, so the system shows no second tooltip.
 */
export function setupTips(): void {
  const tip = h("div", { className: "tip", hidden: true });
  tip.setAttribute("role", "tooltip");
  document.body.append(tip);
  let owner: HTMLElement | null = null;
  let timer = 0;
  const hide = () => {
    window.clearTimeout(timer);
    tip.hidden = true;
    owner = null;
  };
  const show = (element: HTMLElement) => {
    const text = element.dataset.tip ?? "";
    if (!text || !element.isConnected) return;
    const cut = text.lastIndexOf(" · ");
    const tail = (cut < 0 ? text : text.slice(cut + 3)).trim();
    tip.replaceChildren();
    if (keysPattern.test(tail)) {
      // Only keys: the name of the control goes in front of them.
      const name = cut < 0 ? (element.textContent ?? "").trim() : text.slice(0, cut);
      if (name) tip.append(name);
      tip.append(h("kbd", { textContent: tail }));
    } else tip.append(text);
    // A modal dialog sits above the page, so its tooltips go in it.
    const host = element.closest("dialog") ?? document.body;
    if (tip.parentElement !== host) host.append(tip);
    tip.hidden = false;
    const box = element.getBoundingClientRect();
    const width = tip.offsetWidth;
    const height = tip.offsetHeight;
    const below = box.bottom + 6;
    const top = below + height > window.innerHeight - 4 ? box.top - height - 6 : below;
    const left = Math.min(window.innerWidth - width - 4, Math.max(4, box.left + box.width / 2 - width / 2));
    tip.style.top = `${Math.round(top)}px`;
    tip.style.left = `${Math.round(left)}px`;
  };
  document.addEventListener("pointerover", (event) => {
    const element = event.target instanceof Element ? event.target.closest<HTMLElement>("[title], [data-tip]") : null;
    if (element === owner) return;
    hide();
    if (!element) return;
    const title = element.getAttribute("title");
    if (title !== null) {
      element.dataset.tip = title;
      element.removeAttribute("title");
      // A control without text keeps its name for a screen reader.
      if (title && !element.hasAttribute("aria-label") && !(element.textContent ?? "").trim()) element.setAttribute("aria-label", title.split(" · ")[0]!);
    }
    owner = element;
    timer = window.setTimeout(() => owner === element && show(element), 450);
  });
  for (const name of ["pointerdown", "keydown", "wheel"] as const) document.addEventListener(name, hide, true);
  document.addEventListener("scroll", hide, true);
  window.addEventListener("blur", hide);
}

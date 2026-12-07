// One confirm dialog for the whole program: a title, a short question, an
// optional detail, and its buttons in a clear order. The primary choice
// glows, a destructive one is red, the rest are quiet. Enter takes the
// primary choice, Escape cancels, Tab stays inside, and the focus starts on
// the safest choice. It opens and closes with a short scale and fade.

export type ConfirmTone = "primary" | "danger" | "quiet";

export interface ConfirmChoice {
  id: string;
  label: string;
  /** primary, danger, or quiet (the default). Other words count as quiet. */
  tone?: string;
}

export interface ConfirmOptions {
  title: string;
  /** The question. Each line is a paragraph. */
  body?: string;
  /** A quieter line under the question. */
  detail?: string;
  choices: ConfirmChoice[];
  /** More content under the text: a list, a check box. */
  extra?: HTMLElement;
  /** The id that takes the focus first. By default the first quiet choice. */
  safe?: string;
  /** The tone of the dialog's icon and edge: danger or primary. */
  tone?: ConfirmTone;
}

const toneOf = (choice: ConfirmChoice): ConfirmTone => (choice.tone === "primary" || choice.tone === "danger" ? choice.tone : "quiet");

const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;

const icons: Record<ConfirmTone, string> = {
  danger: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8 15 14H1z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="12" r="0.9" fill="currentColor"/></svg>',
  primary: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.4" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M8 7.2v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="4.9" r="0.9" fill="currentColor"/></svg>',
  quiet: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="6.4" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M6.2 6.2a1.9 1.9 0 1 1 2.6 1.8c-.5.2-.8.6-.8 1.1v.4" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="11.6" r="0.9" fill="currentColor"/></svg>',
};

function make<K extends keyof HTMLElementTagNameMap>(tag: K, className = "", text = ""): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

/** Asks one question. Answers the id of the chosen button, or null when cancelled. */
export function confirmDialog(options: ConfirmOptions): Promise<string | null> {
  return new Promise((resolve) => {
    const tone: ConfirmTone = options.tone ?? (options.choices.some((one) => toneOf(one) === "danger") ? "danger" : options.choices.some((one) => toneOf(one) === "primary") ? "primary" : "quiet");
    const shell = make("dialog", `cf cf-${tone}`);
    shell.setAttribute("role", "alertdialog");
    shell.setAttribute("aria-modal", "true");
    const titleId = `cf-title-${Math.random().toString(36).slice(2, 8)}`;
    shell.setAttribute("aria-labelledby", titleId);

    const head = make("div", "cf-head");
    const icon = make("span", "cf-icon");
    icon.innerHTML = icons[tone];
    const title = make("h2", "cf-title", options.title);
    title.id = titleId;
    head.append(icon, title);

    const text = make("div", "cf-text");
    for (const line of (options.body ?? "").split("\n").filter(Boolean)) text.append(make("p", "cf-body", line));
    if (options.detail) text.append(make("p", "cf-detail", options.detail));
    if (options.extra) text.append(options.extra);

    // Destructive choices stand apart on the left; quiet ones, then the primary, on the right.
    const foot = make("div", "cf-foot");
    const left = make("div", "cf-left");
    const right = make("div", "cf-right");
    const buttons = new Map<string, HTMLButtonElement>();
    const order = [...options.choices.filter((one) => toneOf(one) === "danger"), ...options.choices.filter((one) => toneOf(one) === "quiet"), ...options.choices.filter((one) => toneOf(one) === "primary")];
    for (const choice of order) {
      const t = toneOf(choice);
      const button = make("button", `cf-btn ${t}${t === "primary" ? " dither" : ""}`, choice.label);
      button.type = "button";
      button.dataset.id = `confirm-${choice.id}`;
      button.addEventListener("click", () => finish(choice.id));
      buttons.set(choice.id, button);
      (t === "danger" && options.choices.length > 1 ? left : right).append(button);
    }
    foot.append(left, right);
    shell.append(head, text, foot);
    document.body.append(shell);

    let done = false;
    const finish = (answer: string | null) => {
      if (done) return;
      done = true;
      resolve(answer);
      const end = () => {
        if (shell.open) shell.close();
        shell.remove();
      };
      if (reducedMotion()) return end();
      shell.classList.add("closing");
      shell.addEventListener("animationend", end, { once: true });
      setTimeout(end, 220);
    };

    const primary = options.choices.find((one) => toneOf(one) === "primary");
    shell.addEventListener("cancel", (event) => {
      event.preventDefault();
      finish(null);
    });
    shell.addEventListener("keydown", (event) => {
      // The window's shortcuts stay out while the question is open.
      event.stopPropagation();
      if (event.key === "Escape") {
        event.preventDefault();
        finish(null);
      } else if (event.key === "Enter" && !(event.target instanceof HTMLInputElement && event.target.type !== "checkbox")) {
        if (!primary) return;
        event.preventDefault();
        finish(primary.id);
      } else if (event.key === "Tab") {
        const stops = [...shell.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href]")].filter((node) => !(node as HTMLButtonElement).disabled);
        if (!stops.length) return;
        const first = stops[0]!;
        const last = stops[stops.length - 1]!;
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }
    });
    shell.addEventListener("keyup", (event) => event.stopPropagation());
    shell.addEventListener("pointerdown", (event) => {
      if (event.target === shell) {
        const box = shell.getBoundingClientRect();
        const inside = event.clientX >= box.left && event.clientX <= box.right && event.clientY >= box.top && event.clientY <= box.bottom;
        if (!inside) finish(null);
      }
    });

    shell.showModal();
    const safe = (options.safe && buttons.get(options.safe)) || buttons.get(options.choices.find((one) => toneOf(one) === "quiet")?.id ?? "") || buttons.get(primary?.id ?? "") || right.lastElementChild;
    (safe as HTMLElement | null)?.focus();
  });
}

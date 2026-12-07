// The Key binds dialog: every global hotkey, every key of the window and the
// editors, and the keys of the scenes, in one searchable list grouped by
// where they work. A click on the keys waits for new ones: Escape leaves
// them, Backspace clears them. Keys that another command has already are
// shown on the row, with a swap or a replace.

import { confirmDialog } from "../confirm";
import { changedBinds, comboOf, commands, keysOf, NO_KEYS, sameKeys, setBinds, setKeys, type Command } from "../keys";
import { sceneBindRows, sceneKeyState, setSceneKey } from "../live";
import type { HotkeyInfo } from "../types";
import { render } from "./chrome";
import { closeButton, openDialog } from "./dialogs";
import { toggleHotkey } from "./home";
import { saveUi } from "./settings";
import { app, bridge, h, reason } from "./shared";

/** Ends the wait for new keys in the Key binds dialog. */
export let stopListening: (() => void) | null = null;

interface Item {
  id: string;
  group: string;
  label: string;
  desc: string;
  /** window: the window, the global hotkeys and the scenes; image: the image editor's own keys. */
  scope: "window" | "image";
  keys(): string;
  changed: boolean;
  clearable: boolean;
  set(keys: string): Promise<string | null>;
  reset?(): Promise<string | null>;
  hotkey?: HotkeyInfo;
  /** A problem of the keys as they are: taken by another program. */
  bad?: string;
}

/** The names the groups of the commands show, and the order of the groups. */
const groupNames: Record<string, string> = { Window: "General", Recording: "Recording", Editor: "Video editor", Audio: "Audio editor", Image: "Image editor", Scenes: "Scenes" };
const groupOrder = ["Global hotkeys", "General", "Recording", "Video editor", "Audio editor", "Image editor", "Scenes"];
const groupNotes: Record<string, string> = {
  "Global hotkeys": "Work everywhere, even with record in the back",
  General: "Anywhere in the window",
  Recording: "On the recording screens",
  "Video editor": "In the video editor",
  "Audio editor": "In the audio editor",
  "Image editor": "In the image editor",
  Scenes: "Switch scenes, even with record in the back",
};

const svg = {
  reset: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M3.2 7.4A4.9 4.9 0 1 1 4.6 11.6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><path d="M2.6 3.8v3.8h3.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  search: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.6" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="m10.4 10.4 3.6 3.6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  warn: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.8 15 14H1z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M8 6v4" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/><circle cx="8" cy="12" r="0.9" fill="currentColor"/></svg>',
  edit: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="2.6" fill="currentColor"/></svg>',
  listen: '<svg viewBox="0 0 16 16" aria-hidden="true"><rect x="1.5" y="4" width="13" height="8" rx="1.6" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M4 7h1M7 7h2M11 7h1M5 9.4h6" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
};

const icon = (className: string, markup: string) => {
  const node = h("span", { className });
  node.innerHTML = markup;
  return node;
};

function items(): Item[] {
  const list: Item[] = [];
  for (const hotkey of app.snapshot?.hotkeys ?? []) {
    const taken = hotkey.enabled && !hotkey.registered;
    list.push({
      id: `global:${hotkey.id}`,
      group: "Global hotkeys",
      label: hotkey.label,
      desc: taken ? "In use by another program" : hotkey.enabled ? "System-wide" : "Off",
      scope: "window",
      keys: () => hotkey.keys,
      changed: false,
      clearable: false,
      hotkey,
      bad: taken ? "In use by another program" : undefined,
      set: async (keys) => {
        try {
          app.snapshot = await bridge.setHotkey(hotkey.id, keys);
          app.hotkeyProblem = null;
          return null;
        } catch (error) {
          return reason(error);
        }
      },
    });
  }
  const standard = new Map(commands.map((one) => [one.id, one.keys]));
  const changed = changedBinds();
  for (const command of commands) {
    const group = groupNames[command.group] ?? command.group;
    const now = keysOf(command.id);
    const isChanged = changed[command.id] !== undefined;
    list.push({
      id: `window:${command.id}`,
      group,
      label: command.label,
      desc: isChanged ? `Default ${standard.get(command.id) || "none"}` : (groupNotes[group] ?? ""),
      scope: command.group === "Image" ? "image" : "window",
      keys: () => (now === NO_KEYS ? "" : now),
      changed: isChanged,
      clearable: true,
      set: async (keys) => {
        setKeys(command.id as Command, keys || NO_KEYS);
        saveUi();
        return null;
      },
      reset: async () => {
        setKeys(command.id as Command, standard.get(command.id) ?? "");
        saveUi();
        return null;
      },
    });
  }
  for (const one of sceneBindRows()) {
    const state = one.keys ? sceneKeyState(one.id) : null;
    const bad = state && !state.registered ? (state.error ?? "In use") : undefined;
    list.push({
      id: `scene:${one.id}`,
      group: "Scenes",
      label: one.label,
      desc: bad ?? (one.id === "next" || one.id === "previous" ? "Steps through the scenes" : "Switches to this scene"),
      scope: "window",
      keys: () => one.keys,
      changed: false,
      clearable: true,
      bad,
      set: async (keys) => {
        setSceneKey(one.id, keys);
        return null;
      },
    });
  }
  return list;
}

/** The other binds that these keys would collide with. */
function holderOf(all: Item[], item: Item, keys: string): Item | null {
  const same = sameKeys(keys);
  return all.find((one) => one.id !== item.id && one.scope === item.scope && (!one.hotkey || one.hotkey.enabled) && one.keys() && sameKeys(one.keys()) === same) ?? null;
}

function chips(keys: string): HTMLElement[] {
  // "Ctrl++" cannot happen: the plus key is written "=".
  return keys.split("+").map((part) => h("kbd", { textContent: part }));
}

export function openKeyBinds(): void {
  let query = "";
  let changedOnly = false;
  let problem: { id: string; text: string } | null = null;
  let waiting = "";
  let pending: { item: Item; keys: string; holder: Item } | null = null;
  let all = items();

  const search = h("input", { type: "text", id: "kb-search", placeholder: "Search commands or keys", spellcheck: false, autocomplete: "off" });
  const onlyButton = h("button", { type: "button", className: "kb-only", id: "kb-only", dataset: { id: "kb-only" } });
  const list = h("div", { className: "kb-list", id: "kb-list" });
  const count = h("span", { className: "kb-count" });
  const resetAll = h("button", { type: "button", className: "button", id: "binds-reset", textContent: "Reset all" });

  const apply = async (run: () => Promise<string | null>, id: string) => {
    const error = await run();
    problem = error ? { id, text: error } : null;
    render();
    draw();
  };

  const attempt = (item: Item, keys: string) => {
    const holder = keys ? holderOf(all, item, keys) : null;
    if (holder) {
      pending = { item, keys, holder };
      draw();
      return;
    }
    void apply(() => item.set(keys), item.id);
  };

  const listen = (item: Item) => {
    stopListening?.();
    waiting = item.id;
    pending = null;
    problem = null;
    const onDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const keys = comboOf(event);
      if (!keys) return;
      stopListening?.();
      if (keys === "Esc") draw();
      else if (keys === "Backspace" || keys === "Delete") {
        if (item.clearable) attempt(item, "");
        else {
          problem = { id: item.id, text: "A global hotkey needs keys. Turn it off with its switch instead." };
          draw();
        }
      } else attempt(item, keys);
    };
    // Windows sends no key-down for Print Screen, only the key-up.
    const onUp = (event: KeyboardEvent) => {
      if (event.code === "PrintScreen" || event.key === "PrintScreen") onDown(event);
    };
    const onPointer = (event: PointerEvent) => {
      if ((event.target as HTMLElement | null)?.closest?.(`[data-id="bind-${CSS.escape(item.id)}"]`)) return;
      stopListening?.();
      draw();
    };
    document.addEventListener("keydown", onDown, true);
    document.addEventListener("keyup", onUp, true);
    document.addEventListener("pointerdown", onPointer, true);
    stopListening = () => {
      document.removeEventListener("keydown", onDown, true);
      document.removeEventListener("keyup", onUp, true);
      document.removeEventListener("pointerdown", onPointer, true);
      stopListening = null;
      waiting = "";
    };
    draw();
  };

  const resolve = async (how: "swap" | "replace") => {
    if (!pending) return;
    const { item, keys, holder } = pending;
    pending = null;
    const old = item.keys();
    const first = await holder.set(how === "swap" ? old : "");
    if (first) {
      problem = { id: item.id, text: `${holder.label}: ${first}` };
      render();
      draw();
      return;
    }
    await apply(() => item.set(keys), item.id);
  };

  const rowOf = (item: Item): HTMLElement[] => {
    const keys = item.keys();
    const on = waiting === item.id;
    const row = h("div", { className: `kb-row${on ? " listening" : ""}${item.changed ? " changed" : ""}${item.hotkey && !item.hotkey.enabled ? " off" : ""}${pending?.item.id === item.id ? " conflict" : ""}`, dataset: { row: item.id } });

    let lead: HTMLElement;
    if (item.hotkey) {
      const hotkey = item.hotkey;
      const taken = Boolean(item.bad);
      lead = h("button", { type: "button", className: `kb-switch${hotkey.enabled ? " on" : ""}${taken ? " taken" : ""}`, title: taken ? "In use by another program" : hotkey.enabled ? "On: click to turn off" : "Off: click to turn on", dataset: { id: `bind-switch-${hotkey.id}` } });
      lead.setAttribute("role", "switch");
      lead.setAttribute("aria-checked", String(hotkey.enabled));
      lead.setAttribute("aria-label", hotkey.label);
      lead.addEventListener("click", () => {
        void toggleHotkey(hotkey).then((refused) => {
          problem = refused ? { id: item.id, text: refused } : null;
          all = items();
          draw();
        });
      });
    } else if (on) lead = icon("kb-lead listen", svg.listen);
    else if (item.bad) lead = icon("kb-lead bad", svg.warn);
    else if (item.changed) lead = icon("kb-lead edited", svg.edit);
    else lead = h("span", { className: "kb-lead" });
    if (item.changed && !item.hotkey) lead.title = "Changed from the default";

    const name = h("div", { className: "kb-name" }, h("span", { className: "kb-label", textContent: item.label }), h("span", { className: `kb-desc${item.bad ? " bad" : ""}`, textContent: item.desc }));

    const button = h("button", { type: "button", className: `kb-keys${on ? " listening" : ""}${keys ? "" : " unset"}`, title: on ? "Press the new keys. Esc cancels, Backspace clears." : "Click to change", dataset: { id: `bind-${item.id}` } });
    if (on) button.append(h("span", { className: "kb-press", textContent: "Press keys…" }));
    else if (keys) button.append(...chips(keys));
    else button.append(h("span", { className: "kb-none", textContent: "Not set" }));
    button.addEventListener("click", () => {
      if (waiting === item.id) {
        stopListening?.();
        draw();
      } else listen(item);
    });

    const reset = h("button", { type: "button", className: "kb-reset", title: "Reset to the default", disabled: !item.changed, dataset: { id: `reset-${item.id}` } });
    reset.innerHTML = svg.reset;
    reset.setAttribute("aria-label", `Reset ${item.label}`);
    if (item.reset) reset.addEventListener("click", () => void apply(item.reset!, item.id));
    else reset.hidden = true;

    row.append(lead, name, button, reset);
    const out: HTMLElement[] = [row];

    if (pending?.item.id === item.id) {
      const { holder, keys: wanted } = pending;
      const note = h("div", { className: "kb-conflict-row" });
      note.append(icon("kb-warn", svg.warn));
      note.append(h("span", { className: "kb-conflict-text" }, ...chips(wanted), h("span", { textContent: ` is used by ${holder.label}` }), h("span", { className: "kb-where", textContent: ` · ${holder.group}` })));
      const act = (label: string, className: string, title: string, run: () => void, disabled = false) => {
        const b = h("button", { type: "button", className: `kb-act ${className}`, textContent: label, title, disabled });
        b.addEventListener("click", run);
        return b;
      };
      const old = item.keys();
      note.append(
        h(
          "span",
          { className: "kb-acts" },
          act("Swap", "primary dither", old ? `${holder.label} takes ${old}` : "Nothing to swap", () => void resolve("swap"), !old && !holder.clearable),
          act("Replace", "danger", holder.clearable ? `${holder.label} is left without keys` : "A global hotkey needs keys", () => void resolve("replace"), !holder.clearable),
          act("Cancel", "quiet", "Leave the keys as they are", () => {
            pending = null;
            draw();
          }),
        ),
      );
      out.push(note);
    }
    if (problem?.id === item.id) out.push(h("div", { className: "kb-problem" }, icon("kb-warn", svg.warn), h("span", { textContent: problem.text })));
    return out;
  };

  const draw = () => {
    all = items();
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.id;
    const scroll = list.scrollTop;
    const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const shown = all.filter((item) => {
      if (changedOnly && !item.changed) return false;
      const hay = `${item.label} ${item.desc} ${item.group} ${item.keys()}`.toLowerCase();
      return words.every((word) => hay.includes(word));
    });
    const groups = [...new Set(all.map((item) => item.group))].sort((a, b) => {
      const ia = groupOrder.indexOf(a);
      const ib = groupOrder.indexOf(b);
      return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    });
    list.replaceChildren();
    for (const group of groups) {
      const mine = shown.filter((item) => item.group === group);
      if (!mine.length) continue;
      const section = h("section", { className: "kb-group" });
      section.append(h("h3", { className: "kb-head" }, h("span", { textContent: group }), h("span", { className: "kb-note", textContent: groupNotes[group] ?? "" }), h("span", { className: "kb-n", textContent: String(mine.length) })));
      for (const item of mine) section.append(...rowOf(item));
      list.append(section);
    }
    if (!list.childElementCount) list.append(h("p", { className: "kb-empty", textContent: changedOnly && !words.length ? "No key binds are changed." : "No commands match." }));
    const changedCount = all.filter((item) => item.changed).length;
    onlyButton.replaceChildren(h("span", { className: "kb-check" }), h("span", { textContent: "Changed only" }), h("span", { className: "kb-n", textContent: String(changedCount) }));
    onlyButton.setAttribute("aria-pressed", String(changedOnly));
    onlyButton.classList.toggle("dither", changedOnly);
    count.textContent = `${shown.length} of ${all.length}`;
    resetAll.disabled = !Object.keys(changedBinds()).length;
    list.scrollTop = scroll;
    if (focused && focused !== "kb-search") list.querySelector<HTMLElement>(`[data-id="${CSS.escape(focused)}"]`)?.focus();
  };

  search.addEventListener("input", () => {
    query = search.value;
    draw();
  });
  search.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && search.value) {
      event.preventDefault();
      event.stopPropagation();
      search.value = "";
      query = "";
      draw();
    }
  });
  onlyButton.addEventListener("click", () => {
    changedOnly = !changedOnly;
    draw();
  });
  resetAll.addEventListener("click", () => {
    const n = Object.keys(changedBinds()).length;
    void confirmDialog({
      title: "Reset all key binds?",
      body: `${n} changed key bind${n === 1 ? "" : "s"} go back to the defaults.`,
      detail: "Global hotkeys and the keys of scenes stay as they are.",
      choices: [
        { id: "cancel", label: "Cancel" },
        { id: "reset", label: "Reset all", tone: "danger" },
      ],
    }).then((answer) => {
      if (answer !== "reset") return;
      setBinds({});
      problem = null;
      pending = null;
      saveUi();
      render();
      draw();
    });
  });

  openDialog(
    "Key binds",
    (body) => {
      body.classList.add("kb");
      body.append(
        h("div", { className: "kb-bar" }, h("label", { className: "kb-search", htmlFor: "kb-search" }, icon("kb-search-icon", svg.search), search), onlyButton, count),
        list,
        h("div", { className: "buttons" }, resetAll, h("span", { className: "spacer" }), closeButton()),
      );
    },
    null,
    true,
  );
  draw();
  search.focus();
}

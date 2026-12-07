// The audio workspace: the Controls panel.

import type { MenuEntry } from "../menu";
import { analyzers, type EffectInfo, effects, generators } from "../audio-effects";
import { button, el, hms, svg } from "./core";
import { ws } from "./state";
import { hasRange, rate } from "./view";
import { openCatalogue } from "./panels";
import { workspaceMenu } from "./menus";

// ---------------------------------------------------------------- the Controls panel

/** One control of the Controls panel. */
interface ControlTile {
  section: string;
  group: string;
  label: string;
  about: string;
  icon: string;
  enabled: boolean;
  run: () => void;
}

const TILE_ICONS: Record<string, string> = {
  Transport: svg("M4 2.5v11l9.5-5.5z", true),
  Tracks: svg("M2 3.5h12M2 8h12M2 12.5h12M4.5 2v3M10 6.5v3M7 11v3"),
  Generate: svg("M1.5 8c1.5-5 3-5 4.5 0s3 5 4.5 0 2.5-4 4-2"),
  Effects: svg("M2 13.5l6-6M9.5 2.5v2M13.5 6.5h-2M12.3 3.7l-1.4 1.4M9 6.5l.5.5"),
  Analyze: svg("M2.5 13.5v-3M5.5 13.5v-7M8.5 13.5v-9M11.5 13.5v-5M14 13.5v-2"),
};

/** Menu entries as tiles: a submenu becomes a group of its own. */
function tilesOf(section: string, entries: MenuEntry[], group = section): ControlTile[] {
  const out: ControlTile[] = [];
  for (const entry of entries) {
    if (entry === "separator") continue;
    if (entry.submenu) {
      out.push(...tilesOf(section, entry.submenu(), entry.label));
      continue;
    }
    out.push({ section, group, label: entry.label.replace(/…$/, ""), about: entry.title || (entry.key ? `Keys: ${entry.key}` : ""), icon: TILE_ICONS[section] ?? "", enabled: entry.enabled !== false, run: () => entry.run?.() });
  }
  return out;
}

/** Every control of the workspace, grouped: transport options without a button, tracks, generators, effects, analysers. */
function allControls(): ControlTile[] {
  // The transport items that have buttons in the toolbar stay there.
  const onButtons = /^(Play|Stop|Play once|Loop play|Record new track|Record append|Pause|Resume|Stop recording|Clip)$/;
  const transport = tilesOf("Transport", workspaceMenu("Transport")).filter((tile) => !onButtons.test(tile.label));
  const tracks = tilesOf("Tracks", workspaceMenu("Tracks"));
  const catalogue = (section: string, list: EffectInfo[], kind: "effect" | "generate" | "analyze"): ControlTile[] =>
    list.map((info) => ({ section, group: kind === "effect" ? info.group : section, label: info.name, about: info.unavailable ?? info.about, icon: TILE_ICONS[section] ?? "", enabled: !info.unavailable, run: () => openCatalogue(info, kind) }));
  return [...transport, ...tracks, ...catalogue("Generate", generators, "generate"), ...catalogue("Effects", effects, "effect"), ...catalogue("Analyze", analyzers, "analyze")];
}

let controlsClose: (() => void) | null = null;

/** The full-screen panel of every control: searchable, grouped, with icons and a line on each. */
export function openControls(): void {
  if (controlsClose) return controlsClose();
  const top = Math.max(0, document.querySelector(".titlebar")?.getBoundingClientRect().bottom ?? 0);
  const shade = el("div", "aw-controls");
  shade.style.top = `${top}px`;
  shade.setAttribute("role", "dialog");
  shade.setAttribute("aria-label", "Controls");
  const head = el("div", "aw-controls-head");
  const search = el("input", "aw-controls-search");
  search.type = "search";
  search.placeholder = "Search every control: effects, generators, tracks, transport…";
  search.spellcheck = false;
  search.setAttribute("aria-label", "Search the controls");
  const close = button("aw-btn", "Close", "Close · Esc", () => done());
  const hint = el("span", "aw-controls-hint");
  hint.textContent = hasRange() ? `Effects act on the selection (${hms((ws.selEnd - ws.selStart) / rate())})` : "Select audio first for effects and analysers; generators write at the cursor";
  head.append(el("span", "aw-controls-title", "Controls"), search, hint, close);
  const body = el("div", "aw-controls-body");
  shade.append(head, body);
  document.body.append(shade);
  const tiles = allControls();
  const render = () => {
    const q = search.value.trim().toLowerCase();
    body.replaceChildren();
    const shown = tiles.filter((t) => !q || `${t.label} ${t.about} ${t.group} ${t.section}`.toLowerCase().includes(q));
    const sections = [...new Set(shown.map((t) => t.section))];
    for (const section of sections) {
      const box = el("section", "aw-controls-section");
      const title = el("h3", "aw-controls-section-title");
      title.innerHTML = TILE_ICONS[section] ?? "";
      title.append(section);
      box.append(title);
      const inSection = shown.filter((t) => t.section === section);
      for (const group of [...new Set(inSection.map((t) => t.group))]) {
        if (group !== section) box.append(el("h4", "aw-controls-group", group));
        const grid = el("div", "aw-controls-grid");
        for (const tile of inSection.filter((t) => t.group === group)) {
          const node = button(`aw-tile${tile.enabled ? "" : " off"}`, tile.icon, tile.about, () => {
            if (!tile.enabled) return;
            done();
            tile.run();
          });
          node.setAttribute("aria-disabled", String(!tile.enabled));
          const text = el("span", "aw-tile-text");
          text.append(el("span", "aw-tile-name", tile.label), el("span", "aw-tile-about", tile.about));
          node.append(text);
          grid.append(node);
        }
        box.append(grid);
      }
      body.append(box);
    }
    if (!shown.length) body.append(el("p", "aw-controls-none", "Nothing matches"));
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      done();
    } else if (event.key === "Enter" && event.target === search) {
      event.preventDefault();
      body.querySelector<HTMLButtonElement>(".aw-tile:not(.off)")?.click();
    } else event.stopPropagation();
  };
  const done = () => {
    shade.remove();
    window.removeEventListener("keydown", onKey, true);
    controlsClose = null;
  };
  search.addEventListener("input", render);
  window.addEventListener("keydown", onKey, true);
  controlsClose = done;
  render();
  search.focus();
}

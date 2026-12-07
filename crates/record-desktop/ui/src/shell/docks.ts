// Docks: panels whose pages are tabs set into their top edge, and that fold.

import { popIcons } from "./audio";
import { render } from "./chrome";
import { shotIcons } from "./screenshot";
import { app, deckSvg, h } from "./shared";
import { active } from "./transport";

// ---- Docks: one panel whose pages are tabs set into its top edge. ----

/** The open page of each dock, by a key that names the dock and its state. */
const docks: Record<string, string> = (() => {
  try {
    const saved = JSON.parse(localStorage.getItem("record.docks") ?? "{}");
    const docks = saved && typeof saved === "object" ? saved : {};
    // Once: the audio panel opens on the Mixer now (most just press record), not on the files.
    if (!localStorage.getItem("record.audioDockMixer")) {
      if (docks.audio === "recordings" || docks.audio === "files") docks.audio = "mixer";
      localStorage.setItem("record.audioDockMixer", "1");
      localStorage.setItem("record.docks", JSON.stringify(docks));
    }
    // Once: the video recorder opens on Sources, the overview of what it records.
    if (!localStorage.getItem("record.videoDockOverview")) {
      docks["video-live"] = "overview";
      localStorage.setItem("record.videoDockOverview", "1");
      localStorage.setItem("record.docks", JSON.stringify(docks));
    }
    return docks;
  } catch {
    return {};
  }
})();

/** Shows the pages that `panes` lists as tabs, and the remembered one of them, or `fallback`. */
export function renderDock(root: HTMLElement, key: string, panes: string[], fallback: string): void {
  root.dataset.dockKey = key;
  const saved = docks[key];
  const pane = saved && panes.includes(saved) ? saved : fallback;
  for (const tab of root.querySelectorAll<HTMLButtonElement>(".dock-tab")) {
    const name = tab.dataset.pane ?? "";
    tab.hidden = !panes.includes(name);
    tab.setAttribute("aria-selected", String(name === pane));
    tab.tabIndex = name === pane ? 0 : -1;
  }
  for (const page of root.querySelectorAll<HTMLElement>(".dock-pane")) page.hidden = page.dataset.pane !== pane;
  // Folded, the dock is a thin strip with one icon per page.
  const shut = folded(root.id);
  root.classList.toggle("collapsed", shut);
  root.closest(".view")?.classList.toggle("dock-folded", shut);
  const fold = root.querySelector<HTMLButtonElement>(".dock-fold");
  if (fold) {
    fold.title = shut ? "Show the panel" : "Fold the panel to a strip";
    fold.setAttribute("aria-label", fold.title);
    fold.setAttribute("aria-expanded", String(!shut));
  }
}

/**
 * Whether each dock is folded to a strip. A dock folds by itself while its
 * screen records, and opens again after; the user can fold or open it by
 * hand at any time. The choice made while nothing records is remembered.
 */
const foldState = {
  idle: ((): Record<string, boolean> => {
    try {
      const saved = JSON.parse(localStorage.getItem("record.dockFold") ?? "{}");
      return saved && typeof saved === "object" ? saved : {};
    } catch {
      return {};
    }
  })(),
  /** The choice of the user during the current recording. */
  live: {} as Record<string, boolean | undefined>,
  wasLive: {} as Record<string, boolean>,
};

/** True while the screen of this dock records, so the dock steps aside. */
function dockRecording(id: string): boolean {
  if (id === "dock") return active("video");
  // The panel under the audio tracks stays open: its mixer and levels matter while recording.
  if (id === "audio-dock") return false;
  if (id === "shot-dock") return Boolean(app.snapshot?.autoActive);
  return false;
}

function folded(id: string): boolean {
  const recording = dockRecording(id);
  if (foldState.wasLive[id] !== recording) {
    foldState.wasLive[id] = recording;
    delete foldState.live[id];
  }
  return recording ? (foldState.live[id] ?? true) : Boolean(foldState.idle[id]);
}

function setFolded(id: string, shut: boolean): void {
  if (dockRecording(id)) foldState.live[id] = shut;
  else {
    foldState.idle[id] = shut;
    try {
      localStorage.setItem("record.dockFold", JSON.stringify(foldState.idle));
    } catch {
      // The choice lasts for this run only.
    }
  }
  render();
}

/** A click on a tab opens its page; Left and Right move between the tabs. */
export function setupDocks(): void {
  const open = (root: HTMLElement, tab: HTMLButtonElement) => {
    docks[root.dataset.dockKey ?? root.id] = tab.dataset.pane ?? "";
    try {
      localStorage.setItem("record.docks", JSON.stringify(docks));
    } catch {
      // The choice lasts for this run only.
    }
    // A tab of the folded strip opens the dock on its page.
    if (root.classList.contains("collapsed")) setFolded(root.id, false);
    else render();
    root.querySelector<HTMLButtonElement>(`.dock-tab[data-pane="${tab.dataset.pane}"]`)?.focus();
  };
  for (const root of document.querySelectorAll<HTMLElement>(".dock")) {
    root.addEventListener("click", (event) => {
      const fold = (event.target as Element).closest<HTMLButtonElement>(".dock-fold");
      if (fold && root.contains(fold)) {
        setFolded(root.id, !root.classList.contains("collapsed"));
        return;
      }
      const tab = (event.target as Element).closest<HTMLButtonElement>(".dock-tab");
      if (tab && root.contains(tab)) open(root, tab);
    });
    root.addEventListener("keydown", (event) => {
      const tab = (event.target as Element).closest<HTMLButtonElement>(".dock-tab");
      if (!tab || (event.key !== "ArrowLeft" && event.key !== "ArrowRight")) return;
      const shown = [...root.querySelectorAll<HTMLButtonElement>(".dock-tab")].filter((each) => !each.hidden);
      const next = shown[(shown.indexOf(tab) + (event.key === "ArrowRight" ? 1 : shown.length - 1)) % shown.length];
      event.preventDefault();
      event.stopPropagation();
      if (next) open(root, next);
    });
  }
}

/** Opens one page of a dock, and the dock itself when it is folded. */
export function openDockPane(rootId: string, key: string, pane: string): void {
  docks[key] = pane;
  try {
    localStorage.setItem("record.docks", JSON.stringify(docks));
  } catch {
    // The choice lasts for this run only.
  }
  if (folded(rootId)) setFolded(rootId, false);
  else render();
}

// ---- Start. ----

/**
 * Gives every tab of a dock its icon, which is all the folded strip shows,
 * and every dock its button that folds it to the strip and opens it again.
 */
export function decorateDocks(): void {
  const icons: Record<string, string> = {
    source: deckSvg('<rect x="1.5" y="2.5" width="13" height="9" rx="1"/><path d="M5.5 14h5M8 11.5V14"/>'),
    overview: deckSvg('<rect x="1.5" y="2" width="5.5" height="4" rx="1"/><rect x="9" y="2" width="5.5" height="4" rx="1"/><path d="M2 9.5h12M2 12.5h8"/>'),
    layers: deckSvg('<path d="M8 1.5l6.5 3.5L8 8.5 1.5 5z"/><path d="M1.5 8L8 11.5 14.5 8M1.5 11L8 14.5 14.5 11"/>'),
    output: deckSvg('<path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3h3M8 7v5M6 10l2 2 2-2"/>'),
    inspector: deckSvg('<path d="M2 4h7M12.5 4H14M2 8h2M7 8h7M2 12h9M14 12h0"/><circle cx="10.5" cy="4" r="1.5"/><circle cx="5.5" cy="8" r="1.5"/><circle cx="12.5" cy="12" r="1.5"/>'),
    media: deckSvg('<rect x="1.5" y="3" width="13" height="10" rx="1"/><path d="M4.5 3v10M11.5 3v10M1.5 6.5h3M1.5 9.5h3M11.5 6.5h3M11.5 9.5h3"/>'),
    color: deckSvg('<circle cx="8" cy="8" r="6"/><path d="M8 2a6 6 0 0 1 0 12z" fill="currentColor"/>'),
    files: deckSvg('<rect x="1.5" y="3" width="13" height="10" rx="1"/><path d="M1.5 11l4-4 3 3 2-2 4 4"/><circle cx="11" cy="6" r="1"/>'),
    capture: shotIcons.aperture,
    after: deckSvg('<path d="M2 4h6M2 8h6M2 12h4"/><path d="M9.5 9.5l2 2L15 8"/>'),
    recordings: deckSvg('<path d="M2 8h1M5 5v6M8 2v12M11 5v6M14 8h-1"/>'),
    effects: deckSvg('<path d="M2 13.5l6-6M9.5 2.5v2M13.5 6.5h-2M12.3 3.7l-1.4 1.4M9 6.5l.5.5"/>'),
    history: deckSvg('<path d="M2.5 8a5.5 5.5 0 1 0 1.6-3.9M2.5 2.5v2.5H5M8 5v3l2 1.5"/>'),
    spectrum: popIcons.spectrum,
    mixer: popIcons.mixer,
    chain: deckSvg('<path d="M1.5 5h4M9 5h5.5M1.5 11h7M12 11h2.5"/><rect x="5.5" y="3" width="3.5" height="4" rx="1"/><rect x="8.5" y="9" width="3.5" height="4" rx="1"/>'),
    levels: popIcons.levels,
  };
  for (const tab of document.querySelectorAll<HTMLElement>(".dock-tab")) {
    const icon = icons[tab.dataset.pane ?? ""];
    if (icon) tab.insertAdjacentHTML("afterbegin", icon);
  }
  for (const dock of document.querySelectorAll<HTMLElement>(".dock")) {
    const fold = h("button", { className: "dock-fold", type: "button", dataset: { id: `fold-${dock.id}` } });
    fold.innerHTML = deckSvg('<path d="M6 3.5L10.5 8 6 12.5"/>');
    dock.prepend(fold);
  }
}

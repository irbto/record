// The audio screen: the workspace, the mixer panel under the tracks, and the
// list of recordings.

import { importIntoWorkspace, openInWorkspace, setupWorkspace, showWorkspace } from "../audio-workspace";
import { mixerPanel, mixSourceCount, onMixChange, setupMixer } from "../audio-mixer";
import { renderTools, type Item } from "../files";
import { lineIcons } from "../icons";
import { openClipEditor } from "../edit";
import { browser, fileActions, setView, toItem } from "./browsers";
import { render } from "./chrome";
import { openSettings } from "./dialogs";
import { createLayout, type Layout, type LayoutState } from "../layout";
import { menuEntries } from "./menus";
import { go, refreshFiles } from "./routing";
import { $, app, bridge, clock, deckSvg, say } from "./shared";
import { active, renderTransport, startRecording, stopRecording, togglePause } from "./transport";
import { openClipName, placeMixer } from "./video";

/** Opens a recording as the project of the audio workspace. */
export function editAudio(path: string): void {
  if (app.route !== "audio") go("audio");
  openInWorkspace(path);
}

/** The count on the Mixer tab: how many sources the recordings take. */
function mixCount(): string {
  const count = mixSourceCount();
  return count === null ? "" : String(count);
}

/** What the audio workspace asks of the program. */
/** What the audio workspace has open: its name, its path ("" when new), and whether it has unsaved changes. */
let audioViewing: { name: string; path: string; dirty: boolean } | null = null;
/** The file the audio screen shows, for the window title and the Activity panel. */
export function viewingAudio(): typeof audioViewing {
  return audioViewing;
}

export function startWorkspace(): void {
  // The mixer first: the workspace shows its summary on the setup button.
  setupMixer(bridge, (text, tone = "") => say(text, tone));
  $("audio-mixer").append(mixerPanel());
  onMixChange(() => {
    if (app.route === "audio") $("audio-mixer-count").textContent = mixCount();
  });
  audioLayout = setupAudioLayout();
  setupWorkspace(
    $("aw"),
    {
      bridge,
      say: (text, tone = "") => say(text, tone),
      phase: () => app.rec.audio.phase,
      startRecording: () => void startRecording("audio"),
      stopRecording: () => void stopRecording("audio"),
      togglePause: () => void togglePause("audio"),
      clip: openClipName,
      saved: (written) => {
        app.picked.audio = written;
        void refreshFiles("audio").then(() => render());
      },
      openDock: (pane) => audioLayout?.open(pane),
      appMenu: (name) => menuEntries(name, true),
      pickedFile: () => app.picked.audio,
      openSettings,
      audioFolder: () => app.snapshot?.audioFolder ?? "",
      videoFolder: () => app.snapshot?.videoFolder ?? "",
      // What the audio workspace has open, for the window title and the Activity panel:
      // kept here, and sent as a `record:viewing` event to whoever shows it.
      onViewing: (name, path, dirty) => {
        audioViewing = { name, path, dirty };
        window.dispatchEvent(new CustomEvent("record:viewing", { detail: { screen: "audio", name, path, dirty } }));
      },
    },
    { effects: $("aw-effects"), history: $("aw-history"), chain: $("aw-chain"), chainCount: $("aw-chain-count") },
  );
}

// ---- The panel under the audio tracks. ----

/** The icons of the tabs of the panel under the audio tracks. */
export const popIcons = {
  spectrum: deckSvg('<path d="M2.5 13.5v-3M5.5 13.5v-7M8.5 13.5v-9M11.5 13.5v-5M14 13.5v-2"/>'),
  mixer: deckSvg('<path d="M4 2v12M8 2v12M12 2v12"/><path d="M2.5 10h3M6.5 5h3M10.5 8h3"/>'),
  levels: deckSvg('<path d="M3 14V8M6.5 14V4M10 14V6.5M13.5 14V2.5"/>'),
};

/** The panels of the audio screen, laid out around the tracks (layout/index.ts). */
let audioLayout: Layout | null = null;

/** Files at the left, the tracks in the middle, the rest tabbed under them. */
const audioDefaults: LayoutState = {
  v: 1,
  root: {
    kind: "split",
    dir: "row",
    children: [
      { kind: "group", id: "files", panels: ["recordings"], active: "recordings", size: 280 },
      {
        kind: "split",
        dir: "col",
        children: [
          { kind: "main" },
          { kind: "group", id: "bottom", panels: ["mixer", "chain", "history", "spectrum"], active: "mixer", size: 250 },
        ],
      },
    ],
  },
  floats: [],
};

/**
 * Moves the tabs and pages of the old panel under the tracks into the
 * layout, each keeping its element and id. The splitter above the bottom
 * group takes over from the old grip (and, once, its saved height).
 */
function setupAudioLayout(): Layout {
  const dock = $("audio-dock");
  const panels = ["recordings", "mixer", "chain", "history", "spectrum"].map((id) => ({
    id,
    tab: dock.querySelector<HTMLElement>(`.dock-tab[data-pane="${id}"]`)!,
    pane: dock.querySelector<HTMLElement>(`.dock-pane[data-pane="${id}"]`)!,
  }));
  return createLayout({
    key: "audio",
    view: $("audio"),
    root: $("audio").querySelector<HTMLElement>(".audio-main")!,
    main: $("aw"),
    panels,
    defaults: audioDefaults,
    aliases: { effects: "chain", files: "recordings" },
    home: { recordings: "left" },
    migrate: (state) => {
      const bottom = Number(localStorage.getItem("record.audioBottom"));
      const column = state.root.kind === "split" ? state.root.children[1] : null;
      if (bottom && column?.kind === "split" && column.children[1]) column.children[1].size = bottom;
    },
  });
}

/** The session first, newest on top, then the older recordings. */
function audioItems(): Item[] {
  const listed = new Map(app.files.audio.map((file) => [file.path, file]));
  const saves = [...app.saves].reverse().map((save): Item => {
    const file = listed.get(save.path);
    return { path: save.path, name: save.name, modifiedMs: file?.modifiedMs ?? save.at, sizeBytes: file?.sizeBytes ?? null, extra: clock(save.seconds) };
  });
  const session = new Set(saves.map((save) => save.path));
  return [...saves, ...app.files.audio.filter((file) => !session.has(file.path)).map(toItem)];
}

export function renderAudio(): void {
  placeMixer();
  renderTransport("audio");
  // The panels that the user shows or hides.
  const view = $("audio");
  view.classList.toggle("scopes-live", active("audio"));

  const items = audioItems();
  const picked = items.some((item) => item.path === app.picked.audio) ? app.picked.audio : null;
  app.picked.audio = picked;
  const save = app.saves.find((one) => one.path === picked);
  $("audio-files-title").textContent = `Recordings · ${items.length}`;
  $("audio-files-count").textContent = String(items.length);
  $("audio-mixer-count").textContent = mixCount();
  showWorkspace();
  browser(
    "audio",
    items,
    picked,
    "No recordings",
    (item) => {
      app.picked.audio = item.path;
      render();
    },
    (item) => {
      // A double click opens the recording as the project.
      editAudio(item.path);
    },
    { emptyHint: "Record, and the files show here" },
  );
  renderTools(
    $("audio-tools"),
    fileActions(picked, [
      { id: "edit", label: "Open as the project", icon: lineIcons.edit, enabled: Boolean(picked), run: () => picked && editAudio(picked) },
      { id: "import", label: "Import as a new track", icon: lineIcons.open, enabled: Boolean(picked), run: () => picked && importIntoWorkspace(picked) },
      { id: "trim", label: "Quick trim", icon: lineIcons.trim, enabled: Boolean(save?.editable), run: () => save && void openClipEditor(save) },
    ]),
    app.ui.views.audio,
    (view) => setView("audio", view),
  );
}

// The audio workspace: building the page, and what the program calls.

import { setupTrackMenu } from "./inplace";
import { popMenu } from "../audio-dialogs";
import { onMixerTracks } from "../audio-mixer";
import { setupChain } from "../audio-chain";
import { setMenuAction } from "../menu";
import { setAudioOpener } from "../audio-editor";
import { button, css, el, HEAD_W, ICONS, store } from "./core";
import { colors, rec, type WorkspaceHost, ws } from "./state";
import { clampView, measure } from "./view";
import { importFile, importOwnTracks, openProject } from "./document";
import { addTrackMenu } from "./rows";
import { dirtyAll, requestDraw } from "./lanes";
import { setupEnvelopeMenu } from "./envelope";
import { setupPointer } from "./pointer";
import { setupDrops } from "./drop";
import { listenEngine } from "./transport";
import { chainHost, renderEffects, renderHistory } from "./panels";
import { rememberRecent } from "./menus";
import { onKeyDown } from "./keys";
import { buildSelectionBar, buildToolbar, refreshControls } from "./toolbar";
import { editClipAudio } from "./clip";
import { openControls } from "./controls";

/** Builds the workspace into its element. Called once at the start. */
export function setupWorkspace(element: HTMLElement, programHost: WorkspaceHost, dock: { effects: HTMLElement; history: HTMLElement; chain?: HTMLElement; chainCount?: HTMLElement }): void {
  ws.host = programHost;
  ws.bridge = ws.host.bridge;
  ws.root = element;
  for (const name of Object.keys(colors) as (keyof typeof colors)[]) {
    colors[name] = css(`--${name}`, colors[name]);
  }
  ws.root.classList.add("aw");
  ws.root.style.setProperty("--aw-head", `${HEAD_W}px`);
  ws.root.dataset.tool = ws.tool;
  ws.toolbar = buildToolbar();

  const project = el("div", "panel cyan aw-project");
  ws.projectPanel = project;
  const view = el("div", "aw-view");
  const rulerRow = el("div", "aw-ruler-row");
  // The header column's top corner: the audio position, and a + that adds a track.
  const corner = el("div", "aw-corner aw-clock");
  ws.rulerCorner = el("span", "aw-clock-text");
  ws.rulerCorner.title = "Audio position";
  const addCorner = button("aw-add-corner", ICONS.plus, "Add a track: mono, stereo or labels", (event) => popMenu(event.currentTarget as HTMLElement, addTrackMenu()));
  corner.append(ws.rulerCorner, addCorner);
  ws.rulerCanvas = el("canvas", "aw-ruler");
  ws.rulerCanvas.title = "Click to place the cursor, drag to select";
  rulerRow.append(corner, ws.rulerCanvas);
  ws.tracksNode = el("div", "aw-tracks");
  // Under the last track: + Add track, in the header column.
  ws.addRow = el("div", "aw-addrow");
  const addButton = button("aw-addtrack", `${ICONS.plus}<span>Add track</span>`, "Add a track: mono, stereo or labels", (event) => popMenu(event.currentTarget as HTMLElement, addTrackMenu()));
  ws.addRow.append(addButton);
  ws.tracksNode.append(ws.addRow);
  ws.emptyNode = el("div", "aw-empty");
  ws.tracksNode.append(ws.emptyNode);
  ws.playhead = el("div", "aw-playhead");
  ws.playhead.hidden = true;
  ws.recHead = el("div", "aw-rechead");
  ws.recHead.hidden = true;
  view.append(rulerRow, ws.tracksNode, ws.playhead, ws.recHead);
  ws.overviewRow = el("div", "aw-over-row");
  ws.overviewCanvas = el("canvas", "aw-over");
  ws.overviewCanvas.title = "The whole project: click to centre the view there";
  const overviewArea = el("div", "aw-over-area");
  ws.overviewWindow = el("div", "aw-over-win");
  ws.overviewWindow.title = "The visible part: drag it to move the view, drag its edges to zoom";
  for (const side of ["left", "right"]) {
    const grip = el("span", `aw-over-grip ${side}`);
    grip.dataset.side = side;
    grip.title = "Drag to zoom: how much of the project shows";
    ws.overviewWindow.append(grip);
  }
  overviewArea.append(ws.overviewCanvas, ws.overviewWindow);
  const overviewCorner = el("div", "aw-corner aw-over-corner");
  overviewCorner.append(ws.zoomGroup);
  // The selection readout (snap, start, end, length, rate) at the right end of the overview row.
  ws.selBar = buildSelectionBar();
  ws.overviewRow.append(overviewCorner, overviewArea, ws.selBar);
  ws.toastNode = el("div", "aw-toast");
  project.append(view, ws.overviewRow, ws.toastNode);
  ws.root.append(ws.toolbar, project);

  // The dock pages.
  const search = el("input", "aw-fx-search");
  search.type = "search";
  search.placeholder = "Search effects";
  search.setAttribute("aria-label", "Search effects");
  search.spellcheck = false;
  search.addEventListener("input", () => {
    ws.effectQuery = search.value;
    renderEffects();
  });
  search.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      search.value = "";
      ws.effectQuery = "";
      renderEffects();
    }
  });
  ws.effectsList = el("div", "aw-fx-list scroll");
  dock.effects.append(search, ws.effectsList);
  ws.fxPop = dock.effects;
  // Own tracks of the mixer come before the end of the recording; a late one comes in at once.
  onMixerTracks((mode, tracks) => {
    if (mode !== "audio") return;
    if (rec.phase !== "idle") ws.ownTracks.push(...tracks);
    else void importOwnTracks(tracks, 0, null);
  });
  ws.historyList = el("div", "aw-history scroll");
  dock.history.append(ws.historyList);
  renderEffects();
  renderHistory();
  if (dock.chain) setupChain(chainHost(), dock.chain, dock.chainCount ?? null);
  listenEngine();

  setupPointer();
  setupDrops();
  setupEnvelopeMenu();
  setupTrackMenu();
  setMenuAction("Controls", openControls);
  window.addEventListener("keydown", onKeyDown, true);
  const observer = new ResizeObserver(() => {
    measure();
    clampView();
    dirtyAll();
  });
  observer.observe(project);
  observer.observe(ws.rulerCanvas);
  setAudioOpener((path) => void openProject(path).then(() => rememberRecent(path)));
  // The browser preview can try the clip round trip from the console.
  if (ws.bridge.demo) (window as unknown as { __editClipAudio?: typeof editClipAudio }).__editClipAudio = editClipAudio;
  ws.ready = true;
}

/** Called each time the audio screen renders: loads the project once, and keeps the controls current. */
export function showWorkspace(): void {
  if (!ws.ready) return;
  if (!ws.doc && !ws.loading) {
    const last = store("record.aw.project", "");
    void openProject(last, false);
  }
  measure();
  refreshControls();
  requestDraw();
}

/** Opens a file as the project (from the Files panel). */
export function openInWorkspace(path: string): void {
  void openProject(path).then(() => rememberRecent(path));
}

/** Adds a file as a new track. */
export function importIntoWorkspace(path: string): void {
  void importFile(path);
}

/** The program's paint loop asks whether the meter of the toolbar shows. */
export function workspaceMeter(): HTMLCanvasElement | null {
  const meter = document.getElementById("aw-meter");
  return meter instanceof HTMLCanvasElement && meter.offsetParent !== null ? meter : null;
}

/** The device name on the setup button. */
export function setSetupName(name: string): void {
  const node = ws.setupButton?.querySelector(".aw-setup-name");
  if (node) node.textContent = name;
}

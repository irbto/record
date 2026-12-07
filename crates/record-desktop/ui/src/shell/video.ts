// The video screen: the picture, its tabs, the capture region, and clip names.

import type { Region } from "../types";
import { previewBox, renderLiveSide } from "../live";
import { liveViewer, renderVideoEditor } from "../video-editor";
import { mixerPanel, mixSourceCount } from "../audio-mixer";
import { render } from "./chrome";
import { closeButton, dialog, openDialog } from "./dialogs";
import { renderDock } from "./docks";
import { $, app, bridge, fail, h, reason } from "./shared";
import { active, live, renderTransport } from "./transport";

/** Asks for a name and cuts the audio since the last file into a clip. */
export function openClipName(): void {
  if (!live("audio")) return;
  const count = app.saves.filter((save) => save.clip).length + 1;
  const input = h("input", { type: "text", id: "clip-name", value: `clip-${count}`, spellcheck: false });
  const problem = h("p", { className: "problem" });
  const send = async () => {
    try {
      await bridge.saveClip(input.value);
      dialog.close();
    } catch (error) {
      problem.textContent = reason(error);
    }
  };
  openDialog(
    "Clip",
    (body) => {
      body.append(
        h("div", { className: "field" }, h("label", { htmlFor: input.id, textContent: "Name" }), input),
        problem,
        h("div", { className: "buttons" }, closeButton("Cancel"), h("button", { className: "button save", type: "submit", textContent: "Create clip" })),
      );
    },
    () => void send(),
  );
  input.select();
}

/** The part of the desktop that the next video records. */
export function sourceBox(): Region | null {
  const video = app.video;
  if (video.useRegion && video.region) return video.region;
  return app.monitors.find((one) => one.index === video.monitor) ?? null;
}

/** Opens the region selector of the desktop and takes its answer as the source. */
export async function pickRegion(): Promise<void> {
  if (active("video")) return;
  try {
    const region = await bridge.selectRegion();
    if (!region) return;
    app.video.region = region;
    app.video.useRegion = true;
    app.video.picture?.close();
    app.video.picture = null;
    render();
  } catch (error) {
    fail(error);
  }
}

/**
 * Shows the source as it looks now. This runs while the screen capture
 * screen shows the live picture, with or without a recording.
 */
export async function pollPicture(): Promise<void> {
  const video = app.video;
  // A region shows inside its monitor, so the viewer can draw it in place.
  const box = previewBox();
  if (video.polling || !box || app.route !== "video" || !liveViewer() || document.hidden) return;
  video.polling = true;
  let problem = "";
  try {
    const { left, top, width, height } = box;
    const picture = await createImageBitmap(await bridge.monitorPreview({ left, top, width, height }));
    if (previewBox() === box) {
      video.picture?.close();
      video.picture = picture;
    } else picture.close();
  } catch (error) {
    problem = reason(error);
  }
  if (problem !== video.problem) {
    video.problem = problem;
    const empty = $("desktop-empty");
    empty.textContent = problem;
    empty.hidden = !problem || !liveViewer();
  }
  video.polling = false;
}

/** The page in the place of the viewer: the picture, or the audio sources. */
let pictureView: "viewer" | "audio" = (() => {
  try {
    return localStorage.getItem("record.pictureView") === "audio" ? "audio" : "viewer";
  } catch {
    return "viewer";
  }
})();

/** Puts the one mixer console where it shows: the video Audio sources page, or the audio screen. */
export function placeMixer(): void {
  const panel = mixerPanel();
  const target = $(app.route === "video" ? "audio-sources" : "audio-mixer");
  if (panel.parentElement !== target) target.append(panel);
}

/** Shows the picked page of the viewer panel and marks its tab. */
function renderPictureTabs(): void {
  const audio = pictureView === "audio";
  for (const tab of document.querySelectorAll<HTMLElement>(".picture-tabs .dock-tab")) tab.setAttribute("aria-selected", String(tab.dataset.view === pictureView));
  $("audio-sources").hidden = !audio;
  document.querySelector<HTMLElement>("#video .picture > .body.viewer")!.hidden = audio;
  $("video").classList.toggle("sound-page", audio);
  if (audio) placeMixer();
}

export function setupPictureTabs(): void {
  const tabs = [...document.querySelectorAll<HTMLButtonElement>(".picture-tabs .dock-tab")];
  const open = (view: "viewer" | "audio") => {
    pictureView = view;
    try {
      localStorage.setItem("record.pictureView", view);
    } catch {
      // The choice lasts for this run.
    }
    render();
  };
  for (const tab of tabs) {
    tab.addEventListener("click", () => open(tab.dataset.view === "audio" ? "audio" : "viewer"));
    tab.addEventListener("keydown", (event) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const next = pictureView === "audio" ? "viewer" : "audio";
      open(next);
      tabs.find((one) => one.dataset.view === next)?.focus();
    });
  }
}

export function renderVideo(): void {
  renderPictureTabs();
  renderTransport("video");
  const { video } = app;
  // One page: the viewer shows the live screen, a file, or the timeline; the
  // timeline of the project stays under it in every mode.
  const editing = !liveViewer();
  $("video").classList.toggle("editing", editing);
  // The source map, the region, and the output settings.
  renderLiveSide();
  const source = video.useRegion && video.region ? `Region ${video.region.width}x${video.region.height}` : `Display ${video.monitor + 1}`;
  $("picture-title").textContent = editing ? "Viewer" : `Viewer · ${source}`;
  const sourceCount = mixSourceCount();
  $("audio-sources-count").textContent = sourceCount ? String(sourceCount) : "";
  $("desktop-empty").hidden = !video.problem || editing;
  renderDock($("dock"), editing ? "video-edit" : "video-live", editing ? ["inspector", "media", "history"] : ["overview", "source", "layers", "output", "media"], editing ? "inspector" : "overview");
  // The media pool, the timeline, the inspector and the history draw themselves.
  renderVideoEditor();
}

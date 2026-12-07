// Rendering the side panels and wiring the live screen.

import { load as loadScene, profile, scene, settleCanvas, whenPicturesLoad } from "../scene";
import { setupMedia, syncMedia } from "../media";
import { $, displayBox, host, idle, recordBox, screenOnCanvas, setHost, view } from "./host";
import type { LiveHost } from "./host";
import { fitMap, renderSource } from "./source";
import { profileSummary, profileUi, renderProfiles } from "./profiles";
import { renamingLayer, renderLayers } from "./layers";
import { layerShape, renderOutput } from "./output";
import { setupLayerPointer, setupRegion } from "./pointer";
import { overviewKey, renderOverview, splitVersion } from "./overview";
import { followScene, onSceneKey, scenesKey, syncSceneKeys } from "./scenes";
import { watchSceneCache } from "./scene-cache";

/** What each part of the side shows; a part is drawn again only when this changes. */
export const shown = { profiles: "", source: "", layers: "", output: "", overview: "" };

/** Draws the profile bar and the source, layers and output pages. */
export function renderLiveSide(): void {
  const { source } = host;
  const free = idle();
  const current = profile();
  // The sources of the layers that show run; the rest stop.
  if (free) syncMedia(current.layers);
  // While recording, a changed scene is made ready in the recorder again.
  else watchSceneCache();
  // A profile from before canvases gets one once the display is known.
  if (host.monitors().length) settleCanvas(recordBox(), displayBox());
  const c = current.canvas;
  const placedKey = `${c?.width}x${c?.height}|${Object.values(screenOnCanvas()).join(",")}|${current.screen?.auto}|${view.editCapture}`;
  const monitors = host.monitors().map((one) => `${one.index}:${one.left},${one.top},${one.width}x${one.height}`).join(";");
  const where = `${source.monitor}|${source.useRegion}|${source.region ? Object.values(source.region).join(",") : ""}`;
  const keys = {
    profiles: `${free}|${scene.current}|${scene.profiles.map((one) => one.name).join("/")}|${profileUi.renaming}|${profileSummary()}`,
    source: `${free}|${monitors}|${where}|${view.editCapture}`,
    layers: `${scenesKey()}|${splitVersion()}|${JSON.stringify(profile().split?.hidden ?? [])}|${free}|${monitors}|${placedKey}|${scene.current}|${scene.selected}|${renamingLayer}|${where}|${current.layers.map((one) => `${one.id}${one.name}${one.visible}${one.locked}${one.kind}${Math.round(one.x * 1000)},${Math.round(one.y * 1000)},${Math.round(one.w * 1000)}x${Math.round(one.h * 1000)},${Math.round(one.opacity * 100)}${one.bold}${one.align}${one.fit}${Boolean(one.src)}${Boolean(one.fill)}${Boolean(one.stroke)}|${layerShape(one)}`).join(";")}`,
    output: `${free}|${placedKey}|${scene.current}|${source.fps}|${current.quality}|${where}|${current.layers.filter((one) => one.visible).length}`,
    overview: overviewKey(),
  };
  if (keys.profiles !== shown.profiles) renderProfiles();
  if (keys.source !== shown.source) renderSource();
  if (keys.layers !== shown.layers) renderLayers();
  if (keys.output !== shown.output) renderOutput();
  if (keys.overview !== shown.overview) renderOverview();
  Object.assign(shown, keys);
}

export function setupLive(context: LiveHost): void {
  setHost(context);
  loadScene();
  host.source.fps = profile().fps;
  whenPicturesLoad(() => host.render());
  setupMedia({ bridge: host.bridge, onChange: () => host.render() });
  syncMedia(profile().layers);
  // Scene hotkeys are global: they work while recording, with the window in the back.
  host.bridge.on("scene-hotkey", (id) => onSceneKey(id));
  // A ready scene the recorder switched to itself on a hotkey; the viewer follows.
  host.bridge.on("scene-switched", ({ id }) => followScene(id));
  syncSceneKeys();
  setupLayerPointer($<HTMLCanvasElement>("desktop"));
  setupRegion($<HTMLCanvasElement>("desktop"));
  if ("ResizeObserver" in window) {
    const observer = new ResizeObserver(() => {
      const frame = document.querySelector<HTMLElement>("#sources .source-map");
      if (frame) fitMap(frame);
    });
    observer.observe($("sources"));
  }
}

// The output pane, and what a recording takes.

import { bitrateOf, canvasOf, evenSize, liveRegions, profile, qualities, rasterizeStill, save } from "../scene";
import type { Layer } from "../scene";
import { mediaSettled, mediaStatus, syncMedia } from "../media";
import { startLiveOverlay } from "../overlay";
import { allSceneLayers } from "./scene-cache";
import type { OutputCanvas } from "../types";
import { $, displayBox, host, idle, recordBox, screenOnCanvas, size } from "./host";
import { box, icon, openPane } from "./controls";

// ---- Output. ----

const fpsChoices: { fps: number; name: string }[] = [
  { fps: 24, name: "Film" },
  { fps: 30, name: "Standard" },
  { fps: 60, name: "Smooth" },
];

const megabytesPerMinute = (bitrate: number) => ((bitrate + 192_000) / 8) * 60 / 1_000_000;
const amount = (megabytes: number) => (megabytes >= 1000 ? `${(megabytes / 1000).toFixed(1)} GB` : `${Math.round(megabytes)} MB`);

export function renderOutput(): void {
  const { h, source } = host;
  const free = idle();
  const root = $("video-settings");
  root.replaceChildren();
  const current = profile();
  const area = canvasOf();
  const bitrate = bitrateOf(current);

  // The sheet: what one minute of this recording is.
  root.append(
    h(
      "div",
      { className: "ohero" },
      h(
        "div",
        { className: "ohero-main" },
        h("span", { className: "ohero-key", textContent: "Records" }),
        h("b", { className: "ohero-size", textContent: size(area) }),
        h("span", { className: "ohero-line", textContent: `${source.fps} fps · H.264 ${bitrate / 1_000_000} Mbps · AAC 192 kbps · MP4` }),
      ),
      h("div", { className: "ohero-side" }, h("span", { className: "ohero-key", textContent: "Per minute" }), h("b", { className: "ohero-mb", textContent: `≈ ${amount(megabytesPerMinute(bitrate))}` }), h("span", { className: "ohero-line", textContent: `≈ ${amount(megabytesPerMinute(bitrate) * 60)} an hour` })),
    ),
  );

  const tiles = <T>(className: string, choices: { value: T; title: string; sub: string; extra?: string }[], currentValue: T, choose: (value: T) => void, idBase: string) => {
    const group = h("div", { className: `otiles ${className}`, role: "radiogroup" });
    for (const choice of choices) {
      const tile = h(
        "button",
        { type: "button", className: "otile", disabled: !free, role: "radio", dataset: { id: `${idBase}-${String(choice.value)}` } },
        h("b", { textContent: choice.title }),
        h("span", { textContent: choice.sub }),
        choice.extra ? h("i", { textContent: choice.extra }) : null,
      );
      tile.setAttribute("aria-checked", String(choice.value === currentValue));
      tile.addEventListener("click", () => choose(choice.value));
      group.append(tile);
    }
    return group;
  };

  // The canvas: the size of the recording. The screen fits into it.
  const display = displayBox();
  const captured = recordBox();
  const match = captured ? evenSize(captured) : display ? evenSize(display) : null;
  const sizes: { id: string; title: string; sub: string; size: { width: number; height: number } | null }[] = [
    { id: "1080p", title: "1080p", sub: "1920 × 1080", size: { width: 1920, height: 1080 } },
    { id: "1440p", title: "1440p", sub: "2560 × 1440", size: { width: 2560, height: 1440 } },
    { id: "4k", title: "4K", sub: "3840 × 2160", size: { width: 3840, height: 2160 } },
    { id: "720p", title: "720p", sub: "1280 × 720", size: { width: 1280, height: 720 } },
    { id: "vertical", title: "Vertical", sub: "1080 × 1920", size: { width: 1080, height: 1920 } },
    { id: "square", title: "Square", sub: "1080 × 1080", size: { width: 1080, height: 1080 } },
    { id: "match", title: "Match", sub: match ? `${source.useRegion && source.region ? "Region" : "Display"} ${match.width} × ${match.height}` : "No source", size: match },
  ];
  const same = (a: { width: number; height: number } | null) => Boolean(a && a.width === area.width && a.height === area.height);
  const chosen = sizes.find((one) => one.id !== "match" && same(one.size))?.id ?? (same(match) ? "match" : "custom");
  const canvasTiles = tiles(
    "canvas",
    sizes.filter((one) => one.size).map((one) => ({ value: one.id, title: one.title, sub: one.sub })),
    chosen,
    (value) => {
      const next = sizes.find((one) => one.id === value)?.size;
      if (!next) return;
      current.canvas = { ...next };
      save();
      host.render();
    },
    "canvas",
  );
  root.append(box("Canvas", canvasTiles, h("p", { className: "lnote", textContent: `The recording is ${size(area)}. The screen is a layer on it: fitted with bars where the shapes differ, or placed by hand on the viewer.` })));

  root.append(
    box(
      "Frame rate",
      tiles(
        "three",
        fpsChoices.map((one) => ({ value: one.fps, title: `${one.fps}`, sub: one.name })),
        source.fps,
        (fps) => {
          source.fps = fps;
          current.fps = fps;
          save();
          host.render();
        },
        "fps",
      ),
    ),
    box(
      "Quality",
      tiles(
        "four",
        qualities.map((one) => ({ value: one.id, title: one.label, sub: `${one.bitrate / 1_000_000} Mbps`, extra: `${amount(megabytesPerMinute(one.bitrate))}/min` })),
        current.quality,
        (quality) => {
          current.quality = quality;
          save();
          host.render();
        },
        "quality",
      ),
    ),
  );

  const visible = current.layers.filter((one) => one.visible).length;
  const layersLink = h("button", { type: "button", className: "olink", dataset: { id: "output-layers" } }, h("span", { textContent: visible ? `${visible} drawn in` : "None" }), icon("caret-right"));
  layersLink.addEventListener("click", () => openPane("layers"));
  const sourceLink = h("button", { type: "button", className: "olink", dataset: { id: "output-source" } }, h("span", { textContent: source.useRegion ? "Region" : "Whole display" }), icon("caret-right"));
  sourceLink.addEventListener("click", () => openPane("source"));
  root.append(
    box(
      "File",
      h(
        "dl",
        { className: "ofacts" },
        h("dt", { textContent: "Video" }),
        h("dd", { textContent: "H.264, constant bit rate" }),
        h("dt", { textContent: "Audio" }),
        h("dd", { textContent: "AAC 192 kbps, what the speakers play" }),
        h("dt", { textContent: "Container" }),
        h("dd", { textContent: "MP4, plays everywhere" }),
        h("dt", { textContent: "Capture" }),
        h("dd", {}, sourceLink),
        h("dt", { textContent: "Layers" }),
        h("dd", {}, layersLink),
      ),
    ),
    h("p", { className: "lnote", textContent: `Saved with profile ${current.name}.` }),
  );
}

/** The settings of a layer that change the boxes of its properties, and how its source is doing. */
export function layerShape(layer: Layer): string {
  const status = mediaStatus(layer);
  return [
    layer.media, layer.mediaName, layer.device, layer.resolution, layer.shape, layer.mirror, layer.loop, layer.muted, layer.gradient, layer.stops?.length, layer.url, layer.pageWidth, layer.pageHeight, layer.refresh, layer.css?.length,
    status.state, status.note, status.frames,
    (layer.filters ?? []).map((one) => `${one.id}${one.on}${one.key}`).join(","),
  ].join("/");
}

/**
 * The scene of the recording that starts now: the still layers as one
 * picture, the bit rate, and the rectangles of the live layers. `start`
 * begins sending those once the engine has the scene.
 */
export async function sceneForRecording(): Promise<{ png: Uint8Array | null; bitrate: number; dynamic: number; canvas: OutputCanvas | null; start(): Promise<void> }> {
  const bitrate = bitrateOf(profile());
  if (!recordBox()) return { png: null, bitrate, dynamic: 0, canvas: null, start: async () => {} };
  // The recording is the canvas: the pictures are drawn at its size, and the
  // screen lands where its layer lies on it.
  const box = evenSize(canvasOf());
  const at = screenOnCanvas();
  const canvas: OutputCanvas = { width: box.width, height: box.height, screen: { left: at.x, top: at.y, width: at.width, height: at.height } };
  // Every scene's sources run, so a switch finds them loaded.
  syncMedia(allSceneLayers());
  // A source that still loads would count as still; wait for it a moment.
  await mediaSettled();
  const regions = liveRegions(box.width, box.height);
  const png = await rasterizeStill(box.width, box.height, regions);
  return {
    png,
    bitrate,
    dynamic: regions.length,
    canvas,
    // Live layers follow the recording's frame rate, up to 60 a second.
    start: () => startLiveOverlay(host.bridge, regions, box.width, box.height, Math.min(60, host.source.fps), () => host.recording()),
  };
}

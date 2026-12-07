// Painting the viewer.

import * as draw from "../draw";
import * as vdraw from "../vdraw";
import type { Region } from "../types";
import { canvasOf, drawLayers, drawNow, placeOf, profile, selectedLayer } from "../scene";
import { mediaStatus, pageGeneration, syncMedia } from "../media";
import { sceneEditorOpen } from "../scene-editor";
import { $, host, placed as onCanvas, pointer, previewBox, recordBox, screenOnCanvas, size, view } from "./host";
import type { Child, LiveRecording } from "./host";
import { paintLiveThumbs } from "./layers";
import { paintViewerTransition } from "./transition";
import { paintSceneThumbs } from "./scenes";

// ---- The viewer. ----

/** Where the picture, the region, and one desktop pixel lie on the canvas. */
export function geometry(canvas: HTMLCanvasElement): { box: vdraw.Box; picture: vdraw.Box; unit: number; preview: Region; region: Region | null } | null {
  const { source } = host;
  const picture = source.picture;
  const preview = previewBox();
  if (!picture || !preview) return null;
  const scale = picture.width / preview.width;
  const region = source.useRegion ? source.region : null;
  const margins = region
    ? {
        left: Math.max(0, region.left - preview.left) * scale,
        top: Math.max(0, region.top - preview.top) * scale,
        right: Math.max(0, preview.left + preview.width - region.left - region.width) * scale,
        bottom: Math.max(0, preview.top + preview.height - region.top - region.height) * scale,
      }
    : { left: 0, top: 0, right: 0, bottom: 0 };
  const placed = vdraw.frameBox(canvas, picture.width, picture.height, margins);
  return { box: placed.box, picture: placed.picture, unit: placed.scale * scale, preview, region };
}

const two = (value: number) => String(value).padStart(2, "0");
const clock = (seconds: number) => {
  const whole = Math.max(0, Math.floor(seconds));
  return `${two(Math.floor(whole / 3600))}:${two(Math.floor(whole / 60) % 60)}:${two(whole % 60)}`;
};

let hudKey = "";

/** What the pointer does to a layer on the viewer. */
export const layerPointer = { hover: null as vdraw.FrameHandle | null, snapX: null as number | null, snapY: null as number | null, overScreen: false };

/**
 * Shows the browser sources that cannot be captured as frames over the
 * viewer, each marked as a preview: a page of another site cannot be drawn
 * into a canvas, so it does not reach the recording.
 */
export function pageFrames(canvas: HTMLCanvasElement, box: vdraw.Box | null): void {
  const stage = canvas.parentElement;
  if (!stage) return;
  let holder = stage.querySelector<HTMLElement>(".lpages");
  const pages = box ? profile().layers.filter((one) => one.visible && one.kind === "browser" && mediaStatus(one).state === "preview") : [];
  if (!pages.length) {
    holder?.remove();
    return;
  }
  if (!holder) {
    holder = host.h("div", { className: "lpages" });
    stage.append(holder);
  }
  holder.style.left = `${box!.x}px`;
  holder.style.top = `${box!.y}px`;
  holder.style.width = `${box!.width}px`;
  holder.style.height = `${box!.height}px`;
  const keep = new Set<string>();
  for (const layer of pages) {
    keep.add(layer.id);
    let item = holder.querySelector<HTMLElement>(`[data-page="${layer.id}"]`);
    const source = `${layer.url ?? ""}#${pageGeneration(layer)}`;
    if (!item) {
      const frame = host.h("iframe", { title: layer.name, referrerPolicy: "no-referrer" });
      frame.setAttribute("sandbox", "allow-scripts allow-same-origin allow-forms");
      frame.tabIndex = -1;
      // The page's own scroll bars stay hidden, as in the recorded page.
      frame.setAttribute("scrolling", "no");
      item = host.h("div", { className: "lpage", dataset: { page: layer.id } }, frame, host.h("span", { className: "lpage-badge", textContent: "Preview only — not recorded" }));
      holder.append(item);
    }
    const frame = item.querySelector("iframe")!;
    if (frame.dataset.source !== source) {
      frame.dataset.source = source;
      frame.src = layer.url ?? "about:blank";
    }
    const r = placeOf(layer, { x: 0, y: 0, width: box!.width, height: box!.height });
    const [pw, ph] = [layer.pageWidth ?? 1280, layer.pageHeight ?? 720];
    frame.style.width = `${pw}px`;
    frame.style.height = `${ph}px`;
    frame.style.transform = `scale(${r.width / pw}, ${r.height / ph})`;
    Object.assign(item.style, { left: `${r.x}px`, top: `${r.y}px`, width: `${r.width}px`, height: `${r.height}px`, opacity: String(layer.opacity) });
  }
  for (const item of [...holder.querySelectorAll<HTMLElement>("[data-page]")]) if (!keep.has(item.dataset.page!)) item.remove();
}

/** Draws the layers into the recorded box, and the frame of the picked one. */
function paintLayers(canvas: HTMLCanvasElement, box: vdraw.Box, free: boolean): void {
  const g = canvas.getContext("2d")!;
  const ratio = canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.save();
  g.beginPath();
  g.rect(box.x, box.y, box.width, box.height);
  g.clip();
  drawLayers(g, box, { ...drawNow(host.recording().seconds), ghost: free });
  g.restore();
  pageFrames(canvas, box);
  const layer = selectedLayer();
  if (!free || !layer || !layer.visible) return;
  const r = placeOf(onCanvas(layer), box);
  const tone = draw.token("--purple");
  g.save();
  // Snap guides while a layer moves.
  g.strokeStyle = "rgb(172 122 255 / 0.7)";
  g.lineWidth = 1;
  g.setLineDash([4, 4]);
  if (layerPointer.snapX !== null) {
    g.beginPath();
    g.moveTo(Math.round(layerPointer.snapX) + 0.5, box.y);
    g.lineTo(Math.round(layerPointer.snapX) + 0.5, box.y + box.height);
    g.stroke();
  }
  if (layerPointer.snapY !== null) {
    g.beginPath();
    g.moveTo(box.x, Math.round(layerPointer.snapY) + 0.5);
    g.lineTo(box.x + box.width, Math.round(layerPointer.snapY) + 0.5);
    g.stroke();
  }
  g.setLineDash(layer.locked ? [3, 3] : []);
  g.strokeStyle = tone;
  g.lineWidth = 1.5;
  g.strokeRect(Math.round(r.x) + 0.5, Math.round(r.y) + 0.5, Math.round(r.width) - 1, Math.round(r.height) - 1);
  g.setLineDash([]);
  if (!layer.locked) {
    const points: [vdraw.FrameHandle, number, number][] = [
      ["nw", r.x, r.y], ["n", r.x + r.width / 2, r.y], ["ne", r.x + r.width, r.y], ["e", r.x + r.width, r.y + r.height / 2],
      ["se", r.x + r.width, r.y + r.height], ["s", r.x + r.width / 2, r.y + r.height], ["sw", r.x, r.y + r.height], ["w", r.x, r.y + r.height / 2],
    ];
    for (const [handle, x, y] of points) {
      const big = layerPointer.hover === handle;
      const half = big ? 5 : 4;
      g.fillStyle = big ? tone : "#0c0c0c";
      g.strokeStyle = tone;
      g.fillRect(Math.round(x - half), Math.round(y - half), half * 2, half * 2);
      g.strokeRect(Math.round(x - half) + 0.5, Math.round(y - half) + 0.5, half * 2 - 1, half * 2 - 1);
    }
  }
  // The name of the layer in a tag above it.
  g.font = `600 11px ${getComputedStyle(document.body).fontFamily}`;
  const label = layer.name;
  const width = g.measureText(label).width + 10;
  const tagY = r.y - 20 >= box.y ? r.y - 20 : r.y + r.height + 4;
  g.fillStyle = tone;
  g.fillRect(Math.round(r.x), Math.round(tagY), width, 16);
  g.fillStyle = "#0c0c0c";
  g.textBaseline = "middle";
  g.fillText(label, Math.round(r.x) + 5, Math.round(tagY) + 8.5);
  g.restore();
}

/** Room around the canvas on the viewer, for the handles of layers at its edges. */
const stagePad = 18;

/** Where the output canvas and the screen on it lie on the viewer, in CSS pixels. */
export function stage(canvas: HTMLCanvasElement): { box: vdraw.Box; screen: vdraw.Box; scale: number } {
  const bounds = canvas.getBoundingClientRect();
  const c = canvasOf();
  const scale = Math.max(0.001, Math.min((bounds.width - stagePad * 2) / c.width, (bounds.height - stagePad * 2) / c.height));
  const box = { x: (bounds.width - c.width * scale) / 2, y: (bounds.height - c.height * scale) / 2, width: c.width * scale, height: c.height * scale };
  const s = screenOnCanvas();
  return { box, screen: { x: box.x + s.x * scale, y: box.y + s.y * scale, width: s.width * scale, height: s.height * scale }, scale };
}

/** Draws the part of the display that is captured into a rectangle. */
export function drawScreen(g: CanvasRenderingContext2D, into: vdraw.Box): boolean {
  const picture = host.source.picture;
  const preview = previewBox();
  const record = recordBox();
  if (!picture || !preview || !record) return false;
  const k = picture.width / preview.width;
  g.imageSmoothingQuality = "high";
  g.drawImage(picture, (record.left - preview.left) * k, (record.top - preview.top) * k, record.width * k, record.height * k, into.x, into.y, into.width, into.height);
  return true;
}

/** The output canvas: black, the screen at its place, the layers over it, and its edge. */
function paintCanvas(canvas: HTMLCanvasElement): vdraw.Box {
  draw.contain(canvas, null, 0, 0);
  const g = canvas.getContext("2d")!;
  const ratio = canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  const { box, screen } = stage(canvas);
  g.save();
  g.fillStyle = "#000";
  g.fillRect(box.x, box.y, box.width, box.height);
  g.beginPath();
  g.rect(box.x, box.y, box.width, box.height);
  g.clip();
  if (!drawScreen(g, screen)) {
    g.fillStyle = draw.token("--surface-8") || "#151a23";
    g.fillRect(screen.x, screen.y, screen.width, screen.height);
    g.fillStyle = draw.token("--muted") || "#7e8b9e";
    g.font = `12px ${getComputedStyle(document.body).fontFamily}`;
    g.textAlign = "center";
    g.textBaseline = "middle";
    g.fillText("No live picture yet", screen.x + screen.width / 2, screen.y + screen.height / 2);
  }
  g.restore();
  return box;
}

/** The edge of the canvas: the recording is exactly what lies inside it. */
function paintCanvasEdge(canvas: HTMLCanvasElement, box: vdraw.Box, rec: LiveRecording): void {
  const g = canvas.getContext("2d")!;
  const ratio = canvas.width / Math.max(1, canvas.getBoundingClientRect().width);
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.save();
  g.strokeStyle = rec.phase === "rec" ? draw.token("--red") : rec.phase === "idle" ? "rgb(226 232 240 / 0.34)" : draw.token("--amber");
  g.lineWidth = 1;
  g.strokeRect(Math.round(box.x) - 0.5, Math.round(box.y) - 0.5, Math.round(box.width) + 1, Math.round(box.height) + 1);
  // While the screen is picked or hovered, a thin line shows its place.
  if (rec.phase === "idle" && (selectedLayer()?.kind === "capture" || layerPointer.overScreen)) {
    const { screen } = stage(canvas);
    g.setLineDash([4, 4]);
    g.strokeStyle = "rgb(65 214 224 / 0.6)";
    g.strokeRect(Math.round(screen.x) + 0.5, Math.round(screen.y) + 0.5, Math.round(screen.width) - 1, Math.round(screen.height) - 1);
  }
  g.restore();
}

/** The bar over the viewer while the capture area is chosen. */
function captureBar(on: boolean): void {
  const stageNode = $("desktop").parentElement;
  if (!stageNode) return;
  let bar = stageNode.querySelector<HTMLElement>(".capture-bar");
  if (!on) {
    bar?.remove();
    return;
  }
  if (bar) return;
  const { h } = host;
  const whole = h("button", { type: "button", className: "capture-bar-btn", textContent: "Whole display", dataset: { id: "capture-whole" } });
  whole.addEventListener("click", () => {
    host.source.useRegion = false;
    host.render();
  });
  const done = h("button", { type: "button", className: "capture-bar-btn accent", textContent: "Done", dataset: { id: "capture-done" } });
  done.addEventListener("click", () => setCaptureEdit(false));
  bar = h(
    "div",
    { className: "capture-bar", role: "status" },
    h("b", { textContent: "Capture area" }),
    h("span", { textContent: "Drag on the display to choose what the screen layer shows. The recording is the canvas." }),
    whole,
    done,
  );
  stageNode.append(bar);
}

/** Opens or closes the choice of the capture area on the viewer. */
export function setCaptureEdit(on: boolean): void {
  view.editCapture = on && host.recording().phase === "idle";
  host.render();
}

/** Draws the live picture with the region over it, and the recording display. */
export function paintLive(): void {
  const { source } = host;
  const canvas = $<HTMLCanvasElement>("desktop");
  const picture = source.picture;
  const rec = host.recording();
  const free = rec.phase === "idle";
  if (!free) view.editCapture = false;
  captureBar(view.editCapture);
  if (!view.editCapture) {
    // The output canvas: what the recording is.
    if (free) syncMedia(profile().layers);
    const box = paintCanvas(canvas);
    if (!sceneEditorOpen()) paintLayers(canvas, box, free);
    else pageFrames(canvas, null);
    paintCanvasEdge(canvas, box, rec);
    paintViewerTransition(canvas);
  } else {
    pageFrames(canvas, null);
    paintCaptureArea(canvas, picture, free, rec);
  }
  paintLiveThumbs();
  paintSceneThumbs();
  paintHead(rec);
}

/** The whole display with the capture area over it. */
function paintCaptureArea(canvas: HTMLCanvasElement, picture: ImageBitmap | null, free: boolean, rec: LiveRecording): void {
  draw.contain(canvas, picture, picture?.width ?? 0, picture?.height ?? 0);
  const placed = geometry(canvas);
  if (placed && picture && !placed.region) {
    // No region: the whole display is captured.
    vdraw.frameOverlay(canvas, picture.width, picture.height, { left: 0, top: 0, right: 0, bottom: 0 }, { shade: 0, tone: draw.token("--cyan"), handles: false, hover: null, guides: false, label: `Whole display · ${size(placed.preview)}`, dashed: true });
  }
  if (placed?.region && picture) {
    const scale = picture.width / placed.preview.width;
    const { preview, region } = placed;
    vdraw.frameOverlay(
      canvas,
      picture.width,
      picture.height,
      {
        left: Math.max(0, region.left - preview.left) * scale,
        top: Math.max(0, region.top - preview.top) * scale,
        right: Math.max(0, preview.left + preview.width - region.left - region.width) * scale,
        bottom: Math.max(0, preview.top + preview.height - region.top - region.height) * scale,
      },
      {
        shade: free ? 0.55 : 0.7,
        tone: free ? draw.token("--cyan") : rec.phase === "rec" ? draw.token("--red") : draw.token("--amber"),
        handles: free,
        hover: free ? pointer.hover : null,
        guides: pointer.held,
        label: size(region),
        dashed: free && !pointer.hover && !pointer.held,
      },
    );
  }
}

/** The head of the viewer and the recording display. */
function paintHead(rec: LiveRecording): void {
  const { source } = host;
  // The head of the viewer: what the viewer shows, and the time recorded.
  const monitor = host.monitors().find((one) => one.index === source.monitor);
  const what = source.useRegion && source.region ? `Region ${size(source.region)}` : monitor ? `Display ${monitor.index + 1} ${size(monitor)}` : "No source";
  const name = view.editCapture ? `Capture area · ${what}` : `Canvas ${size(canvasOf())} · ${what}`;
  setText("viewer-name", name);
  setText("viewer-tc", clock(rec.seconds));
  $("viewer-tc").classList.toggle("rec", rec.phase === "rec");
  // The recording display: rebuilt when its state changes.
  const facts = rec.facts ? rec.facts.replace(/(\d+)x(\d+)/, "$1 × $2").replace(/ H\.264 AAC$/, "") : `${size(canvasOf())} ${source.fps} fps`;
  const key = `${rec.phase}|${rec.countdown}|${facts}`;
  const hud = $("rec-hud");
  if (key !== hudKey && rec.phase === "idle") {
    // Ready shows in the activity panel; the picture stays clear.
    hudKey = key;
    hud.replaceChildren();
    hud.className = "hud live-only idle";
  } else if (key !== hudKey) {
    hudKey = key;
    const { h } = host;
    const labels: Record<LiveRecording["phase"], string> = { idle: "READY", starting: "STARTING", countdown: "STARTS IN", rec: "REC", paused: "PAUSED", saving: "SAVING" };
    const parts: Child[] = [
      h("span", { className: `pill ${rec.phase}` }, h("i"), labels[rec.phase]),
      h("span", { className: "facts", textContent: facts.replace(/ (\d+) fps/, " · $1 fps") }),
    ];
    if (rec.phase !== "idle") parts.push(h("span", { className: "drop", textContent: "DROP –", title: "The recorder does not report dropped frames" }));
    hud.replaceChildren(h("div", { className: "hud-line" }, ...parts));
    if (rec.phase === "countdown") hud.append(h("div", { className: "count", textContent: String(rec.countdown) }));
    hud.className = `hud live-only ${rec.phase}`;
  }
}

function setText(id: string, text: string): void {
  const element = document.getElementById(id);
  if (element && element.textContent !== text) element.textContent = text;
}

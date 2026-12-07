// The source pane: the screens, the region, its size.

import type { Region } from "../types";
import { $, host, idle, least, monitorOf, size, view } from "./host";
import { setCaptureEdit } from "./viewer";
import { icon, numberField } from "./controls";

// ---- The side panels. ----

function chooseMonitor(index: number): void {
  const { source } = host;
  if (!idle()) return;
  const changed = source.monitor !== index || source.useRegion;
  source.monitor = index;
  source.useRegion = false;
  if (changed) {
    source.picture?.close();
    source.picture = null;
  }
  host.render();
}

function useRegion(): void {
  const { source } = host;
  if (!idle()) return;
  if (!source.region) {
    host.pickRegion();
    return;
  }
  source.useRegion = true;
  // The viewer shows the whole display, with the region to drag.
  view.editCapture = true;
  host.render();
}

/** The monitors drawn in their places, each a button; the region shows on them. */
function sourceMap(parent: HTMLElement): void {
  const { h, source } = host;
  const monitors = host.monitors();
  const map = h("div", { className: "map" });
  const frame = h("div", { className: "source-map" }, map);
  parent.append(frame);
  if (!monitors.length) {
    map.append(h("p", { className: "note", textContent: "No monitors" }));
    return;
  }
  const left = Math.min(...monitors.map((one) => one.left));
  const top = Math.min(...monitors.map((one) => one.top));
  const width = Math.max(...monitors.map((one) => one.left + one.width)) - left;
  const height = Math.max(...monitors.map((one) => one.top + one.height)) - top;
  map.style.setProperty("--ratio", String(width / height));
  const place = (element: HTMLElement, box: Region) => {
    element.style.left = `${((box.left - left) / width) * 100}%`;
    element.style.top = `${((box.top - top) / height) * 100}%`;
    element.style.width = `${(box.width / width) * 100}%`;
    element.style.height = `${(box.height / height) * 100}%`;
  };
  const free = idle();
  for (const monitor of monitors) {
    const chosen = monitor.index === source.monitor;
    const button = h(
      "button",
      {
        type: "button",
        className: `mon${chosen ? " sel" : ""}${chosen && source.useRegion ? " holds" : ""}${monitor.primary ? " primary" : ""}`,
        disabled: !free && !chosen,
        dataset: { id: `monitor-${monitor.index}` },
        title: `Display ${monitor.index + 1} · ${size(monitor)}${monitor.primary ? " · primary" : ""}`,
      },
      h("b", { textContent: String(monitor.index + 1) }),
      h("span", { textContent: size(monitor) }),
    );
    button.setAttribute("aria-pressed", String(chosen && !source.useRegion));
    button.addEventListener("click", () => chooseMonitor(monitor.index));
    place(button, monitor);
    map.append(button);
  }
  if (source.region) {
    const region = h("div", { className: `map-region${source.useRegion ? " on" : ""}` });
    place(region, source.region);
    map.append(region);
  }
  fitMap(frame);
}

/** Sizes the map to the largest box of its shape inside its frame. */
export function fitMap(frame: HTMLElement): void {
  const map = frame.firstElementChild as HTMLElement | null;
  if (!map) return;
  const ratio = Number(map.style.getPropertyValue("--ratio")) || 16 / 9;
  const box = frame.getBoundingClientRect();
  if (!box.width || !box.height) return;
  const width = Math.max(40, box.width - 4);
  const height = Math.max(30, box.height - 4);
  const [mapWidth, mapHeight] = width / height > ratio ? [height * ratio, height] : [width, width / ratio];
  map.style.width = `${mapWidth}px`;
  map.style.height = `${mapHeight}px`;
}

/** The sizes a region can take at once, centred on its display. */
const regionPresets: { label: string; width: number; height: number; title: string }[] = [
  { label: "720p", width: 1280, height: 720, title: "1280 × 720, 16:9" },
  { label: "1080p", width: 1920, height: 1080, title: "1920 × 1080, 16:9" },
  { label: "Square", width: 1080, height: 1080, title: "1080 × 1080, 1:1" },
  { label: "Vertical", width: 1080, height: 1920, title: "1080 × 1920, 9:16, scaled to fit the display" },
];

const even = (value: number) => Math.max(least, Math.round(value / 2) * 2);

/** Sets the region inside the monitor that holds it, and records it. */
function setRegion(next: Region): void {
  const { source } = host;
  const monitor = (source.region && monitorOf(source.region)) ?? host.monitors().find((one) => one.index === source.monitor);
  if (!monitor) return;
  const width = Math.min(monitor.width, even(next.width));
  const height = Math.min(monitor.height, even(next.height));
  const left = Math.round(Math.min(monitor.left + monitor.width - width, Math.max(monitor.left, next.left)));
  const top = Math.round(Math.min(monitor.top + monitor.height - height, Math.max(monitor.top, next.top)));
  source.region = { left, top, width, height };
  source.useRegion = true;
  host.render();
}

function presetRegion(width: number, height: number): void {
  const { source } = host;
  const monitor = host.monitors().find((one) => one.index === source.monitor);
  if (!monitor || !idle()) return;
  const scale = Math.min(1, monitor.width / width, monitor.height / height);
  const [w, h] = [even(width * scale), even(height * scale)];
  setRegion({ left: monitor.left + (monitor.width - w) / 2, top: monitor.top + (monitor.height - h) / 2, width: w, height: h });
}

/** The capture: the displays, the way to pick, and the exact region. */
export function renderSource(): void {
  const { h, source } = host;
  const free = idle();
  const root = $("sources");
  root.replaceChildren();
  const monitor = host.monitors().find((one) => one.index === source.monitor);

  const head = h("div", { className: "src-head" }, h("span", { className: "dock-label", textContent: "Capture" }), h("span", { className: "src-what", textContent: source.useRegion && source.region ? `Region on display ${(monitorOf(source.region)?.index ?? source.monitor) + 1}` : monitor ? `Display ${monitor.index + 1}${monitor.primary ? " · primary" : ""}` : "No display" }));
  root.append(head);
  sourceMap(root);

  const way = (id: string, name: string, label: string, value: string, pressed: boolean, action: () => void, title: string) => {
    const button = h("button", { type: "button", className: "way", disabled: !free, dataset: { id }, title }, icon(name), h("span", { className: "way-label", textContent: label }), h("span", { className: "way-val", textContent: value }));
    button.setAttribute("aria-pressed", String(pressed));
    button.addEventListener("click", action);
    return button;
  };
  root.append(
    h(
      "div",
      { className: "ways", role: "group" },
      way("source-display", "display", "Display", monitor ? size(monitor) : "–", !source.useRegion, () => chooseMonitor(source.monitor), "Record the whole display"),
      way("source-region", "region", "Region", source.region ? size(source.region) : "none yet", source.useRegion, useRegion, "Record a part of the display"),
      way("source-select", "select", "Select", "on screen", false, () => host.pickRegion(), "Draw a region on the desktop itself"),
    ),
  );

  // The exact region, as numbers, and the sizes it can take at once.
  const region = source.region;
  const box = h("section", { className: `region-box${source.useRegion ? "" : " off"}` });
  box.append(h("div", { className: "src-head" }, h("span", { className: "dock-label", textContent: "Region" }), h("span", { className: "hint", textContent: "Chooses what the screen layer shows" }), editArea()));
  const editable = free && Boolean(region);
  const r = region ?? { left: 0, top: 0, width: 0, height: 0 };
  box.append(
    h(
      "div",
      { className: "num-grid" },
      numberField("region-x", "X", r.left, editable, (value) => setRegion({ ...r, left: value })),
      numberField("region-y", "Y", r.top, editable, (value) => setRegion({ ...r, top: value })),
      numberField("region-w", "W", r.width, editable, (value) => setRegion({ ...r, width: value }), { min: least, step: 2 }),
      numberField("region-h", "H", r.height, editable, (value) => setRegion({ ...r, height: value }), { min: least, step: 2 }),
    ),
  );
  const presets = h("div", { className: "chips" });
  for (const preset of regionPresets) {
    const fits = monitor ? preset.width <= monitor.width && preset.height <= monitor.height : true;
    const button = h("button", { type: "button", className: "chip", disabled: !free, title: fits ? preset.title : `${preset.title} · larger than the display, so it is scaled down`, dataset: { id: `region-${preset.label}` } }, h("span", { textContent: preset.label }));
    const active = region && source.useRegion && region.width * preset.height === region.height * preset.width && (region.width === preset.width || !fits);
    button.setAttribute("aria-pressed", String(Boolean(active)));
    button.addEventListener("click", () => presetRegion(preset.width, preset.height));
    presets.append(button);
  }
  box.append(presets);
  root.append(box);
  // The sound of the recording has its own page beside the viewer: Audio sources.
  if (!free) root.append(h("p", { className: "hint lockout", textContent: "The capture is fixed while recording." }));
}

/** Opens or closes the choice of the capture area on the viewer. */
function editArea(): HTMLElement {
  const { h } = host;
  const on = view.editCapture;
  const button = h("button", { type: "button", className: "lbutton small", disabled: !idle(), title: on ? "Back to the canvas: what the recording is" : "Show the whole display on the viewer and drag the part to capture", dataset: { id: "capture-edit" } }, icon("region"), h("span", { textContent: on ? "Done" : "Edit capture area" }));
  button.setAttribute("aria-pressed", String(on));
  button.addEventListener("click", () => setCaptureEdit(!on));
  return button;
}

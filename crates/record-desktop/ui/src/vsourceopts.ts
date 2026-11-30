// The quick options of the source the Source viewer shows, as a capture app
// puts them beside a source: a popover from "Options" in the viewer's foot.
// Displays and the region take the recorder's source (display, region and its
// presets, frame rate); scene layers take their own settings (a camera's
// device, resolution, mirror, shape and chroma key; a video file, its loop
// and sound; a web page, its address, size, style and refresh); an audio
// source takes its gain, mute and pan. Every change goes through the same
// state the dock, the scene editor and the mixer use, so they all agree.

import { setSourceLevel, mixSources as mixerSources } from "./audio-mixer";
import { liveHost, syncLayerFields } from "./live";
import { listCameras, putMedia, reloadMedia, resolutions, restartMedia, syncMedia } from "./media";
import { addFilter, profile, save, type Layer, type Profile } from "./scene";

/** The profile also keeps whether the pointer is recorded; older profiles lack it and record it. */
type CursorProfile = Profile & { captureCursor?: boolean };

/** Whether a video recording draws the mouse pointer in (the current profile, on by default). */
export const captureCursor = (): boolean => (profile() as CursorProfile).captureCursor ?? true;
import { openSceneEditor } from "./scene-editor";
import type { AudioSource, Region } from "./types";
import { ed } from "./vstate";
import { sources } from "./vsource";

type Child = Node | string | null | false;
let pop: HTMLElement | null = null;
let anchorButton: HTMLElement | null = null;

function closeOptions(): void {
  pop?.remove();
  pop = null;
  anchorButton?.setAttribute("aria-expanded", "false");
  document.removeEventListener("pointerdown", outside, true);
}

function outside(event: PointerEvent): void {
  const target = event.target as Element;
  if (pop && !pop.contains(target) && !target.closest?.(".vso-button")) closeOptions();
}

// ---- Small controls. ----

function row(label: string, ...children: Child[]): HTMLElement {
  const { h } = ed.host;
  return h("div", { className: "vso-row" }, h("span", { className: "vso-label", textContent: label }), h("div", { className: "vso-value" }, ...children));
}

function toggle(label: string, on: boolean, change: (on: boolean) => void, title = ""): HTMLButtonElement {
  const { h } = ed.host;
  const button = h("button", { type: "button", className: `vso-toggle${on ? " on dither" : ""}`, textContent: on ? "On" : "Off", title: title || label });
  button.setAttribute("role", "switch");
  button.setAttribute("aria-checked", String(on));
  button.setAttribute("aria-label", label);
  button.addEventListener("click", () => {
    const now = button.getAttribute("aria-checked") !== "true";
    button.setAttribute("aria-checked", String(now));
    button.textContent = now ? "On" : "Off";
    button.classList.toggle("on", now);
    button.classList.toggle("dither", now);
    change(now);
  });
  return button;
}

function choice<T extends string | number>(label: string, options: [T, string][], value: T, change: (value: T) => void): HTMLElement {
  const { h } = ed.host;
  const seg = h("div", { className: "vso-seg", role: "group" });
  seg.setAttribute("aria-label", label);
  for (const [option, text] of options) {
    const button = h("button", { type: "button", className: `vso-chip${option === value ? " on dither" : ""}`, textContent: text });
    button.setAttribute("aria-pressed", String(option === value));
    button.addEventListener("click", () => {
      for (const one of seg.children) {
        const on = one === button;
        one.classList.toggle("on", on);
        one.classList.toggle("dither", on);
        one.setAttribute("aria-pressed", String(on));
      }
      change(option);
    });
    seg.append(button);
  }
  return seg;
}

function numberInput(label: string, value: number, change: (value: number) => void, step = 1): HTMLInputElement {
  const input = ed.host.h("input", { type: "number", className: "vso-num", value: String(Math.round(value)), step: String(step) });
  input.setAttribute("aria-label", label);
  input.addEventListener("change", () => {
    const next = Number(input.value);
    if (Number.isFinite(next)) change(next);
  });
  return input;
}

function textInput(label: string, value: string, change: (value: string) => void, placeholder = ""): HTMLInputElement {
  const input = ed.host.h("input", { type: "text", className: "vso-text", value, placeholder, spellcheck: false });
  input.setAttribute("aria-label", label);
  input.addEventListener("change", () => change(input.value.trim()));
  return input;
}

function action(label: string, run: () => void, title = ""): HTMLButtonElement {
  const button = ed.host.h("button", { type: "button", className: "lbutton", textContent: label, title: title || label });
  button.addEventListener("click", run);
  return button;
}

// ---- Applying changes the way the other panels do. ----

/** After a change of the recorder's source: the dock, the live view and the viewer draw again. */
function sourceChanged(): void {
  const live = liveHost();
  live.source.picture?.close();
  live.source.picture = null;
  ed.host.render();
  // The popover shows what changed: a region brings its box fields.
  rebuild();
}

/** After a change of a layer: stored, the dock's fields follow, the sources reopen as needed. */
function layerChanged(): void {
  save();
  syncLayerFields();
  syncMedia(profile().layers);
  ed.host.render();
}

// ---- The options of each kind. ----

/** Regions of a display: the whole of it, or a centred box of a common size. */
function presetRegion(kind: "1080p" | "720p" | "square" | "vertical", monitor: { left: number; top: number; width: number; height: number }): Region {
  let [width, height] = kind === "1080p" ? [1920, 1080] : kind === "720p" ? [1280, 720] : kind === "square" ? [monitor.height, monitor.height] : [Math.round((monitor.height * 9) / 16), monitor.height];
  const scale = Math.min(1, monitor.width / width, monitor.height / height);
  width = Math.round(width * scale);
  height = Math.round(height * scale);
  return { left: monitor.left + Math.round((monitor.width - width) / 2), top: monitor.top + Math.round((monitor.height - height) / 2), width, height };
}

function captureOptions(regionPick: boolean): Node[] {
  const live = liveHost();
  const source = live.source;
  const monitors = live.monitors();
  const recording = live.recording().phase !== "idle";
  const out: Node[] = [];
  out.push(
    row(
      "Display",
      choice(
        "Display",
        monitors.map((monitor): [number, string] => [monitor.index, `${monitor.index + 1}${monitor.primary ? " ★" : ""}`]),
        source.monitor,
        (index) => {
          if (recording) return;
          source.monitor = index;
          if (sources.pick.kind === "display") sources.pick = { kind: "display", index };
          sourceChanged();
        },
      ),
    ),
  );
  const monitor = monitors.find((one) => one.index === source.monitor) ?? monitors[0];
  out.push(
    row(
      "Region",
      choice<string>(
        "Region",
        [["full", "Full"], ["1080p", "1080p"], ["720p", "720p"], ["square", "Square"], ["vertical", "Vertical"]],
        source.useRegion ? "custom" : "full",
        (kind) => {
          if (recording || !monitor) return;
          if (kind === "full") source.useRegion = false;
          else {
            source.region = presetRegion(kind as "1080p" | "720p" | "square" | "vertical", monitor);
            source.useRegion = true;
          }
          sourceChanged();
        },
      ),
      action("Draw…", () => (closeOptions(), live.pickRegion()), "Drag a rectangle on the screen"),
      action("Clear", () => {
        source.useRegion = false;
        source.region = null;
        sourceChanged();
      }),
    ),
  );
  if (regionPick || source.useRegion) {
    const region = source.region ?? (monitor ? presetRegion("720p", monitor) : { left: 0, top: 0, width: 1280, height: 720 });
    const set = (key: keyof Region) => (value: number) => {
      source.region = { ...region, [key]: Math.max(key === "width" || key === "height" ? 32 : -100000, Math.round(value)) };
      source.useRegion = true;
      sourceChanged();
    };
    out.push(row("Box", numberInput("X", region.left, set("left")), numberInput("Y", region.top, set("top")), numberInput("W", region.width, set("width")), numberInput("H", region.height, set("height"))));
  }
  out.push(
    row(
      "Frames",
      choice("Frame rate", [[24, "24"], [30, "30"], [60, "60"]] as [number, string][], source.fps, (fps) => {
        source.fps = fps;
        profile().fps = fps;
        save();
        sourceChanged();
      }),
    ),
  );
  // Kept in the profile, like the frame rate; read when a video recording starts.
  const cursor = toggle("Capture the cursor", captureCursor(), (on) => {
    (profile() as CursorProfile).captureCursor = on;
    save();
    sourceChanged();
  }, "Draw the mouse pointer into the recording");
  out.push(row("Cursor", cursor));
  if (recording) out.push(ed.host.h("p", { className: "vso-note", textContent: "A recording runs: the display and the region change after it." }));
  return out;
}

async function cameraOptions(layer: Layer, holder: HTMLElement): Promise<void> {
  const devices = await listCameras().catch(() => []);
  const { h } = ed.host;
  const device = h("select", { className: "vso-select" });
  device.setAttribute("aria-label", "Camera");
  for (const one of devices) device.append(h("option", { value: one.id, textContent: one.label, selected: one.id === layer.device }));
  device.addEventListener("change", () => {
    layer.device = device.value;
    layer.deviceLabel = device.selectedOptions[0]?.textContent ?? "";
    layerChanged();
  });
  const chroma = layer.filters?.find((one) => one.kind === "chroma");
  holder.append(
    row("Device", device),
    row("Size", choice("Resolution", resolutions.map((one): [string, string] => [one.id, one.label]), layer.resolution ?? "720p", (id) => ((layer.resolution = id), layerChanged()))),
    row("Mirror", toggle("Mirror", Boolean(layer.mirror), (on) => ((layer.mirror = on), layerChanged()))),
    row("Shape", choice("Shape", [["rect", "Box"], ["rounded", "Rounded"], ["circle", "Circle"]] as ["rect" | "rounded" | "circle", string][], layer.shape ?? "rect", (shape) => ((layer.shape = shape), layerChanged()))),
    row(
      "Chroma",
      toggle("Chroma key", Boolean(chroma?.on), (on) => {
        const filter = layer.filters?.find((one) => one.kind === "chroma") ?? (on ? addFilter(layer, "chroma") : null);
        if (filter) filter.on = on;
        layerChanged();
      }),
    ),
  );
}

function videoOptions(layer: Layer): Node[] {
  const { h } = ed.host;
  const file = h("input", { type: "file", accept: "video/*", hidden: true });
  file.addEventListener("change", async () => {
    const picked = file.files?.[0];
    if (!picked) return;
    layer.media = await putMedia(picked);
    layer.mediaName = picked.name;
    layerChanged();
    rebuild();
  });
  return [
    row("File", h("span", { className: "vso-file", textContent: layer.mediaName ?? "No file", title: layer.mediaName ?? "" }), action("Choose…", () => file.click()), file),
    row("Loop", toggle("Loop", layer.loop !== false, (on) => ((layer.loop = on), layerChanged()))),
    row("Sound", toggle("Sound", !layer.muted, (on) => ((layer.muted = !on), layerChanged()))),
    row("Play", action("Restart", () => restartMedia(layer), "Play the file again from its start")),
  ];
}

function browserOptions(layer: Layer): Node[] {
  const { h } = ed.host;
  const css = h("textarea", { className: "vso-css", value: layer.css ?? "", spellcheck: false, placeholder: "body { background: transparent; }" });
  css.setAttribute("aria-label", "Custom CSS");
  css.addEventListener("change", () => ((layer.css = css.value), layerChanged()));
  return [
    row("Address", textInput("Address", layer.url ?? "", (value) => ((layer.url = value), layerChanged()), "https://")),
    row("Size", numberInput("Width", layer.pageWidth ?? 1280, (value) => ((layer.pageWidth = Math.max(64, value)), layerChanged())), numberInput("Height", layer.pageHeight ?? 720, (value) => ((layer.pageHeight = Math.max(64, value)), layerChanged()))),
    row("Style", css),
    row("Scroll bars", toggle("Hide scroll bars", layer.hideScrollbars !== false, (on) => ((layer.hideScrollbars = on), layerChanged()), "Hide the page's scroll bars")),
    row("Refresh", numberInput("Seconds between reloads", layer.refresh ?? 0, (value) => ((layer.refresh = Math.max(0, value)), layerChanged())), action("Reload", () => reloadMedia(layer))),
  ];
}

function audioOptions(source: AudioSource): Node[] {
  const { h } = ed.host;
  const send = () => {
    if (!setSourceLevel(source.id, source.gainDb, source.muted, source.pan)) void ed.host.bridge.setAudioSourceLevel(source.id, source.gainDb, source.muted, source.pan, source.solo).catch(ed.host.fail);
    ed.host.render();
  };
  const gain = h("input", { type: "range", min: "-60", max: "12", step: "0.5", value: String(source.gainDb) });
  gain.setAttribute("aria-label", "Gain");
  const gainText = h("span", { className: "vso-out", textContent: `${source.gainDb.toFixed(1)} dB` });
  gain.addEventListener("input", () => {
    source.gainDb = Number(gain.value);
    gainText.textContent = `${source.gainDb.toFixed(1)} dB`;
    send();
  });
  const pan = h("input", { type: "range", min: "-1", max: "1", step: "0.05", value: String(source.pan) });
  pan.setAttribute("aria-label", "Pan");
  const panText = h("span", { className: "vso-out", textContent: source.pan === 0 ? "C" : source.pan < 0 ? `L ${Math.round(-source.pan * 100)}` : `R ${Math.round(source.pan * 100)}` });
  pan.addEventListener("input", () => {
    source.pan = Number(pan.value);
    panText.textContent = source.pan === 0 ? "C" : source.pan < 0 ? `L ${Math.round(-source.pan * 100)}` : `R ${Math.round(source.pan * 100)}`;
    send();
  });
  pan.addEventListener("dblclick", () => {
    pan.value = "0";
    pan.dispatchEvent(new Event("input"));
  });
  return [
    row("Gain", gain, gainText),
    row("Mute", toggle("Mute", source.muted, (on) => ((source.muted = on), send()))),
    row("Pan", pan, panText),
    ed.host.h("p", { className: "vso-note", textContent: "Record this source with the round button below; listening to it is not available yet." }),
  ];
}

// ---- The popover. ----

function rebuild(): void {
  if (!pop || !anchorButton) return;
  const anchor = anchorButton;
  closeOptions();
  openOptions(anchor);
}

function openOptions(anchor: HTMLElement): void {
  if (pop) {
    closeOptions();
    return;
  }
  const { h } = ed.host;
  const pick = sources.pick;
  const body = h("div", { className: "vso-body" });
  let title = "Source";
  let more: HTMLElement | null = null;
  if (pick.kind === "display" || pick.kind === "region") {
    title = pick.kind === "display" ? `Display ${pick.index + 1}` : "Region";
    body.append(...captureOptions(pick.kind === "region"));
  } else if (pick.kind === "layer") {
    const layer = profile().layers.find((one) => one.id === pick.id);
    if (layer) {
      title = layer.name;
      if (layer.kind === "camera") void cameraOptions(layer, body);
      else if (layer.kind === "video") body.append(...videoOptions(layer));
      else if (layer.kind === "browser") body.append(...browserOptions(layer));
      // Everything else of the layer lives in the scene editor.
      more = action("More in the scene editor…", () => (closeOptions(), openSceneEditor(layer.id)), "Position, filters and every setting of this source");
    }
  } else if (pick.kind === "audio") {
    const source = mixerSources().find((one) => one.id === pick.id);
    title = source?.name ?? "Audio source";
    if (source) body.append(...audioOptions(source));
    else body.append(h("p", { className: "vso-note", textContent: "The mixer has not loaded yet: open System audio once." }));
  }
  pop = h("div", { className: "vso-pop", role: "dialog" }, h("div", { className: "vso-head" }, h("b", { textContent: title }), h("span", { textContent: "Options" })), body, more);
  pop.setAttribute("aria-label", `${title} options`);
  document.body.append(pop);
  const box = anchor.getBoundingClientRect();
  const height = pop.offsetHeight;
  pop.style.left = `${Math.round(Math.max(4, Math.min(box.left, window.innerWidth - pop.offsetWidth - 4)))}px`;
  pop.style.top = `${Math.round(box.top - height - 6 > 4 ? box.top - height - 6 : box.bottom + 6)}px`;
  anchorButton = anchor;
  anchor.setAttribute("aria-expanded", "true");
  document.addEventListener("pointerdown", outside, true);
  pop.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      closeOptions();
      anchor.focus();
    }
  });
}

/** The "Options" button of the viewer's foot, for a capture or audio pick. */
export function optionsButton(): HTMLElement | null {
  if (sources.pick.kind === "media") return null;
  const { h } = ed.host;
  const button = h("button", { type: "button", className: "vso-button", title: "The quick options of this source" }, "Options");
  button.insertAdjacentHTML("beforeend", '<svg class="caret" viewBox="0 0 10 10" aria-hidden="true"><path d="M2 3.5l3 3 3-3"/></svg>');
  button.setAttribute("aria-haspopup", "dialog");
  button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", () => openOptions(button));
  return button;
}

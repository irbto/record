// The page tab.

import { addLayer, presets, profile } from "../scene";
import type { Layer } from "../scene";
import { reloadMedia } from "../media";
import { liveHost, recordBox } from "../live";
import { area, btn, clamp, ed, h, ic, layers, locked, primary, store } from "./state";
import type { Background, Child } from "./state";
import { edit, pick } from "./history";
import { chips, hint, num, row, section, seg, smallButton, textField, toggle } from "./controls";
import { renderPanel } from "./panel";
import { browserBadge } from "./properties";
import { closeSceneEditor } from "./window";

// ---- Page. ----

export function pagePage(pane: HTMLElement): void {
  const host = liveHost();
  const record = recordBox();
  const a = area();
  const monitor = host.monitors().find((one) => one.index === host.source.monitor);
  const capture = host.source.useRegion && host.source.region ? `Region at ${host.source.region.left}, ${host.source.region.top}` : monitor ? `Display ${monitor.index + 1}${monitor.primary ? " · primary" : ""}` : "No display";
  const toSource = smallButton("se-to-source", "Capture settings", "display", () => {
    closeSceneEditor();
    document.querySelector<HTMLButtonElement>('#dock .dock-tab[data-pane="source"]')?.click();
  });
  pane.append(
    section("scene", "Scene", [
      row("Canvas", h("b", { className: "se-value", textContent: `${a.width} × ${a.height}` }), record ? null : h("span", { className: "se-note", textContent: "no capture yet" })),
      row("Capture", h("span", { className: "se-value", textContent: capture })),
      row("Profile", h("span", { className: "se-value", textContent: `${profile().name} · ${host.source.fps} fps` })),
      h("div", { className: "se-actions" }, toSource),
      hint("Layers are placed as fractions of the recorded area, so the scene fits another display or region."),
    ], `${a.width} × ${a.height}`),
  );
  const backgroundRows: Child[] = [
    row("Show", seg<Background>("se-bg", [{ value: "capture", text: "Capture" }, { value: "solid", text: "Solid" }, { value: "check", text: "Clear" }], ed.background, (v) => {
      ed.background = v;
      store("record.scene-editor.bg", v);
      renderPanel();
    })),
  ];
  if (ed.background === "solid") {
    const well = h("input", { type: "color", value: ed.solid, dataset: { id: "se-bg-color" } });
    well.setAttribute("aria-label", "Background colour");
    const swatch = h("label", { className: "se-swatch", title: "Background colour" }, well);
    swatch.style.setProperty("--swatch", ed.solid);
    well.addEventListener("input", () => {
      ed.solid = well.value;
      swatch.style.setProperty("--swatch", well.value);
      store("record.scene-editor.solid", well.value);
    });
    backgroundRows.push(row("Colour", swatch));
  }
  backgroundRows.push(hint("Only while editing: the recording always has the capture under the layers."));
  pane.append(section("background", "Editing background", backgroundRows, ed.background === "check" ? "clear" : ed.background));
  const layer = primary();
  if (layer?.kind === "browser" && ed.picked.size === 1) pane.append(browserSection(layer));
  else {
    const pages = layers().filter((one) => one.kind === "browser");
    const items: Child[] = pages.length
      ? [hint("Pick a browser source to set its page:"), ...pages.map((one) => btn("se-link", [ic("globe"), h("span", { textContent: one.name }), ic("caret-right")], `Pick ${one.name}`, () => (pick([one.id]), renderPanel())))]
      : [hint("No browser sources in this scene."), h("div", { className: "se-actions" }, smallButton("se-add-browser", "Add a browser source", "globe", () => {
          const preset = presets.find((one) => one.id === "browser");
          if (!preset) return;
          edit("Add Browser", "", () => {
            const made = addLayer(preset);
            const ratio = (made.pageHeight ?? 720) / (made.pageWidth ?? 1280);
            made.h = Math.min(1, (made.w * a.width * ratio) / a.height);
            pick([made.id]);
          }, true);
        }, locked()))];
    pane.append(section("browser", "Browser page", items));
  }
}

function browserSection(layer: Layer): HTMLElement {
  const set = (label: string, apply: () => void, rebuild = true, key = "") => edit(label, key, apply, rebuild);
  const css = h("textarea", { className: "se-area mono", value: layer.css ?? "", rows: 5, placeholder: "body { font-size: 24px; }", disabled: locked(), spellcheck: false, dataset: { id: "se-css" } });
  css.setAttribute("aria-label", "Custom CSS");
  css.addEventListener("change", () => set("Page CSS", () => (layer.css = css.value)));
  const r = { w: Math.round(layer.w * area().width), h: Math.round(layer.h * area().height) };
  const pageW = layer.pageWidth ?? 1280;
  const pageH = layer.pageHeight ?? 720;
  return section("browser", "Browser page", [
    row("URL", textField("se-page-url", "Web address", layer.url ?? "", "https://", (v) => set("Page address", () => (layer.url = v.trim())))),
    row(
      "Page",
      num("se-page-w", pageW, (v) => set("Page width", () => (layer.pageWidth = clamp(v, 16, 3840)), false, `pw-${layer.id}`), { prefix: "W", min: 16, max: 3840, unit: "px" }),
      num("se-page-h", pageH, (v) => set("Page height", () => (layer.pageHeight = clamp(v, 16, 2160)), false, `ph-${layer.id}`), { prefix: "H", min: 16, max: 2160, unit: "px" }),
    ),
    chips("se-page-size", [
      { value: "1280x720", text: "1280 × 720" },
      { value: "1920x1080", text: "1920 × 1080" },
      { value: "800x600", text: "800 × 600" },
      { value: `${r.w}x${r.h}`, text: "Layer size" },
    ], `${pageW}x${pageH}`, (v) => {
      const [w, hh] = v.split("x").map(Number);
      set("Page size", () => {
        layer.pageWidth = clamp(w ?? 1280, 16, 3840);
        layer.pageHeight = clamp(hh ?? 720, 16, 2160);
      });
    }),
    row("Reload", num("se-refresh", layer.refresh ?? 0, (v) => set("Reload interval", () => (layer.refresh = Math.max(0, v)), false, `refresh-${layer.id}`), { min: 0, unit: "s" }), h("span", { className: "se-note", textContent: "every; 0 never" })),
    row("Scroll bars", toggle("se-hide-scroll", "Hide scroll bars", layer.hideScrollbars ?? true, (on) => set(on ? "Hide scroll bars" : "Show scroll bars", () => (layer.hideScrollbars = on))), h("span", { className: "se-note", textContent: (layer.hideScrollbars ?? true) ? "Hidden" : "Shown" })),
    h("div", { className: "se-css" }, h("span", { className: "se-label", textContent: "Custom CSS" }), css),
    h("div", { className: "se-actions" }, smallButton("se-page-reload", "Refresh page", "refresh", () => reloadMedia(layer))),
    browserBadge(layer),
  ], layer.url ?? "");
}

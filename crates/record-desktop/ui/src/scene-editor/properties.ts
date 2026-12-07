// The properties page.

import { drawLayerAt, drawNow, inMinutes } from "../scene";
import type { Layer } from "../scene";
import { listCameras, mediaStatus, reloadMedia, resolutions, restartMedia } from "../media";
import { kindIcon, kindName } from "../live";
import { area, btn, h, ic, iconBtn, locked, pickedLayers } from "./state";
import type { Child } from "./state";
import { edit } from "./history";
import { align, distribute } from "./commands";
import { chips, colorRow, fileButton, hint, num, range, row, section, seg, smallButton, statusLine, takeFile, textField, toggle } from "./controls";
import { renderPanel, showTab } from "./panel";

/** The nine places a layer can go, with a margin from the edges. */
function anchors(list: Layer[]): HTMLElement {
  const grid = h("div", { className: "se-anchors", role: "group", title: "Place on the page" });
  grid.setAttribute("aria-label", "Place");
  const margin = 0.03;
  for (const [rowName, y] of [["top", margin], ["middle", 0.5], ["bottom", 1 - margin]] as const) {
    for (const [column, x] of [["left", margin], ["center", 0.5], ["right", 1 - margin]] as const) {
      const node = h("button", { type: "button", disabled: locked(), title: `${rowName} ${column}`, dataset: { id: `se-anchor-${rowName}-${column}` } }, h("i"));
      node.addEventListener("click", () =>
        edit(`Place ${rowName} ${column}`, "", () => {
          for (const layer of list) {
            layer.x = x === 0.5 || layer.w >= 1 - margin * 2 ? (1 - layer.w) / 2 : x === margin ? margin : 1 - margin - layer.w;
            layer.y = y === 0.5 || layer.h >= 1 - margin * 2 ? (1 - layer.h) / 2 : y === margin ? margin : 1 - margin - layer.h;
          }
        }),
      );
      grid.append(node);
    }
  }
  return grid;
}

function alignRow(count: number): HTMLElement {
  const ro = locked();
  const to = count > 1 ? "the picked layers" : "the page";
  return h(
    "div",
    { className: "se-align" },
    iconBtn("alignLeft", `Align left edges to ${to}`, () => align("left"), { disabled: ro }),
    iconBtn("alignCenter", `Centre across ${to}`, () => align("center"), { disabled: ro }),
    iconBtn("alignRight", `Align right edges to ${to}`, () => align("right"), { disabled: ro }),
    iconBtn("alignTop", `Align tops to ${to}`, () => align("top"), { disabled: ro }),
    iconBtn("alignMiddle", `Centre down ${to}`, () => align("middle"), { disabled: ro }),
    iconBtn("alignBottom", `Align bottoms to ${to}`, () => align("bottom"), { disabled: ro }),
    h("span", { className: "se-gap" }),
    iconBtn("distH", "Space evenly across (3 or more)", () => distribute("x"), { disabled: ro || count < 3 }),
    iconBtn("distV", "Space evenly down (3 or more)", () => distribute("y"), { disabled: ro || count < 3 }),
  );
}

function transformSection(layer: Layer): HTMLElement {
  const a = area();
  const key = (part: string) => `t-${layer.id}-${part}`;
  const px = (fraction: number, of: number) => Math.round(fraction * of);
  const children: Child[] = [
    h(
      "div",
      { className: "se-grid" },
      num("se-x", layer.x * a.width, (v) => edit(`Move ${layer.name}`, key("x"), () => (layer.x = v / a.width)), { prefix: "X", live: () => layer.x * a.width, disabled: layer.locked }),
      num("se-y", layer.y * a.height, (v) => edit(`Move ${layer.name}`, key("y"), () => (layer.y = v / a.height)), { prefix: "Y", live: () => layer.y * a.height, disabled: layer.locked }),
      num("se-w", layer.w * a.width, (v) => edit(`Resize ${layer.name}`, key("w"), () => (layer.w = Math.max(4, v) / a.width)), { prefix: "W", min: 4, live: () => layer.w * a.width, disabled: layer.locked }),
      num("se-h", layer.h * a.height, (v) => edit(`Resize ${layer.name}`, key("h"), () => (layer.h = Math.max(4, v) / a.height)), { prefix: "H", min: 4, live: () => layer.h * a.height, disabled: layer.locked }),
    ),
    row("Opacity", ...range("se-opacity", layer.opacity * 100, 0, 100, "%", (v) => edit(`Opacity of ${layer.name}`, key("o"), () => (layer.opacity = v / 100)), () => layer.opacity * 100)),
    h(
      "div",
      { className: "se-place" },
      anchors([layer]),
      h(
        "div",
        { className: "se-place-side" },
        smallButton("se-fill", "Fill the frame", "region", () => edit("Fill the frame", "", () => Object.assign(layer, { x: 0, y: 0, w: 1, h: 1 })), locked() || layer.locked),
        smallButton("se-centre", "Centre", "move", () => edit("Centre", "", () => Object.assign(layer, { x: (1 - layer.w) / 2, y: (1 - layer.h) / 2 })), locked() || layer.locked),
      ),
    ),
    alignRow(1),
  ];
  if (layer.locked) children.push(hint("Locked in place: unlock it in Layers to move it."));
  return section("transform", "Transform", children, `${px(layer.w, a.width)} × ${px(layer.h, a.height)} at ${px(layer.x, a.width)}, ${px(layer.y, a.height)}`);
}

/** The look of a text: size, weight, alignment, colour and backing. */
function textLook(layer: Layer): Child[] {
  const a = area();
  return [
    row("Size", num("se-size", (layer.size ?? 0.05) * a.height, (v) => edit(`Text size of ${layer.name}`, `size-${layer.id}`, () => (layer.size = Math.max(6, v) / a.height)), { min: 6, unit: "px" }), seg("se-bold", [{ value: "regular", text: "Regular" }, { value: "bold", text: "Bold" }], layer.bold ? "bold" : "regular", (v) => edit("Text weight", "", () => (layer.bold = v === "bold"), true))),
    row("Align", seg("se-align-text", [{ value: "left", text: "Left" }, { value: "center", text: "Centre" }, { value: "right", text: "Right" }], layer.align ?? "left", (v) => edit("Text alignment", "", () => (layer.align = v as Layer["align"]), true))),
    colorRow("se-color", "Colour", layer.color ?? "#ffffff", false, (v) => edit(`Colour of ${layer.name}`, `color-${layer.id}`, () => (layer.color = v))),
    colorRow("se-backing", "Backing", layer.fill ?? "", true, (v) => edit(`Backing of ${layer.name}`, `fill-${layer.id}`, () => (layer.fill = v), !layer.fill !== !v)),
  ];
}

function contentSection(layer: Layer): HTMLElement | null {
  const set = (label: string, apply: () => void, rebuild = false, key = "") => edit(label, key, apply, rebuild);
  switch (layer.kind) {
    case "text": {
      const text = h("textarea", { className: "se-area", value: layer.text ?? "", rows: 3, disabled: locked(), dataset: { id: "se-text", focus: "" } });
      text.setAttribute("aria-label", "Text");
      text.addEventListener("input", () => set(`Text of ${layer.name}`, () => (layer.text = text.value), false, `text-${layer.id}`));
      return section("content", "Content", [text], (layer.text ?? "").split("\n")[0] ?? "");
    }
    case "clock":
      return section("content", "Clock", [
        row("Format", textField("se-format", "Format", layer.format ?? "", "HH:mm:ss", (v) => set("Clock format", () => (layer.format = v), false, `format-${layer.id}`), true)),
        chips("se-format", ["HH:mm:ss", "HH:mm", "h:mm A", "ddd D MMM", "YYYY-MM-DD"].map((one) => ({ value: one, text: one })), layer.format ?? "", (v) => set("Clock format", () => (layer.format = v), true)),
        hint("YYYY MM MMM DD ddd HH hh mm ss A · [text] stays as typed"),
      ], layer.format ?? "");
    case "timer":
      return section("content", "Timer", [
        row("Format", seg("se-timer", [{ value: "HH:mm:ss", text: "00:00:00" }, { value: "mm:ss", text: "00:00" }, { value: "H:mm:ss", text: "0:00:00" }], layer.format ?? "HH:mm:ss", (v) => set("Timer format", () => (layer.format = v), true))),
        hint("Counts the time recorded; it holds while the recording pauses."),
      ], layer.format ?? "");
    case "countdown": {
      const when = h("input", { type: "datetime-local", className: "se-text", value: layer.target ?? "", disabled: locked(), dataset: { id: "se-target" } });
      when.setAttribute("aria-label", "Counts to");
      when.addEventListener("change", () => set("Countdown target", () => (layer.target = when.value)));
      return section("content", "Countdown", [
        row("To", when),
        chips("se-soon", [1, 5, 10, 30].map((one) => ({ value: String(one), text: `+${one} min` })), "", (v) => set("Countdown target", () => (layer.target = inMinutes(Number(v))), true)),
        row("Format", seg("se-countdown", [{ value: "mm:ss", text: "00:00" }, { value: "HH:mm:ss", text: "00:00:00" }, { value: "s", text: "Seconds" }], layer.format ?? "mm:ss", (v) => set("Countdown format", () => (layer.format = v), true))),
        row("At zero", textField("se-done", "At zero", layer.done ?? "", "Text when it ends", (v) => set("Countdown end text", () => (layer.done = v), false, `done-${layer.id}`), true)),
      ], layer.target?.replace("T", " ") ?? "");
    }
    case "image":
    case "video": {
      const video = layer.kind === "video";
      const status = mediaStatus(layer);
      const has = Boolean(layer.media || layer.src);
      const preview = h("canvas", { className: "se-picture-canvas", width: 128, height: 72 });
      if (has) {
        const g = preview.getContext("2d")!;
        drawLayerAt(g, { ...layer, x: 0, y: 0, w: 1, h: 1, visible: true, opacity: 1 }, { x: 0, y: 0, width: 128, height: 72 }, drawNow());
      }
      const name = layer.mediaName ?? (layer.src ? "Picture" : video ? "No video yet" : "No picture yet");
      const pickFile = fileButton("se-file", has ? "Replace…" : video ? "Choose video…" : "Choose file…", video ? "video/mp4,video/webm,video/ogg,.mp4,.webm,.m4v,.mov" : "image/png,image/jpeg,image/webp,image/gif,image/apng,image/avif,image/bmp,image/svg+xml", (file) => void takeFile(layer, file).catch(() => renderPanel()));
      const children: Child[] = [
        h("div", { className: "se-picture" }, has ? preview : h("span", { className: "se-picture-none", textContent: video ? "No video" : "No picture" }), h("div", { className: "se-picture-side" }, h("span", { className: "se-picture-name", textContent: name, title: name }), pickFile)),
        statusLine(layer),
      ];
      if (video) {
        children.push(
          row("Loop", toggle("se-loop", "Loop", layer.loop ?? true, (on) => set(on ? "Loop on" : "Loop off", () => (layer.loop = on), true)), h("span", { className: "se-note", textContent: "Plays again at the end" })),
          row("Sound", toggle("se-sound", "Sound", !(layer.muted ?? true), (on) => set(on ? "Sound on" : "Sound off", () => (layer.muted = !on), true)), h("span", { className: "se-note", textContent: "The recording takes it in" })),
        );
      }
      if (video || status.frames > 1) children.push(h("div", { className: "se-actions" }, smallButton("se-restart", "Restart", "refresh", () => restartMedia(layer), status.state !== "ready")));
      return section("content", video ? "Video" : status.frames > 1 ? "Animation" : "Picture", children, name);
    }
    case "camera": {
      const select = h("select", { className: "se-select", disabled: locked(), dataset: { id: "se-device" } });
      select.setAttribute("aria-label", "Camera");
      select.append(h("option", { value: "", textContent: layer.deviceLabel && layer.device ? layer.deviceLabel : "Default camera" }));
      void listCameras().then((cameras) => {
        select.replaceChildren(h("option", { value: "", textContent: "Default camera" }), ...cameras.map((one) => h("option", { value: one.id, textContent: one.label })));
        select.value = cameras.some((one) => one.id === layer.device) ? (layer.device ?? "") : "";
      });
      select.addEventListener("change", () =>
        set("Camera device", () => {
          layer.device = select.value;
          layer.deviceLabel = select.selectedOptions[0]?.textContent ?? "";
        }, true),
      );
      return section("content", "Camera", [
        row("Device", select),
        statusLine(layer),
        row("Size", seg("se-res", resolutions.map((one) => ({ value: one.id, text: one.label, title: `${one.width} × ${one.height}` })), layer.resolution ?? "720p", (v) => set("Camera size", () => (layer.resolution = v), true))),
      ], layer.deviceLabel || "Default camera");
    }
    case "browser": {
      const status = mediaStatus(layer);
      return section("content", "Web page", [
        row("URL", textField("se-url", "Web address", layer.url ?? "", "https://", (v) => set("Page address", () => (layer.url = v.trim()), true))),
        h("div", { className: "se-actions" }, smallButton("se-reload", "Refresh", "refresh", () => reloadMedia(layer)), btn("se-btn", [h("span", { textContent: "Page size, CSS…" }), ic("caret-right")], "Open the Page settings of this source", () => showTab("page"), { id: "se-to-page" })),
        browserBadge(layer, status),
      ], layer.url ?? "");
    }
    default:
      return null;
  }
}

export function browserBadge(layer: Layer, status = mediaStatus(layer)): HTMLElement | null {
  if (status.state === "preview") return h("p", { className: "se-badge warn", title: status.note }, h("b", { textContent: "Preview only — not recorded" }), h("span", { textContent: "This build cannot capture pages, so the editor shows the page in a frame; custom CSS does not apply to it." }));
  if (status.state === "ready") return h("p", { className: "se-badge ok" }, h("b", { textContent: "Recorded" }), h("span", { textContent: status.note }));
  return statusLine(layer);
}

function appearanceSection(layer: Layer): HTMLElement | null {
  const a = area();
  const set = (label: string, apply: () => void, rebuild = false, key = "") => edit(label, key, apply, rebuild);
  const fit = () => row("Fit", seg("se-fit", [{ value: "contain", text: "Fit" }, { value: "cover", text: "Fill" }, { value: "stretch", text: "Stretch" }], layer.fit ?? (layer.kind === "camera" ? "cover" : "contain"), (v) => set("Fit", () => (layer.fit = v as Layer["fit"]), true)));
  switch (layer.kind) {
    case "text":
    case "clock":
    case "timer":
    case "countdown":
      return section("appearance", "Appearance", textLook(layer), `${Math.round((layer.size ?? 0.05) * a.height)}px ${layer.bold ? "bold" : "regular"}`);
    case "image":
    case "video":
    case "browser":
      return section("appearance", "Appearance", [fit()], layer.fit ?? "contain");
    case "camera":
      return section("appearance", "Appearance", [
        fit(),
        row("Shape", seg("se-shape", [{ value: "rect", text: "Square" }, { value: "rounded", text: "Rounded" }, { value: "circle", text: "Circle" }], layer.shape ?? "rect", (v) => set("Camera shape", () => (layer.shape = v as Layer["shape"]), true))),
        row("Mirror", toggle("se-mirror", "Mirror", Boolean(layer.mirror), (on) => set(on ? "Mirror on" : "Mirror off", () => (layer.mirror = on), true)), h("span", { className: "se-note", textContent: "Flips it as a mirror does" })),
      ], layer.shape ?? "rect");
    case "gradient": {
      const stops = (layer.stops ??= [{ at: 0, color: "#000000" }, { at: 1, color: "#ffffff" }]);
      const list = h("div", { className: "se-stops" });
      stops.forEach((stop, index) => {
        list.append(
          h(
            "div",
            { className: "se-stop" },
            colorRow(`se-stop-${index}`, `Stop ${index + 1}`, stop.color, false, (v) => set("Gradient colour", () => (stop.color = v), false, `stop-${layer.id}-${index}`)),
            row("At", ...range(`se-stop-at-${index}`, stop.at * 100, 0, 100, "%", (v) => set("Gradient stop", () => (stop.at = v / 100), false, `stopat-${layer.id}-${index}`)), iconBtn("trash", "Remove the stop", () => set("Remove a stop", () => stops.splice(index, 1), true), { disabled: locked() || stops.length <= 2 })),
          ),
        );
      });
      return section("appearance", "Gradient", [
        row("Type", seg("se-gradient", [{ value: "linear", text: "Linear" }, { value: "radial", text: "Radial" }], layer.gradient ?? "linear", (v) => set("Gradient type", () => (layer.gradient = v as Layer["gradient"]), true))),
        layer.gradient === "radial" ? null : row("Angle", ...range("se-angle", layer.angle ?? 180, 0, 360, "°", (v) => set("Gradient angle", () => (layer.angle = v), false, `angle-${layer.id}`))),
        list,
        h("div", { className: "se-actions" }, smallButton("se-stop-add", "Add stop", "plus", () => set("Add a stop", () => stops.push({ at: 0.5, color: "#41d6e0" }), true), locked() || stops.length >= 6)),
      ], `${layer.gradient ?? "linear"} · ${stops.length} stops`);
    }
    default:
      return section("appearance", "Appearance", [
        colorRow("se-fill", "Fill", layer.fill ?? "", true, (v) => set(`Fill of ${layer.name}`, () => (layer.fill = v), !layer.fill !== !v, `fill-${layer.id}`)),
        colorRow("se-stroke", "Outline", layer.stroke ?? "", true, (v) =>
          set(`Outline of ${layer.name}`, () => {
            layer.stroke = v;
            if (v && !layer.strokeWidth) layer.strokeWidth = 6;
          }, !layer.stroke !== !v, `stroke-${layer.id}`),
        ),
        row(
          "Width",
          num("se-stroke-width", layer.strokeWidth ?? 0, (v) => set("Outline width", () => (layer.strokeWidth = Math.max(0, v)), false, `sw-${layer.id}`), { min: 0, unit: "px", disabled: !layer.stroke }),
          h("span", { className: "se-label inline", textContent: "Corner" }),
          num("se-radius", (layer.radius ?? 0) * a.height, (v) => set("Corner radius", () => (layer.radius = Math.max(0, v) / a.height), false, `radius-${layer.id}`), { min: 0, unit: "px" }),
        ),
      ], layer.fill || layer.stroke || "none");
  }
}

export function propertiesPage(pane: HTMLElement): void {
  const list = pickedLayers();
  if (!list.length) {
    pane.append(h("div", { className: "se-empty" }, ic("select"), h("b", { textContent: "Nothing picked" }), h("span", { textContent: "Click a layer on the canvas or in Layers to see its settings." })));
    return;
  }
  if (list.length > 1) {
    pane.append(
      h("div", { className: "se-pane-head" }, h("span", { className: "se-pane-title", textContent: `${list.length} layers picked` }), h("span", { className: "se-pane-sub", textContent: list.map((one) => one.name).join(", ") })),
      section("arrange", "Arrange", [alignRow(list.length), h("div", { className: "se-place" }, anchors(list.filter((one) => !one.locked)), hint("Places each picked layer on the page. Align lines them up with each other."))]),
      section("opacity", "Opacity", [row("Opacity", ...range("se-opacity-all", (list[0]!.opacity ?? 1) * 100, 0, 100, "%", (v) => edit("Opacity", "opacity-all", () => list.forEach((one) => (one.opacity = v / 100)))))]),
    );
    return;
  }
  const layer = list[0]!;
  const ro = locked();
  const nameInput = h("input", { type: "text", className: "se-title-in", value: layer.name, maxLength: 40, disabled: ro, spellcheck: false, dataset: { id: "se-name" } });
  nameInput.setAttribute("aria-label", "Layer name");
  nameInput.addEventListener("change", () => {
    const next = nameInput.value.trim();
    if (next && next !== layer.name) edit(`Rename to ${next}`, "", () => (layer.name = next), true);
    else nameInput.value = layer.name;
  });
  nameInput.addEventListener("keydown", (event) => {
    if (event.key === "Enter") nameInput.blur();
  });
  pane.append(
    h(
      "div",
      { className: "se-layer-head" },
      h("span", { className: "se-kind", title: kindName[layer.kind] }, ic(kindIcon[layer.kind])),
      nameInput,
      iconBtn(layer.visible ? "eye" : "hidden", layer.visible ? "Hide" : "Show", () => edit(layer.visible ? `Hide ${layer.name}` : `Show ${layer.name}`, "", () => (layer.visible = !layer.visible), true), { disabled: ro, pressed: layer.visible }),
      iconBtn(layer.locked ? "lock" : "unlock", layer.locked ? "Unlock" : "Lock in place", () => edit(layer.locked ? `Unlock ${layer.name}` : `Lock ${layer.name}`, "", () => (layer.locked = !layer.locked), true), { disabled: ro, pressed: layer.locked }),
    ),
  );
  pane.append(transformSection(layer));
  const content = contentSection(layer);
  if (content) pane.append(content);
  const look = appearanceSection(layer);
  if (look) pane.append(look);
  const filters = layer.filters ?? [];
  const link = btn("se-link", [ic("filter"), h("span", { textContent: filters.length ? `${filters.length} filter${filters.length === 1 ? "" : "s"} · ${filters.filter((one) => one.on).length} on` : "No filters" }), ic("caret-right")], "Open the filters of this layer", () => showTab("filters"), { id: "se-to-filters" });
  pane.append(link);
}

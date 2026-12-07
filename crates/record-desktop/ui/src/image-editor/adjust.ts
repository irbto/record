import { box, button, el } from "./dom";
import { clamp } from "./geometry";
import { record } from "./history";
import { ICONS } from "./icons";
import type { Adjust } from "./model";
import { colorWell, field, rangeControl, showTab } from "./panels";
import { applyCrop, cancelCrop, flipPicture, resizeCanvas, resizePicture, turnPicture } from "./picture";
import { clipRect } from "./pointer";
import { selectBackground } from "./selection";
import { E } from "./state";
import { setTool } from "./tools";
import { changed } from "./view";

// ---- adjust

/** Brightness, contrast, and saturation of the Background layer. */
export function colorBox(): HTMLElement {
  const tone = box("Colour");
  const names: Record<keyof Adjust, string> = { brightness: "brightness", contrast: "contrast", saturation: "saturation" };
  const setAdjust = (key: keyof Adjust) => (v: number) => {
    record(`Adjust ${names[key]}`, "adjust", `adjust:${key}`);
    E.adjust[key] = clamp(Math.round(v), -100, 100);
    changed();
  };
  tone.body.append(
    field("Brightness", rangeControl(-100, 100, 1, () => E.adjust.brightness, setAdjust("brightness"))),
    field("Contrast", rangeControl(-100, 100, 1, () => E.adjust.contrast, setAdjust("contrast"))),
    field("Saturation", rangeControl(-100, 100, 1, () => E.adjust.saturation, setAdjust("saturation"))),
    button("ie-btn wide", "Reset colour", "", () => {
      if (!E.adjust.brightness && !E.adjust.contrast && !E.adjust.saturation) return;
      record("Reset colour", "adjust");
      E.adjust = { brightness: 0, contrast: 0, saturation: 0 };
      changed();
    }),
  );
  return tone.root;
}

export function buildAdjust(): void {
  const pane = E.panes.adjust;
  pane.replaceChildren();

  const crop = box("Crop");
  if (E.cropRect) {
    const info = el("p", "ie-note");
    E.updaters.push(() => {
      const r = E.cropRect && clipRect(E.cropRect);
      if (r) info.textContent = `${r.w} × ${r.h} at ${r.x}, ${r.y}`;
    });
    const row = el("div", "ie-row");
    row.append(button("ie-btn primary", "Apply crop", "Apply the crop (Enter)", () => applyCrop()), button("ie-btn", "Cancel", "Drop the crop (Esc)", () => cancelCrop()));
    crop.body.append(info, row);
  } else {
    const row = el("div", "ie-row");
    row.append(button(`ie-btn ${E.tool === "crop" ? "on" : ""}`, "Crop tool", "Crop tool (C)", () => setTool("crop")));
    crop.body.append(row, el("p", "ie-note", E.tool === "crop" ? "Drag on the picture to choose the area to keep." : "Pick the tool, then drag the area to keep."));
  }
  pane.append(crop.root);

  const turn = box("Rotate and flip");
  const row = el("div", "ie-row");
  row.append(
    button("ie-icon", ICONS.turnLeft, "Rotate 90° left", () => turnPicture(-1)),
    button("ie-icon", ICONS.turnRight, "Rotate 90° right", () => turnPicture(1)),
    button("ie-icon", ICONS.flipH, "Flip horizontally", () => flipPicture(true)),
    button("ie-icon", ICONS.flipV, "Flip vertically", () => flipPicture(false)),
  );
  turn.body.append(row);
  pane.append(turn.root);

  // Image size scales the picture and every object with it.
  const size = box("Image size");
  const sw = el("input", "ie-number");
  const sh = el("input", "ie-number");
  sw.type = sh.type = "number";
  sw.min = sh.min = "1";
  sw.value = String(E.baseCanvas.width);
  sh.value = String(E.baseCanvas.height);
  const link = el("input");
  link.type = "checkbox";
  link.checked = true;
  sw.addEventListener("input", () => link.checked && (sh.value = String(Math.max(1, Math.round((Number(sw.value) * E.baseCanvas.height) / E.baseCanvas.width)))));
  sh.addEventListener("input", () => link.checked && (sw.value = String(Math.max(1, Math.round((Number(sh.value) * E.baseCanvas.width) / E.baseCanvas.height)))));
  const percent = el("div", "ie-row");
  for (const p of [25, 50, 75, 200]) {
    percent.append(
      button("ie-btn small", `${p}%`, "", () => {
        sw.value = String(Math.max(1, Math.round((E.baseCanvas.width * p) / 100)));
        sh.value = String(Math.max(1, Math.round((E.baseCanvas.height * p) / 100)));
      }),
    );
  }
  const sizeGrid = el("div", "ie-grid");
  sizeGrid.append(field("W", sw), field("H", sh));
  size.body.append(sizeGrid, field("Keep ratio", link), percent, button("ie-btn wide", "Resize image", "", () => resizePicture(Number(sw.value), Number(sh.value))));
  pane.append(size.root);

  // Canvas size adds or cuts space around the picture.
  const canvasBox = box("Canvas size");
  const cw = el("input", "ie-number");
  const ch = el("input", "ie-number");
  cw.type = ch.type = "number";
  cw.min = ch.min = "1";
  cw.value = String(E.baseCanvas.width);
  ch.value = String(E.baseCanvas.height);
  let anchor: [number, number] = [0.5, 0.5];
  const anchors = el("div", "ie-anchors");
  const anchorButtons: HTMLButtonElement[] = [];
  for (let y = 0; y <= 2; y++)
    for (let x = 0; x <= 2; x++) {
      const node = button("ie-anchor", "", "Anchor", () => {
        anchor = [x / 2, y / 2];
        anchorButtons.forEach((b) => b.classList.toggle("on", b === node));
      });
      if (x === 1 && y === 1) node.classList.add("on");
      anchorButtons.push(node);
      anchors.append(node);
    }
  let padColor = "#ffffff";
  const color = colorWell("Canvas fill", () => padColor, (value) => {
    padColor = value;
    for (const update of E.updaters) update();
  });
  const canvasGrid = el("div", "ie-grid");
  canvasGrid.append(field("W", cw), field("H", ch));
  const pad = el("div", "ie-row");
  for (const amount of [16, 32, 64]) {
    pad.append(
      button("ie-btn small", `+${amount}`, `Add ${amount} px on every side`, () => {
        cw.value = String(E.baseCanvas.width + amount * 2);
        ch.value = String(E.baseCanvas.height + amount * 2);
        anchor = [0.5, 0.5];
        anchorButtons.forEach((b, i) => b.classList.toggle("on", i === 4));
      }),
    );
  }
  const anchorRow = el("div", "ie-row top");
  anchorRow.append(field("Anchor", anchors), field("Fill", color));
  canvasBox.body.append(canvasGrid, pad, anchorRow, button("ie-btn wide", "Change canvas", "", () => resizeCanvas(Number(cw.value), Number(ch.value), anchor, padColor)));
  pane.append(canvasBox.root);

  pane.append(colorBox());
  const more = el("div", "ie-row");
  more.append(
    button("ie-btn small", `${ICONS.fx} Background filters`, "Show the filters of the Background layer", () => {
      selectBackground();
      showTab("properties");
    }),
  );
  pane.append(more);
}

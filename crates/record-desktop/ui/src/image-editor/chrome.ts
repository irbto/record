import { confirmDialog } from "../confirm";
import type { ImageCommand } from "../keys";
import { toolMenu } from "./binds";
import { button, el, fileName, withKeys } from "./dom";
import { redo, undo } from "./history";
import { ICONS, TOOLS } from "./icons";
import type { ToolId } from "./model";
import { showTab } from "./panels";
import { copyToClipboard, requestClose, save } from "./picture";
import { E } from "./state";
import { setTool } from "./tools";
import { fit, setZoom, zoomBy } from "./view";

export function ask(text: string, choices: { label: string; tone?: string; run(): void }[], title = "Image"): void {
  closeDialog();
  void confirmDialog({ title, body: text, choices: choices.map((choice, i) => ({ id: String(i), label: choice.label, tone: choice.tone })) }).then((id) => {
    if (id !== null) choices[Number(id)]?.run();
    else E.view.focus();
  });
}
export function closeDialog(): void {
  E.dialog?.remove();
  E.dialog = null;
}

export function initChrome(): void {
  E.top = Math.max(0, document.querySelector(".titlebar")?.getBoundingClientRect().bottom ?? 0);
  E.root = el("div", "ie");
  E.root.setAttribute("role", "dialog");
  E.root.setAttribute("aria-modal", "true");
  E.root.setAttribute("aria-label", `Edit ${fileName(E.path)}`);
  E.root.style.top = `${E.top}px`;
  document.body.classList.add("ie-open");

  E.bar = el("header", "ie-top");
  E.fileBox = el("div", "ie-file");
  E.nameNode = el("span", "ie-name", "");
  E.nameNode.textContent = fileName(E.path);
  E.dirtyNode = el("span", "ie-dirty");
  E.dirtyNode.title = "Unsaved changes";
  E.sizeNode = el("span", "ie-dim", "");
  E.fileBox.append(E.nameNode, E.dirtyNode, E.sizeNode);

  /** A button of the top bar that runs a command of the key binds; its title shows the keys. */
  const commandButton = (className: string, html: string, label: string, command: ImageCommand, run: () => void) => {
    const node = button(className, html, withKeys(label, command), run);
    node.dataset.command = command;
    node.dataset.label = label;
    node.setAttribute("aria-label", label);
    return node;
  };
  E.undoButton = commandButton("ie-seg-btn", ICONS.undo, "Undo", "imgUndo", () => undo());
  E.redoButton = commandButton("ie-seg-btn", ICONS.redo, "Redo", "imgRedo", () => redo());
  E.historyGroup = el("div", "ie-segs");
  E.historyGroup.setAttribute("role", "group");
  E.historyGroup.setAttribute("aria-label", "History");
  E.historyGroup.append(E.undoButton, E.redoButton);

  E.zoomLabel = commandButton("ie-seg-btn ie-zoom", "100%", "Fit to the window", "imgFit", () => fit(false));
  E.zoomGroup = el("div", "ie-segs");
  E.zoomGroup.setAttribute("role", "group");
  E.zoomGroup.setAttribute("aria-label", "Zoom");
  E.zoomGroup.append(
    commandButton("ie-seg-btn", ICONS.minus, "Zoom out", "imgZoomOut", () => zoomBy(1 / 1.25)),
    E.zoomLabel,
    commandButton("ie-seg-btn", ICONS.plus, "Zoom in", "imgZoomIn", () => zoomBy(1.25)),
    el("span", "ie-seg-gap"),
    commandButton("ie-seg-btn text", `${ICONS.fit}<span>Fit</span>`, "Fit to the window", "imgFit", () => fit(false)),
    commandButton("ie-seg-btn text", "<span>1:1</span>", "Actual pixels", "imgActual", () => setZoom(1)),
  );

  E.actions = el("div", "ie-actions");
  E.copyButton = commandButton("ie-act", `${ICONS.duplicate}<span>Copy</span>`, "Copy the picture to the clipboard", "imgCopyImage", () => void copyToClipboard());
  E.saveCopyButton = commandButton("ie-act", `${ICONS.saveCopy}<span>Save as copy</span>`, "Save to a new -edited file beside it", "imgSaveCopy", () => void save(true));
  E.saveButton = commandButton("ie-act go dither", `${ICONS.save}<span>Save</span>`, "Save over the file", "imgSave", () => void save(false));
  E.actions.append(button("ie-act ghost", `${ICONS.close}<span>Cancel</span>`, "Close without saving (Esc)", () => requestClose()), E.copyButton, E.saveCopyButton, E.saveButton);
  E.bar.append(E.fileBox, E.historyGroup, E.zoomGroup, el("div", "ie-spacer"), E.actions);

  E.toolStrip = el("nav", "ie-tools");
  E.toolStrip.setAttribute("aria-label", "Tools");
  E.toolButtons = new Map<ToolId, HTMLButtonElement>();
  TOOLS.forEach((info, index) => {
    if (index === 1 || index === 10 || index === 12) E.toolStrip.append(el("span", "ie-sep"));
    const node = button("ie-tool", `${info.icon}<kbd></kbd>`, info.label, () => setTool(info.id));
    node.setAttribute("aria-label", info.label);
    node.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      // A short press: the icon dips and springs back.
      node.classList.remove("press");
      void node.offsetWidth;
      node.classList.add("press");
    });
    node.addEventListener("animationend", () => node.classList.remove("press"));
    node.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      toolMenu(info.id, event.clientX, event.clientY);
    });
    E.toolButtons.set(info.id, node);
    E.toolStrip.append(node);
  });
  E.swatch = el("div", "ie-swatch");
  E.swatch.title = "Stroke and fill of the current tool. X swaps them, D resets them.";
  E.swatchStroke = el("span", "ie-swatch-stroke");
  E.swatchFill = el("span", "ie-swatch-fill");
  E.swatch.append(E.swatchFill, E.swatchStroke);
  E.toolStrip.append(el("span", "ie-sep"), E.swatch);

  E.stage = el("div", "ie-stage");
  E.view = el("canvas", "ie-view");
  E.textBox = el("textarea", "ie-textbox");
  E.textBox.spellcheck = false;
  E.textBox.hidden = true;
  E.loading = el("div", "ie-loading", "Loading the picture…");
  E.stage.append(E.view, E.textBox, E.loading);
  E.g = E.view.getContext("2d")!;

  E.side = el("aside", "ie-side");
  E.tabs = el("div", "ie-tabs");
  E.tabs.setAttribute("role", "tablist");
  E.panes = {
    properties: el("div", "ie-pane scroll"),
    layers: el("div", "ie-pane scroll"),
    adjust: el("div", "ie-pane scroll"),
    history: el("div", "ie-pane scroll"),
  };
  E.tabButtons = new Map<keyof typeof E.panes, HTMLButtonElement>();
  E.activeTab = "properties";
  for (const [id, label] of [
    ["properties", "Properties"],
    ["layers", "Layers"],
    ["adjust", "Adjust"],
    ["history", "History"],
  ] as const) {
    const node = button("ie-tab", label, "", () => showTab(id));
    node.setAttribute("role", "tab");
    E.tabButtons.set(id, node);
    E.tabs.append(node);
  }
  E.side.append(E.tabs, E.panes.properties, E.panes.layers, E.panes.adjust, E.panes.history);

  E.status = el("footer", "ie-status");
  E.statusHint = el("span", "ie-hint");
  E.statusInfo = el("span", "ie-info");
  E.statusPointer = el("span", "ie-info");
  E.status.append(E.statusHint, E.statusInfo, E.statusPointer);

  E.root.append(E.bar, E.toolStrip, E.stage, E.side, E.status);
  document.body.append(E.root);

  // ---- dialog
  E.dialog = null;
}

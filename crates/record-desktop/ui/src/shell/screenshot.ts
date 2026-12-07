// The screenshot screen: the kinds of capture, the shot on show, and what
// happens to a shot after it is taken.

import type { CaptureKind, FileEntry, HotkeyId } from "../types";
import { openImageEditor } from "../image-editor";
import { ago, extension, fileIcons, forgetThumbnail, renderTools, size, stamp } from "../files";
import * as draw from "../draw";
import { keysOf } from "../keys";
import { lineIcons } from "../icons";
import { afterFacts } from "./activity";
import { askRemove, browser, fileActions, setView, toItem } from "./browsers";
import { render } from "./chrome";
import { openDestinations, openKeyBinds } from "./dialogs";
import { openDockPane, renderDock } from "./docks";
import { refreshFiles } from "./routing";
import { change, saveUi, toggleFlag } from "./settings";
import { $, app, baseName, bridge, deckSvg, fail, h, note, number, say } from "./shared";
import { roundButton, steps } from "./transport";

// ---- Screenshots. ----

export const captures: { kind: CaptureKind; name: string; short: string; hotkey?: HotkeyId }[] = [
  { kind: "region", name: "Region", short: "Region", hotkey: "region" },
  { kind: "fullscreen", name: "Fullscreen", short: "Fullscreen", hotkey: "fullscreen" },
  { kind: "window", name: "Active window", short: "Window", hotkey: "window" },
  { kind: "monitor", name: "Active monitor", short: "Monitor" },
  { kind: "last", name: "Last region", short: "Last region" },
];

/** The keys of one global hotkey, while it is on. */
export function hotkeyKeys(id: HotkeyId | undefined): string {
  const hotkey = app.snapshot?.hotkeys.find((one) => one.id === id);
  return hotkey?.enabled ? hotkey.keys : "";
}

/** The kind of the last capture: the big capture button takes it again. */
export let shotKind: CaptureKind = (() => {
  try {
    const saved = localStorage.getItem("record.shotKind");
    return captures.find((item) => item.kind === saved)?.kind ?? "region";
  } catch {
    return "region";
  }
})();

export async function capture(kind: CaptureKind, delayed = false): Promise<void> {
  if (app.shots.busy) return;
  if (kind !== shotKind) {
    shotKind = kind;
    try {
      localStorage.setItem("record.shotKind", kind);
    } catch {
      // The choice lasts for this run only.
    }
    render();
  }
  try {
    await bridge.capture(kind, delayed);
  } catch (error) {
    fail(error);
  }
}

export async function toggleAuto(): Promise<void> {
  try {
    await bridge.toggleAuto();
  } catch (error) {
    fail(error);
  }
}

/** The selected screenshot, or the newest one. */
export function pickedShot(): FileEntry | undefined {
  const files = app.files.screenshot;
  return files.find((file) => file.path === app.shots.picked) ?? files[0];
}

/** Opens a screenshot in the image editor. A saved edit is shown and selected. */
export function editShot(path: string): void {
  openImageEditor(path, {
    bridge,
    say: (text, tone = "") => say(text, tone),
    saveBinds: saveUi,
    openKeyBinds,
    onSaved: (written) => {
      forgetThumbnail(written);
      if (app.shots.shown === written) app.shots.shown = "";
      app.shots.picked = written;
      void refreshFiles("screenshot").then(() => render());
    },
  });
}

/** Loads the selected screenshot and draws it, or a stand-in when there is no picture. */
export async function showShot(): Promise<void> {
  const shots = app.shots;
  const file = pickedShot();
  const canvas = $<HTMLCanvasElement>("shot");
  $("shot-empty").hidden = Boolean(file);
  if (!file) {
    shots.shown = "";
    shots.bitmap = null;
    draw.contain(canvas, null, 0, 0);
    return;
  }
  if (shots.shown !== file.path) {
    shots.shown = file.path;
    shots.bitmap = null;
    try {
      const blob = await bridge.picture(file.path);
      const bitmap = blob ? await createImageBitmap(blob) : null;
      if (shots.shown !== file.path) return;
      shots.bitmap = bitmap;
    } catch (error) {
      if (shots.shown === file.path) fail(error);
    }
    if (app.route === "screenshot") renderShotInfo();
  }
  if (shots.bitmap) draw.contain(canvas, shots.bitmap, shots.bitmap.width, shots.bitmap.height);
  else draw.standInShot(canvas, app.files.screenshot.length - app.files.screenshot.indexOf(file));
}

async function withShot(action: (path: string) => Promise<void>, done: string): Promise<void> {
  const file = pickedShot();
  if (!file) return;
  try {
    await action(file.path);
    if (done) say(done.replace("{}", file.name), "good");
  } catch (error) {
    fail(error);
  }
}

/** Copies the upload link of a screenshot. */
export function copyLink(url: string): void {
  navigator.clipboard.writeText(url).then(
    () => say(`Copied ${url}`, "good"),
    (error: unknown) => fail(error),
  );
}

/** The paths of the screenshots as the browser shows them. */
function shotOrder(): string[] {
  return [...$("screenshot-files").querySelectorAll<HTMLElement>("button.file")].map((button) => button.dataset.path ?? "");
}

/** Moves the selection one screenshot up or down, in the order of the browser. */
function stepShot(by: number): void {
  const order = shotOrder();
  const at = order.indexOf(pickedShot()?.path ?? "");
  const next = order[at + by];
  if (at < 0 || !next) return;
  app.shots.picked = next;
  render();
}

/**
 * The top bar of the screenshot screen: the steps at the left, and at the
 * right one big capture button that takes the last kind of capture again.
 * The kinds and the timing live in the Capture page of the dock.
 */
function renderShotTransport(blocked: boolean): void {
  const { shots, snapshot } = app;
  const auto = Boolean(snapshot?.autoActive);
  const delay = number(snapshot?.delaySeconds ?? 3);
  const kind = captures.find((item) => item.kind === shotKind) ?? captures[0]!;
  const file = pickedShot();
  const left = h(
    "div",
    { className: "tr-left" },
    steps([
      { id: "step-capture", label: "Capture", on: true, title: "Pick the kind and the timing in the Capture panel", run: () => openDockPane("shot-dock", "screenshot", "capture") },
      { id: "step-edit-shot", label: "Edit", on: false, title: file ? `Draw on ${file.name}` : "Capture a screenshot first", run: () => file && !shots.busy && editShot(file.path) },
    ]),
    h("span", {
      className: "tr-hint",
      textContent: shots.busy ? "Capturing…" : auto ? `Auto capture every ${number(snapshot?.intervalSeconds ?? 5)} s` : `After capture: ${afterFacts()}`,
    }),
  );
  // The kind of the next capture: a click opens the Capture page to change it.
  const pick = h("button", { className: `tr-kind${delayArmed ? " armed" : ""}`, type: "button", title: "Change what the button captures", dataset: { id: "shot-kind" } });
  pick.insertAdjacentHTML("beforeend", shotIcons[kind.kind]);
  pick.append(h("span", { textContent: delayArmed ? `${kind.short} · ${delay} s` : kind.short }));
  pick.addEventListener("click", () => openDockPane("shot-dock", "screenshot", "capture"));
  const keys = hotkeyKeys(kind.hotkey);
  const what = delayArmed ? `Capture ${kind.name.toLowerCase()} after ${delay} s` : `Capture ${kind.name.toLowerCase()}`;
  const big = roundButton("shot-capture", `big capture${shots.busy ? " busy" : ""}`, shotIcons.aperture, keys ? `${what} · ${keys}` : what, !blocked, () => void capture(kind.kind, delayArmed));
  $("transport-shot").replaceChildren(left, h("div", { className: "tr-right" }, pick, big));
}

/** Whether the captures wait the delay first. */
export let delayArmed = false;
export const shotIcons: Record<CaptureKind | "delay" | "auto" | "aperture", string> = {
  region: deckSvg('<path d="M2 5V2h3M11 2h3v3M14 11v3h-3M5 14H2v-3"/><path d="M5.5 5.5h5v5h-5z" stroke-dasharray="1.5 1.5"/>'),
  fullscreen: deckSvg('<rect x="1.5" y="2" width="13" height="9.5" rx="1"/><path d="M5.5 14.5h5M8 11.5v3M4 6.5V4.5h2.5M12 7V9h-2.5"/>'),
  window: deckSvg('<rect x="2" y="3" width="12" height="10" rx="1"/><path d="M2 6h12"/><path d="M4 4.5h.01M5.7 4.5h.01M7.4 4.5h.01" stroke-width="1.8"/>'),
  monitor: deckSvg('<rect x="1.5" y="2" width="13" height="9.5" rx="1"/><path d="M5.5 14.5h5M8 11.5v3"/><path d="M6.5 4.5l4 2.2-1.8.5-.8 1.8z"/>'),
  last: deckSvg('<path d="M2 5V2h3M11 2h3v3M14 11v3h-3M5 14H2v-3"/><path d="M10.4 9.4A2.6 2.6 0 1 1 10.5 6.4M10.6 4.6v2h-2"/>'),
  delay: deckSvg('<circle cx="8" cy="9" r="5.5"/><path d="M8 6v3l2 1.5M6.5 1.5h3"/>'),
  auto: deckSvg('<path d="M13 6.5A5.5 5.5 0 0 0 3 5M3 2v3h3M3 9.5A5.5 5.5 0 0 0 13 11M13 14v-3h-3"/>'),
  aperture: deckSvg('<circle cx="8" cy="8" r="6"/><path d="M8 2l2.2 5M14 8l-5 2.2M8 14l-2.2-5M2 8l5-2.2"/>'),
};
const afterIcons = {
  copy: deckSvg('<rect x="3.5" y="2.5" width="9" height="11.5" rx="1"/><path d="M6 2.5V1.5h4v1M6 7h4M6 9.5h4M6 12h2"/>'),
  save: deckSvg('<path d="M8 1.5v8M5 6.5l3 3 3-3"/><path d="M2 9.5v4h12v-4"/>'),
  upload: deckSvg('<path d="M4.5 11.5H4a3 3 0 0 1-.4-6A4 4 0 0 1 11.4 5 3 3 0 0 1 12 11.5h-.5"/><path d="M8 14V8M5.8 10L8 7.8 10.2 10"/>'),
  edit: deckSvg('<path d="M2.5 13.5l1-3.2 7.3-7.3 2.2 2.2-7.3 7.3z"/><path d="M9.5 4.3l2.2 2.2"/>'),
  format: deckSvg('<path d="M3.5 1.5h6l3 3v10h-9z"/><path d="M9.5 1.5v3h3"/><path d="M5.5 9h5M5.5 11.5h3"/>'),
  destination: deckSvg('<path d="M6.5 9.5l3-3"/><path d="M7.5 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M8.5 11.5l-1 1A2.5 2.5 0 0 1 4 9l1-1"/>'),
};

interface Opt {
  id: string;
  icon: string;
  name: string;
  sub?: string;
  /** A switch: on or off. Leave it out for an action. */
  on?: boolean;
  value?: string;
  keys?: string;
  /** The choice that the big button takes. */
  current?: boolean;
  off?: boolean;
  title?: string;
  run: () => void;
}

/** One option of a dock page: an icon, a name with a line under it, and a switch, a value or keys. */
function option(parent: HTMLElement, choice: Opt): void {
  const button = h("button", {
    className: `opt${choice.current ? " current" : ""}${choice.on ? " on" : ""}`,
    type: "button",
    disabled: Boolean(choice.off),
    title: choice.title ?? "",
    dataset: { id: choice.id },
  });
  const icon = h("span", { className: "opt-ic" });
  icon.innerHTML = choice.icon;
  button.append(icon, h("span", { className: "opt-text" }, h("span", { className: "opt-name", textContent: choice.name }), choice.sub !== undefined && h("span", { className: "opt-sub", textContent: choice.sub })));
  if (choice.on !== undefined) {
    button.setAttribute("role", "switch");
    button.setAttribute("aria-checked", String(choice.on));
    button.append(h("span", { className: "switch" }, h("i")));
  } else if (choice.value !== undefined) button.append(h("span", { className: "opt-val", textContent: choice.value }));
  else if (choice.keys) button.append(h("kbd", { textContent: choice.keys }));
  else button.append(h("span"));
  if (choice.current) button.setAttribute("aria-current", "true");
  button.addEventListener("click", choice.run);
  parent.append(button);
}

function optionHead(parent: HTMLElement, title: string, hint = ""): void {
  parent.append(h("div", { className: "opt-head" }, h("span", { textContent: title }), hint && h("span", { className: "opt-hint", textContent: hint })));
}

/** The facts of the selected screenshot, over the bottom of the preview. */
function renderShotInfo(): void {
  const { shots } = app;
  const file = pickedShot();
  const info = $("shot-info");
  info.replaceChildren();
  if (!file) return;
  const meta = shots.meta.get(file.path);
  const bitmap = shots.shown === file.path ? shots.bitmap : null;
  const width = meta?.width ?? bitmap?.width ?? 0;
  const height = meta?.height ?? bitmap?.height ?? 0;
  const fact = (label: string, value: Node | string, className = "") =>
    info.append(h("span", { className: `fact ${className}` }, h("span", { className: "label", textContent: label }), value));
  fact("Size", width && height ? `${width}×${height}` : "…");
  if (file.sizeBytes) fact("File", size(file.sizeBytes));
  fact("Format", extension(file.name).toUpperCase() || "image");
  if (meta && meta.hdrNits !== null) fact("HDR", `${Math.round(meta.hdrNits)} nits`, "hdr");
  fact("Taken", h("span", { textContent: stamp(file.modifiedMs), title: ago(file.modifiedMs) }));
  if (meta?.url) {
    const url = meta.url;
    const link = h("button", { className: "link", type: "button", textContent: url, title: "Copy link", dataset: { id: "shot-link" } });
    link.addEventListener("click", () => copyLink(url));
    fact("Link", link, "url");
  }
}

export function renderScreenshot(): void {
  const snapshot = app.snapshot;
  const { shots } = app;
  const blocked = shots.busy || Boolean(snapshot?.engineError);
  renderShotTransport(blocked);

  // The Capture page: what to capture, then when.
  const delay = number(snapshot?.delaySeconds ?? 3);
  const interval = number(snapshot?.intervalSeconds ?? 5);
  const auto = Boolean(snapshot?.autoActive);
  const menu = $("capture-menu");
  menu.replaceChildren();
  optionHead(menu, "Capture", "a click captures");
  const subs: Record<CaptureKind, string> = {
    region: "Drag a rectangle on the screen",
    fullscreen: "Every display at once",
    window: "The window in front",
    monitor: "The display under the pointer",
    last: "The same rectangle as last time",
  };
  for (const item of captures) {
    const keys = hotkeyKeys(item.hotkey);
    option(menu, {
      id: `shot-${item.kind}`,
      icon: shotIcons[item.kind],
      name: item.name,
      sub: subs[item.kind],
      keys,
      current: item.kind === shotKind,
      off: blocked,
      title: `${delayArmed ? `${item.name} after ${delay} s` : `Capture ${item.name.toLowerCase()}`}${item.kind === shotKind ? "\nThe big capture button takes this one" : ""}`,
      run: () => void capture(item.kind, delayArmed),
    });
  }
  optionHead(menu, "Timing");
  option(menu, {
    id: "shot-delayed",
    icon: shotIcons.delay,
    name: "Delay",
    sub: delayArmed ? `Each capture waits ${delay} s` : `Wait ${delay} s before a capture`,
    on: delayArmed,
    off: blocked,
    run: () => {
      delayArmed = !delayArmed;
      render();
    },
  });
  option(menu, {
    id: "shot-auto",
    icon: shotIcons.auto,
    name: "Auto capture",
    sub: auto ? `Running · every ${interval} s` : `Capture every ${interval} s`,
    on: auto,
    off: Boolean(snapshot?.engineError),
    run: () => void toggleAuto(),
  });
  if (snapshot?.engineError) note(menu, `Screenshot engine failed: ${snapshot.engineError}`);

  // The After page: what happens to each capture.
  const after = $("after-menu");
  after.replaceChildren();
  if (snapshot) {
    optionHead(after, "After capture");
    option(after, { id: "flag-copy", icon: afterIcons.copy, name: "Copy to clipboard", sub: "Paste it anywhere", on: snapshot.copy, run: () => toggleFlag("copy") });
    option(after, { id: "flag-save", icon: afterIcons.save, name: "Save to folder", sub: snapshot.folder, on: snapshot.save, title: snapshot.folder, run: () => toggleFlag("save") });
    option(after, { id: "flag-upload", icon: afterIcons.upload, name: "Upload", sub: snapshot.destination ? `To ${snapshot.destination}` : "Pick a destination first", on: snapshot.upload, run: () => toggleFlag("upload") });
    option(after, {
      id: "flag-edit",
      icon: afterIcons.edit,
      name: "Open the editor",
      sub: "Draw on each new screenshot",
      on: app.ui.editAfterCapture,
      run: () => {
        app.ui.editAfterCapture = !app.ui.editAfterCapture;
        saveUi();
        render();
      },
    });
    optionHead(after, "File");
    const formats = snapshot.formats.length ? snapshot.formats : [snapshot.format];
    option(after, {
      id: "format",
      icon: afterIcons.format,
      name: "Format",
      sub: "Click for the next one",
      value: snapshot.format,
      run: () => {
        const next = formats[(formats.indexOf(snapshot.format) + 1) % formats.length] ?? snapshot.format;
        if (next !== snapshot.format) void change(bridge.setSetting("format", next));
      },
    });
    option(after, { id: "destination", icon: afterIcons.destination, name: "Upload destination", sub: keysOf("destination"), value: snapshot.destination ?? "none", run: openDestinations });
  }

  // The browser and the preview show the same selection.
  const files = app.files.screenshot;
  const file = pickedShot();
  const picked = file?.path ?? null;
  const open = (path: string) => void bridge.openFile(path).catch(fail);
  const copy = (path: string) => void bridge.copyPicture(path).then(() => say(`Copied ${baseName(path)}`, "good"), fail);
  $("shot-files-title").textContent = `Screenshots · ${files.length}`;
  $("shot-files-count").textContent = String(files.length);
  renderDock($("shot-dock"), "screenshot", ["files", "capture", "after"], "files");
  const region = hotkeyKeys("region");
  browser(
    "screenshot",
    files.map((one) => ({ ...toItem(one), sizeBytes: one.sizeBytes || null })),
    picked,
    "No screenshots yet",
    (item) => {
      shots.picked = item.path;
      render();
    },
    (item) => open(item.path),
    { emptyHint: region ? `Press ${region} or the capture button` : "Press the capture button at the top right" },
  );
  renderTools(
    $("screenshot-tools"),
    fileActions(picked, [
      { id: "open", label: "Open", icon: lineIcons.open, enabled: picked !== null, keys: "Enter", run: () => picked && open(picked) },
      { id: "edit", label: "Edit", icon: lineIcons.edit, enabled: picked !== null && !shots.busy, run: () => picked && editShot(picked) },
      { id: "copy", label: "Copy image", icon: fileIcons.copy, enabled: picked !== null, run: () => picked && copy(picked) },
    ]),
    app.ui.views.screenshot,
    (view) => setView("screenshot", view),
  );

  // The preview: the picture fills the panel; its facts lie over its foot and
  // what to do with it sits in its top edge.
  const preview = $("shot-preview");
  preview.classList.toggle("busy", shots.busy);
  $("preview-title").textContent = file ? file.name : "Preview";
  // The place of the shown screenshot in the order of the browser, which may be sorted.
  const at = shotOrder().indexOf(picked ?? "");
  const url = file ? shots.meta.get(file.path)?.url : null;
  renderTools(
    $("preview-tools"),
    [
      { id: "edit", label: "Edit: draw on the screenshot", icon: lineIcons.edit, enabled: picked !== null && !shots.busy, run: () => picked && editShot(picked) },
      { id: "copy", label: "Copy image", icon: fileIcons.copy, enabled: picked !== null, run: () => void withShot(bridge.copyPicture, "Copied {}") },
      ...(url ? [{ id: "link", label: "Copy link", icon: afterIcons.destination, enabled: true, run: () => copyLink(url) }] : []),
      { id: "open", label: "Open", icon: lineIcons.open, enabled: picked !== null, keys: "Enter", run: () => void withShot(bridge.openFile, "") },
      { id: "reveal", label: "Show in folder", icon: lineIcons.folder, enabled: picked !== null, run: () => void withShot(bridge.reveal, "") },
      { id: "delete", label: "Delete", icon: lineIcons.trash, enabled: picked !== null, keys: "Delete", run: () => picked && askRemove(picked) },
      { id: "newer", label: "Previous", icon: fileIcons.up, enabled: at > 0, run: () => stepShot(-1) },
      { id: "older", label: "Next", icon: fileIcons.down, enabled: at >= 0 && at < files.length - 1, run: () => stepShot(1) },
    ],
    null,
    () => undefined,
  );
  $("preview-count").textContent = files.length ? `${at + 1} / ${files.length}` : "";
  $("shot-empty").replaceChildren(
    h("strong", { textContent: "No screenshots yet" }),
    h("span", { className: "hint", textContent: region ? `${region} captures a region` : "The button at the top right captures one" }),
  );
  renderShotInfo();
  // A new capture flashes the preview once.
  if (shots.fresh && shots.fresh === picked) {
    shots.fresh = "";
    preview.classList.remove("flash");
    void preview.offsetWidth;
    preview.classList.add("flash");
  }
  void showShot();
}

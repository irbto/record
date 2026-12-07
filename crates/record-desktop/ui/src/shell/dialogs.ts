// The dialogs: settings, destinations, key binds, and about.

import { closeMenus } from "../menu";
import type { Flag, Setting, Snapshot } from "../types";
import { forgetThumbnails } from "../files";
import { closeActivity } from "./activity";
import { setMediaRevealed } from "./browsers";
import { render } from "./chrome";
import { saveUi } from "./settings";
import { $, app, bridge, h, number, reason, row, say } from "./shared";

// ---- Dialogs. ----

export const dialog = $<HTMLDialogElement>("dialog");
export let onSubmit: (() => void) | null = null;

export function openDialog(title: string, build: (body: HTMLElement) => void, submit: (() => void) | null = null, wide = false): void {
  closeMenus();
  closeActivity();
  $("dialog-title").textContent = title;
  dialog.classList.toggle("wide", wide);
  const body = $("dialog-body");
  body.className = "body";
  body.replaceChildren();
  onSubmit = submit;
  build(body);
  if (!dialog.open) dialog.showModal();
}

export function closeButton(label = "Close"): HTMLButtonElement {
  const button = h("button", { className: "button", type: "button", textContent: label });
  button.addEventListener("click", () => dialog.close());
  return button;
}

export function openSettings(): void {
  const snapshot = app.snapshot;
  if (!snapshot) return;
  const problem = h("p", { className: "problem" });
  const plain: { name: Setting; label: string; value: string; placeholder?: string }[] = [
    { name: "folder", label: "Screenshot folder", value: snapshot.folder },
    { name: "delaySeconds", label: "Delay (s)", value: number(snapshot.delaySeconds) },
    { name: "intervalSeconds", label: "Auto capture (s)", value: number(snapshot.intervalSeconds) },
    { name: "countdownSeconds", label: "Countdown (s)", value: number(snapshot.countdownSeconds ?? 0) },
    { name: "sdrWhiteNits", label: "HDR white (nits)", value: snapshot.sdrWhiteNits === null ? "" : number(snapshot.sdrWhiteNits), placeholder: "auto" },
  ];
  const fields = plain.map((field) => ({
    ...field,
    input: h("input", { type: "text", value: field.value, placeholder: field.placeholder ?? "", spellcheck: false, id: `setting-${field.name}` }),
  }));
  const format = h("select", { id: "setting-format" }, ...snapshot.formats.map((name) => h("option", { value: name, textContent: name, selected: name === snapshot.format })));
  const save = async () => {
    problem.textContent = "";
    const changes: { name: Setting; label: string; value: string; focus: HTMLElement }[] = fields
      .filter((field) => field.input.value.trim() !== field.value)
      .map((field) => ({ name: field.name, label: field.label, value: field.input.value, focus: field.input }));
    if (format.value !== snapshot.format) changes.push({ name: "format", label: "Format", value: format.value, focus: format });
    for (const one of changes) {
      try {
        app.snapshot = await bridge.setSetting(one.name, one.value);
      } catch (error) {
        problem.textContent = `${one.label}: ${reason(error)}`;
        one.focus.focus();
        render();
        return;
      }
    }
    render();
    dialog.close();
    say("Settings saved", "good");
  };
  const switches = h("div", { className: "rows" });
  const drawSwitches = () => {
    const focused = (document.activeElement as HTMLElement | null)?.dataset?.id;
    switches.replaceChildren();
    const current = app.snapshot;
    if (!current) return;
    const flip = (name: Flag) => async () => {
      try {
        app.snapshot = await bridge.setFlag(name, !current[name]);
        problem.textContent = "";
      } catch (error) {
        problem.textContent = reason(error);
      }
      drawSwitches();
      render();
    };
    const mine = (id: string, name: string, key: "startAudioAtOnce" | "startVideoAtOnce" | "thumbnails" | "screenWindows") =>
      row(switches, {
        id,
        name,
        dot: app.ui[key],
        action: () => {
          app.ui[key] = !app.ui[key];
          if (key === "thumbnails" && !app.ui.thumbnails) {
            setMediaRevealed(false);
            forgetThumbnails();
          }
          saveUi();
          drawSwitches();
          render();
        },
      });
    mine("set-audio-at-once", "Record audio starts at once", "startAudioAtOnce");
    mine("set-video-at-once", "Record video starts at once", "startVideoAtOnce");
    mine("set-thumbnails", "Show previews without asking", "thumbnails");
    mine("set-screen-windows", "Open screens in new windows", "screenWindows");
    row(switches, { id: "set-primary", name: "Capture primary monitor", dot: current.primaryMonitor, action: () => void flip("primaryMonitor")() });
    row(switches, { id: "set-tray", name: "Close to tray", dot: current.closeToTray, action: () => void flip("closeToTray")() });
    row(switches, { id: "set-autostart", name: "Start at sign-in", dot: current.autostart, action: () => void flip("autostart")() });
    if (focused) switches.querySelector<HTMLElement>(`[data-id="${CSS.escape(focused)}"]`)?.focus();
  };
  drawSwitches();
  openDialog(
    "Settings",
    (body) => {
      const [folder, ...rest] = fields;
      const line = (label: string, control: HTMLElement) => h("div", { className: "field" }, h("label", { htmlFor: control.id, textContent: label }), control);
      if (folder) body.append(line(folder.label, folder.input));
      body.append(line("Format", format));
      for (const field of rest) body.append(line(field.label, field.input));
      body.append(switches);
      const binds = h("button", { className: "button", type: "button", textContent: "Key binds", id: "settings-binds" });
      binds.addEventListener("click", openKeyBinds);
      const saveButton = h("button", { className: "button save", type: "submit", textContent: "Save" });
      body.append(problem, h("div", { className: "buttons" }, binds, h("span", { className: "spacer" }), closeButton("Cancel"), saveButton));
    },
    () => void save(),
  );
}

export function openDestinations(): void {
  let keyFor: string | null = null;
  const problem = h("p", { className: "problem" });
  const apply = async (request: Promise<Snapshot>, done: (snapshot: Snapshot) => string) => {
    try {
      app.snapshot = await request;
      render();
      dialog.close();
      say(done(app.snapshot), "good");
    } catch (error) {
      problem.textContent = reason(error);
    }
  };
  const uploadsTo = (snapshot: Snapshot) => `Destination: ${snapshot.destination ?? ""}`;
  const build = (body: HTMLElement) => {
    const snapshot = app.snapshot;
    if (!snapshot) return;
    const list = h("div", { className: "rows" });
    row(list, { id: "dest-off", name: "Off", value: "no upload", selected: !snapshot.upload, action: () => void apply(bridge.selectDestination(null), () => "Upload off") });
    let submit: (() => void) | null = null;
    for (const destination of snapshot.destinations) {
      row(list, {
        id: `dest-${destination.id}`,
        name: destination.name,
        value: destination.note,
        selected: snapshot.upload && snapshot.destination === destination.name,
        action: () => {
          if (destination.keyLabel) {
            keyFor = destination.id;
            problem.textContent = "";
            openDialog("Upload destination", build);
            document.getElementById("dest-key")?.focus();
          } else void apply(bridge.selectDestination(destination.id), uploadsTo);
        },
      });
      if (destination.keyLabel && keyFor === destination.id) {
        const input = h("input", { type: "text", id: "dest-key", spellcheck: false, placeholder: `${destination.name} ${destination.keyLabel}` });
        const send = () => void apply(bridge.saveKey(destination.id, input.value), uploadsTo);
        const save = h("button", { className: "button save", type: "button", textContent: "Save and use" });
        save.addEventListener("click", send);
        submit = send;
        list.append(h("div", { className: "note" }, h("div", { className: "inline" }, input, save), h("p", { textContent: destination.keySource })));
      }
    }
    const path = h("input", { type: "text", id: "dest-import", spellcheck: false, placeholder: ".sxcu path" });
    const importIt = () => void apply(bridge.importUploader(path.value), uploadsTo);
    const importButton = h("button", { className: "button", type: "button", textContent: "Import" });
    importButton.addEventListener("click", importIt);
    onSubmit = () => (document.activeElement === path ? importIt() : submit?.());
    body.append(
      list,
      h("div", { className: "inline" }, path, importButton),
      problem,
      h("div", { className: "buttons" }, closeButton()),
    );
  };
  openDialog("Upload destination", build);
}

// The Key binds dialog lives in keybinds.ts.
export { openKeyBinds, stopListening } from "./keybinds";
import { openKeyBinds } from "./keybinds";

export function openAbout(): void {
  openDialog("About record", (body) => {
    body.append(
      h("p", { textContent: `record ${app.snapshot?.version ?? ""}` }),
      h("p", { className: "hint", textContent: "MIT" }),
      h("p", { className: "hint", textContent: "github.com/irbto/record" }),
      h("div", { className: "buttons" }, closeButton()),
    );
  });
}

// The home screen.

import { renderTools } from "../files";
import { lineIcons } from "../icons";
import type { HotkeyInfo } from "../types";
import { browser, fileActions, setView, toItem } from "./browsers";
import { render } from "./chrome";
import { openKeyBinds } from "./dialogs";
import { $, app, bridge, fail, h, note, reason, row } from "./shared";

export function renderHome(): void {
  const all = (["audio", "video", "screenshot"] as const)
    .flatMap((mode) => app.files[mode])
    .sort((first, second) => second.modifiedMs - first.modifiedMs)
    .slice(0, 60);
  const picked = all.some((file) => file.path === app.picked.recent) ? app.picked.recent : null;
  app.picked.recent = picked;
  const open = (path: string) => void bridge.openFile(path).catch(fail);
  browser(
    "recent",
    all.map(toItem),
    picked,
    "No files",
    (item) => {
      app.picked.recent = item.path;
      render();
    },
    (item) => open(item.path),
  );
  renderTools(
    $("recent-tools"),
    fileActions(picked, [{ id: "open", label: "Open", icon: lineIcons.open, enabled: picked !== null, run: () => picked && open(picked) }]),
    app.ui.views.recent,
    (view) => setView("recent", view),
  );
  $("card-format").textContent = app.snapshot?.format ?? "PNG";

  // The library at a glance: how much of each there is, and the space it takes.
  const stat = (tone: string, value: string, label: string, title: string) => h("div", { className: `home-stat ${tone}`, title }, h("b", { textContent: value }), h("span", { textContent: label }));
  const count = (mode: "audio" | "video" | "screenshot") => app.files[mode].length;
  const bytes = (["audio", "video", "screenshot"] as const).flatMap((mode) => app.files[mode]).reduce((sum, file) => sum + (file.sizeBytes ?? 0), 0);
  const space = bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.max(0, Math.round(bytes / 1e6))} MB`;
  $("home-stats").replaceChildren(
    stat("cyan", String(count("audio")), "Audio", "Audio recordings in the audio folder"),
    stat("green", String(count("video")), "Videos", "Videos in the video folder"),
    stat("purple", String(count("screenshot")), "Shots", "Screenshots in the screenshot folder"),
    stat("", space, "On disk", "The space the three folders take"),
  );

  const hotkeys = $("hotkeys");
  hotkeys.replaceChildren();
  renderTools($("hotkeys-tools"), [{ id: "binds", label: "Key binds", icon: lineIcons.keyboard, enabled: true, run: openKeyBinds }], null, () => undefined);
  const snapshot = app.snapshot;
  if (snapshot?.engineError) note(hotkeys, `Screenshot engine failed: ${snapshot.engineError}`);
  for (const hotkey of snapshot?.hotkeys ?? []) hotkeyRow(hotkeys, hotkey);
}

/** Turns one global hotkey on or off. A refusal is kept for its row. */
export async function toggleHotkey(hotkey: HotkeyInfo): Promise<string> {
  let problem = "";
  try {
    app.snapshot = await bridge.setHotkeyEnabled(hotkey.id, !hotkey.enabled);
  } catch (error) {
    problem = reason(error);
  }
  app.hotkeyProblem = problem ? { id: hotkey.id, text: problem } : null;
  render();
  return problem;
}

/** One global hotkey as a switch: green when it works, amber when another program holds the keys. */
function hotkeyRow(parent: HTMLElement, hotkey: HotkeyInfo): void {
  const taken = hotkey.enabled && !hotkey.registered;
  const problem = app.hotkeyProblem?.id === hotkey.id ? app.hotkeyProblem.text : "";
  row(parent, {
    id: `hotkey-${hotkey.id}`,
    keys: hotkey.keys,
    name: hotkey.label,
    dot: taken ? "taken" : hotkey.enabled,
    value: taken ? "in use" : "",
    bare: true,
    action: () => void toggleHotkey(hotkey),
  });
  // The reason of a refused change stays under the row.
  if (problem) parent.append(h("p", { className: "note bad", textContent: problem }));
}

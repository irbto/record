// The file browsers: what the row of a file can do, removal, and the pictures
// that stay hidden until the user asks for them.

import { confirmDialog } from "../confirm";
import { fileIcons, forgetThumbnail, kindOf, renderBrowser, type Action, type BrowserOptions, type Item, type View } from "../files";
import type { FileEntry } from "../types";
import { mediaRemoved } from "../video-editor";
import { lineIcons } from "../icons";
import { keysOf } from "../keys";
import { render } from "./chrome";
import { refreshFiles } from "./routing";
import { pickedShot } from "./screenshot";
import { openFolder, saveUi } from "./settings";
import { $, app, baseName, bridge, fail, h, say, type Browser } from "./shared";

/** True for this run once the user agreed to show the pictures of the files. */
let mediaRevealed = false;
export const picturesAllowed = () => app.ui.thumbnails || mediaRevealed;

/** Shows or hides the pictures for this run of the program. */
export function setMediaRevealed(on: boolean): void {
  mediaRevealed = on;
}

export function setView(browser: Browser, view: View): void {
  const apply = () => {
    app.ui.views[browser] = view;
    saveUi();
    render();
  };
  // The list shows names only. The other views show the pictures of the
  // files, so they ask first, unless the user said not to.
  if (view === "list" || picturesAllowed()) apply();
  else askReveal(view, apply);
}

/** Warns that a view shows the pictures of the recordings and screenshots. */
function askReveal(view: View, then: () => void): void {
  const always = h("input", { type: "checkbox", id: "reveal-always" });
  void confirmDialog({
    title: "Show previews?",
    body: view === "thumbs" ? "The thumbnail view shows a picture of every screenshot and video in the list." : "The details view shows a tiny 8 × 8 sketch of every screenshot and video: its colours, not its content.",
    detail: "Anyone who can see your screen will see them. The list view shows names only.",
    extra: h("label", { className: "cf-check" }, always, h("span", { textContent: "Don't ask again" })),
    choices: [
      { id: "keep", label: "Keep list" },
      { id: "show", label: "Show previews", tone: "primary" },
    ],
  }).then((answer) => {
    if (answer !== "show") return;
    mediaRevealed = true;
    if (always.checked) app.ui.thumbnails = true;
    then();
  });
}

// ---- Files. ----

export const toItem = (file: FileEntry): Item => ({ path: file.path, name: file.name, modifiedMs: file.modifiedMs, sizeBytes: file.sizeBytes });

export const reveal = (path: string) => void bridge.reveal(path).catch(fail);

/** Moves one listed file to the Recycle Bin. */
async function removeFile(path: string): Promise<void> {
  try {
    await bridge.deleteFile(path);
    if (kindOf(path) === "video") mediaRemoved(path);
  } catch (error) {
    fail(error);
    return;
  }
  forgetThumbnail(path);
  app.saves = app.saves.filter((save) => save.path !== path);
  for (const name of ["recent", "audio"] as const) if (app.picked[name] === path) app.picked[name] = null;
  const files = app.files.screenshot;
  const at = files.findIndex((file) => file.path === path);
  if (at >= 0 && pickedShot()?.path === path) {
    // The next screenshot in the list takes the place of the deleted one.
    app.shots.picked = files[at + 1]?.path ?? files[at - 1]?.path ?? null;
  }
  app.shots.meta.delete(path);
  say(`Deleted ${baseName(path)}`);
  void refreshFiles(kindOf(path));
}

/** Asks before a file goes to the Recycle Bin. Shift+Delete does not ask. */
export function askRemove(path: string): void {
  void confirmDialog({
    title: "Delete this file?",
    body: baseName(path),
    detail: "The file goes to the Recycle Bin. Shift+Delete skips this question.",
    choices: [
      { id: "cancel", label: "Cancel" },
      { id: "delete", label: "Delete", tone: "danger" },
    ],
  }).then((answer) => answer === "delete" && void removeFile(path));
}

/** The buttons that every browser has for its selected file. */
export function fileActions(path: string | null, more: Action[] = []): Action[] {
  return [
    ...more,
    { id: "reveal", label: "Show in folder", icon: lineIcons.folder, enabled: path !== null, run: () => path && reveal(path) },
    { id: "folder", label: "Open folder", icon: fileIcons.openFolder, enabled: app.route !== "home", keys: keysOf("openFolder"), run: () => void openFolder() },
    { id: "delete", label: "Delete", icon: lineIcons.trash, enabled: path !== null, keys: "Delete", run: () => path && askRemove(path) },
  ];
}

export function browser(
  name: Browser,
  items: Item[],
  selected: string | null,
  empty: string,
  select: (item: Item) => void,
  open: (item: Item) => void,
  more: Partial<BrowserOptions> = {},
): void {
  const view = app.ui.views[name];
  renderBrowser($(name === "recent" ? "recent" : `${name}-files`), {
    items,
    selected,
    view,
    // Pictures show only after the user agreed to them, and never in the list.
    thumbnails: view !== "list" && picturesAllowed(),
    empty,
    thumbnail: bridge.thumbnail,
    select,
    open,
    remove: (item, now) => (now ? void removeFile(item.path) : askRemove(item.path)),
    // A selection in the media pool opens the video in the editor.
    selectOnMove: name !== "video",
    ...more,
  });
}

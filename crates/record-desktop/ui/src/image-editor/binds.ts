import { bind, comboOf, commands, keysOf, type Command, type ImageCommand } from "../keys";
import { closeDialog } from "./chrome";
import { button, el, withKeys } from "./dom";
import { ICONS, TOOLS } from "./icons";
import { SEP, openMenu } from "./menu";
import type { ToolId } from "./model";
import { E } from "./state";
import { setTool } from "./tools";
import { changed } from "./view";

// ---------------------------------------------------------------- key binds
//
// The keys of the editor are commands of the key binds of the window (group
// "Image"), so they are stored with the interface settings and can be changed
// in the Key binds dialog, from a tool's menu, or in the Keys box of Properties.

export const labelOf = (command: Command) => commands.find((one) => one.id === command)?.label ?? command;

/** Writes the current keys into the tool strip and the buttons of the top bar. */
export function refreshKeyTitles(): void {
  if (!E?.toolButtons) return;
  for (const info of TOOLS) {
    const node = E.toolButtons.get(info.id);
    if (!node) continue;
    const keys = keysOf(info.command);
    node.title = keys ? `${info.label} (${keys})\nRight-click to change the shortcut` : `${info.label}\nRight-click to set a shortcut`;
    const kbd = node.querySelector("kbd");
    if (kbd) kbd.textContent = keys.length <= 3 ? keys : "";
  }
  for (const node of E.root.querySelectorAll<HTMLElement>("[data-command]")) {
    const command = node.dataset.command as Command;
    node.title = withKeys(node.dataset.label ?? labelOf(command), command);
  }
  // The Keys box of Properties shows them too.
  E.panelKey = "";
  if (E.ready) changed(false);
}

/** Asks for new keys for one command. Esc leaves them as they are. */
export function askKeys(command: ImageCommand): void {
  E.dialog?.remove();
  const shade = el("div", "ie-shade");
  const panel = el("div", "ie-dialog ie-rebind");
  panel.setAttribute("role", "alertdialog");
  const title = el("p", "ie-rebind-title");
  title.textContent = `Shortcut for ${labelOf(command)}`;
  const now = el("kbd", "ie-rebind-keys listening");
  now.textContent = "Press keys…";
  const hint = el("p", "ie-rebind-hint");
  hint.textContent = `Now ${keysOf(command) || "none"}. Esc cancels.`;
  const standard = commands.find((one) => one.id === command)?.keys ?? "";
  const row = el("div", "ie-dialog-row");
  const done = () => {
    E.capture = null;
    closeDialog();
    E.view.focus();
  };
  row.append(
    button("ie-btn ghost", "Reset to default", `Back to ${standard}`, () => {
      take(standard);
    }),
    el("span", "ie-spacer"),
    button("ie-btn", "Cancel", "Leave the keys as they are (Esc)", done),
  );
  panel.append(title, now, hint, row);
  shade.append(panel);
  E.root.append(shade);
  E.dialog = shade;
  const take = (keys: string) => {
    const holder = bind(command, keys);
    if (holder) {
      now.textContent = keys;
      now.classList.add("bad");
      hint.textContent = `${keys} is taken by ${labelOf(holder)}. Press other keys.`;
      return;
    }
    E.options.saveBinds?.();
    E.say(`${labelOf(command)}: ${keys}`, "good");
    done();
    refreshKeyTitles();
  };
  E.capture = (event) => {
    if (event.key === "Escape") return done();
    const keys = comboOf(event);
    if (keys) take(keys);
  };
}

/** The menu of a tool button: pick it, change its shortcut, or open every key bind. */
export function toolMenu(id: ToolId, x: number, y: number): void {
  const info = TOOLS.find((one) => one.id === id)!;
  openMenu(
    [
      { label: info.label, icon: info.icon, keys: keysOf(info.command), checked: E.tool === id, run: () => setTool(id) },
      SEP,
      { label: "Change shortcut…", icon: ICONS.keyboard, run: () => askKeys(info.command) },
      { label: "All key binds…", disabled: !E.options.openKeyBinds, run: () => E.options.openKeyBinds?.() },
    ],
    x,
    y,
    false,
  );
}

/** The rebindable keys, as the Keys box of Properties lists them. */
export const KEY_GROUPS: { title: string; list: ImageCommand[] }[] = [
  { title: "Tools", list: TOOLS.map((tool) => tool.command) },
  { title: "Edit", list: ["imgUndo", "imgRedo", "imgCut", "imgCopy", "imgPaste", "imgDuplicate", "imgSelectAll", "imgGroup", "imgUngroup", "imgForward", "imgBackward", "imgFront", "imgBack", "imgSwapColors", "imgResetColors"] },
  { title: "View and file", list: ["imgZoomIn", "imgZoomOut", "imgFit", "imgActual", "imgSave", "imgSaveCopy", "imgCopyImage"] },
];

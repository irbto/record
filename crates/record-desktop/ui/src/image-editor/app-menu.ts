import { keysOf, type ImageCommand } from "../keys";
import type { MenuEntry } from "../menu";
import { askKeys } from "./binds";
import { TOOLS } from "./icons";
import { runCommand } from "./keys";
import { showTab } from "./panels";
import { applyCrop, cancelCrop, flipPicture, requestClose, turnPicture } from "./picture";
import { selectedShapes } from "./selection";
import { deleteSelection } from "./shapes";
import { E, session } from "./state";
import { setTool } from "./tools";

// ---------------------------------------------------------------- the menus of the title bar
//
// While the editor is open, the menu bar of the program carries its menus.
// The program adds its own entries (settings, captures, help) around them.

export const imageMenuNames = ["File", "Edit", "Image", "Tools", "View", "Capture", "Help"];

export function imageEditorOpen(): boolean {
  return session.open;
}

/** One entry that runs a command of the editor, with its keys. */
const entry = (label: string, command: ImageCommand, enabled = true): Exclude<MenuEntry, "separator"> => ({ label, key: keysOf(command), enabled: enabled && (E.ready || command === "imgUndo" || command === "imgRedo"), run: () => runCommand(command) });

/** The editor's part of one menu; `[]` for a menu that is the program's alone. */
export function imageMenu(name: string): MenuEntry[] {
  const selected = selectedShapes().length > 0;
  switch (name) {
    case "File":
      return [
        entry("Save", "imgSave"),
        entry("Save as copy", "imgSaveCopy"),
        entry("Copy the picture", "imgCopyImage"),
        "separator",
        { label: "Close the editor", key: "Esc", run: () => requestClose() },
      ];
    case "Edit":
      return [
        { ...entry(E.cursor > 0 ? `Undo ${E.steps[E.cursor]!.label}` : "Undo", "imgUndo"), enabled: E.cursor > 0 },
        { ...entry(E.cursor < E.steps.length - 1 ? `Redo ${E.steps[E.cursor + 1]!.label}` : "Redo", "imgRedo"), enabled: E.cursor < E.steps.length - 1 },
        "separator",
        entry("Cut", "imgCut", selected),
        entry("Copy", "imgCopy", selected),
        entry("Paste", "imgPaste", E.clipboard.length > 0),
        entry("Duplicate", "imgDuplicate", selected),
        { label: "Delete", key: "Delete", enabled: selected, run: () => deleteSelection() },
        "separator",
        entry("Select all", "imgSelectAll"),
        entry("Group", "imgGroup", selectedShapes().length > 1),
        entry("Ungroup", "imgUngroup", selected),
        "separator",
        entry("Bring forward", "imgForward", selected),
        entry("Send backward", "imgBackward", selected),
        entry("Bring to front", "imgFront", selected),
        entry("Send to back", "imgBack", selected),
      ];
    case "Image":
      return [
        { label: "Crop", key: keysOf("imgCrop"), checked: E.tool === "crop", enabled: E.ready, run: () => setTool("crop") },
        { label: "Apply crop", key: "Enter", enabled: E.tool === "crop" && !!E.cropRect, run: applyCrop },
        { label: "Cancel crop", enabled: E.tool === "crop" && !!E.cropRect, run: cancelCrop },
        "separator",
        { label: "Rotate 90° left", enabled: E.ready, run: () => turnPicture(-1) },
        { label: "Rotate 90° right", enabled: E.ready, run: () => turnPicture(1) },
        { label: "Flip horizontally", enabled: E.ready, run: () => flipPicture(true) },
        { label: "Flip vertically", enabled: E.ready, run: () => flipPicture(false) },
        "separator",
        { label: "Adjust and size…", enabled: E.ready, run: () => showTab("adjust") },
        "separator",
        entry("Swap stroke and fill", "imgSwapColors"),
        entry("Reset colours", "imgResetColors"),
      ];
    case "Tools":
      return [
        ...TOOLS.map((tool): MenuEntry => ({ label: tool.label, key: keysOf(tool.command), checked: E.tool === tool.id, enabled: E.ready, run: () => setTool(tool.id) })),
        "separator",
        {
          label: "Change a shortcut",
          submenu: () => TOOLS.map((tool): MenuEntry => ({ label: `${tool.label}…`, key: keysOf(tool.command), run: () => askKeys(tool.command) })),
        },
      ];
    case "View":
      return [
        entry("Zoom in", "imgZoomIn"),
        entry("Zoom out", "imgZoomOut"),
        entry("Fit to the window", "imgFit"),
        entry("Actual pixels", "imgActual"),
        "separator",
        ...(["properties", "layers", "adjust", "history"] as const).map((tab): MenuEntry => ({ label: tab[0]!.toUpperCase() + tab.slice(1), checked: E.activeTab === tab, run: () => showTab(tab) })),
      ];
    default:
      return [];
  }
}

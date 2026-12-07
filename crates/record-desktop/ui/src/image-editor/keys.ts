import { comboOf, commandFor, imageCommandFor, type Command, type ImageCommand } from "../keys";
import { menuOpen } from "../menu";
import { closeDialog } from "./chrome";
import { boundsOf, clamp, union } from "./geometry";
import { redo, snapshot, undo } from "./history";
import { TOOLS } from "./icons";
import { groupSelection, ungroupSelection } from "./layer-ops";
import { menuKey } from "./menu";
import { openMenuFromKeys } from "./menus";
import { defaultStyles } from "./model";
import { styleOf } from "./panels";
import { closePicker } from "./picker";
import { applyCrop, cancelCrop, close, copyToClipboard, requestClose, save } from "./picture";
import { clipRect } from "./pointer";
import { editable, select, selectedShapes, setCursor } from "./selection";
import { arrange, copySelection, deleteSelection, duplicate, nudge, paste } from "./shapes";
import { E } from "./state";
import { beginText, commitText, setStyle, setTool, styleTargets } from "./tools";
import { changed, fit, setZoom, zoomBy } from "./view";

// ---------------------------------------------------------------- keys

/** Commands of the window that still work over the editor: they open panels of the program. */
const WINDOW_KEYS = new Set<Command>(["activity", "settings", "keyBinds", "destination", "openFolder"]);

export function swapColors(): void {
  const s = styleOf();
  const kinds = styleTargets().kinds;
  if (kinds.some((k) => k === "rect" || k === "ellipse" || k === "text") && s.fill) {
    const stroke = s.stroke;
    const gesture = `g:swap${++E.gestures}`;
    setStyle("stroke", s.fill, gesture);
    setStyle("fill", stroke, gesture);
  }
}

export function resetColors(): void {
  const kinds = styleTargets().kinds;
  const fresh = defaultStyles();
  const gesture = `g:reset${++E.gestures}`;
  setStyle("stroke", fresh[kinds[0]!].stroke, gesture);
  setStyle("fill", "", gesture);
}

/** What each command of the editor does; `loaded` ones wait for the picture. */
export const ACTIONS: Record<ImageCommand, { run: () => void; loaded?: boolean }> = {
  ...(Object.fromEntries(TOOLS.map((tool) => [tool.command, { run: () => setTool(tool.id), loaded: true }])) as Record<ImageCommand, { run: () => void; loaded?: boolean }>),
  imgUndo: { run: () => undo() },
  imgRedo: { run: () => redo() },
  imgSave: { run: () => void save(false) },
  imgSaveCopy: { run: () => void save(true) },
  imgCopyImage: { run: () => void copyToClipboard(), loaded: true },
  imgCut: {
    run: () => {
      copySelection();
      deleteSelection("Cut");
    },
    loaded: true,
  },
  imgCopy: { run: () => copySelection(), loaded: true },
  imgPaste: { run: () => paste(), loaded: true },
  imgDuplicate: { run: () => duplicate(), loaded: true },
  imgSelectAll: { run: () => select(E.shapes.filter(editable).map((s) => s.id)), loaded: true },
  imgGroup: { run: () => groupSelection(), loaded: true },
  imgUngroup: { run: () => ungroupSelection(), loaded: true },
  imgForward: { run: () => arrange(1), loaded: true },
  imgBackward: { run: () => arrange(-1), loaded: true },
  imgFront: { run: () => arrange(Infinity), loaded: true },
  imgBack: { run: () => arrange(-Infinity), loaded: true },
  imgSwapColors: { run: swapColors, loaded: true },
  imgResetColors: { run: resetColors, loaded: true },
  imgZoomIn: { run: () => zoomBy(1.25), loaded: true },
  imgZoomOut: { run: () => zoomBy(1 / 1.25), loaded: true },
  imgFit: { run: () => fit(false), loaded: true },
  imgActual: { run: () => setZoom(1), loaded: true },
};

/** Runs one command of the editor. */
export function runCommand(command: ImageCommand): void {
  const action = ACTIONS[command];
  if (action.loaded && !E.ready) return;
  action.run();
}

export function onKeyDown(event: KeyboardEvent): void {
  // While new keys are asked, the next key is the answer.
  if (E.capture) {
    event.preventDefault();
    event.stopPropagation();
    E.capture(event);
    return;
  }
  // The menus and dialogs of the program keep their keys, and so do a few of its commands.
  const target = event.target as HTMLElement | null;
  if (menuOpen() || target?.closest(".menubar, dialog, .titlebar")) return;
  const combo = comboOf(event);
  const windowCommand = commandFor(combo);
  if (windowCommand && WINDOW_KEYS.has(windowCommand) && !imageCommandFor(combo)) return;
  // Otherwise the editor owns the keyboard while it is open: no key reaches the program.
  event.stopPropagation();
  const key = event.key;
  const ctrl = event.ctrlKey || event.metaKey;
  E.altDown = event.altKey;
  if (key === "Alt") event.preventDefault();

  if (E.dialog) {
    if (key === "Escape") {
      event.preventDefault();
      closeDialog();
      E.view.focus();
    }
    return;
  }
  if (E.menus.length) return menuKey(event);
  if (E.picker && key === "Escape") {
    event.preventDefault();
    const anchor = E.picker.anchor;
    if (E.pickColor) {
      E.pickColor = null;
      setCursor(null);
      return;
    }
    closePicker();
    if (anchor.isConnected) anchor.focus();
    else E.view.focus();
    return;
  }

  if (key === "ContextMenu" || (key === "F10" && event.shiftKey)) {
    event.preventDefault();
    if (target !== E.textBox && !target?.classList.contains("ie-rename") && E.ready) openMenuFromKeys();
    return;
  }
  if (target === E.textBox) {
    if (key === "Enter" && !event.shiftKey) {
      event.preventDefault();
      commitText();
    } else if (key === "Escape") {
      event.preventDefault();
      commitText();
    }
    return;
  }
  const typing = target instanceof HTMLInputElement && !["checkbox", "range", "color", "button"].includes(target.type);
  if (typing || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement) {
    if (target instanceof HTMLInputElement && target.classList.contains("ie-rename")) {
      if (key === "Enter" || key === "Escape") {
        event.preventDefault();
        E.renameFinish?.(key === "Enter");
      }
      return;
    }
    if (key === "Enter") {
      target.dispatchEvent(new Event("change"));
      target.blur();
    } else if (key === "Escape") target.blur();
    return;
  }

  // A bound command comes first, so any keys can be given to any command.
  const command = imageCommandFor(combo);
  if (command && !(event.repeat && !ctrl)) {
    event.preventDefault();
    runCommand(command);
    return;
  }
  if (ctrl) {
    // Fixed spellings beside the binds: Ctrl+Shift+Z redoes, the keypad zooms.
    const lower = key.length === 1 ? key.toLowerCase() : key;
    if (lower === "z" && event.shiftKey) {
      event.preventDefault();
      return redo();
    }
    if (E.ready && (event.code === "NumpadAdd" || event.code === "NumpadSubtract")) {
      event.preventDefault();
      return zoomBy(event.code === "NumpadAdd" ? 1.25 : 1 / 1.25);
    }
    // Keep the browser's own Ctrl keys (reload, print, find) away from the program.
    if (["r", "p", "f", "g", "u", "j", "h", "o", "n", "t", "w", "s", "z", "y"].includes(lower)) event.preventDefault();
    return;
  }
  if (!E.ready) {
    if (key === "Escape") close();
    return;
  }

  switch (key) {
    case " ":
      event.preventDefault();
      if (!E.spaceDown) {
        E.spaceDown = true;
        setCursor(null);
      }
      return;
    case "Escape":
      event.preventDefault();
      if (E.drag) return;
      if (E.tool === "crop" && E.cropRect) return cancelCrop();
      if (E.maskEdit) {
        E.maskEdit = 0;
        return changed(false);
      }
      if (E.selected.size || E.backgroundActive) return select([]);
      return requestClose();
    case "Enter": {
      if (target instanceof HTMLButtonElement) return;
      event.preventDefault();
      if (E.tool === "crop" && E.cropRect) return applyCrop();
      const only = selectedShapes();
      if (only.length === 1 && only[0]!.kind === "text") beginText(only[0]!, snapshot());
      return;
    }
    case "Delete":
    case "Backspace":
      event.preventDefault();
      return deleteSelection();
    case "ArrowLeft":
    case "ArrowRight":
    case "ArrowUp":
    case "ArrowDown": {
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1;
      if (E.tool === "crop" && E.cropRect) {
        const dx = key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0;
        const dy = key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0;
        E.cropRect = clipRect({ ...E.cropRect, x: clamp(E.cropRect.x + dx, 0, E.baseCanvas.width - E.cropRect.w), y: clamp(E.cropRect.y + dy, 0, E.baseCanvas.height - E.cropRect.h) });
        changed(false);
        return;
      }
      return nudge(key === "ArrowLeft" ? -step : key === "ArrowRight" ? step : 0, key === "ArrowUp" ? -step : key === "ArrowDown" ? step : 0);
    }
    case "[":
    case "]": {
      event.preventDefault();
      const s = styleOf();
      const kinds = styleTargets().kinds;
      if (kinds.some((k) => k === "text" || k === "step")) setStyle("fontSize", clamp(s.fontSize + (key === "]" ? 2 : -2), 6, 600));
      else if (kinds.includes("blur")) setStyle("strength", clamp(s.strength + (key === "]" ? 2 : -2), 2, 200));
      else setStyle("width", clamp(s.width + (key === "]" ? 1 : -1), 0, 200));
      return;
    }
  }
}

export function onKeyUp(event: KeyboardEvent): void {
  event.stopPropagation();
  E.altDown = event.altKey;
  if (event.key === " " && E.spaceDown) {
    E.spaceDown = false;
    setCursor(null);
  }
  if (event.key === "Alt") event.preventDefault();
  if (E.tool === "zoom") setCursor(null);
}

export function onBlur(): void {
  E.spaceDown = false;
  E.altDown = false;
}

// ---------------------------------------------------------------- status

export function refreshStatus(): void {
  E.statusHint.textContent = TOOLS.find((t) => t.id === E.tool)?.hint ?? "";
  const parts: string[] = [];
  if (E.pointer && E.ready) parts.push(`${Math.floor(E.pointer.x)}, ${Math.floor(E.pointer.y)} px`);
  E.statusPointer.textContent = parts.join("  ");
  if (!E.drag) {
    const list = selectedShapes();
    if (E.tool === "crop" && E.cropRect) E.statusInfo.textContent = `crop ${E.cropRect.w} × ${E.cropRect.h}`;
    else if (list.length) {
      const b = union(list.map(boundsOf))!;
      E.statusInfo.textContent = `${list.length} selected · ${Math.round(b.w)} × ${Math.round(b.h)}`;
    } else E.statusInfo.textContent = "";
  }
}

export function initKeys(): void {
  window.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("keyup", onKeyUp, true);
  window.addEventListener("blur", onBlur);
}

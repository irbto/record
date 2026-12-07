// The key binds of the window: every command with its keys. The user can
// change each one. The changes are stored with the interface settings.

export type Command =
  | "home"
  | "audio"
  | "video"
  | "screenshot"
  | "screens"
  | "record"
  | "recordPause"
  | "pause"
  | "clip"
  | "stop"
  | "discard"
  | "activity"
  | "openFolder"
  | "destination"
  | "settings"
  | "keyBinds"
  | "toolSelect"
  | "toolTrim"
  | "toolBlade"
  | "split"
  | "deleteClip"
  | "rippleDelete"
  | "undo"
  | "redo"
  | "cut"
  | "copy"
  | "paste"
  | "selectAll"
  | "insertEdit"
  | "overwriteEdit"
  | "appendEdit"
  | "addMarker"
  | "viewerToggle"
  | "frameBack"
  | "frameForward"
  | "playReverse"
  | "playStop"
  | "playForward"
  | "markIn"
  | "markOut"
  | "goToIn"
  | "goToOut"
  | "clearMarks"
  | "goToStart"
  | "goToEnd"
  | "previousEdit"
  | "nextEdit"
  | "snapping"
  | "keyframe"
  | "previousKeyframe"
  | "nextKeyframe"
  | "zoomIn"
  | "zoomOut"
  | "zoomFit"
  | "zoomSelection"
  | "zoomToggle"
  | ImageCommand;

/** The commands of the image editor. They act only while it is open, so their keys may repeat those of the window. */
export type ImageCommand =
  | "imgSelect"
  | "imgRect"
  | "imgEllipse"
  | "imgLine"
  | "imgArrow"
  | "imgPen"
  | "imgHighlight"
  | "imgText"
  | "imgStep"
  | "imgBlur"
  | "imgCrop"
  | "imgEyedropper"
  | "imgHand"
  | "imgZoom"
  | "imgUndo"
  | "imgRedo"
  | "imgSave"
  | "imgSaveCopy"
  | "imgCopyImage"
  | "imgCut"
  | "imgCopy"
  | "imgPaste"
  | "imgDuplicate"
  | "imgSelectAll"
  | "imgGroup"
  | "imgUngroup"
  | "imgForward"
  | "imgBackward"
  | "imgFront"
  | "imgBack"
  | "imgSwapColors"
  | "imgResetColors"
  | "imgZoomIn"
  | "imgZoomOut"
  | "imgFit"
  | "imgActual";

export type BindGroup = "Window" | "Recording" | "Editor" | "Image";

/** Every command, in the order of the Key binds dialog. */
export const commands: { id: Command; label: string; keys: string; group: BindGroup }[] = [
  { id: "home", label: "Home", keys: "Ctrl+0", group: "Window" },
  { id: "audio", label: "System audio", keys: "Ctrl+1", group: "Window" },
  { id: "video", label: "Screen capture", keys: "Ctrl+2", group: "Window" },
  { id: "screenshot", label: "Screenshot", keys: "Ctrl+3", group: "Window" },
  { id: "screens", label: "Screens menu", keys: "Ctrl+Space", group: "Window" },
  { id: "activity", label: "Activity", keys: "Ctrl+J", group: "Window" },
  { id: "openFolder", label: "Open folder", keys: "Ctrl+O", group: "Window" },
  { id: "destination", label: "Destination", keys: "Ctrl+D", group: "Window" },
  { id: "settings", label: "Settings", keys: "Ctrl+,", group: "Window" },
  { id: "keyBinds", label: "Key binds", keys: "F1", group: "Window" },
  { id: "record", label: "Record", keys: "Ctrl+R", group: "Recording" },
  { id: "recordPause", label: "Record, pause, resume", keys: "Space", group: "Recording" },
  { id: "pause", label: "Pause, resume", keys: "Ctrl+P", group: "Recording" },
  { id: "clip", label: "Clip", keys: "Ctrl+K", group: "Recording" },
  { id: "stop", label: "Save and stop", keys: "Ctrl+S", group: "Recording" },
  { id: "discard", label: "Discard", keys: "Ctrl+Delete", group: "Recording" },
  { id: "toolSelect", label: "Selection tool", keys: "A", group: "Editor" },
  { id: "toolTrim", label: "Trim tool: ripple, roll, slip", keys: "T", group: "Editor" },
  { id: "toolBlade", label: "Blade tool", keys: "B", group: "Editor" },
  { id: "split", label: "Split at playhead", keys: "Ctrl+B", group: "Editor" },
  { id: "deleteClip", label: "Delete clips, leave the gap", keys: "Delete", group: "Editor" },
  { id: "rippleDelete", label: "Ripple delete: close the gap", keys: "Backspace", group: "Editor" },
  { id: "undo", label: "Undo", keys: "Ctrl+Z", group: "Editor" },
  { id: "redo", label: "Redo", keys: "Ctrl+Y", group: "Editor" },
  { id: "cut", label: "Cut clips", keys: "Ctrl+X", group: "Editor" },
  { id: "copy", label: "Copy clips", keys: "Ctrl+C", group: "Editor" },
  { id: "paste", label: "Paste at playhead", keys: "Ctrl+V", group: "Editor" },
  { id: "selectAll", label: "Select all clips", keys: "Ctrl+A", group: "Editor" },
  { id: "insertEdit", label: "Insert at playhead", keys: "F9", group: "Editor" },
  { id: "overwriteEdit", label: "Overwrite at playhead", keys: "F10", group: "Editor" },
  { id: "appendEdit", label: "Append to the end", keys: "Shift+F12", group: "Editor" },
  { id: "addMarker", label: "Add marker", keys: "M", group: "Editor" },
  { id: "viewerToggle", label: "Source or timeline viewer", keys: "Q", group: "Editor" },
  { id: "frameBack", label: "Frame back", keys: "Left", group: "Editor" },
  { id: "frameForward", label: "Frame forward", keys: "Right", group: "Editor" },
  { id: "playReverse", label: "Play reverse, faster", keys: "J", group: "Editor" },
  { id: "playStop", label: "Stop", keys: "K", group: "Editor" },
  { id: "playForward", label: "Play forward, faster", keys: "L", group: "Editor" },
  { id: "markIn", label: "Mark in", keys: "I", group: "Editor" },
  { id: "markOut", label: "Mark out", keys: "O", group: "Editor" },
  { id: "goToIn", label: "Go to in", keys: "Shift+I", group: "Editor" },
  { id: "goToOut", label: "Go to out", keys: "Shift+O", group: "Editor" },
  { id: "clearMarks", label: "Clear in and out", keys: "Alt+X", group: "Editor" },
  { id: "goToStart", label: "Go to start", keys: "Home", group: "Editor" },
  { id: "goToEnd", label: "Go to end", keys: "End", group: "Editor" },
  { id: "previousEdit", label: "Previous edit point", keys: "Up", group: "Editor" },
  { id: "nextEdit", label: "Next edit point", keys: "Down", group: "Editor" },
  { id: "snapping", label: "Snapping", keys: "N", group: "Editor" },
  { id: "keyframe", label: "Add or remove keyframe", keys: "Shift+K", group: "Editor" },
  { id: "previousKeyframe", label: "Previous keyframe", keys: "[", group: "Editor" },
  { id: "nextKeyframe", label: "Next keyframe", keys: "]", group: "Editor" },
  { id: "zoomIn", label: "Zoom in timeline", keys: "=", group: "Editor" },
  { id: "zoomOut", label: "Zoom out timeline", keys: "-", group: "Editor" },
  { id: "zoomFit", label: "Fit timeline", keys: "Shift+Z", group: "Editor" },
  { id: "zoomSelection", label: "Fit the selected clips", keys: "Alt+F", group: "Editor" },
  { id: "zoomToggle", label: "Zoom toggle: the whole project, and back", keys: "Z", group: "Editor" },
  { id: "imgSelect", label: "Select tool", keys: "V", group: "Image" },
  { id: "imgRect", label: "Rectangle tool", keys: "M", group: "Image" },
  { id: "imgEllipse", label: "Ellipse tool", keys: "L", group: "Image" },
  { id: "imgLine", label: "Line tool", keys: "\\", group: "Image" },
  { id: "imgArrow", label: "Arrow tool", keys: "A", group: "Image" },
  { id: "imgPen", label: "Pen tool", keys: "P", group: "Image" },
  { id: "imgHighlight", label: "Highlighter tool", keys: "Y", group: "Image" },
  { id: "imgText", label: "Text tool", keys: "T", group: "Image" },
  { id: "imgStep", label: "Step marker tool", keys: "N", group: "Image" },
  { id: "imgBlur", label: "Redact tool", keys: "R", group: "Image" },
  { id: "imgCrop", label: "Crop tool", keys: "C", group: "Image" },
  { id: "imgEyedropper", label: "Eyedropper tool", keys: "I", group: "Image" },
  { id: "imgHand", label: "Hand tool", keys: "H", group: "Image" },
  { id: "imgZoom", label: "Zoom tool", keys: "Z", group: "Image" },
  { id: "imgUndo", label: "Undo", keys: "Ctrl+Z", group: "Image" },
  { id: "imgRedo", label: "Redo", keys: "Ctrl+Y", group: "Image" },
  { id: "imgSave", label: "Save", keys: "Ctrl+S", group: "Image" },
  { id: "imgSaveCopy", label: "Save as copy", keys: "Ctrl+Shift+S", group: "Image" },
  { id: "imgCopyImage", label: "Copy the picture", keys: "Ctrl+Shift+C", group: "Image" },
  { id: "imgCut", label: "Cut", keys: "Ctrl+X", group: "Image" },
  { id: "imgCopy", label: "Copy", keys: "Ctrl+C", group: "Image" },
  { id: "imgPaste", label: "Paste", keys: "Ctrl+V", group: "Image" },
  { id: "imgDuplicate", label: "Duplicate", keys: "Ctrl+D", group: "Image" },
  { id: "imgSelectAll", label: "Select all", keys: "Ctrl+A", group: "Image" },
  { id: "imgGroup", label: "Group", keys: "Ctrl+G", group: "Image" },
  { id: "imgUngroup", label: "Ungroup", keys: "Ctrl+Shift+G", group: "Image" },
  { id: "imgForward", label: "Bring forward", keys: "Ctrl+]", group: "Image" },
  { id: "imgBackward", label: "Send backward", keys: "Ctrl+[", group: "Image" },
  { id: "imgFront", label: "Bring to front", keys: "Ctrl+Shift+]", group: "Image" },
  { id: "imgBack", label: "Send to back", keys: "Ctrl+Shift+[", group: "Image" },
  { id: "imgSwapColors", label: "Swap stroke and fill", keys: "X", group: "Image" },
  { id: "imgResetColors", label: "Reset colours", keys: "D", group: "Image" },
  { id: "imgZoomIn", label: "Zoom in", keys: "Ctrl+=", group: "Image" },
  { id: "imgZoomOut", label: "Zoom out", keys: "Ctrl+-", group: "Image" },
  { id: "imgFit", label: "Fit to the window", keys: "Ctrl+0", group: "Image" },
  { id: "imgActual", label: "Actual pixels", keys: "Ctrl+1", group: "Image" },
];

/** The image editor binds keys in a scope of its own, apart from the window. */
const imageScope = (command: Command) => commands.find((one) => one.id === command)?.group === "Image";

const named: Record<string, string> = {
  PrintScreen: "PrtSc",
  Space: "Space",
  Comma: ",",
  Period: ".",
  Slash: "/",
  Semicolon: ";",
  Quote: "'",
  BracketLeft: "[",
  BracketRight: "]",
  Backslash: "\\",
  Minus: "-",
  Equal: "=",
  Backquote: "`",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  ArrowUp: "Up",
  ArrowDown: "Down",
  Escape: "Esc",
  Enter: "Enter",
  Tab: "Tab",
  Backspace: "Backspace",
  Delete: "Delete",
  Insert: "Insert",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Pause: "Pause",
  ScrollLock: "ScrollLock",
  NumLock: "NumLock",
  CapsLock: "CapsLock",
  NumpadMultiply: "NumpadMultiply",
  NumpadAdd: "NumpadAdd",
  NumpadSubtract: "NumpadSubtract",
};

/** The names that the program behind the window writes for the keys shown as signs here. */
const signs: Record<string, string> = {
  ",": "comma",
  ".": "period",
  "/": "slash",
  ";": "semicolon",
  "'": "quote",
  "[": "bracketleft",
  "]": "bracketright",
  "\\": "backslash",
  "-": "minus",
  "=": "plus",
  equal: "plus",
  "`": "backquote",
  pgup: "pageup",
  pgdn: "pagedown",
};

/** One spelling for the same keys, to compare a window bind with a global hotkey. */
export function sameKeys(keys: string): string {
  const parts = keys.toLowerCase().split("+");
  const key = parts.pop() ?? "";
  return [...parts, signs[key] ?? key].join("+");
}

/** The name of the key of one event, without modifiers. `null` for a modifier. */
function keyName(event: KeyboardEvent): string | null {
  const code = event.code;
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit\d$/.test(code)) return code.slice(5);
  if (/^Numpad\d$/.test(code)) return code;
  if (/^F\d{1,2}$/.test(code)) return code;
  if (named[code]) return named[code]!;
  const key = event.key;
  if (["Control", "Alt", "Shift", "Meta", "AltGraph", "OS", "Dead", "Unidentified", "Process"].includes(key)) return null;
  if (key === " ") return "Space";
  if (named[key]) return named[key]!;
  return key.length === 1 ? key.toUpperCase() : key || null;
}

/**
 * The keys of one event as text: the modifiers in the order Ctrl, Alt,
 * Shift, Win, then one key. `null` while only modifiers are down.
 */
export function comboOf(event: KeyboardEvent, shift = true): string | null {
  const key = keyName(event);
  if (!key) return null;
  const parts: string[] = [];
  if (event.ctrlKey) parts.push("Ctrl");
  if (event.altKey) parts.push("Alt");
  if (event.shiftKey && shift) parts.push("Shift");
  if (event.metaKey) parts.push("Win");
  parts.push(key);
  return parts.join("+");
}

let changed: Partial<Record<Command, string>> = {};
let byKeys = new Map<string, Command>();
let byImageKeys = new Map<string, Command>();

function index(): void {
  byKeys = new Map(commands.filter((one) => one.group !== "Image").map((command) => [sameKeys(keysOf(command.id)), command.id]));
  byImageKeys = new Map(commands.filter((one) => one.group === "Image").map((command) => [sameKeys(keysOf(command.id)), command.id]));
  // Whatever shows keys (the tooltips of the image editor) takes the new ones.
  if (typeof window !== "undefined") window.dispatchEvent(new Event("record:binds"));
}

/** The image editor command that these keys run, if there is one. */
export function imageCommandFor(keys: string | null): ImageCommand | null {
  return keys ? ((byImageKeys.get(sameKeys(keys)) as ImageCommand | undefined) ?? null) : null;
}

/** The keys of one command as they are now. */
export function keysOf(command: Command): string {
  return changed[command] ?? commands.find((one) => one.id === command)?.keys ?? "";
}

/** The command that these keys run, if there is one. */
export function commandFor(keys: string | null): Command | null {
  return keys ? (byKeys.get(sameKeys(keys)) ?? null) : null;
}

/** The changes from the defaults, as they are stored. */
export function changedBinds(): Partial<Record<Command, string>> {
  return { ...changed };
}

/** Takes stored changes. Unknown names and empty keys are dropped. */
export function setBinds(stored: unknown): void {
  changed = {};
  if (stored && typeof stored === "object") {
    for (const command of commands) {
      const keys = (stored as Record<string, unknown>)[command.id];
      if (typeof keys === "string" && keys && keys !== command.keys) changed[command.id] = keys;
    }
  }
  index();
}

/** Gives one command new keys. Returns the command that has them already, if any. */
export function bind(command: Command, keys: string): Command | null {
  const holder = imageScope(command) ? imageCommandFor(keys) : commandFor(keys);
  if (holder && holder !== command) return holder;
  const standard = commands.find((one) => one.id === command)?.keys;
  if (keys === standard) delete changed[command];
  else changed[command] = keys;
  index();
  return null;
}

/** The keys that mean no keys: a command left without a bind. */
export const NO_KEYS = "None";

/** Gives one command keys without asking who has them: for a swap, or `NO_KEYS` to clear. */
export function setKeys(command: Command, keys: string): void {
  const standard = commands.find((one) => one.id === command)?.keys;
  if (keys === standard) delete changed[command];
  else changed[command] = keys;
  index();
}

index();

// The model of a scene: layers, filters, profiles, and where they are kept.

import { pruneMedia } from "../media";

export type LayerKind = "text" | "image" | "shape" | "gradient" | "camera" | "video" | "browser" | "clock" | "timer" | "countdown" | "capture";

export type FilterKind = "chroma" | "crop" | "color" | "corners" | "shadow";

/** One filter of a source. Lengths are pixels of a 1080 high recording. */
export interface Filter {
  id: string;
  kind: FilterKind;
  on: boolean;
  // Chroma key: the key colour, and similarity, smoothness and spill in percent.
  key?: string;
  similarity?: number;
  smoothness?: number;
  spill?: number;
  // Crop: each side in percent of the source.
  left?: number;
  top?: number;
  right?: number;
  bottom?: number;
  // Colour correction: -100 to 100, the hue in degrees.
  brightness?: number;
  contrast?: number;
  saturation?: number;
  gamma?: number;
  hue?: number;
  // Rounded corners.
  radius?: number;
  // Drop shadow.
  color?: string;
  blur?: number;
  dx?: number;
  dy?: number;
}

export interface GradientStop {
  at: number;
  color: string;
}

export interface Layer {
  id: string;
  kind: LayerKind;
  name: string;
  visible: boolean;
  locked: boolean;
  /** Left, top, width and height as fractions of the output canvas. */
  x: number;
  y: number;
  w: number;
  h: number;
  opacity: number;
  filters?: Filter[];
  // Text, and the clock, timer and countdown.
  text?: string;
  /** Font size as a fraction of the box height. */
  size?: number;
  color?: string;
  bold?: boolean;
  align?: "left" | "center" | "right";
  /** The fill behind a text, or the fill of a shape; empty for none. */
  fill?: string;
  /** How a clock, a timer or a countdown writes its time. */
  format?: string;
  /** The moment a countdown counts to, as local "YYYY-MM-DDTHH:mm". */
  target?: string;
  /** What a countdown shows once it ends. */
  done?: string;
  // Picture and video: `media` is the key of the file in the media store;
  // `src` is the data URL of a picture of an older profile.
  src?: string;
  media?: string;
  mediaName?: string;
  fit?: "contain" | "cover" | "stretch";
  loop?: boolean;
  muted?: boolean;
  // Camera.
  device?: string;
  deviceLabel?: string;
  resolution?: string;
  mirror?: boolean;
  shape?: "rect" | "rounded" | "circle";
  // Web page.
  url?: string;
  pageWidth?: number;
  pageHeight?: number;
  css?: string;
  /** Seconds between reloads; 0 never reloads. */
  refresh?: number;
  /** Hides the page's scroll bars; on unless set to false. */
  hideScrollbars?: boolean;
  // Shape.
  stroke?: string;
  strokeWidth?: number;
  /** Corner radius as a fraction of the box height. */
  radius?: number;
  // Gradient.
  gradient?: "linear" | "radial";
  angle?: number;
  stops?: GradientStop[];
  // The screen (kind `capture`): fits the canvas by itself, letterboxed,
  // until it is moved or resized.
  auto?: boolean;
}

export type Quality = "low" | "standard" | "high" | "max";

export interface Profile {
  id: string;
  name: string;
  fps: number;
  quality: Quality;
  /** The overlays, front first. The screen is not among them; see `screen`. */
  layers: Layer[];
  /**
   * The output canvas in pixels: the size of the recording. A profile from
   * before canvases has none until `settleCanvas` gives it one.
   */
  canvas?: { width: number; height: number };
  /** The display or region as a layer on the canvas, always at the bottom. */
  screen?: Layer;
  /**
   * What a video records on its own besides the screen: windows as video
   * layers (kept by program and title, since a window's handle lasts only
   * while it is open), apps and the microphone as audio tracks.
   */
  split?: SplitChoice;
  /** The scenes; `layers`, `screen` and `split.hidden` are those of the active one. */
  scenes?: Scene[];
  /** The id of the active scene, the program. */
  scene?: string;
  /** The transition between scenes, unless a scene has its own. */
  transition?: Transition;
  /** Global hotkeys that step through the scenes. */
  sceneKeys?: { next?: string; previous?: string };
}

/** The split-out choice of a profile. */
export interface SplitChoice {
  windows: { process: string; title: string }[];
  apps: { exe: string; name: string }[];
  mic: boolean;
  /** Windows hidden from the recording (painted black where they are). */
  hidden?: { process: string; title: string }[];
}

/** The id of the screen layer. */
export const screenId = "capture";

/** A size as the encoder takes it: whole, even, 16 to 8192 pixels a side. */
export const evenSize = (size: { width: number; height: number }) => ({
  width: Math.min(8192, Math.max(16, Math.round(size.width / 2) * 2)),
  height: Math.min(8192, Math.max(16, Math.round(size.height / 2) * 2)),
});

/** The canvas of a profile; 1920 × 1080 until it has one. */
export function canvasOf(one: Profile = profile()): { width: number; height: number } {
  return one.canvas ?? { width: 1920, height: 1080 };
}

/** The screen layer of a profile, made on first use: it fills the canvas. */
export function screenLayer(one: Profile = profile()): Layer {
  one.screen ??= { id: screenId, kind: "capture", name: "Screen", visible: true, locked: false, x: 0, y: 0, w: 1, h: 1, opacity: 1, auto: true };
  return one.screen;
}

/**
 * Where the screen lies on the canvas, as fractions, for a capture of
 * `capture` pixels: fitted and centred while it is automatic, letterboxed
 * when the shapes differ; else where it was put.
 */
export function screenPlace(capture: { width: number; height: number } | null, one: Profile = profile()): { x: number; y: number; w: number; h: number } {
  const layer = screenLayer(one);
  if (!layer.auto || !capture || capture.width < 1 || capture.height < 1) return { x: layer.x, y: layer.y, w: layer.w, h: layer.h };
  const c = canvasOf(one);
  const scale = Math.min(c.width / capture.width, c.height / capture.height);
  const w = Math.round(capture.width * scale) / c.width;
  const h = Math.round(capture.height * scale) / c.height;
  return { x: (1 - w) / 2, y: (1 - h) / 2, w, h };
}

/**
 * Gives every profile from before canvases its canvas, once the sizes are
 * known. One with layers takes the size of what it recorded, `record`, so
 * the screen fills it exactly and every layer stays where it was on the
 * picture; an empty one takes the display. True when anything changed.
 */
export function settleCanvas(record: { width: number; height: number } | null, display: { width: number; height: number } | null): boolean {
  let changed = false;
  for (const one of scene.profiles) {
    if (one.canvas) continue;
    const from = one.layers.length ? (record ?? display) : (display ?? record);
    if (!from) continue;
    one.canvas = evenSize(from);
    screenLayer(one);
    changed = true;
  }
  if (changed) save();
  return changed;
}

export const qualities: { id: Quality; label: string; bitrate: number }[] = [
  { id: "low", label: "Low", bitrate: 8_000_000 },
  { id: "standard", label: "Standard", bitrate: 20_000_000 },
  { id: "high", label: "High", bitrate: 40_000_000 },
  { id: "max", label: "Max", bitrate: 80_000_000 },
];

export const bitrateOf = (profile: Profile) => (qualities.find((one) => one.id === profile.quality) ?? qualities[1]!).bitrate;

const key = "record.profiles";
export const id = () => Math.random().toString(36).slice(2, 10);

export const scene = {
  profiles: [] as Profile[],
  current: "",
  /** The layer picked in the list or on the viewer. */
  selected: "",
};

function fresh(name: string): Profile {
  return { id: id(), name, fps: 60, quality: "standard", layers: [] };
}

export function load(): void {
  try {
    const saved = JSON.parse(localStorage.getItem(key) ?? "null") as { profiles?: Profile[]; current?: string } | null;
    if (saved?.profiles?.length) {
      scene.profiles = saved.profiles.map((one) => ({ ...fresh(one.name), ...one, layers: Array.isArray(one.layers) ? one.layers : [] }));
      scene.current = saved.current ?? "";
    }
  } catch {
    // A broken store starts over.
  }
  if (!scene.profiles.length) scene.profiles = [fresh("Default")];
  if (!scene.profiles.some((one) => one.id === scene.current)) scene.current = scene.profiles[0]!.id;
  for (const one of scene.profiles) loadWorking(one);
  // Files that no layer uses any more leave the media store.
  void pruneMedia(new Set(scene.profiles.flatMap((one) => (one.scenes ?? []).flatMap((s) => s.layers).concat(one.layers).map((layer) => layer.media ?? "").filter(Boolean))));
}

let saveTimer = 0;
/** Keeps the profiles; a burst of changes saves once. */
export function save(): void {
  window.clearTimeout(saveTimer);
  saveTimer = window.setTimeout(() => {
    try {
      for (const one of scene.profiles) stashScene(one);
      localStorage.setItem(key, JSON.stringify({ profiles: scene.profiles, current: scene.current }));
    } catch {
      // Too large or blocked: the scene still works for this session.
    }
  }, 250);
}

export function profile(): Profile {
  return scene.profiles.find((one) => one.id === scene.current) ?? scene.profiles[0]!;
}

/** The picked layer: an overlay, or the screen. */
export function selectedLayer(): Layer | null {
  if (scene.selected === screenId) return screenLayer();
  return profile().layers.find((one) => one.id === scene.selected) ?? null;
}

export function addProfile(copyOf?: Profile): Profile {
  const names = new Set(scene.profiles.map((one) => one.name));
  let name = copyOf ? `${copyOf.name} copy` : "Profile";
  for (let n = 2; names.has(name); n++) name = copyOf ? `${copyOf.name} copy ${n}` : `Profile ${n}`;
  if (copyOf) stashScene(copyOf);
  const made: Profile = copyOf ? { ...structuredClone(copyOf), id: id(), name } : fresh(name);
  for (const s of made.scenes ?? []) {
    s.hotkey = undefined;
    for (const layer of s.layers) layer.id = id();
  }
  made.sceneKeys = undefined;
  loadWorking(made);
  scene.profiles.push(made);
  scene.current = made.id;
  scene.selected = "";
  save();
  return made;
}

export function removeProfile(): void {
  if (scene.profiles.length < 2) return;
  scene.profiles = scene.profiles.filter((one) => one.id !== scene.current);
  scene.current = scene.profiles[0]!.id;
  scene.selected = "";
  save();
}

// ---- Scenes. ----

export type TransitionKind = "cut" | "fade" | "slideLeft" | "slideRight" | "zoom";

export interface Transition {
  kind: TransitionKind;
  /** Milliseconds; a cut takes none. */
  ms: number;
}

export const transitionKinds: { id: TransitionKind; label: string }[] = [
  { id: "cut", label: "Cut" },
  { id: "fade", label: "Fade" },
  { id: "slideLeft", label: "Slide left" },
  { id: "slideRight", label: "Slide right" },
  { id: "zoom", label: "Zoom" },
];

export const defaultTransition: Transition = { kind: "fade", ms: 300 };

/** The part of the desktop a scene captures; none follows the chosen display. */
export interface SceneCapture {
  useRegion: boolean;
  region: { left: number; top: number; width: number; height: number } | null;
}

/**
 * One scene of a profile: its overlays, its screen layer, the capture area
 * and the windows it hides. Canvas, frame rate, quality and the split-out
 * windows and audio stay with the profile.
 */
export interface Scene {
  id: string;
  name: string;
  layers: Layer[];
  screen?: Layer;
  hidden?: { process: string; title: string }[];
  capture?: SceneCapture;
  /** Overrides the profile's transition into this scene. */
  transition?: Transition;
  /** A global hotkey that makes this scene the program. */
  hotkey?: string;
}

/**
 * Gives a profile its scenes: one from before scenes gets "Scene 1" with
 * the layers, screen and hidden windows it had. The profile's own `layers`,
 * `screen` and `split.hidden` stay the working copy of the active scene.
 */
export function ensureScenes(one: Profile): Scene[] {
  if (!one.scenes?.length) {
    one.scenes = [{ id: id(), name: "Scene 1", layers: one.layers, screen: one.screen, hidden: one.split?.hidden }];
    one.scene = one.scenes[0]!.id;
  }
  if (!one.scenes.some((s) => s.id === one.scene)) one.scene = one.scenes[0]!.id;
  return one.scenes;
}

/** Makes the active scene the working copy of the profile. */
function loadWorking(one: Profile): void {
  const list = ensureScenes(one);
  const active = list.find((s) => s.id === one.scene) ?? list[0]!;
  one.layers = Array.isArray(active.layers) ? active.layers : [];
  one.screen = active.screen;
  if (one.split) one.split.hidden = active.hidden;
  else if (active.hidden?.length) one.split = { windows: [], apps: [], mic: false, hidden: active.hidden };
}

/** Writes the working copy back into the active scene. */
export function stashScene(one: Profile = profile()): void {
  const active = ensureScenes(one).find((s) => s.id === one.scene);
  if (!active) return;
  active.layers = one.layers;
  active.screen = one.screen;
  active.hidden = one.split?.hidden;
}

/** The active scene of a profile. */
export function activeScene(one: Profile = profile()): Scene {
  const list = ensureScenes(one);
  return list.find((s) => s.id === one.scene) ?? list[0]!;
}

/** Makes another scene the working copy. */
export function activateScene(sceneId: string, one: Profile = profile()): Scene | null {
  const list = ensureScenes(one);
  const next = list.find((s) => s.id === sceneId);
  if (!next) return null;
  stashScene(one);
  one.scene = next.id;
  loadWorking(one);
  scene.selected = "";
  save();
  return next;
}

/** The transition into a scene: its own, or the profile's. */
export function transitionInto(target: Scene, one: Profile = profile()): Transition {
  return target.transition ?? one.transition ?? defaultTransition;
}

/**
 * Runs `draw` with another scene as the working copy, then puts the active
 * one back; for thumbnails. `draw` must not wait.
 */
export function withScene<T>(sceneId: string, draw: () => T, one: Profile = profile()): T {
  if (sceneId === one.scene) return draw();
  stashScene(one);
  const keep = one.scene;
  one.scene = sceneId;
  loadWorking(one);
  try {
    return draw();
  } finally {
    one.scene = keep;
    loadWorking(one);
  }
}

export function addScene(copyOf?: Scene, one: Profile = profile()): Scene {
  stashScene(one);
  const list = ensureScenes(one);
  const names = new Set(list.map((s) => s.name));
  let name = copyOf ? `${copyOf.name} copy` : `Scene ${list.length + 1}`;
  for (let n = 2; names.has(name); n++) name = copyOf ? `${copyOf.name} copy ${n}` : `Scene ${list.length + n}`;
  const made: Scene = copyOf ? { ...structuredClone(copyOf), id: id(), name, hotkey: undefined } : { id: id(), name, layers: [] };
  for (const layer of made.layers) layer.id = id();
  const at = copyOf ? list.indexOf(copyOf) + 1 : list.length;
  list.splice(at, 0, made);
  save();
  return made;
}

export function removeScene(sceneId: string, one: Profile = profile()): boolean {
  const list = ensureScenes(one);
  if (list.length < 2) return false;
  stashScene(one);
  one.scenes = list.filter((s) => s.id !== sceneId);
  if (one.scene === sceneId) one.scene = one.scenes[0]!.id;
  loadWorking(one);
  save();
  return true;
}

/** Moves a scene to `to` in the list. */
export function moveScene(sceneId: string, to: number, one: Profile = profile()): void {
  const list = ensureScenes(one);
  const from = list.findIndex((s) => s.id === sceneId);
  if (from < 0) return;
  const [moved] = list.splice(from, 1);
  list.splice(Math.max(0, Math.min(list.length, to)), 0, moved!);
  save();
}

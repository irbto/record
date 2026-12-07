import type { ParamValues } from "./audio-effects";
// The values that cross between the engines and the interface. Each type
// mirrors one type of `src/payload.rs`.

export type Mode = "audio" | "video" | "screenshot";
export type Recorder = "audio" | "video";

/** A part of the desktop, in desktop pixels. */
export interface Region {
  left: number;
  top: number;
  width: number;
  height: number;
}

/** The output canvas of a video recording, and where the display or region lands on it, in canvas pixels. */
export interface OutputCanvas {
  width: number;
  height: number;
  screen: Region;
}

/** The end of one recording. `discarded` is true when nothing was kept. */
export interface Stopped {
  kind: "stopped";
  file: string | null;
  path: string | null;
  error: string | null;
  discarded: boolean;
}
export type Route = "home" | Mode;
export type CaptureKind = "region" | "fullscreen" | "window" | "monitor" | "last";

export type SoundUpdate =
  | { kind: "starting"; path: string; countdown: number }
  | { kind: "countdown"; seconds: number }
  | { kind: "started"; sampleRate: number; bitrate: number }
  | { kind: "block"; left: [number, number]; right: [number, number]; seconds: number; bands: number[] }
  | { kind: "finalizing" }
  | ({ kind: "saved" } & Save)
  | { kind: "notice"; text: string }
  | Stopped;

/** One finished file of an audio session: a part or a named clip. */
export interface Save {
  name: string;
  path: string;
  clip: boolean;
  seconds: number;
  editable: boolean;
}

/** The shape of one audio clip: the extent of each column. */
export interface ClipShape {
  left: [number, number][];
  right: [number, number][];
  seconds: number;
}

/** One video that is open in the editor. */
export interface VideoInfo {
  name: string;
  path: string;
  width: number;
  height: number;
  fps: number;
  frames: number;
}

/** The edit of a video. Times are in seconds, crops in pixels. */
export interface VideoEdit {
  startFrame: number;
  endFrame: number;
  audioFadeIn: number;
  audioFadeOut: number;
  videoFadeIn: number;
  videoFadeOut: number;
  cropLeft: number;
  cropRight: number;
  cropTop: number;
  cropBottom: number;
  /** Keyframes of the picture level: seconds from the range start, level 0 to 1. */
  opacity: [number, number][];
  /** Keyframes of the audio level, in the same form. */
  volume: [number, number][];
}

// ---- The video project: a timeline of clips from many files, as an editor
// of a finishing suite keeps it. Mirrors `src/timeline.rs`. Frames count at
// the sequence rate; source in and out points are in seconds, so a source of
// any frame rate fits.

/** One file the project can use. */
export interface MediaItem {
  path: string;
  name: string;
  kind: "video" | "audio" | "image";
  seconds: number;
  width: number;
  height: number;
  fps: number;
  hasAudio: boolean;
  sizeBytes: number;
  modifiedMs: number;
  /** The folder of the project it was found in. */
  folder: string;
  /** A split manifest lies beside it: window layers and own audio tracks. */
  split?: boolean;
}

/** Picture in picture: where a clip sits in the frame, as fractions of it. */
export interface ClipTransform {
  x: number;
  y: number;
  scale: number;
  /** Degrees, clockwise in the frame. */
  rotation: number;
  /**
   * 3D turns in degrees, about the clip's centre: `rotateX` tilts the top
   * away (positive), `rotateY` turns the right side away (positive). They are
   * seen through a camera whose distance is `perspective` frame widths
   * (default 2; larger is flatter). Applied after rotation and scale.
   */
  rotateX?: number;
  rotateY?: number;
  perspective?: number;
}

/**
 * A mask of a clip: a shape that keeps (or, inverted, removes) part of its
 * picture. Points are fractions of the clip's source picture (0 to 1, before
 * crop), so a mask moves and turns with the clip.
 */
export interface ClipMask {
  id: string;
  name: string;
  /** A rectangle or an ellipse takes two points, its opposite corners. A path takes three or more, joined by straight lines. */
  shape: "rectangle" | "ellipse" | "path";
  points: [number, number][];
  /** The shape over time: seconds from the clip start to points, linear between keys. Every key has as many points as `points`. */
  keys?: { t: number; points: [number, number][]; ease?: Ease }[];
  /** Soft edge in pixels of the exported frame. */
  feather: number;
  invert: boolean;
  /** 0 to 1. */
  opacity: number;
  /** How the mask joins the ones above it in the list: the first mask always adds. */
  mode: "add" | "subtract" | "intersect";
  enabled: boolean;
}

/**
 * How a value travels from one keyframe to the next, set on the first of the
 * two (u runs 0 to 1 between them, the value is a + (b - a) * f(u)):
 * - "linear": f(u) = u.
 * - "easeIn": starts slowly, f(u) = u * u.
 * - "easeOut": ends slowly, f(u) = 1 - (1 - u) * (1 - u).
 * - "easeInOut": slow at both ends, f(u) = u * u * (3 - 2 * u).
 * - "hold": stays at this key's value until the next key, then takes that one at once, f(u) = 0.
 * Missing means "linear". Before the first key and after the last, the value holds.
 */
export type Ease = "linear" | "easeIn" | "easeOut" | "easeInOut" | "hold";

/** One keyframe: a time, a value, and how it travels to the next key. */
export type Key = [number, number] | [number, number, Ease];

/** The properties of a clip that take keyframes besides opacity and volume. */
export type KeyedProperty = "x" | "y" | "scale" | "rotation" | "rotateX" | "rotateY" | "perspective" | "cropLeft" | "cropRight" | "cropTop" | "cropBottom";

/** One clip on a track. */
export interface TimelineClip {
  id: string;
  source: string;
  /** The first frame on the timeline. */
  start: number;
  /** Seconds into the source where the clip begins and ends (end exclusive). */
  inSeconds: number;
  outSeconds: number;
  /** A video clip and its audio share a link, and move together. */
  link?: string;
  enabled: boolean;
  /** 1 is normal speed. */
  speed: number;
  cropLeft: number;
  cropRight: number;
  cropTop: number;
  cropBottom: number;
  /** Fades in seconds. */
  fadeIn: number;
  fadeOut: number;
  /** Keyframes: seconds from the clip start, level 0 to 1, each with its ease. */
  opacity: Key[];
  volume: Key[];
  transform: ClipTransform;
  /**
   * Keyframes of the picture: seconds from the clip start to a value, eased
   * between keys by each key's `Ease`. A property with keys takes them instead of its plain value
   * above (`transform.x` and so on, or the crop sides in source pixels).
   */
  keys?: Partial<Record<KeyedProperty, Key[]>>;
  /** Masks, in order; none means the whole picture shows. */
  masks?: ClipMask[];
  /** A transition from the clip before on the same track. */
  transitionIn?: { kind: "crossfade" | "dipToBlack"; seconds: number };
}

export interface TimelineTrack {
  id: string;
  kind: "video" | "audio";
  name: string;
  muted: boolean;
  locked: boolean;
  /** Video: hides the track. Audio: solo. */
  hidden: boolean;
  solo: boolean;
  clips: TimelineClip[];
}

export interface VideoProject {
  version: 1;
  name: string;
  /** Folders whose media the project shows, besides the recordings folder. */
  folders: string[];
  /** Folders and subfolders the media pool leaves out of "All media" and search; they stay in the project. */
  hiddenFolders?: string[];
  width: number;
  height: number;
  fps: number;
  /** Video tracks draw top over bottom: V2 over V1. Then the audio tracks. */
  tracks: TimelineTrack[];
  markers: { frame: number; name: string; color: string }[];
}

/** What an export makes. Mirrors `ExportOptions` in `src/timeline.rs`. */
export interface ExportOptions {
  /** Picture size in pixels; made even. */
  width: number;
  height: number;
  /** Frames per second of the file; timeline frames map to it by time. */
  fps: number;
  /** H.264 bits per second. */
  videoBitrate: number;
  /** AAC bits per second; the nearest of 96, 128, 160 or 192 kbps. */
  audioBitrate: number;
  /** Clips at the default place: "fit" shows all with bars, "fill" covers the frame and cuts the sides. */
  fit: "fit" | "fill";
  /** Part of the timeline in project frames, the end exclusive. */
  range?: { startFrame: number; endFrame: number };
  /** The largest file allowed: the bit rate fits it, and an export over it encodes once more. */
  maxBytes?: number;
}

export type EditUpdate =
  | { kind: "stage"; name: string }
  | { kind: "progress"; done: number; total: number }
  | { kind: "done"; info: VideoInfo | null; error: string | null };

export type VideoUpdate =
  | { kind: "starting"; path: string; countdown: number; monitor: number; region: Region | null }
  | { kind: "countdown"; seconds: number }
  | { kind: "started"; width: number; height: number; fps: number }
  /** The shape of the newest audio block, as the audio recorder's "block". */
  | { kind: "block"; left: [number, number]; right: [number, number]; seconds: number }
  | { kind: "finalizing" }
  | { kind: "notice"; text: string }
  | Stopped;

export type HotkeyId = "region" | "fullscreen" | "window" | "videoRegion" | "videoFullscreen";

/** One global hotkey: what the user wants and what Windows gave. */
export interface HotkeyInfo {
  id: HotkeyId;
  label: string;
  keys: string;
  enabled: boolean;
  registered: boolean;
}

export type ShotUpdate =
  | { kind: "capturing" }
  | {
      kind: "finished";
      file: string | null;
      path: string | null;
      width: number;
      height: number;
      url: string | null;
      copied: boolean;
      hdrNits: number | null;
      error: string | null;
    }
  | { kind: "cancelled" }
  | { kind: "failed"; error: string }
  | { kind: "auto"; active: boolean };

export interface Monitor {
  index: number;
  width: number;
  height: number;
  primary: boolean;
  left: number;
  top: number;
}

export interface FileEntry {
  name: string;
  path: string;
  ageSeconds: number;
  /** Unix time in milliseconds. */
  modifiedMs: number;
  sizeBytes: number;
}

export interface Destination {
  id: string;
  name: string;
  note: string;
  keyLabel: string | null;
  keySource: string;
}

export interface Snapshot {
  copy: boolean;
  save: boolean;
  upload: boolean;
  destination: string | null;
  destinations: Destination[];
  folder: string;
  format: string;
  formats: string[];
  closeToTray: boolean;
  audioFolder: string;
  videoFolder: string;
  delaySeconds: number;
  intervalSeconds: number;
  primaryMonitor: boolean;
  sdrWhiteNits: number | null;
  autostart: boolean;
  hotkeys: HotkeyInfo[];
  /** Seconds that a recording waits before it starts. 0 starts at once. */
  countdownSeconds: number;
  /** The modes that record now. */
  running: Recorder[];
  autoActive: boolean;
  engineError: string | null;
  version: string;
  /** Id of the audio recorder's device; null is the default output (loopback). */
  audioDevice?: string | null;
}

export type Flag = "copy" | "save" | "upload" | "primaryMonitor" | "autostart" | "closeToTray";
export type Setting = "folder" | "format" | "delaySeconds" | "intervalSeconds" | "sdrWhiteNits" | "countdownSeconds";

/** One scene as the recorder takes it. Mirrors `ScenePayload` of `src/scenes.rs`. */
export interface ScenePayload {
  /** The scene's id, to switch to it when the recorder has it ready. */
  id?: string;
  /** Only a ready scene switches; a miss answers `miss` and changes nothing. */
  cachedOnly?: boolean;
  name: string;
  /** Where the capture lands on the canvas, in canvas pixels. */
  screen: Region | null;
  /** The captured part of the desktop; null keeps the recording's. */
  region: Region | null;
  hidden: { hwnd: number; title: string; process: string }[];
  transition: "cut" | "fade" | "slideLeft" | "slideRight" | "zoom";
  durationMs: number;
}

export interface SceneKeyState {
  id: string;
  registered: boolean;
  error: string | null;
}

export interface Events {
  /** A global scene hotkey was pressed: a scene id, `next` or `previous`. */
  "scene-hotkey": string;
  /** A global scene hotkey switched the recording itself, at once; the interface follows. */
  "scene-switched": { id: string };
  sound: SoundUpdate;
  video: VideoUpdate;
  shots: ShotUpdate;
  hotkeys: HotkeyInfo[];
  edit: EditUpdate;
  played: null;
  timelinePlayed: null;
  closing: null;
  drop: string[];
  mixer: MixerUpdate;
  /** The audio editor's playhead, about 30 times a second while playing, from the output clock. */
  audioPlayhead: { seconds: number };
  /** Seconds of a track's processed waveform (after its chain) that are ready. */
  audioRendered: { track: number; from: number; to: number };
  /** Playback ran dry because the effect chains could not keep up; `load` is the share of the buffer time spent rendering. */
  audioUnderrun: { count: number; load: number };
  /** The route that each open window shows, by window label. */
  windows: Record<string, WindowView>;
  /** The open window of a screen is asked to show it again, and maybe to start recording. */
  screenShow: { label: string; route: Mode; start: boolean };
  /**
   * A window saved the video project: the others that show the same file load
   * it again. `sender` tells the saving window from the rest (every window
   * of the browser preview has the label "main").
   */
  projectSaved: { path: string; sender: string; modifiedMs: number };
}

/** What one open window shows. Mirrors `WindowView` of `src/screens.rs`. */
export interface WindowView {
  route: Route;
  /** The name of what is open: a file, a project. Empty when nothing is. */
  name: string;
  path: string;
  /** A few words more, such as how much media a project holds. */
  detail: string;
}

/** This window's label and what each open window shows. Mirrors `WindowInfo` of `src/screens.rs`. */
export interface WindowInfo {
  label: string;
  views: Record<string, WindowView>;
}

/** One track of the audio editor. Mirrors `AudioTrackInfo` of `src/audio_editing.rs`. */
export interface AudioTrackInfo {
  id: number;
  name: string;
  /** 1 for mono, 2 for stereo. */
  channels: number;
  frames: number;
  mute: boolean;
  solo: boolean;
  gainDb: number;
  /** Balance from -1 (left) to 1 (right). */
  pan: number;
  /** "audio" for a wave track, "label" for a track of text labels. */
  type?: "audio" | "label";
  /** The labels of a label track, in frames. */
  labels?: AudioLabel[];
  /** Points of the volume envelope; empty means a flat 1. */
  envelope?: EnvelopePoint[];
  /** The live effect chain of the track, in order, applied as it plays and when it saves. */
  effects?: TrackEffect[];
}

/**
 * One effect in a track's chain: an effect of the catalogue (`audio-effects.ts`)
 * with its settings, which any number parameter can animate over time.
 */
export interface TrackEffect {
  id: string;
  /** The catalogue id, e.g. "reverb". Only effects whose mode is "live". */
  effect: string;
  enabled: boolean;
  /** The plain values; a parameter with automation takes it instead. */
  params: ParamValues;
  /** Keyframes per number parameter: [seconds from the project start, value], linear between, held outside. */
  automation?: Record<string, Key[]>;
  /** 0 to 1: the share of the effect in the output (dry/wet), also automatable as "mix". */
  mix: number;
  /** Where on the timeline the effect works, in seconds; outside it the sound passes untouched. Missing: the whole track. */
  range?: { start: number; end: number };
}

/** A text label on a label track, from start to end in frames. */
export interface AudioLabel {
  start: number;
  end: number;
  text: string;
}

/** A point of a volume envelope: a frame and a linear gain from 0 to 4. */
export interface EnvelopePoint {
  frame: number;
  gain: number;
  /** How the gain travels to the next point; missing means linear. */
  ease?: Ease;
}

/** One version of the audio document. */
export interface AudioVersion {
  id: string;
  name: string;
  createdMs: number;
  current: boolean;
  /** Undo steps in its history. */
  steps: number;
}

/** What an analyser found: lines to show, and optionally a plot or marks. */
export interface AudioAnalysis {
  title: string;
  lines: { label: string; value: string }[];
  /** A curve to plot, such as a spectrum: x in Hz, y in dB. */
  plot?: { x: number; y: number }[];
  /** Places in frames to mark, such as clipping or beats. */
  marks?: number[];
}

/** What one source of the audio mixer captures. */
export type AudioSourceKind = "output" | "input" | "app" | "exceptApp";

/** One source of the audio mixer: a device, an application, or everything but one application. */
export interface AudioSource {
  id: string;
  kind: AudioSourceKind;
  /** Endpoint id of a device (null: the default device of its kind), or the exe name of an application. */
  target: string | null;
  name: string;
  /** Fader in dB, -60 (silence) to +12. */
  gainDb: number;
  muted: boolean;
  solo: boolean;
  /** Balance, -1 left to 1 right. */
  pan: number;
  /** Also writes this source alone to its own file. */
  ownTrack: boolean;
  /** Insert effects, run live after the fader and before pan; recordings carry them. */
  effects?: TrackEffect[];
}

/** The sources of the next recordings, audio and video alike. */
export interface AudioMix {
  sources: AudioSource[];
  /** Sent by the program: whether Windows can capture one application (Windows 10 2004+). */
  appCapture?: boolean;
  osBuild?: number;
}

/** A program with an audio session. */
export interface AudioApp {
  pid: number;
  name: string;
  /** The executable file name; the mix stores this. */
  exe: string;
  playing: boolean;
  title: string | null;
}

/** The level of one mixer source, or of the whole mix (id "master"), after its fader. */
export interface MixerLevel {
  id: string;
  peak: [number, number];
  rms: [number, number];
}

/** One own-track file of a finished recording. */
export interface MixerTrack {
  sourceId: string;
  name: string;
  path: string;
  seconds: number;
}

/** The mixer event: meters about 30 times each second, and the own tracks after a recording. */
export type MixerUpdate =
  | { kind: "levels"; mode: "monitor" | "audio" | "video"; levels: MixerLevel[] }
  | { kind: "tracks"; mode: "audio" | "video"; tracks: MixerTrack[] };

/** An audio device the recorder can take sound from. */
export interface AudioDevice {
  id: string;
  name: string;
  /** "output": what a device plays (loopback). "input": a microphone or line in. */
  kind: "output" | "input";
  isDefault: boolean;
  channels: number;
  sampleRate: number;
}

/** The document of the audio editor. */
export interface AudioDocInfo {
  path: string;
  name: string;
  sampleRate: number;
  frames: number;
  tracks: AudioTrackInfo[];
  dirty: boolean;
  /** Name of the edit that undo takes back. */
  undo: string | null;
  redo: string | null;
  /** Length of the clipboard in frames. */
  clipboard: number;
  /** The tracks that the last edit made. */
  made: number[];
}

export type FadeCurve = "linear" | "equalPower";

/** A range of tracks for an edit of the audio editor, in frames, end exclusive. */
export interface AudioSpan {
  tracks: number[];
  start: number;
  end: number;
}

export type AudioEdit =
  | ({ kind: "cut" | "copy" | "paste" | "delete" | "silence" | "trim" | "duplicate" | "reverse" } & AudioSpan)
  | ({ kind: "gain"; db: number } & AudioSpan)
  | ({ kind: "normalize"; db?: number } & AudioSpan)
  | ({ kind: "fadeIn" | "fadeOut"; curve: FadeCurve } & AudioSpan)
  | { kind: "splitStereo"; track: number; mode: "leftRight" | "midSide" }
  | { kind: "deleteTrack"; track: number }
  | { kind: "setTrack"; track: number; name?: string; mute?: boolean; solo?: boolean; gainDb?: number; pan?: number }
  | { kind: "undo" }
  | { kind: "redo" }
  // Effects and generators of the catalogue in `audio-effects.ts`; ids and parameter keys match the engine.
  | ({ kind: "effect"; effect: string; params: ParamValues; spectral?: { low: number; high: number } } & AudioSpan)
  /** Writes a generator into a track at a frame (replacing `frames` frames when set), or into a new track when `track` is null. */
  | { kind: "generate"; generator: string; params: ParamValues; track: number | null; at: number; frames?: number }
  | { kind: "addTrack"; type: "mono" | "stereo" | "label"; name?: string }
  /** Decodes a file into a new track (null), or inserts it into a track at a frame. Used to record into the workspace. */
  /**
   * `mode` "insert" (the default) pushes later audio along; "overwrite" replaces
   * the audio under the new take and, where the take ends inside old audio,
   * crossfades back into it over `crossfadeMs` (default 30).
   */
  | { kind: "importFile"; path: string; track: number | null; at: number; mode?: "insert" | "overwrite"; crossfadeMs?: number }
  | { kind: "mixDown"; tracks: number[]; to: "stereo" | "mono"; replace: boolean }
  | { kind: "alignTracks"; tracks: number[]; mode: "zero" | "cursor" | "end" | "together"; at?: number }
  | { kind: "moveTrack"; track: number; to: number }
  | { kind: "setEnvelope"; track: number; points: EnvelopePoint[] }
  /** The pencil: writes samples of one channel from a frame. */
  | { kind: "drawSamples"; track: number; channel: number; start: number; samples: number[] }
  | { kind: "setLabels"; track: number; labels: AudioLabel[] }
  /** Splits a track at a frame into two tracks. */
  | { kind: "splitNew"; track: number; at: number }
  /** Replaces the effect chain of a track: one undo step. */
  | { kind: "setEffects"; track: number; effects: TrackEffect[]; name?: string };

/** One live rectangle of the scene overlay, in pixels of the recorded area. */
export interface OverlayPatch {
  slot: number;
  seq: number;
  x: number;
  y: number;
  width: number;
  height: number;
  frameWidth: number;
  frameHeight: number;
  /** Straight-alpha RGBA, row by row; empty clears the slot. */
  rgba: Uint8Array;
}

/** Everything the interface asks of the program behind it. */
export interface Bridge {
  /** True when a simulation stands in for the engines. */
  readonly demo: boolean;
  /** The label of this window: `main`, or `screen-audio` and the like. */
  readonly windowLabel: string;
  snapshot(): Promise<Snapshot>;
  setFlag(name: Flag, value: boolean): Promise<Snapshot>;
  setSetting(name: Setting, value: string): Promise<Snapshot>;
  selectDestination(id: string | null): Promise<Snapshot>;
  saveKey(id: string, key: string): Promise<Snapshot>;
  importUploader(path: string): Promise<Snapshot>;
  capture(mode: CaptureKind, delayed: boolean): Promise<void>;
  toggleAuto(): Promise<void>;
  monitors(): Promise<Monitor[]>;
  /**
   * Starts one mode. The answer is the path of the file or the session folder.
   * For audio, `sources` records only those mixer sources (by id) for this one
   * recording, with their current levels; the saved mix does not change.
   * For video, `captureCursor` (default true) draws the mouse pointer into the recording.
   */
  startRecording(mode: Recorder, options?: { monitor?: number; fps?: number; region?: Region | null; sources?: string[]; captureCursor?: boolean; canvas?: OutputCanvas | null; split?: SplitRequest | null }): Promise<string>;
  /** The open windows and the programs with sound that a video can split out. */
  splitSources(): Promise<SplitSources>;
  /** The tracks a split recording adds to a project of this size, or null for a plain one. */
  splitImport(path: string, width: number, height: number): Promise<SplitImport | null>;
  /** Saves and stops. During a countdown this cancels the start. */
  stopRecording(mode: Recorder): Promise<void>;
  setPaused(mode: Recorder, paused: boolean): Promise<boolean>;
  /** Stops and deletes everything that this recording wrote. */
  discardRecording(mode: Recorder): Promise<void>;
  /** The region selector of the desktop. `null` means cancelled. */
  selectRegion(): Promise<Region | null>;
  setHotkey(id: HotkeyId, keys: string): Promise<Snapshot>;
  setHotkeyEnabled(id: HotkeyId, enabled: boolean): Promise<Snapshot>;
  /** The JSON text that the interface stored. */
  uiSettings(): Promise<string>;
  setUiSettings(json: string): Promise<void>;
  /** A small picture of one listed file. */
  thumbnail(path: string, edge: number): Promise<Blob>;
  /** Moves one listed file to the Recycle Bin. */
  deleteFile(path: string): Promise<void>;
  /** A small picture of one monitor as it looks now. */
  monitorPreview(monitor: Region): Promise<Blob>;
  files(mode: Mode): Promise<FileEntry[]>;
  /** The bytes of one screenshot, or `null` when a stand-in is drawn. */
  picture(path: string): Promise<Blob | null>;
  reveal(path: string): Promise<void>;
  openFile(path: string): Promise<void>;
  openFolder(mode: Mode): Promise<void>;
  copyPicture(path: string): Promise<void>;
  /**
   * Writes an edited screenshot in the format of the file, over it or to a
   * new `-edited` copy beside it. `rgb` holds packed RGB pixels. Answers the
   * path that was written.
   */
  savePicture(path: string, rgb: Uint8Array, width: number, height: number, copy: boolean): Promise<string>;
  /** Sets the layers drawn into the next video recording, as a PNG (null for none), and its bit rate. */
  /** `dynamic` is the number of live patch slots the recording takes; 0 for none. */
  setVideoScene(png: Uint8Array | null, bitrate: number, dynamic?: number): Promise<void>;
  /**
   * Makes a scene the program. While a video records: `cached` when the
   * recorder had the scene ready (by `id`) and takes it at its next frame;
   * `miss` when it did not and `cachedOnly` was set; `sent` when the layout
   * went with the overlay set last by `setVideoScene`. `idle` otherwise: the
   * next recording starts on it.
   */
  switchVideoScene(scene: ScenePayload): Promise<"idle" | "cached" | "miss" | "sent">;
  /**
   * Makes one scene ready in the running recording: its still picture (PNG at
   * canvas size, null for none), live slots and layout, under its content
   * hash. Answers `kept`, `same`, `overBudget` or `idle`.
   */
  cacheVideoScene(id: string, hash: string, png: Uint8Array | null, dynamic: number, layout: ScenePayload): Promise<"kept" | "same" | "overBudget" | "idle">;
  /** The order of the scenes and the program scene, for hotkeys; scenes left out are forgotten. */
  arrangeVideoScenes(order: string[], current: string): Promise<boolean>;
  /** Replaces the global scene hotkeys; each answer says whether its keys hold. */
  setSceneHotkeys(keys: { id: string; keys: string }[]): Promise<SceneKeyState[]>;
  /** Replaces one live rectangle of the scene during a recording; an empty `rgba` clears the slot. */
  updateVideoOverlay(patch: OverlayPatch): Promise<boolean>;
  /** Browser sources: a hidden webview per page, captured as PNG. */
  browserSourceOpen(id: string, url: string, width: number, height: number, css: string, hideScrollbars?: boolean): Promise<void>;
  browserSourceFrame(id: string): Promise<Blob>;
  browserSourceReload(id: string): Promise<void>;
  browserSourceClose(id: string): Promise<void>;
  /** Opens one saved screenshot in the annotation overlay. */
  editScreenshot(path: string): Promise<void>;
  /** Cuts the audio since the last file into a named clip. */
  saveClip(name: string): Promise<void>;
  clipWaveform(path: string): Promise<ClipShape>;
  playClip(path: string, start: number, end: number): Promise<void>;
  stopClip(): Promise<void>;
  /** Keeps one part of a clip and returns the new length in seconds. */
  trimAudioClip(path: string, start: number, end: number): Promise<number>;
  openVideoEditor(path: string): Promise<VideoInfo>;
  closeVideoEditor(): Promise<void>;
  /** The picture of the open video at one time. */
  editorFrame(seconds: number): Promise<Blob>;
  editorWaveform(): Promise<[number, number][]>;
  /** Writes the edit over the file. The `edit` event reports the progress. */
  exportVideo(edit: VideoEdit): Promise<void>;
  // ---- The video project. ----
  /** Opens the system folder picker; the folder chosen becomes readable by the program. Null when cancelled. */
  pickMediaFolder(): Promise<string | null>;
  /** Opens the system file picker for media files; they become readable by the program. */
  pickMediaFiles(): Promise<string[]>;
  /** The media of a folder the user picked before (or the recordings folder), with their facts. */
  listMedia(folder: string): Promise<MediaItem[]>;
  probeMedia(path: string): Promise<MediaItem>;
  /** A picture of a source at a time, at most `maxWidth` wide, as JPEG. Cached per source. */
  sourceFrame(path: string, seconds: number, maxWidth: number): Promise<Blob>;
  /** Peaks of the audio of a source, `bins` pairs of min and max over its whole length. */
  sourceWaveform(path: string, bins: number): Promise<[number, number][]>;
  /** Saves a project as JSON (.recproj) and returns its path; null asks for a place. */
  saveProject(project: VideoProject, path: string | null): Promise<string>;
  openProject(path: string): Promise<VideoProject>;
  listProjects(): Promise<{ path: string; name: string; modifiedMs: number }[]>;
  /**
   * Renders the timeline to a new MP4 and returns its path. The `edit` event reports the progress.
   * Without options the project renders at its own size and rate.
   */
  exportTimeline(project: VideoProject, name: string | null, options?: ExportOptions): Promise<string>;
  /** Stops the running export; its `edit` "done" carries the error "The export was cancelled". Answers whether one ran. */
  cancelExport(): Promise<boolean>;
  /** The folders `listMedia` accepts: the recordings first, then the program folders and the picked ones. */
  mediaFolders(): Promise<string[]>;
  /**
   * Mixes the timeline sound from `fromSeconds` on (at most 60 s) and plays it. Answers the seconds
   * that play (0 when nothing sounds there). The `timelinePlayed` event follows the end or a stop.
   */
  playTimelineAudio(project: VideoProject, fromSeconds: number): Promise<number>;
  stopTimelineAudio(): Promise<void>;
  /** Decodes one listed audio file into the audio editor. */
  audioDocOpen(path: string): Promise<AudioDocInfo>;
  /** Closes the audio editor and frees the audio. */
  audioDocClose(): Promise<void>;
  /** Applies one edit to the open audio and describes it after. */
  audioDocEdit(edit: AudioEdit): Promise<AudioDocInfo>;
  /**
   * The waveform of one track between two frame positions: for each channel,
   * for each column, the lowest and the highest sample.
   */
  audioDocPeaks(track: number, start: number, end: number, bins: number): Promise<Float32Array>;
  /** Plays the mixdown between two frames. Answers the seconds that play. */
  audioDocPlay(start: number, end: number): Promise<number>;
  audioDocStop(): Promise<void>;
  /**
   * While playing, changes a track's chain at once, without an undo step: the
   * sound follows a dragged knob or keyframe in real time. The edit that ends
   * the drag is a `setEffects` edit.
   */
  audioDocLiveEffects(track: number, effects: TrackEffect[]): Promise<void>;
  /**
   * Versions of the audio document, like snapshots or branches: each keeps the
   * whole document and its own undo history. One is current.
   */
  /**
   * Deletes undo step `step` (1-based; 0 is the opened state) from the history, as if it never happened.
   * With `track` set, it scopes the deletion to that track: every state from that step on gets the track
   * as it was before it (or loses it, if the step created it), and the steps in `cascade` (later steps
   * on the same track, chosen by the interface) are deleted with it. With `track` null, the step and
   * every step after it are deleted. The redo steps go. Answers the document as it is then.
   */
  audioDocDropStep(step: number, track: number | null, cascade: number[]): Promise<AudioDocInfo>;
  audioDocVersions(): Promise<AudioVersion[]>;
  /** Saves the current state as a new version and makes it current; the old one keeps its state and history. */
  audioDocSaveVersion(name: string): Promise<AudioVersion[]>;
  /** Makes another version current: its document and its undo history come back. */
  audioDocSwitchVersion(id: string): Promise<AudioDocInfo>;
  audioDocRenameVersion(id: string, name: string): Promise<AudioVersion[]>;
  /** Deletes a version that is not current. */
  audioDocDeleteVersion(id: string): Promise<AudioVersion[]>;
  /** Peaks of a track after its effect chain, like `audioDocPeaks`; rendered in the background after a change. */
  audioDocProcessedPeaks(track: number, start: number, end: number, bins: number): Promise<Float32Array>;
  /** Where playback is now, from the output clock; null when nothing plays. The `audioPlayhead` event reports the same. */
  audioDocPosition?(): Promise<{ seconds: number } | null>;
  /** Saves the mixdown over the file or to a new `-edited` copy. Answers the path. */
  audioDocSave(format: "mp3" | "wav", copy: boolean): Promise<string>;
  /** Saves the project to a chosen full path and makes it the file of the project (for an Untitled project). */
  audioDocSaveAs(path: string, format: "mp3" | "wav"): Promise<string>;
  /** Plays a few seconds of the span with an effect applied, without changing the document. */
  audioDocPreview(edit: AudioEdit, seconds: number): Promise<number>;
  /** Runs an analyser of the catalogue on a span. */
  audioDocAnalyze(analyzer: string, params: ParamValues, span: AudioSpan): Promise<AudioAnalysis>;
  /** The devices the audio recorder can take sound from. Each call scans again. */
  audioDevices(): Promise<AudioDevice[]>;
  /** Chooses the device of the next audio recording; null is the default output (what the speakers play). */
  setAudioDevice(id: string | null): Promise<void>;
  /** Programs that have an audio session, playing ones first. */
  audioApps(): Promise<AudioApp[]>;
  /** The mix of the next recordings. */
  getAudioMix(): Promise<AudioMix>;
  /** Replaces and stores the mix of the next recordings. */
  setAudioMix(mix: AudioMix): Promise<void>;
  /** Changes one source live, also during a recording. */
  setAudioSourceLevel(id: string, gainDb: number, muted: boolean, pan: number, solo?: boolean): Promise<void>;
  /** Replaces the insert effects of one source, live; an effect that keeps its id keeps its state. */
  setAudioSourceEffects(id: string, effects: TrackEffect[]): Promise<void>;
  /** Meters without recording, while the mixer shows. */
  setAudioMonitor(on: boolean): Promise<void>;
  /** Ends the program. */
  quit(): Promise<void>;
  /** Closes the window as the close button does: to the tray, or for good. */
  closeWindow(): Promise<void>;
  minimize(): Promise<void>;
  /** Maximizes or restores the window and returns the new state. */
  toggleMaximize(): Promise<boolean>;
  isMaximized(): Promise<boolean>;
  /** Opens a screen in a window of its own, or brings that window forward. True when a new window opened. */
  openScreenWindow(route: Mode, start?: boolean): Promise<boolean>;
  /** Tells the program which route this window shows; returns this window's label and the route of every window. */
  setWindowRoute(route: Route, open?: { name: string; path: string; detail: string }): Promise<WindowInfo>;
  /** Brings one window of the program to the front, by its label. */
  focusWindow(label: string): Promise<void>;
  /** Tells every window that this one saved the video project. */
  emitProjectSaved(saved: Events["projectSaved"]): Promise<void>;
  on<K extends keyof Events>(event: K, handler: (payload: Events[K]) => void): void;
}

// ---- Split out: windows as video layers, apps and the microphone as audio tracks. ----

/** One open window that a video can record as a layer of its own. */
export interface SplitWindowEntry {
  hwnd: number;
  title: string;
  process: string;
  pid: number;
  /** Top left in desktop pixels. */
  left: number;
  top: number;
  width: number;
  height: number;
  minimized: boolean;
}

/** What can be split out now. */
export interface SplitSources {
  windows: SplitWindowEntry[];
  apps: AudioApp[];
  /** Windows.Graphics.Capture works here (Windows 10 1903 or newer). */
  windowCapture: boolean;
  /** Per-app sound capture works here. */
  appCapture: boolean;
  /** Why one of the two does not. */
  note: string | null;
}

/** What one video records on its own besides the screen and the mix. */
export interface SplitRequest {
  windows: { hwnd: number; title: string; process: string }[];
  apps: { exe: string; name: string }[];
  mic: boolean;
  /** Windows painted black in the recording, wherever they move. */
  hidden: { hwnd: number; title: string; process: string }[];
}

/** The tracks a split recording adds: clips start at 0 and run the whole file. */
export interface SplitImport {
  /** Window layers, back first, placed where each window was. */
  video: TimelineTrack[];
  /** One per app or microphone. */
  audio: TimelineTrack[];
  /** Mute the mixed sound of the screen clip. */
  muteMix: boolean;
}

// The audio workspace: one page (#/audio) that records straight into tracks
// and edits them, in the manner of Audacity, inside the look of record.
//
// The audio lives in the engine (src/audio_editing.rs, or the demo engine of
// audio-editor.ts in a browser). The page keeps the view: the zoom, the
// selection, the tool, and two levels of waveform columns per track (the
// whole track, and the columns of the view at four sub-columns a pixel for
// RMS). The engine answers any range from its own min/max pyramid.
//
// One mapping takes a frame to a lane pixel: x = (frame - viewStart) / spp.
// The ruler, the overview, every lane, the playhead and the pointer use it.
// Canvases are drawn only when something they show changed.

export { hms } from "./audio-workspace/core";
export { type WorkspaceHost } from "./audio-workspace/state";
export { record, workspaceSound } from "./audio-workspace/transport";
export { workspaceMenuNames, workspaceMenu, workspaceMenuList } from "./audio-workspace/menus";
export { type ClipEditResult, editClipAudio } from "./audio-workspace/clip";
export { openControls } from "./audio-workspace/controls";
export { setupWorkspace, showWorkspace, openInWorkspace, importIntoWorkspace, workspaceMeter, setSetupName } from "./audio-workspace/setup";

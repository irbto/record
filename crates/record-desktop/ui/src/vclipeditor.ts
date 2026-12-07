// The Pan/Crop editor: one video clip, full screen, as the event editor of
// an NLE has it. The canvas shows the clip's source picture; over it the
// output frame (the part of the source that fills the program's frame) and
// the crop, each with handles: drag the frame to pan, its corners to zoom, its
// round handle to turn; drag the crop's edges to cut. A tilt pad turns the
// picture in 3D. The Mask tab draws rectangles, ellipses and paths on the
// picture. Under it, the clip's own keyframe strip: its pictures, a playhead,
// and a row of diamonds for every property.
//
// Everything edits the project through the same history as the timeline,
// and Auto key is on: a change at the playhead writes a keyframe there for
// each property it changes.
//
// The parts live in vclipeditor/: view (the state and the geometry of the
// source view), tools (the handles and the masks), paint (the canvas), strip
// (the keyframes), panel (the numbers) and layout (building, keys, opening).

export { openClipEditor, closeClipEditor, clipEditorOpen, setupClipEditor } from "./vclipeditor/layout";

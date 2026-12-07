// The scene editor: the layers of the current profile in a full window, laid
// out as the image editor is. A top bar with the profile, undo, the zoom and
// Done; a tool strip at the left; the scene at the size of the recording in
// the middle, over the live picture; and a panel of pages at the right:
// Layers, Properties, Filters, Page and History.
//
// It edits the same scene model as the live dock, and saves as it goes, so
// the dock, the live viewer and the recording follow it. Undo keeps whole
// copies of the profile's layers, which are small. While a recording runs
// the scene is fixed, so the editor opens read-only.
export { sceneEditorOpen } from "./scene-editor/state";
export { openSceneEditor, closeSceneEditor } from "./scene-editor/window";

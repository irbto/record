// The live side of the screen capture screen: the source map, the region
// on the viewer, the output settings, and the recording display over the
// picture.
export { liveHost, recordBox, previewBox, view, screenOnCanvas, placed, fitScreen, stretchScreen } from "./live/host";
export type { LiveSource, LiveRecording, LiveHost } from "./live/host";
export { icon, menuOpen, popMenu } from "./live/controls";
export type { MenuItem, MenuEntry } from "./live/controls";
export { kindIcon, kindName, layerThumb, syncLayerFields, addMenu } from "./live/layers";
export { sceneForRecording } from "./live/output";
export { precacheScenes } from "./live/scene-cache";
export { renderLiveSide, setupLive } from "./live/setup";
export { splitRequest, overviewSummary } from "./live/overview";
export { pageFrames, paintLive } from "./live/viewer";
export { sceneKeyList, sceneKeyState, setSceneKey, sceneBindRows, switchScene, stepScene } from "./live/scenes";

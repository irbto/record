// Profiles and scene layers of the screen recorder, as a streaming suite
// keeps them: each profile holds its output canvas, its settings, and a
// stack of sources on that canvas. The display or region is the screen
// layer, always at the bottom, placed on the canvas like any other; the
// region only chooses what part of the desktop it shows. Positions and
// sizes are fractions of the canvas.
//
// One draw path serves the viewer, the small pictures of the list, and the
// recording, so a source and its filters look the same in all three.
export { qualities, bitrateOf, id, scene, load, save, profile, selectedLayer, addProfile, removeProfile, screenId, evenSize, canvasOf, screenLayer, screenPlace, settleCanvas, transitionKinds, defaultTransition, ensureScenes, stashScene, activeScene, activateScene, transitionInto, withScene, addScene, removeScene, moveScene } from "./scene/model";
export type { LayerKind, FilterKind, Filter, GradientStop, Layer, Quality, Profile, SplitChoice, Scene, SceneCapture, Transition, TransitionKind } from "./scene/model";
export { presets, inMinutes, addLayer, removeLayer, duplicateLayer, moveLayer, placeLayer, filterKinds, addFilter } from "./scene/catalogue";
export type { PresetGroup, Preset } from "./scene/catalogue";
export { formatDate, formatDuration, textOf, isLive, liveKey, whenPicturesLoad, placeOf, drawNow, pixelFilters, reachOf, drawLayerAt, drawLayers, layerAt, drawsSomething, hasVisibleLayers } from "./scene/draw";
export type { DrawTime, Rect, DrawOptions } from "./scene/draw";
export { regionLimit, liveRegions, rasterizeStill, readPicture, picturesLoaded, drawStill, encodePng } from "./scene/recording";
export type { LiveRegion } from "./scene/recording";

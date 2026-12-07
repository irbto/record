// The image editor: a full-window overlay that edits one saved screenshot.
//
// The picture stays a bitmap, and every mark on it stays a vector object in
// a list above it until the picture is saved. Saving flattens the list into
// the bitmap at full resolution and writes it in the format of the file.
//
// Everything is drawn in image space. One transform (zoom, pan, and the
// device pixel ratio) takes image space to the screen, and the same numbers
// take a pointer back, so what is hit is what is drawn.
//
// The editor itself is in the modules of `image-editor/`; `open.ts` there
// puts them together.

export { openImageEditor } from "./image-editor/open";
export type { ImageEditorOptions } from "./image-editor/model";
export { imageEditorOpen, imageMenu, imageMenuNames } from "./image-editor/app-menu";

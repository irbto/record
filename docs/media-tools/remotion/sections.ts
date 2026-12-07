// The clips of the tour: the file in public/clips/ (cut by cut.mjs), the
// second of the clip to start at, how many seconds of it to show and how fast.
export type Section = { clip: string; title: string; line: string; from: number; seconds: number; rate: number };

export const sections: Section[] = [
  { clip: "3d-transform", title: "3D transform", line: "Orbit gizmo on the viewer and in Pan/Crop", from: 0.6, seconds: 5.2, rate: 1.6 },
  { clip: "scenes", title: "Scenes", line: "Switch scenes with slide and zoom transitions", from: 0.4, seconds: 5, rate: 1.5 },
  { clip: "split-windows", title: "Split-out windows", line: "Record windows alone, hide them from the picture", from: 0.3, seconds: 5, rate: 1.5 },
  { clip: "timeline-subframe", title: "Sub-frame timeline", line: "Zoom past one frame, Alt-drag between frames", from: 0.4, seconds: 5, rate: 1.5 },
  { clip: "history", title: "Visual history", line: "Every step with a picture; click to go back", from: 0.3, seconds: 5, rate: 1.5 },
  { clip: "audio-effect-layout", title: "Audio editor", line: "Effects on a selection, dockable panels", from: 0.3, seconds: 5.5, rate: 1.6 },
  { clip: "export", title: "Export", line: "Presets for every platform, size before you start", from: 0.3, seconds: 4.5, rate: 1.5 },
];

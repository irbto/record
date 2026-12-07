// The bridge to the engines inside the desktop program.

import type { Bridge, Events } from "./types";

interface Tauri {
  core: {
    invoke<T>(command: string, args?: Record<string, unknown> | Uint8Array, options?: { headers: Record<string, string> }): Promise<T>;
  };
  event: { listen(event: string, handler: (event: { payload: unknown }) => void): Promise<unknown>; emit(event: string, payload?: unknown): Promise<void> };
  webviewWindow?: { getCurrentWebviewWindow(): { listen(event: string, handler: (event: { payload: unknown }) => void): Promise<unknown> } };
}

declare global {
  interface Window {
    __TAURI__?: Tauri;
  }
}

/**
 * Returns the bytes of a binary answer. The usual form is an `ArrayBuffer`.
 * The fallback channel of the window shell sends a plain array of numbers.
 */
function bytesOf(value: unknown): ArrayBuffer | null {
  if (value instanceof ArrayBuffer) return value;
  if (ArrayBuffer.isView(value)) return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice().buffer;
  if (Array.isArray(value)) return new Uint8Array(value as number[]).buffer;
  return null;
}

/** Returns the bridge of the desktop program, or `null` in a plain browser. */
export function desktopBridge(): Bridge | null {
  const tauri = window.__TAURI__;
  if (!tauri) return null;
  const { invoke } = tauri.core;
  return {
    demo: false,
    windowLabel: (window as { __TAURI_INTERNALS__?: { metadata?: { currentWindow?: { label?: string } } } }).__TAURI_INTERNALS__?.metadata?.currentWindow?.label ?? "main",
    snapshot: () => invoke("snapshot"),
    setFlag: (name, value) => invoke("set_flag", { name, value }),
    setSetting: (name, value) => invoke("set_setting", { name, value }),
    selectDestination: (id) => invoke("select_destination", { id }),
    saveKey: (id, key) => invoke("save_key", { id, key }),
    importUploader: (path) => invoke("import_uploader", { path }),
    capture: (mode, delayed) => invoke("capture", { mode, delayed }),
    toggleAuto: () => invoke("toggle_auto"),
    monitors: () => invoke("monitors"),
    startRecording: (mode, options = {}) => invoke("start_recording", { mode, ...options }),
    stopRecording: (mode) => invoke("stop_recording", { mode }),
    setPaused: (mode, paused) => invoke("set_paused", { mode, paused }),
    discardRecording: (mode) => invoke("discard_recording", { mode }),
    selectRegion: () => invoke("select_region"),
    setHotkey: (id, keys) => invoke("set_hotkey", { id, keys }),
    setHotkeyEnabled: (id, enabled) => invoke("set_hotkey_enabled", { id, enabled }),
    uiSettings: () => invoke("ui_settings"),
    setUiSettings: (json) => invoke("set_ui_settings", { json }),
    async thumbnail(path, edge) {
      const bytes = bytesOf(await invoke<unknown>("thumbnail", { path, edge }));
      if (!bytes || !bytes.byteLength) throw "The thumbnail is empty";
      return new Blob([bytes]);
    },
    deleteFile: (path) => invoke("delete_file", { path }),
    async monitorPreview({ left, top, width, height }) {
      const bytes = bytesOf(await invoke<unknown>("monitor_preview", { left, top, width, height }));
      if (!bytes || !bytes.byteLength) throw "The preview is empty";
      return new Blob([bytes], { type: "image/jpeg" });
    },
    files: (mode) => invoke("files", { mode }),
    async picture(path) {
      const bytes = bytesOf(await invoke<unknown>("picture", { path }));
      // No type: the window finds the format from the bytes.
      return bytes ? new Blob([bytes]) : null;
    },
    reveal: (path) => invoke("reveal", { path }),
    openFile: (path) => invoke("open_file", { path }),
    openFolder: (mode) => invoke("open_folder", { mode }),
    copyPicture: (path) => invoke("copy_picture", { path }),
    // The pixels go as a raw body, so a large picture does not become JSON.
    savePicture: (path, rgb, width, height, copy) =>
      invoke("save_picture", rgb, {
        headers: { path: encodeURIComponent(path), width: String(width), height: String(height), copy: copy ? "1" : "0" },
      }),
    setVideoScene: (png, bitrate, dynamic = 0) => invoke("set_video_scene", png ?? new Uint8Array(0), { headers: { bitrate: String(bitrate), dynamic: String(dynamic) } }),
    switchVideoScene: (scene) => invoke("switch_video_scene", { scene }),
    cacheVideoScene: (id, hash, png, dynamic, layout) =>
      invoke("cache_video_scene", png ?? new Uint8Array(0), {
        headers: { id: encodeURIComponent(id), hash: encodeURIComponent(hash), dynamic: String(dynamic), layout: encodeURIComponent(JSON.stringify(layout)) },
      }),
    arrangeVideoScenes: (order, current) => invoke("arrange_video_scenes", { order, current }),
    setSceneHotkeys: (keys) => invoke("set_scene_hotkeys", { keys }),
    // Raw RGBA as the body, the place in headers: no JSON, no PNG.
    updateVideoOverlay: (patch) =>
      invoke("update_video_overlay", patch.rgba, {
        headers: {
          slot: String(patch.slot),
          seq: String(patch.seq),
          x: String(patch.x),
          y: String(patch.y),
          width: String(patch.width),
          height: String(patch.height),
          "frame-width": String(patch.frameWidth),
          "frame-height": String(patch.frameHeight),
        },
      }),
    browserSourceOpen: (id, url, width, height, css, hideScrollbars = true) => invoke("browser_source_open", { id, url, width: Math.round(width), height: Math.round(height), css, hideScrollbars }),
    async browserSourceFrame(id) {
      const bytes = bytesOf(await invoke<unknown>("browser_source_frame", { id }));
      if (!bytes || !bytes.byteLength) throw "The page gave no picture";
      return new Blob([bytes], { type: "image/png" });
    },
    browserSourceReload: (id) => invoke("browser_source_reload", { id }),
    browserSourceClose: (id) => invoke("browser_source_close", { id }),
    editScreenshot: (path) => invoke("edit_screenshot", { path }),
    saveClip: (name) => invoke("save_clip", { name }),
    clipWaveform: (path) => invoke("clip_waveform", { path }),
    playClip: (path, start, end) => invoke("play_clip", { path, start, end }),
    stopClip: () => invoke("stop_clip"),
    trimAudioClip: (path, start, end) => invoke("trim_audio_clip", { path, start, end }),
    openVideoEditor: (path) => invoke("open_video_editor", { path }),
    closeVideoEditor: () => invoke("close_video_editor"),
    async editorFrame(seconds) {
      const bytes = bytesOf(await invoke<unknown>("editor_frame", { seconds }));
      if (!bytes || !bytes.byteLength) throw "The picture is empty";
      return new Blob([bytes], { type: "image/jpeg" });
    },
    editorWaveform: () => invoke("editor_waveform"),
    exportVideo: (edit) => invoke("export_video", { edit }),
    pickMediaFolder: () => invoke("pick_media_folder"),
    pickMediaFiles: () => invoke("pick_media_files"),
    listMedia: (folder) => invoke("list_media", { folder }),
    probeMedia: (path) => invoke("probe_media", { path }),
    splitSources: () => invoke("split_sources"),
    splitImport: (path, width, height) => invoke("split_import", { path, width, height }),
    async sourceFrame(path, seconds, maxWidth) {
      const bytes = bytesOf(await invoke<unknown>("source_frame", { path, seconds, maxWidth }));
      if (!bytes || !bytes.byteLength) throw "The picture is empty";
      return new Blob([bytes], { type: "image/jpeg" });
    },
    sourceWaveform: (path, bins) => invoke("source_waveform", { path, bins }),
    saveProject: (project, path) => invoke("save_project", { project, path }),
    openProject: (path) => invoke("open_project", { path }),
    listProjects: () => invoke("list_projects"),
    exportTimeline: (project, name, options) => invoke("export_timeline", { project, name, options: options ?? null }),
    cancelExport: () => invoke("cancel_export"),
    mediaFolders: () => invoke("media_folders"),
    playTimelineAudio: (project, fromSeconds) => invoke("play_timeline_audio", { project, fromSeconds }),
    stopTimelineAudio: () => invoke("stop_timeline_audio"),
    audioDocOpen: (path) => invoke("audio_doc_open", { path }),
    audioDocClose: () => invoke("audio_doc_close"),
    audioDocEdit: (edit) => invoke("audio_doc_edit", { edit }),
    async audioDocPeaks(track, start, end, bins) {
      const bytes = bytesOf(await invoke<unknown>("audio_doc_peaks", { track, start, end, bins: Math.max(1, Math.round(bins)) }));
      return new Float32Array(bytes ?? new ArrayBuffer(0));
    },
    audioDocPlay: (start, end) => invoke("audio_doc_play", { start: Math.max(0, Math.round(start)), end: Math.max(0, Math.round(end)) }),
    audioDocStop: () => invoke("audio_doc_stop"),
    audioDocSave: (format, copy) => invoke("audio_doc_save", { format, copy }),
    audioDocSaveAs: (path, format) => invoke("audio_doc_save_as", { path, format }),
    audioDocPreview: (edit, seconds) => invoke("audio_doc_preview", { edit, seconds }),
    audioDocLiveEffects: (track, effects) => invoke("audio_doc_live_effects", { track, effects }),
    audioDocDropStep: (step, track, cascade) => invoke("audio_doc_drop_step", { step, track, cascade }),
    audioDocVersions: () => invoke("audio_doc_versions"),
    audioDocSaveVersion: (name) => invoke("audio_doc_save_version", { name }),
    audioDocSwitchVersion: (id) => invoke("audio_doc_switch_version", { id }),
    audioDocRenameVersion: (id, name) => invoke("audio_doc_rename_version", { id, name }),
    audioDocDeleteVersion: (id) => invoke("audio_doc_delete_version", { id }),
    async audioDocProcessedPeaks(track, start, end, bins) {
      const bytes = bytesOf(await invoke<unknown>("audio_doc_processed_peaks", { track, start, end, bins: Math.max(1, Math.round(bins)) }));
      return new Float32Array(bytes ?? new ArrayBuffer(0));
    },
    audioDocPosition: () => invoke("audio_doc_position"),
    audioDocAnalyze: (analyzer, params, span) => invoke("audio_doc_analyze", { analyzer, params, span }),
    audioDevices: () => invoke("audio_devices"),
    setAudioDevice: (id) => invoke("set_audio_device", { id }),
    audioApps: () => invoke("audio_apps"),
    getAudioMix: () => invoke("get_audio_mix"),
    setAudioMix: (mix) => invoke("set_audio_mix", { mix: { sources: mix.sources } }),
    setAudioSourceLevel: (id, gainDb, muted, pan, solo) => invoke("set_audio_source_level", { id, gainDb, muted, pan, solo: solo ?? null }),
    setAudioSourceEffects: (id, effects) => invoke("set_audio_source_effects", { id, effects }),
    setAudioMonitor: (on) => invoke("set_audio_monitor", { on }),
    quit: () => invoke("quit"),
    closeWindow: () => invoke("close_window"),
    minimize: () => invoke("minimize"),
    toggleMaximize: () => invoke("toggle_maximize"),
    isMaximized: () => invoke("is_maximized"),
    openScreenWindow: (route, start = false) => invoke("open_screen_window", { route, start }),
    setWindowRoute: (route, open) => invoke("set_window_route", { route, name: open?.name ?? null, path: open?.path ?? null, detail: open?.detail ?? null }),
    focusWindow: (label) => invoke("focus_window", { label }),
    // A plain app event reaches every window; no command of the program is needed.
    emitProjectSaved: (saved) => tauri.event.emit("projectSaved", saved),
    on<K extends keyof Events>(event: K, handler: (payload: Events[K]) => void) {
      if (event === "drop") {
        // A drop belongs to the window it fell on, not to every window.
        const own = tauri.webviewWindow?.getCurrentWebviewWindow();
        const listen = own ? own.listen.bind(own) : tauri.event.listen;
        void listen("tauri://drag-drop", (dropped) => {
          const paths = (dropped.payload as { paths?: string[] }).paths ?? [];
          (handler as (payload: string[]) => void)(paths);
        });
      } else {
        void tauri.event.listen(event, (sent) => handler(sent.payload as Events[K]));
      }
    },
  };
}

// The audio workspace: editing the audio of a video timeline clip.

import { confirmBox, popMenu } from "../audio-dialogs";
import { button, clamp, el, fileName, keep, reason, store } from "./core";
import { history, rec, ws } from "./state";
import { audioTracks, isLabel, measure, setSelection, toast } from "./view";
import { openProject, save, saveUntitled, sourceFormat } from "./document";
import { dirtyAll } from "./lanes";
import { stopPlay } from "./transport";
import { refreshControls } from "./toolbar";

/** The answer of a clip edit to the video timeline. */
export type ClipEditResult = { action: "replace" | "new" | "cancel"; path?: string; seconds?: number };

// ---------------------------------------------------------------- the audio of a video timeline clip

/** True when the clip differs from how it came: an undo step past the trim, or a change of the mix. */
export function clipChanged(): boolean {
  return Boolean(ws.clipSession && (history.at !== 0 || ws.clipSession.touched));
}

/** Ends the clip session: answers the video side, gives the toolbar its file actions back, and goes back to its screen. */
export function endClip(result: ClipEditResult, goBack: boolean): void {
  const session = ws.clipSession;
  if (!session) return;
  ws.clipSession = null;
  renderFileSlot();
  session.resolve(result);
  if (goBack && location.hash.replace(/^#/, "") !== session.back) location.hash = session.back;
  // Done with the clip (saved, or cancelled by the user): the project of before comes back.
  if (goBack) void openProject(session.prior, false);
  refreshControls();
}

/** A file name from a clip name: the edits of one clip count up, never over one another. */
function clipEditPath(folder: string, name: string): string {
  const stem = (name.replace(/\.[^.\\/]+$/, "").replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() || "clip").slice(0, 80);
  const used = new Set(store<string[]>("record.aw.clipEdits", []).map((p) => p.toLowerCase()));
  for (let n = 1; ; n++) {
    const path = `${folder}\\${stem}-audio-edit${n > 1 ? `-${n}` : ""}.wav`;
    if (!used.has(path.toLowerCase())) return path;
  }
}

/** Saves the clip's audio as a WAV beside the videos, and answers the timeline. */
async function finishClip(action: "replace" | "new"): Promise<void> {
  const session = ws.clipSession;
  if (!session || session.busy || !ws.doc) return;
  if (!audioTracks().length || !ws.doc.frames) return toast("The clip has no audio left to save", "bad");
  if (rec.phase !== "idle") return toast("Stop the recording first", "bad");
  // The video folder is one the program reads from; the audio folder is the fallback.
  const folder = (ws.host.videoFolder() || ws.host.audioFolder()).replace(/[\\/]+$/, "");
  if (!folder) return toast("The video folder is not known yet; try again in a moment", "bad");
  session.busy = true;
  session.bar.classList.add("busy");
  stopPlay(true);
  toast("Saving the clip audio…");
  try {
    const written = await ws.bridge.audioDocSaveAs(clipEditPath(folder, session.name), "wav");
    keep("record.aw.clipEdits", [...store<string[]>("record.aw.clipEdits", []), written].slice(-500));
    const seconds = ws.doc.frames / ws.doc.sampleRate;
    ws.doc.path = written;
    ws.doc.name = fileName(written).replace(/\.[^.]+$/, "");
    ws.doc.dirty = false;
    toast(`${action === "replace" ? "Replaced the clip with" : "Added a new clip:"} ${fileName(written)}`, "good");
    endClip({ action, path: written, seconds }, true);
  } catch (error) {
    session.busy = false;
    session.bar.classList.remove("busy");
    toast(`Could not save the clip audio: ${reason(error)}`, "bad");
  }
}

/** Goes back to the timeline without changes; asks first when there are some. */
async function cancelClip(): Promise<void> {
  const session = ws.clipSession;
  if (!session || session.busy) return;
  if (clipChanged()) {
    const answer = await confirmBox(`Discard your changes to the audio of ${session.name}? The clip on the timeline stays as it is.`, [
      { id: "keep", label: "Keep editing" },
      { id: "discard", label: "Discard", tone: "danger" },
    ]);
    if (answer !== "discard" || ws.clipSession !== session) return;
  }
  stopPlay(true);
  endClip({ action: "cancel" }, true);
}

/**
 * The file actions at the right of the toolbar. For a clip from the video
 * timeline: its name, Cancel, Add as new clip and Replace clip. For a file
 * of its own: Save clip (a small choice of Save, Export as WAV, Export as
 * MP3) and Save as new clip. Rebuilt only when the kind changes; the
 * enabled states follow every refresh.
 */
export function renderFileSlot(): void {
  if (!ws.fileSlot) return;
  const kind = ws.clipSession ? `clip:${ws.clipSession.name}` : "file";
  if (ws.fileSlot.dataset.kind !== kind) {
    ws.fileSlot.dataset.kind = kind;
    ws.fileSlot.replaceChildren();
    if (ws.clipSession) {
      const name = el("span", "aw-slot-name");
      name.textContent = `Clip: ${ws.clipSession.name}`;
      name.title = "Editing the audio of this clip from the video timeline";
      ws.fileSlot.append(
        name,
        button("aw-filebtn dither neutral", "Cancel", "Go back to the timeline without changes", () => void cancelClip()),
        button("aw-filebtn dither add", "Add as new clip", "Save, and place it on a new audio track at the same time on the timeline", () => void finishClip("new")),
        button("aw-filebtn dither replace", "Replace clip", "Save, and put it in place of the clip on its track", () => void finishClip("replace")),
      );
    } else {
      const saveClip = button("aw-filebtn dither add", "Save clip", "Save, or export as WAV or MP3", (event) => {
        const has = audioTracks().length > 0;
        const changed = Boolean(ws.doc?.dirty);
        popMenu(event.currentTarget as HTMLElement, [
          {
            label: ws.doc?.path ? `Save ${sourceFormat()?.toUpperCase() ?? "MP3"}` : "Save…",
            key: "Ctrl+S",
            enabled: has && changed,
            title: changed ? (ws.doc?.path ? `Over ${fileName(ws.doc.path)}, in its own format` : "Name it, into the audio folder") : "Nothing has changed yet",
            run: () => void save(sourceFormat() ?? "mp3", false),
          },
          "separator",
          { label: "Export as WAV", enabled: has, title: "A new -edited WAV beside the file", run: () => void save("wav", true) },
          { label: "Export as MP3", enabled: has, title: "A new -edited MP3 beside the file", run: () => void save("mp3", true) },
        ]);
      });
      saveClip.dataset.role = "save";
      const copy = button("aw-filebtn dither neutral", "Save as new clip", "Save a copy under a new name, in the audio folder", () => void saveUntitled(sourceFormat() ?? "mp3"));
      copy.dataset.role = "copy";
      ws.fileSlot.append(saveClip, copy);
    }
  }
  // Busy while a clip saves; Save as new clip only once something changed.
  const busyNow = Boolean(ws.clipSession?.busy) || ws.busy > 0;
  ws.fileSlot.classList.toggle("busy", busyNow);
  const copy = ws.fileSlot.querySelector<HTMLButtonElement>('[data-role="copy"]');
  if (copy) copy.disabled = !ws.doc?.dirty || !audioTracks().length;
  const saveButton = ws.fileSlot.querySelector<HTMLButtonElement>('[data-role="save"]');
  if (saveButton) saveButton.disabled = !audioTracks().length;
}

/**
 * Edits the audio of one clip of the video timeline here. The workspace
 * opens the file (an mp4 decodes to its first audio stream), trims it to the
 * clip's range, and starts its history there. A banner offers Replace clip,
 * Add as new clip and Cancel. Replace and Add save a WAV into the video folder
 * as "<name>-audio-edit[-n].wav" and go back to the screen the user came
 * from; the promise answers the action, the written path and its length in
 * seconds. Cancel answers { action: "cancel" }. Leaving by a tab keeps the
 * session; opening another file or a new project cancels it.
 */
export function editClipAudio(request: { path: string; inSeconds: number; outSeconds: number; name: string }): Promise<ClipEditResult> {
  return new Promise((resolve) => {
    void (async () => {
      if (!ws.ready) return resolve({ action: "cancel" });
      if (rec.phase !== "idle") {
        ws.host.say("Stop the audio recording first", "bad");
        return resolve({ action: "cancel" });
      }
      // A clip that waits is answered first: one session at a time.
      if (ws.clipSession) endClip({ action: "cancel" }, false);
      const here = location.hash.replace(/^#/, "");
      // The project that was open comes back when the clip is done.
      const prior = ws.doc ? ws.doc.path : store("record.aw.project", "");
      const back = !here || /^\/?audio$/.test(here) ? "/video" : here;
      const name = request.name.trim() || fileName(request.path).replace(/\.[^.]+$/, "");
      if (!/^\/?audio$/.test(here)) location.hash = "/audio";
      const opened = await openProject(request.path, true, {
        title: `Clip ${name}`,
        prepare: async (info) => {
          const r = info.sampleRate;
          const start = clamp(Math.round(Math.min(request.inSeconds, request.outSeconds) * r), 0, info.frames);
          const end = clamp(Math.round(Math.max(request.inSeconds, request.outSeconds) * r), start, info.frames);
          const tracks = info.tracks.filter((t) => !isLabel(t)).map((t) => t.id);
          if (!tracks.length || end <= start) throw "the clip has no audio in its range";
          if (start === 0 && end >= info.frames) return info;
          return ws.bridge.audioDocEdit({ kind: "trim", tracks, start, end });
        },
      });
      if (!opened) {
        if (location.hash.replace(/^#/, "") !== back) location.hash = back;
        return resolve({ action: "cancel" });
      }
      // The clip's actions take the file slot of the toolbar; the menus stay as they are.
      ws.clipSession = { name, back, prior, resolve, touched: false, busy: false, bar: ws.fileSlot! };
      renderFileSlot();
      setSelection(0, 0, []);
      refreshControls();
      measure();
      dirtyAll();
    })();
  });
}

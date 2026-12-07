// A split recording on the timeline: besides the screen clip, one video
// track per window layer (placed where the window was, so it composites in
// place and can be zoomed into at its own full resolution) and one audio
// track per app or microphone. Everything shares the screen clip's link,
// so the group moves, trims and deletes together. The mixed sound of the
// screen clip is muted, since the own tracks carry the sound now.

import type { MediaItem, TimelineClip, TimelineTrack } from "./types";
import { findClip, mapKeys, shiftKeys, uid } from "./vmodel";
import { commit, dirty, ed } from "./vstate";

/** Adds the layers and tracks of a split recording to the clips just placed for it. */
export async function addSplitTracks(item: MediaItem, placed: { track: TimelineTrack; clip: TimelineClip }[]): Promise<void> {
  const screen = placed.find((one) => one.track.kind === "video");
  if (!item.split || !screen) return;
  let found;
  try {
    found = await ed.host.bridge.splitImport(item.path, ed.project.width, ed.project.height);
  } catch (error) {
    ed.host.say(`The split tracks of ${item.name} could not be read: ${String(error)}`, "bad");
    return;
  }
  if (!found || (!found.video.length && !found.audio.length)) return;
  const sound = placed.filter((one) => one.track.kind === "audio").map((one) => one.clip.id);
  const layers = found.video;
  const tracks = found.audio;
  const muteMix = found.muteMix;
  commit(`Split ${item.name}: ${layers.length} window ${layers.length === 1 ? "layer" : "layers"}, ${tracks.length} audio ${tracks.length === 1 ? "track" : "tracks"}`, (project) => {
    const base = findClip(project, screen.clip.id);
    if (!base) return false;
    const link = base.clip.link ?? uid();
    base.clip.link = link;
    const { inSeconds: from, outSeconds: to, start } = base.clip;
    // Each clip covers the same span of the recording as the screen clip.
    const fit = (clip: TimelineClip): TimelineClip | null => {
      const end = Math.min(clip.outSeconds, to);
      if (end - from <= 0.001) return null;
      const next: TimelineClip = { ...clip, id: uid(), start, link, inSeconds: from, outSeconds: end };
      if (from > 0) mapKeys(next, (keys) => shiftKeys(keys, -from));
      return next;
    };
    const copy = (track: TimelineTrack): TimelineTrack => ({ ...track, id: uid(), clips: track.clips.map(fit).filter((clip): clip is TimelineClip => Boolean(clip)) });
    // Window layers right above the screen's track, back first, so the front window is on top.
    const at = project.tracks.indexOf(base.track);
    project.tracks.splice(at + 1, 0, ...layers.map(copy));
    project.tracks.push(...tracks.map(copy));
    if (muteMix) {
      for (const id of sound) {
        const mix = findClip(project, id);
        if (mix) {
          mix.clip.link = link;
          mix.clip.volume = [[0, 0]];
        }
      }
    }
  });
  dirty("timeline", "over", "viewer", "inspector", "chrome");
}

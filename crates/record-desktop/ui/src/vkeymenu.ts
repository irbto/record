// The menu of a keyframe, on a right-click of its diamond in the timeline,
// the inspector and the Pan/Crop editor: how it travels to the next key
// (its ease), a hold up to the playhead, copy and paste of its value, and
// delete. It acts on all the keys given; each choice is one step of the
// history.

import type { MenuEntry } from "./menu";
import type { Ease, TimelineClip } from "./types";
import { deleteKeys, easeNames, holdUntil, keysOf, rememberEase, setEase, setKeyValue, type Channel } from "./vkeys";
import { easeOf, findClip } from "./vmodel";
import { popMenu } from "./vpop";
import { commit, ed } from "./vstate";

/** A key of a property, or of a mask's shape. */
export type KeyTarget = { clipId: string; index: number } & ({ channel: Channel } | { mask: string });

let copied: { value: number } | { points: [number, number][] } | null = null;

function easeOfTarget(clip: TimelineClip, target: KeyTarget): Ease | null {
  if ("mask" in target) {
    const key = clip.masks?.find((one) => one.id === target.mask)?.keys?.[target.index];
    return key ? (key.ease ?? "linear") : null;
  }
  const key = keysOf(clip, target.channel)[target.index];
  return key ? easeOf(key) : null;
}

/** Runs a change for each target on the project, as one step. */
function apply(name: string, targets: KeyTarget[], change: (clip: TimelineClip, targets: KeyTarget[]) => void): void {
  commit(name, (project) => {
    let changed = false;
    const byClip = new Map<string, KeyTarget[]>();
    for (const target of targets) byClip.set(target.clipId, [...(byClip.get(target.clipId) ?? []), target]);
    for (const [clipId, list] of byClip) {
      const found = findClip(project, clipId);
      if (!found || found.track.locked) continue;
      change(found.clip, list);
      changed = true;
    }
    return changed;
  });
}

/** Groups targets by property or mask, with their indices, for the edits that take several at once. */
function groups(targets: KeyTarget[]): { channel?: Channel; mask?: string; indices: number[] }[] {
  const out = new Map<string, { channel?: Channel; mask?: string; indices: number[] }>();
  for (const target of targets) {
    const id = "mask" in target ? `m:${target.mask}` : `c:${target.channel}`;
    const group = out.get(id) ?? ("mask" in target ? { mask: target.mask, indices: [] } : { channel: target.channel, indices: [] });
    group.indices.push(target.index);
    out.set(id, group);
  }
  return [...out.values()];
}

function setEases(targets: KeyTarget[], ease: Ease): void {
  rememberEase(ease);
  apply(`Ease: ${easeNames[ease]}`, targets, (clip, list) => {
    for (const group of groups(list)) {
      if (group.channel) setEase(clip, group.channel, group.indices, ease);
      else {
        const mask = clip.masks?.find((one) => one.id === group.mask);
        for (const index of group.indices) {
          const key = mask?.keys?.[index];
          if (!key) continue;
          if (ease === "linear") delete key.ease;
          else key.ease = ease;
        }
      }
    }
  });
}

function holdToPlayhead(target: KeyTarget): void {
  let done = false;
  apply("Ease: Hold until next key", [target], (clip) => {
    const seconds = (ed.playhead - clip.start) / ed.project.fps;
    if ("channel" in target) {
      done = holdUntil(clip, target.channel, target.index, seconds);
      return;
    }
    const mask = clip.masks?.find((one) => one.id === target.mask);
    const keys = mask?.keys;
    const key = keys?.[target.index];
    const next = keys?.[target.index + 1];
    if (!keys || !key || !next) return;
    const step = 1 / ed.project.fps;
    const at = seconds > key.t + step / 2 && seconds < next.t - step / 2 ? Math.round(seconds / step) * step : Math.round((key.t + next.t) / 2 / step) * step;
    if (at <= key.t || at >= next.t) return;
    keys.splice(target.index + 1, 0, { t: at, points: key.points, ...(key.ease && key.ease !== "linear" ? { ease: key.ease } : {}) });
    key.ease = "hold";
    done = true;
  });
  if (!done) ed.host.say("A hold needs a key after this one");
}

function copyValue(clip: TimelineClip, target: KeyTarget): void {
  if ("channel" in target) {
    const key = keysOf(clip, target.channel)[target.index];
    if (key) copied = { value: key[1] };
  } else {
    const key = clip.masks?.find((one) => one.id === target.mask)?.keys?.[target.index];
    if (key) copied = { points: key.points.map((point): [number, number] => [point[0], point[1]]) };
  }
}

function pasteValue(targets: KeyTarget[]): void {
  const value = copied;
  if (!value) return;
  apply("Paste value", targets, (clip, list) => {
    for (const group of groups(list)) {
      if (group.channel && "value" in value) setKeyValue(clip, group.channel, group.indices, value.value);
      else if (group.mask && "points" in value) {
        const mask = clip.masks?.find((one) => one.id === group.mask);
        for (const index of group.indices) {
          const key = mask?.keys?.[index];
          if (key && key.points.length === value.points.length) key.points = value.points.map((point): [number, number] => [point[0], point[1]]);
        }
      }
    }
  });
}

function deleteTargets(targets: KeyTarget[]): void {
  apply(targets.length > 1 ? "Delete keyframes" : "Delete keyframe", targets, (clip, list) => {
    for (const group of groups(list)) {
      if (group.channel) deleteKeys(clip, group.channel, group.indices);
      else {
        const mask = clip.masks?.find((one) => one.id === group.mask);
        if (!mask?.keys) continue;
        const removed = mask.keys.filter((_, index) => group.indices.includes(index));
        mask.keys = mask.keys.filter((_, index) => !group.indices.includes(index));
        if (!mask.keys.length) {
          if (removed[0]) mask.points = removed[0].points;
          delete mask.keys;
        }
      }
    }
  });
}

/** The entries of the key menu. */
export function keyEntries(targets: KeyTarget[], after?: () => void): MenuEntry[] {
  const first = targets[0];
  const clip = first ? findClip(ed.project, first.clipId)?.clip : undefined;
  if (!first || !clip) return [];
  const eases = targets.map((target) => easeOfTarget(clip.id === target.clipId ? clip : (findClip(ed.project, target.clipId)?.clip ?? clip), target));
  const done = (run: () => void) => () => {
    run();
    after?.();
  };
  const hasNext = "channel" in first ? Boolean(keysOf(clip, first.channel)[first.index + 1]) : Boolean(clip.masks?.find((one) => one.id === first.mask)?.keys?.[first.index + 1]);
  const kind = "channel" in first ? "value" : "points";
  const fits = copied && (kind === "value" ? "value" in copied : "points" in copied);
  return [
    ...(Object.keys(easeNames) as Ease[]).map((ease): MenuEntry => ({ label: easeNames[ease], checked: eases.every((one) => one === ease), title: `How the value travels from this key to the next${ease === "hold" ? ": it stays, then jumps" : ""}`, run: done(() => setEases(targets, ease)) })),
    "separator",
    { label: "Hold until next key", enabled: targets.length === 1 && hasNext, title: "Hold here, then go on to the next key from the playhead (or halfway when the playhead is elsewhere)", run: done(() => holdToPlayhead(first)) },
    "separator",
    { label: "Copy value", enabled: targets.length === 1, run: () => copyValue(clip, first) },
    { label: "Paste value", enabled: Boolean(fits), run: done(() => pasteValue(targets)) },
    "separator",
    { label: targets.length > 1 ? `Delete ${targets.length} keyframes` : "Delete keyframe", run: done(() => deleteTargets(targets)) },
  ];
}

export function openKeyMenu(x: number, y: number, targets: KeyTarget[], after?: () => void): void {
  const entries = keyEntries(targets, after);
  if (entries.length) popMenu(x, y, entries);
}

// The pointer on the timeline: the tools (select, trim, blade), the handles
// of a clip, scrubbing, the wheel, and the menus of a clip, a keyframe and
// the empty lane.

import { keysOf } from "../keys";
import type { MenuEntry } from "../menu";
import type { TimelineClip, TimelineTrack } from "../types";
import { audioTracks, clipBefore, clipEnd, clipFrames, findClip, sourceAt, timelineEnd, videoTracks, withPartners } from "../vmodel";
import { addMarker, addTrack, addTransition, bladeAt, copySelection, cutSelection, deleteSelection, deselect, pasteAtPlayhead, seek, select, selectionLinked, splitAtPlayhead, toggleEnabled, toggleLink, zoomBy } from "../vops";
import { openKeyMenu } from "../vkeymenu";
import { closePop, popMenu } from "../vpop";
import { commit, dirty, ed, restore } from "../vstate";
import { barActions } from "./chrome";
import { applyMove, applyTrim, applySlip, applyRoll, applyXfade, applyFade } from "./drags";
import { lane, over, frameOf, fpsNow, rows, clampScroll, drag, snapLine, setDrag, setHover, setSnapLine, setHoverKey, type Hit, hitAt, snap, keyAt } from "./layout";

// ---- Pointer. ----

export function point(event: { clientX: number; clientY: number }): { x: number; y: number } {
  const box = over.getBoundingClientRect();
  return { x: event.clientX - box.left, y: event.clientY - box.top };
}

const cursors: Record<string, string> = { keys: "pointer", ruler: "pointer", scroll: "grab", left: "ew-resize", right: "ew-resize", cut: "col-resize", xfade: "ew-resize", open: "pointer" };

function cursorFor(hit: Hit | null): string {
  if (!hit) return "default";
  // A fade handle: the cursor leans the way the ramp does.
  if (hit.zone === "fade") return hit.side === "in" ? "nesw-resize" : "nwse-resize";
  if (hit.zone === "clip") {
    if (ed.tool === "blade") return "crosshair";
    if (hit.part !== "body") return cursors[hit.part]!;
    return ed.tool === "trim" ? "ew-resize" : "default";
  }
  return cursors[hit.zone] ?? "default";
}

function scrubTo(x: number): void {
  seek(Math.max(0, Math.round(ed.snapping ? snap(frameOf(x), new Set()) : frameOf(x))), false);
  if (ed.viewer === "source") ed.viewer = "timeline";
}

export function onDown(event: PointerEvent): void {
  closePop();
  if (event.button === 2) return;
  if (event.button !== 0) return;
  const { x, y } = point(event);
  const hit = hitAt(x, y);
  if (!hit) return;
  over.setPointerCapture(event.pointerId);
  const base = ed.history.current();
  if (hit.zone === "ruler") {
    setDrag({ kind: "scrub" });
    scrubTo(x);
  } else if (hit.zone === "scroll") {
    const end = Math.max(timelineEnd(ed.project), frameOf(lane.clientWidth));
    const thumbX = (ed.view.first / end) * lane.clientWidth;
    const thumbW = Math.max(24, (lane.clientWidth / ed.view.scale / end) * lane.clientWidth);
    setDrag({ kind: "scroll", grab: x >= thumbX && x <= thumbX + thumbW ? x - thumbX : thumbW / 2 });
    onMove(event);
  } else if (hit.zone === "empty") {
    deselect();
  } else if (hit.zone === "xfade") {
    if (hit.row.track.locked) return;
    setDrag({ kind: "xfade", base, id: hit.clip.id, x });
  } else if (hit.zone === "cut") {
    if (hit.row.track.locked) return;
    setDrag({ kind: "roll", base, left: hit.left.id, right: hit.right.id, x, delta: 0 });
  } else if (hit.zone === "fade") {
    if (!ed.selection.has(hit.clip.id)) select([hit.clip.id]);
    if (hit.row.track.locked) return;
    setDrag({ kind: "fade", base, id: hit.clip.id, side: hit.side });
  } else if (hit.zone === "keys") {
    // The keyframe badge or a dot: the keyframe editor, at that key's time.
    if (!ed.selection.has(hit.clip.id)) select([hit.clip.id]);
    if (hit.t !== null) seek(Math.round(hit.clip.start + hit.t * fpsNow()), false);
    if (hit.row.track.kind === "video") barActions.openClipEditor(hit.clip.id, "transform");
    dirty("timeline", "over");
    return;
  } else if (hit.zone === "open") {
    if (!ed.selection.has(hit.clip.id)) select([hit.clip.id]);
    barActions.openClipEditor(hit.clip.id, hit.tab);
    return;
  } else if (hit.zone === "clip") {
    const { clip, row } = hit;
    if (ed.tool === "blade") {
      bladeAt(row.track, Math.round(snap(frameOf(x), new Set())));
      setSnapLine(null);
      return;
    }
    if (!ed.selection.has(clip.id) || event.shiftKey || event.ctrlKey) {
      if ((event.shiftKey || event.ctrlKey) && ed.selection.has(clip.id)) {
        for (const id of ed.linked ? withPartners(ed.project, [clip.id]) : [clip.id]) ed.selection.delete(id);
        dirty("timeline", "inspector", "viewer");
        return;
      }
      select([clip.id], event.shiftKey || event.ctrlKey);
    } else {
      ed.focus = clip.id;
      dirty("inspector", "viewer");
    }
    if (row.track.locked) return;
    if (hit.part !== "body") setDrag({ kind: "trim", base, id: clip.id, side: hit.part, ripple: ed.tool === "trim" || event.ctrlKey, x, delta: 0 });
    else if (ed.tool === "trim") setDrag({ kind: "slip", base, id: clip.id, x, delta: 0 });
    else setDrag({ kind: "move", base, ids: new Set([...ed.selection].filter((id) => !findClip(ed.project, id)?.track.locked)), primary: clip.id, x, y, moved: false, delta: 0, shift: 0 });
  }
  dirty("timeline", "over");
}

export function onMove(event: PointerEvent): void {
  const { x, y } = point(event);
  if (!drag) {
    const hit = hitAt(x, y);
    // A keyframe under the pointer lights up; its menu is a right-click away.
    const key = keyAt(x, y);
    setHoverKey(key ? { x: key.mark.x, y: key.mark.y, ease: key.mark.ease } : null);
    over.style.cursor = key ? "context-menu" : cursorFor(hit);
    const tip = !key && hit?.zone === "keys" ? `${hit.count} keyframe${hit.count === 1 ? "" : "s"} · click to open the keyframe editor` : "";
    if (over.title !== tip) over.title = tip;
    setHover({ x, y, hit });
    dirty("over");
    return;
  }
  const fps = fpsNow();
  // Alt places clips and edges between frames.
  if (drag.kind === "move" || drag.kind === "trim" || drag.kind === "slip" || drag.kind === "roll") drag.free = event.altKey;
  switch (drag.kind) {
    case "scrub":
      scrubTo(x);
      break;
    case "scroll": {
      const end = Math.max(timelineEnd(ed.project), frameOf(lane.clientWidth));
      ed.view.first = Math.max(0, ((x - drag.grab) / Math.max(1, lane.clientWidth)) * end);
      dirty("timeline", "over");
      break;
    }
    case "move": {
      if (!drag.moved && Math.abs(x - drag.x) < 3 && Math.abs(y - drag.y) < 4) return;
      drag.moved = true;
      const primary = findClip(drag.base, drag.primary);
      if (!primary) return;
      const raw = (x - drag.x) / ed.view.scale;
      const start = primary.clip.start + raw;
      const length = clipFrames(primary.clip, fps);
      const head = snap(start, drag.ids);
      const headLine = snapLine;
      const tail = snap(start + length, drag.ids);
      const tailLine = snapLine;
      // The edge nearer its snap point wins.
      let delta = raw;
      setSnapLine(null);
      if (headLine !== null && (tailLine === null || Math.abs(head - start) <= Math.abs(tail - start - length))) {
        delta = head - primary.clip.start;
        setSnapLine(headLine);
      } else if (tailLine !== null) {
        delta = tail - length - primary.clip.start;
        setSnapLine(tailLine);
      }
      // Off a snap the head lands on a whole frame; Alt places it between frames.
      if (snapLine === null && !drag.free) delta = Math.round(primary.clip.start + delta) - primary.clip.start;
      drag.delta = delta;
      // Up and down move between tracks of the clip's kind; video lists run upwards.
      const rowsNow = rows();
      const row = rowsNow.find((one) => y >= one.y && y < one.y + one.h);
      const list = primary.track.kind === "video" ? videoTracks(drag.base) : audioTracks(drag.base);
      const from = list.findIndex((one) => one.id === primary.track.id);
      if (row && row.track.kind === primary.track.kind) {
        const to = (primary.track.kind === "video" ? videoTracks(ed.project) : audioTracks(ed.project)).findIndex((one) => one.id === row.track.id);
        drag.shift = to - from;
      }
      applyMove(drag);
      break;
    }
    case "trim": {
      const found = findClip(drag.base, drag.id);
      if (!found) return;
      const edge = drag.side === "left" ? found.clip.start : clipEnd(found.clip, fps);
      const target = snap(edge + (x - drag.x) / ed.view.scale, withPartners(drag.base, [drag.id]));
      drag.delta = (snapLine === null && !drag.free ? Math.round(target) : target) - edge;
      applyTrim(drag);
      seek(drag.side === "left" ? edge + (drag.ripple ? 0 : drag.delta) : edge + drag.delta - 1, false);
      break;
    }
    case "slip":
      drag.delta = drag.free ? (x - drag.x) / ed.view.scale : Math.round((x - drag.x) / ed.view.scale);
      applySlip(drag);
      break;
    case "roll": {
      const left = findClip(drag.base, drag.left);
      if (!left) return;
      const cut = clipEnd(left.clip, fps);
      const target = snap(cut + (x - drag.x) / ed.view.scale, new Set([drag.left, drag.right]));
      drag.delta = (snapLine === null && !drag.free ? Math.round(target) : target) - cut;
      applyRoll(drag);
      seek(cut + drag.delta, false);
      break;
    }
    case "xfade":
      applyXfade(drag, x);
      break;
    case "fade":
      applyFade(drag, x);
      break;
    case "media":
      break;
  }
  dirty("timeline", "over", "viewer", "inspector");
}

const dragNames: Record<string, string> = { move: "Move", trim: "Trim", slip: "Slip", roll: "Roll", xfade: "Transition" };

export function onUp(): void {
  const done = drag;
  setDrag(null);
  setSnapLine(null);
  if (!done) return;
  if (done.kind === "move" && !done.moved) {
    restore();
    return;
  }
  if (done.kind === "fade") commit(done.side === "in" ? "Fade in" : "Fade out", () => undefined);
  else if (done.kind === "trim" && done.ripple) commit("Ripple trim", () => undefined);
  else if (dragNames[done.kind]) commit(dragNames[done.kind]!, () => undefined);
  dirty("timeline", "over");
}

export function cancelDrag(): boolean {
  if (!drag) return false;
  const kind = drag.kind;
  setDrag(null);
  setSnapLine(null);
  if (kind !== "scrub" && kind !== "scroll" && kind !== "media") restore();
  dirty("timeline", "over");
  return true;
}

export function onWheel(event: WheelEvent): void {
  event.preventDefault();
  const { x } = point(event);
  if (event.ctrlKey || event.altKey) {
    zoomBy(event.deltaY > 0 ? 1.25 : 0.8, frameOf(x));
    return;
  }
  if (event.shiftKey) {
    ed.view.scrollY += event.deltaY || event.deltaX;
  } else {
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    ed.view.first = Math.max(0, ed.view.first + delta / ed.view.scale);
  }
  clampScroll();
  dirty("timeline", "over");
}

function clipMenu(clip: TimelineClip, track: TimelineTrack): MenuEntry[] {
  const linked = selectionLinked();
  return [
    { label: "Cut", key: keysOf("cut"), run: cutSelection },
    { label: "Copy", key: keysOf("copy"), run: () => void copySelection() },
    { label: "Paste", key: keysOf("paste"), enabled: ed.clipboard.length > 0, run: pasteAtPlayhead },
    "separator",
    { label: "Delete", key: keysOf("deleteClip"), enabled: !track.locked, run: () => deleteSelection(false) },
    { label: "Ripple delete", key: keysOf("rippleDelete"), enabled: !track.locked, run: () => deleteSelection(true) },
    { label: "Split at playhead", key: keysOf("split"), run: splitAtPlayhead },
    "separator",
    { label: clip.enabled ? "Disable clip" : "Enable clip", key: "D", run: toggleEnabled },
    { label: linked ? "Unlink" : "Link", run: toggleLink },
    { label: "Cross dissolve from the clip before", enabled: Boolean(clipBefore(track, clip, fpsNow())), run: () => addTransition("crossfade") },
    { label: "Dip to black", run: () => addTransition("dipToBlack") },
    "separator",
    { label: "Open in source viewer", run: () => matchFrame(clip) },
  ];
}

/** Shows the file of a clip in the source viewer, with its in and out marked. */
export function matchFrame(clip: TimelineClip): void {
  const at = Math.min(clipEnd(clip, fpsNow()) - 1, Math.max(clip.start, ed.playhead));
  ed.source = { path: clip.source, seconds: sourceAt(clip, at, fpsNow()), in: clip.inSeconds, out: clip.outSeconds };
  ed.viewer = "source";
  ed.host.render();
}

export function onContext(event: MouseEvent): void {
  event.preventDefault();
  const { x, y } = point(event);
  // A keyframe: its ease, a hold, its value, delete.
  const key = keyAt(x, y);
  if (key) {
    if (!ed.selection.has(key.clip.id)) select([key.clip.id]);
    openKeyMenu(event.clientX, event.clientY, [{ clipId: key.clip.id, channel: key.mark.channel, index: key.mark.index }]);
    return;
  }
  const hit = hitAt(x, y);
  if (hit?.zone === "clip") {
    if (!ed.selection.has(hit.clip.id)) select([hit.clip.id]);
    popMenu(event.clientX, event.clientY, clipMenu(hit.clip, hit.row.track));
  } else if (hit?.zone === "empty" || hit?.zone === "ruler") {
    popMenu(event.clientX, event.clientY, [
      { label: "Paste at playhead", key: keysOf("paste"), enabled: ed.clipboard.length > 0, run: pasteAtPlayhead },
      { label: "Add marker", key: keysOf("addMarker"), run: addMarker },
      "separator",
      { label: "Add video track", run: () => addTrack("video") },
      { label: "Add audio track", run: () => addTrack("audio") },
    ]);
  }
}

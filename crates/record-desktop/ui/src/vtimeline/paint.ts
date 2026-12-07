// The two canvases of the lane: the tracks with the ruler, the marks and the
// markers; and over them the playhead, the guides, the drop of a file and the
// take that records.

import { token } from "../draw";
import { audioTracks, clipEnd, findClip, sourceLength, videoTracks } from "../vmodel";
import { dropTracks, tc, tcFine } from "../vops";
import { drawKeyShape } from "../vkeys";
import { dirty, ed } from "../vstate";
import { renderHeads } from "./chrome";
import { colors, roundRect, paintClip, paintClipControls, paintKeyDots } from "./clips";

// The eased brighten of the keyframes of the clip under the pointer.
let keyLit = { id: "", since: 0 };
import { RULER, BAR, main, over, fit, xOf, frameOf, fpsNow, rows, clampScroll, drag, hover, snapLine, hoverKey } from "./layout";

/** A step of the ruler, in frames, with at least `pixels` between labels. */
function rulerStep(pixels: number): number {
  const fps = fpsNow();
  // Parts of a frame first, for a lane zoomed until a frame is wide.
  const steps = [1 / 100, 1 / 50, 1 / 20, 1 / 10, 1 / 5, 1 / 4, 1 / 2, 1, 2, 5, 10, Math.round(fps / 2), fps, fps * 2, fps * 5, fps * 10, fps * 15, fps * 30, fps * 60, fps * 120, fps * 300, fps * 600, fps * 1800, fps * 3600];
  return steps.find((step) => step * ed.view.scale >= pixels) ?? steps[steps.length - 1]!;
}

export function paintMain(): void {
  const [g, width, height] = fit(main);
  ed.view.width = width;
  clampScroll();
  const c = colors();
  g.fillStyle = "#0b0e13";
  g.fillRect(0, 0, width, height);
  const list = rows();
  // The tracks.
  g.save();
  g.beginPath();
  g.rect(0, RULER, width, height - RULER - BAR);
  g.clip();
  for (const row of list) {
    g.fillStyle = row.track.kind === "video" ? "rgb(255 255 255 / 0.025)" : "rgb(255 255 255 / 0.018)";
    g.fillRect(0, row.y, width, row.h);
    if (row.track.locked) {
      g.fillStyle = "rgb(255 255 255 / 0.03)";
      for (let x = -row.h; x < width; x += 10) {
        g.beginPath();
        g.moveTo(x, row.y + row.h);
        g.lineTo(x + row.h, row.y);
        g.lineTo(x + row.h + 4, row.y);
        g.lineTo(x + 4, row.y + row.h);
        g.fill();
      }
    }
  }
  // The marked span over the tracks.
  if (ed.marks.in !== null || ed.marks.out !== null) {
    const from = xOf(ed.marks.in ?? 0);
    const to = ed.marks.out !== null ? xOf(ed.marks.out) : width;
    g.fillStyle = "rgb(65 214 224 / 0.05)";
    g.fillRect(from, RULER, to - from, height);
  }
  // Zoomed until frames are wide: every other frame a faint band behind the clips.
  const frameBands = ed.view.scale >= 24;
  if (frameBands) {
    g.fillStyle = "rgb(255 255 255 / 0.022)";
    for (let frame = Math.floor(ed.view.first); xOf(frame) < width; frame++) {
      if (frame % 2) g.fillRect(xOf(frame), RULER, ed.view.scale, height - RULER - BAR);
    }
  }
  for (const row of list) for (const clip of row.track.clips) paintClip(g, row, clip, c, width);
  // And the frame edges over them, faintly, so a clip between frames shows it.
  if (frameBands) {
    g.fillStyle = `rgb(255 255 255 / ${Math.min(0.09, 0.03 + ed.view.scale / 4000)})`;
    for (let frame = Math.ceil(ed.view.first); xOf(frame) < width; frame++) g.fillRect(Math.round(xOf(frame)), RULER, 1, height - RULER - BAR);
  }
  g.restore();

  // The ruler.
  // The ruler is a raised band; no line sets it apart.
  g.fillStyle = "#141922";
  g.fillRect(0, 0, width, RULER);
  const step = rulerStep(86);
  const minor = rulerStep(12);
  const near = (value: number) => Math.abs(value - Math.round(value)) < 1e-6;
  g.font = `10.5px ${token("--mono")}`;
  g.textBaseline = "middle";
  // Counted in steps, so parts of a frame add up without drift.
  for (let index = Math.floor(ed.view.first / minor); xOf(index * minor) < width; index++) {
    const frame = index * minor;
    const x = Math.round(xOf(frame)) + 0.5;
    const major = near(frame / step);
    const edge = minor < 1 && near(frame);
    g.fillStyle = major || edge ? c.muted : "#3a4456";
    g.fillRect(x, major ? RULER - 12 : edge ? RULER - 9 : RULER - 5, 1, major ? 11 : edge ? 8 : 4);
    if (major) {
      g.fillStyle = c.muted;
      // A whole frame shows its timecode; a part of one, its fraction.
      g.fillText(near(frame) ? tc(Math.round(frame)) : `+${(frame - Math.floor(frame + 1e-6)).toFixed(2).replace(/0+$/, "")}f`, x + 4, 9);
    }
  }
  // The marked span: the ruler tinted between in and out, with a small flag at each mark.
  if (ed.marks.in !== null || ed.marks.out !== null) {
    g.fillStyle = "rgb(65 214 224 / 0.14)";
    const from = xOf(ed.marks.in ?? 0);
    const to = ed.marks.out !== null ? xOf(ed.marks.out) : width;
    g.fillRect(from, 0, to - from, RULER);
  }
  for (const [frame, side] of [[ed.marks.in, 1], [ed.marks.out, -1]] as const) {
    if (frame === null) continue;
    const x = xOf(frame);
    g.fillStyle = c.cyan;
    g.beginPath();
    g.moveTo(x, RULER - 13);
    g.lineTo(x + 7 * side, RULER - 13);
    g.lineTo(x, RULER - 4);
    g.closePath();
    g.fill();
  }
  // The markers.
  for (const marker of ed.project.markers) {
    const x = xOf(marker.frame);
    if (x < -8 || x > width + 8) continue;
    g.fillStyle = token(`--${marker.color}`) || c.cyan;
    g.beginPath();
    g.moveTo(x - 5, 13);
    g.lineTo(x + 5, 13);
    g.lineTo(x + 5, 19);
    g.lineTo(x, 24);
    g.lineTo(x - 5, 19);
    g.closePath();
    g.fill();
  }
  renderHeads(list);
  dirty("overview");
}

/** The playhead, the guides, the drop and the take that records. */
export function paintOver(): void {
  const [g, width, height] = fit(over);
  const c = colors();
  const fps = fpsNow();
  // The take of a recording that runs: where it will land.
  const take = ed.take;
  const rec = ed.host.recording();
  if (take && rec.phase !== "idle") {
    const frames = Math.max(1, rec.seconds * fps);
    const list = rows();
    const v = take.newTrack ? list.find((one) => one.track.kind === "video") : list.find((one) => one.track.kind === "video" && one.track === videoTracks(ed.project).find((track) => !track.locked));
    const a = take.newTrack ? [...list].reverse().find((one) => one.track.kind === "audio") : list.find((one) => one.track.kind === "audio" && one.track === audioTracks(ed.project).find((track) => !track.locked));
    const x0 = xOf(take.frame);
    const x1 = xOf(take.frame + frames);
    const tape = ed.host.tape();
    for (const row of [v, a]) {
      if (!row) continue;
      const y = row.y + 1;
      const h = row.h - 2;
      g.save();
      roundRect(g, x0, y, Math.max(3, x1 - x0), h, 4);
      g.fillStyle = "rgb(247 75 103 / 0.26)";
      g.fill();
      g.clip();
      if (row.track.kind === "video") {
        for (const thumb of tape.thumbs) {
          const tx = xOf(take.frame + thumb.t * fps);
          const tw = (h - 15) * (16 / 9);
          if (tx + tw < 0 || tx > width) continue;
          g.globalAlpha = 0.75;
          g.drawImage(thumb.image, tx, y + 15, tw, h - 15);
        }
        g.globalAlpha = 1;
      } else if (tape.audio.t.length) {
        g.fillStyle = c.red;
        const middle = y + 15 + (h - 15) / 2;
        const reach = (h - 15) / 2 - 2;
        for (let i = 0; i < tape.audio.t.length; i += Math.max(1, Math.floor(tape.audio.t.length / Math.max(1, x1 - x0)))) {
          const px = xOf(take.frame + tape.audio.t[i]! * fps);
          g.fillRect(px, middle - tape.audio.high[i]! * reach, 1, Math.max(1, (tape.audio.high[i]! - tape.audio.low[i]!) * reach));
        }
      }
      g.fillStyle = c.red;
      g.fillRect(x0, y, Math.max(3, x1 - x0), 15);
      g.fillStyle = "#fff";
      g.font = "700 10.5px Segoe UI, system-ui, sans-serif";
      g.textBaseline = "middle";
      g.fillText(`● ${rec.phase === "paused" ? "PAUSED" : "REC"} ${tc(frames)}${take.newTrack ? " · new track" : " · insert"}`, Math.max(0, x0) + 6, y + 8, Math.max(0, x1 - Math.max(0, x0) - 8));
      g.restore();
    }
  }
  // A file dragged from the pool.
  if (drag?.kind === "media" && drag.row) {
    const tracks = dropTracks(drag.row.track);
    const length = Math.round(Math.max(1 / fps, (Number.isFinite(sourceLength(drag.item)) ? drag.item.seconds : 5)) * fps);
    for (const row of rows()) {
      const used = (row.track === tracks.video && drag.item.kind !== "audio") || (row.track === tracks.audio && drag.item.kind !== "image" && drag.item.hasAudio);
      if (!used) continue;
      roundRect(g, xOf(drag.frame), row.y + 1, length * ed.view.scale, row.h - 2, 4);
      // The drop as a tinted block: no outline.
      g.fillStyle = drag.insert ? "rgb(244 183 73 / 0.34)" : "rgb(65 214 224 / 0.32)";
      g.fill();
    }
    if (drag.insert) {
      g.fillStyle = c.amber;
      g.fillRect(xOf(drag.frame) - 1, RULER, 2, height - RULER - BAR);
    }
  }
  // The handles of the clip under the pointer, and of the selected clips.
  if (!drag || drag.kind === "fade") {
    const lit = drag?.kind === "fade" ? null : (hover?.hit ?? null);
    const hoverId = lit && "clip" in lit ? lit.clip.id : drag?.kind === "fade" ? drag.id : null;
    if (hoverId !== keyLit.id && !(hoverId && !drag)) keyLit.id = "";
    g.save();
    g.beginPath();
    g.rect(0, RULER, width, height - RULER - BAR);
    g.clip();
    for (const row of rows()) {
      for (const clip of row.track.clips) {
        if (clip.id === hoverId || ed.selection.has(clip.id)) paintClipControls(g, row, clip, lit);
        if (clip.id === hoverId && !drag) {
          if (keyLit.id !== clip.id) keyLit = { id: clip.id, since: performance.now() };
          const ease = Math.min(1, (performance.now() - keyLit.since) / 140);
          if (ease < 1) requestAnimationFrame(() => dirty("over"));
          paintKeyDots(g, row, clip, colors(), 1 - (1 - ease) * (1 - ease), lit?.zone === "keys" ? lit.t : undefined);
        }
      }
    }
    g.restore();
  }
  if (hoverKey && !drag) {
    g.fillStyle = "rgb(255 255 255 / 0.18)";
    g.beginPath();
    g.arc(hoverKey.x, hoverKey.y, 9, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = "#fff";
    drawKeyShape(g, hoverKey.x, hoverKey.y, 6, hoverKey.ease);
  }
  // Where a dragged clip or edge lands, to the part of a frame.
  const landing = dragLanding();
  if (landing !== null) {
    const text = tcFine(landing);
    g.font = `10.5px ${token("--mono")}`;
    const w = g.measureText(text).width + 10;
    const lx = Math.min(width - w - 2, Math.max(2, xOf(landing) + 4));
    g.fillStyle = "rgb(20 25 34 / 0.92)";
    roundRect(g, lx, RULER + 2, w, 16, 4);
    g.fill();
    g.fillStyle = c.amber;
    g.textBaseline = "middle";
    g.fillText(text, lx + 5, RULER + 10.5);
  }
  // The guide of a snap.
  if (snapLine !== null) {
    g.fillStyle = c.amber;
    g.fillRect(Math.round(xOf(snapLine)), RULER, 1, height - RULER - BAR);
  }
  // The blade follows the pointer.
  if (!drag && ed.tool === "blade" && hover?.hit?.zone === "clip") {
    const frame = Math.round(frameOf(hover.x));
    const row = hover.hit.row;
    g.fillStyle = c.red;
    g.fillRect(Math.round(xOf(frame)), row.y, 1, row.h);
  }
  // The playhead.
  const x = Math.round(xOf(ed.playhead)) + 0.5;
  if (x >= -6 && x <= width + 6) {
    g.fillStyle = c.red;
    g.fillRect(x - 0.5, RULER - 2, 1.5, height - RULER - BAR + 2);
    g.beginPath();
    g.moveTo(x - 6, 0);
    g.lineTo(x + 6, 0);
    g.lineTo(x + 6, 8);
    g.lineTo(x, 14);
    g.lineTo(x - 6, 8);
    g.closePath();
    g.fill();
  }
  const readout = document.getElementById("vt-tc");
  if (readout) {
    const text = tc(ed.playhead);
    if (readout.textContent !== text) readout.textContent = text;
  }
}

/** The frame a drag puts its clip or edge at: the head of a moved clip, the trimmed or rolled edge. */
function dragLanding(): number | null {
  if (!drag) return null;
  const fps = fpsNow();
  if (drag.kind === "move" && drag.moved) return findClip(ed.project, drag.primary)?.clip.start ?? null;
  if (drag.kind === "trim") {
    const clip = findClip(ed.project, drag.id)?.clip;
    return clip ? (drag.side === "left" ? clip.start : clipEnd(clip, fps)) : null;
  }
  if (drag.kind === "roll") {
    const clip = findClip(ed.project, drag.left)?.clip;
    return clip ? clipEnd(clip, fps) : null;
  }
  return null;
}

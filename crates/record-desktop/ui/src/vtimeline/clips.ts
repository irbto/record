// The drawing of one clip of the timeline: its picture strip or sound shape,
// its fades, level line, keyframes and transition, its head with the name,
// and on the overlay its fade handles and editor icons.

import { token } from "../draw";
import type { TimelineClip } from "../types";
import { quantize, frameAt, waveOf, want } from "../vframes";
import { clipBefore, clipEnd, clipFrames, fadeAt, valueAt, levelAt, sourceAt } from "../vmodel";
import { clipName } from "../vops";
import { channelNames, drawKeyShape } from "../vkeys";
import { ed } from "../vstate";
import { type Row, xOf, frameOf, fpsNow, type Hit, clipParts, keyMarks, keyDots } from "./layout";

// ---- Drawing. ----

export const colors = () => ({
  video: "#26314a",
  videoHead: "#33416a",
  audio: "#173a33",
  audioHead: "#1f4d43",
  cyan: token("--cyan"),
  green: token("--green"),
  amber: token("--amber"),
  red: token("--red"),
  purple: token("--purple"),
  muted: token("--muted"),
  text: token("--text"),
  dim: token("--dim"),
});

export function roundRect(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  g.beginPath();
  g.roundRect(x, y, Math.max(0, w), Math.max(0, h), Math.min(r, Math.abs(w) / 2, Math.abs(h) / 2));
}

/** The step of the times of the strip pictures, so near zooms share pictures. */
function niceStep(seconds: number): number {
  for (const step of [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300]) if (step >= seconds) return step;
  return 600;
}

export function paintClip(g: CanvasRenderingContext2D, row: Row, clip: TimelineClip, c: ReturnType<typeof colors>, width: number): void {
  const fps = fpsNow();
  const left = xOf(clip.start);
  const right = xOf(clipEnd(clip, fps));
  if (right < -2 || left > width + 2) return;
  const x = Math.max(-4, left);
  const w = Math.min(width + 4, right) - x;
  const y = row.y + 1;
  const h = row.h - 2;
  const video = row.track.kind === "video";
  const selected = ed.selection.has(clip.id);
  const off = !clip.enabled || (video ? row.track.hidden : row.track.muted);
  const item = ed.media.get(clip.source);
  g.save();
  g.globalAlpha = off ? 0.45 : 1;
  roundRect(g, left + 0.5, y, right - left - 1, h, 4);
  g.fillStyle = video ? c.video : c.audio;
  g.fill();
  g.save();
  g.clip();
  const band = 15;
  // The picture strip.
  if (video && w > 6) {
    const aspect = item && item.width && item.height ? item.width / item.height : 16 / 9;
    const tile = Math.max(24, (h - band) * aspect);
    const frames = tile / ed.view.scale;
    const step = niceStep((frames / fps) * clip.speed);
    const firstTile = Math.max(0, Math.floor((x - left) / tile));
    for (let k = firstTile; left + k * tile < Math.min(width, right); k++) {
      const tx = left + k * tile;
      const seconds = quantize(sourceAt(clip, clip.start + k * frames, fps), step);
      const picture = frameAt(clip.source, seconds, 160);
      if (picture) g.drawImage(picture, tx, y + band, tile, h - band);
      else want(clip.source, seconds, 160, 2);
    }
    g.fillStyle = "rgb(0 0 0 / 0.18)";
    g.fillRect(x, y + band, w, h - band);
  }
  // The sound shape.
  if (!video && w > 2) {
    const bins = waveOf(clip.source);
    const length = item?.seconds ?? 0;
    if (bins && length > 0) {
      const middle = y + band + (h - band) / 2;
      const reach = (h - band) / 2 - 2;
      g.fillStyle = off ? c.muted : c.green;
      g.globalAlpha = (off ? 0.45 : 1) * 0.85;
      const from = Math.max(0, Math.floor(x));
      const to = Math.min(width, Math.ceil(x + w));
      for (let px = from; px < to; px++) {
        const s0 = sourceAt(clip, frameOf(px), fps);
        const s1 = sourceAt(clip, frameOf(px + 1), fps);
        const i0 = Math.max(0, Math.floor((s0 / length) * bins.length));
        const i1 = Math.min(bins.length, Math.max(i0 + 1, Math.ceil((s1 / length) * bins.length)));
        let low = 0;
        let high = 0;
        for (let i = i0; i < i1; i++) {
          const bin = bins[i];
          if (!bin) continue;
          if (bin[0] < low) low = bin[0];
          if (bin[1] > high) high = bin[1];
        }
        // The shape follows the volume and the fades, as it will sound.
        const t = (frameOf(px) - clip.start) / fps;
        const level = levelAt(clip.volume, t) * fadeAt(clip, t, clipFrames(clip, fps) / fps);
        const top = middle - high * reach * level;
        g.fillRect(px, top, 1, Math.max(1, (high - low) * reach * level));
      }
      g.globalAlpha = off ? 0.45 : 1;
    }
  }
  // The fades: the part above each ramp is shaded, the ramp drawn over it.
  const length = clipFrames(clip, fps);
  for (const [seconds, at] of [[clip.fadeIn, 0], [clip.fadeOut, 1]] as const) {
    if (seconds <= 0) continue;
    const span = Math.min(length, seconds * fps) * ed.view.scale;
    const edge = at === 0 ? left : right;
    const end = at === 0 ? edge + span : edge - span;
    g.fillStyle = "rgb(0 0 0 / 0.42)";
    g.beginPath();
    g.moveTo(edge, y + band);
    g.lineTo(end, y + band);
    g.lineTo(edge, y + h);
    g.closePath();
    g.fill();
    g.strokeStyle = "rgb(255 255 255 / 0.85)";
    g.lineWidth = 1.25;
    g.beginPath();
    g.moveTo(edge, y + h);
    g.lineTo(end, y + band);
    g.stroke();
  }
  // The level line, eased as it will play, with its keyframes.
  const keys = video ? clip.opacity : clip.volume;
  if (keys.length) {
    const lineY = (value: number) => y + band + 2 + (1 - Math.min(1, value)) * (h - band - 4);
    g.strokeStyle = video ? c.text : c.amber;
    g.lineWidth = 1.2;
    g.beginPath();
    const from = Math.max(left, -2);
    const to = Math.min(right, width + 2);
    for (let px = from; px <= to; px += 2) {
      const value = levelAt(keys, (px - left) / ed.view.scale / fps);
      if (px === from) g.moveTo(px, lineY(value));
      else g.lineTo(px, lineY(value));
    }
    g.stroke();
  }
  // The keys of the level, and of the property the inspector works on along the foot of the selected clip.
  const property = ed.keyed;
  if (video && selected && property !== "opacity" && property !== "volume" && (clip.keys?.[property] ?? []).length) {
    const footY = y + h - 7;
    g.fillStyle = "rgb(0 0 0 / 0.45)";
    g.fillRect(left, footY - 7, right - left, 14);
    // The eased curve of the property across the foot, scaled to its keys' range.
    const list = clip.keys![property]!;
    const low = Math.min(...list.map((key) => key[1]));
    const high = Math.max(...list.map((key) => key[1]));
    if (high > low) {
      g.strokeStyle = "rgb(65 214 224 / 0.55)";
      g.lineWidth = 1;
      g.beginPath();
      for (let px = Math.max(left, -2); px <= Math.min(right, width + 2); px += 2) {
        const value = valueAt(list, (px - left) / ed.view.scale / fps, list[0]![1]);
        const py = footY + 5 - ((value - low) / (high - low)) * 10;
        if (px === Math.max(left, -2)) g.moveTo(px, py);
        else g.lineTo(px, py);
      }
      g.stroke();
    }
    g.fillStyle = c.text;
    g.font = "600 9.5px Segoe UI, system-ui, sans-serif";
    g.fillText(channelNames[property], Math.max(left, 0) + 8, footY - 0.5);
  }
  for (const mark of keyMarks(row, clip)) {
    g.fillStyle = mark.channel === "opacity" ? c.text : mark.channel === "volume" ? c.amber : c.cyan;
    drawKeyShape(g, mark.x, mark.y, 4.5, mark.ease);
  }
  paintKeyDots(g, row, clip, c, 0, undefined);
  // The transition from the clip before.
  if (clip.transitionIn && clip.transitionIn.seconds > 0) {
    const span = Math.min(length, clip.transitionIn.seconds * fps) * ed.view.scale;
    g.fillStyle = "rgb(172 122 255 / 0.32)";
    g.fillRect(left, y, span, h);
    g.strokeStyle = c.purple;
    g.lineWidth = 1;
    g.beginPath();
    if (clip.transitionIn.kind === "crossfade") {
      g.moveTo(left, y + band);
      g.lineTo(left + span, y + h);
      g.moveTo(left, y + h);
      g.lineTo(left + span, y + band);
    } else {
      g.moveTo(left, y + band);
      g.lineTo(left + span / 2, y + h);
      g.lineTo(left + span, y + band);
    }
    g.stroke();
  }
  // A selected clip is tinted all over, and its head takes the colour of its kind.
  if (selected) {
    g.fillStyle = video ? "rgb(65 214 224 / 0.16)" : "rgb(72 214 147 / 0.16)";
    g.fillRect(left, y, right - left, h);
  }
  // The head with the name.
  g.fillStyle = selected ? (video ? "#2b6f86" : "#2a7a5c") : video ? c.videoHead : c.audioHead;
  g.fillRect(left, y, right - left, band);
  g.fillStyle = off ? c.muted : c.text;
  g.font = "600 10.5px Segoe UI, system-ui, sans-serif";
  g.textBaseline = "middle";
  const label = `${clip.link ? "⛓ " : ""}${clipName(clip)}${clip.speed !== 1 ? ` · ${Math.round(clip.speed * 100)}%` : ""}${clip.enabled ? "" : " · off"}`;
  g.fillText(label, Math.max(left, 0) + 6, y + band / 2 + 0.5, Math.max(0, right - Math.max(left, 0) - 10));
  g.restore();
  g.restore();
  // The handle of a cut: a small tab at the foot where a transition can be pulled.
  const before = clipBefore(row.track, clip, fps);
  if (before && !row.track.locked) {
    const hx = xOf(clip.start + (clip.transitionIn ? clip.transitionIn.seconds * fps : 0));
    g.fillStyle = clip.transitionIn ? c.purple : "rgb(255 255 255 / 0.4)";
    g.beginPath();
    g.moveTo(hx - 5, y + h);
    g.lineTo(hx + 5, y + h);
    g.lineTo(hx, y + h - 6);
    g.closePath();
    g.fill();
  }
}

/** The fade handles and the editor icons of a clip under the pointer or selected, on the overlay. */
export function paintClipControls(g: CanvasRenderingContext2D, row: Row, clip: TimelineClip, lit: Hit | null): void {
  if (row.track.locked || ed.tool === "blade") return;
  const parts = clipParts(row, clip);
  if (parts.right - parts.left < 22) return;
  const c = colors();
  const on = (zone: string, side?: string) => lit && lit.zone === zone && "clip" in lit && lit.clip.id === clip.id && (side === undefined || ("side" in lit ? lit.side === side : "tab" in lit && lit.tab === side));
  for (const side of ["in", "out"] as const) {
    const handle = side === "in" ? parts.fadeIn : parts.fadeOut;
    const active = (side === "in" ? clip.fadeIn : clip.fadeOut) > 0;
    g.fillStyle = on("fade", side) ? "#fff" : active ? c.cyan : "rgb(226 232 240 / 0.8)";
    g.shadowColor = "rgb(0 0 0 / 0.6)";
    g.shadowBlur = 3;
    g.fillRect(handle.x - 4, handle.y - 4, 8, 8);
    g.shadowBlur = 0;
  }
  for (const icon of parts.icons) {
    const hot = on("open", icon.tab);
    g.fillStyle = hot ? "rgb(65 214 224 / 0.95)" : "rgb(12 15 20 / 0.82)";
    roundRect(g, icon.x, icon.y, icon.size, icon.size, 3);
    g.fill();
    g.strokeStyle = hot ? "#0c0c0c" : c.text;
    g.lineWidth = 1.2;
    g.beginPath();
    const [x, y, s] = [icon.x, icon.y, icon.size];
    if (icon.tab === "transform") {
      // Crop corners.
      g.moveTo(x + 4, y + 2.5);
      g.lineTo(x + 4, y + s - 4);
      g.lineTo(x + s - 2.5, y + s - 4);
      g.moveTo(x + 2.5, y + 4);
      g.lineTo(x + s - 4, y + 4);
      g.lineTo(x + s - 4, y + s - 2.5);
    } else {
      // A mask: a ring.
      g.ellipse(x + s / 2, y + s / 2, s / 2 - 3, s / 2 - 4, 0, 0, Math.PI * 2);
    }
    g.stroke();
  }
}

function diamond(g: CanvasRenderingContext2D, cx: number, cy: number, r: number): void {
  g.beginPath();
  g.moveTo(cx, cy - r);
  g.lineTo(cx + r, cy);
  g.lineTo(cx, cy + r);
  g.lineTo(cx - r, cy);
  g.closePath();
}

/**
 * The keyframes of a clip along its foot: a dot per key (near keys merged),
 * cyan for picture keys and amber for level keys, and the diamond badge at
 * the foot-left. Faint on the lane; `lit` draws them bright on the overlay,
 * `hot` the part under the pointer brightest.
 */
export function paintKeyDots(g: CanvasRenderingContext2D, row: Row, clip: TimelineClip, c: ReturnType<typeof colors>, lit: number, hot: number | null | undefined): void {
  const found = keyDots(row, clip);
  if (!found.count) return;
  const footY = row.y + row.h - 5;
  const r = Math.min(2.25, Math.max(1.25, ed.view.scale * 0.6));
  g.save();
  for (const dot of found.dots) {
    const isHot = hot !== undefined && hot !== null && Math.abs(dot.t - hot) < 1e-9;
    g.globalAlpha = isHot ? 1 : 0.5 + 0.4 * lit;
    g.fillStyle = dot.picture ? c.cyan : c.amber;
    g.beginPath();
    g.arc(dot.x, footY, isHot ? r + 1 : r, 0, Math.PI * 2);
    g.fill();
  }
  const b = found.badge;
  if (b) {
    const cx = b.x + b.size / 2;
    const cy = b.y + b.size / 2;
    const isHot = hot === null;
    g.globalAlpha = 1;
    g.fillStyle = isHot ? "rgb(255 255 255 / 0.22)" : `rgb(0 0 0 / ${0.45 - 0.1 * lit})`;
    roundRect(g, b.x - 2, b.y - 2, b.size + 4, b.size + 4, 3);
    g.fill();
    g.globalAlpha = isHot ? 1 : 0.65 + 0.3 * lit;
    g.fillStyle = isHot ? "#fff" : row.track.kind === "video" ? c.cyan : c.amber;
    diamond(g, cx, cy, b.size / 2 - 0.5);
    g.fill();
  }
  g.restore();
}

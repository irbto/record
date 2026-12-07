import { clamp } from "./geometry";
import type { BaseOp, Filter, Mask } from "./model";

// ---------------------------------------------------------------- canvases and filters

export function blank(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, w);
  canvas.height = Math.max(1, h);
  const c = canvas.getContext("2d")!;
  c.imageSmoothingQuality = "high";
  return [canvas, c];
}

/** A colour as #rrggbb and an alpha from 0 to 1. */
export function splitColor(color: string): { hex: string; alpha: number } {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color);
  if (!m) return { hex: "#000000", alpha: 1 };
  return { hex: `#${m[1]!.toLowerCase()}`, alpha: m[2] ? parseInt(m[2], 16) / 255 : 1 };
}

export function hexToHsv(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1, 7), 16) || 0;
  const r = ((n >> 16) & 255) / 255;
  const g = ((n >> 8) & 255) / 255;
  const b = (n & 255) / 255;
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  let h = 0;
  if (d) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
  }
  return [(h * 60 + 360) % 360, max ? d / max : 0, max];
}

export function hsvToHex(h: number, s: number, v: number): string {
  const f = (n: number) => {
    const k = (n + h / 60) % 6;
    return Math.round((v - v * s * Math.max(0, Math.min(k, 4 - k, 1))) * 255);
  };
  return `#${[f(5), f(3), f(1)].map((x) => x.toString(16).padStart(2, "0")).join("")}`;
}

/** Colours chosen lately in the picker, newest first. They last while the program runs. */
export const recentColors: string[] = [];

export function joinColor(hex: string, alpha: number): string {
  const a = Math.round(clamp(alpha, 0, 1) * 255);
  return a >= 255 ? hex : `${hex}${a.toString(16).padStart(2, "0")}`;
}

/** How far a filter reaches past what it is given, in pixels. */
export function filterReach(f: Filter): number {
  if (!f.on) return 0;
  if (f.kind === "blur") return f.amount * 2.5;
  if (f.kind === "shadow") return Math.max(Math.abs(f.dx), Math.abs(f.dy)) + f.amount * 2;
  if (f.kind === "glow") return f.amount * 2.5;
  return 0;
}

function filterCss(f: Filter): string {
  const a = f.amount;
  switch (f.kind) {
    case "blur":
      return `blur(${a / 2}px)`;
    case "shadow":
      return `drop-shadow(${f.dx}px ${f.dy}px ${a / 2}px ${f.color})`;
    case "glow":
      return `drop-shadow(0 0 ${a / 2}px ${f.color}) drop-shadow(0 0 ${a / 4}px ${f.color})`;
    case "brightness":
      return `brightness(${a / 100})`;
    case "contrast":
      return `contrast(${a / 100})`;
    case "saturate":
      return `saturate(${a / 100})`;
    case "hue":
      return `hue-rotate(${a}deg)`;
    case "grayscale":
      return `grayscale(${a / 100})`;
    case "sepia":
      return `sepia(${a / 100})`;
    case "invert":
      return `invert(${a / 100})`;
    default:
      return "none";
  }
}

/** Runs one filter over a canvas and returns a new canvas of the same size. */
export function applyFilter(src: HTMLCanvasElement, f: Filter, ox = 0, oy = 0): HTMLCanvasElement {
  const { width: w, height: h } = src;
  const [out, c] = blank(w, h);
  if (f.kind === "pixelate") {
    // Blocks keep to the grid of the picture, wherever the layer starts.
    const b = Math.max(2, Math.round(f.amount));
    const sx = ((ox % b) + b) % b;
    const sy = ((oy % b) + b) % b;
    const [small, s] = blank(Math.ceil((w + sx) / b), Math.ceil((h + sy) / b));
    s.scale(1 / b, 1 / b);
    s.drawImage(src, sx, sy);
    c.imageSmoothingEnabled = false;
    c.drawImage(small, -sx, -sy, small.width * b, small.height * b);
  } else if (f.kind === "noise") {
    c.drawImage(src, 0, 0);
    const image = c.getImageData(0, 0, w, h);
    const d = image.data;
    const amount = f.amount * 2.55;
    let seed = (f.id * 2654435761) >>> 0 || 1;
    for (let i = 0; i < d.length; i += 4) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      if (!d[i + 3]) continue;
      const n = ((seed >>> 8) / 16777216 - 0.5) * 2 * amount;
      d[i] = d[i]! + n;
      d[i + 1] = d[i + 1]! + n;
      d[i + 2] = d[i + 2]! + n;
    }
    c.putImageData(image, 0, 0);
  } else {
    c.filter = filterCss(f);
    c.drawImage(src, 0, 0);
  }
  return out;
}

/** The alpha of a mask over a region of the picture. */
export function maskCanvas(mask: Mask, x0: number, y0: number, w: number, h: number): HTMLCanvasElement {
  const [m, c] = blank(w, h);
  c.translate(-x0, -y0);
  if (mask.feather > 0) c.filter = `blur(${mask.feather / 2}px)`;
  c.fillStyle = "#fff";
  c.beginPath();
  if (mask.kind === "rect") c.rect(mask.x, mask.y, mask.w, mask.h);
  else c.ellipse(mask.x + mask.w / 2, mask.y + mask.h / 2, mask.w / 2, mask.h / 2, 0, 0, Math.PI * 2);
  c.fill();
  if (!mask.inverted) return m;
  const [inv, i] = blank(w, h);
  i.fillStyle = "#fff";
  i.fillRect(0, 0, w, h);
  i.globalCompositeOperation = "destination-out";
  i.drawImage(m, 0, 0);
  return inv;
}

export function applyOp(src: HTMLCanvasElement, op: BaseOp): HTMLCanvasElement {
  const { width: w, height: h } = src;
  switch (op.op) {
    case "crop": {
      const [next, c] = blank(op.w, op.h);
      c.drawImage(src, -op.x, -op.y);
      return next;
    }
    case "turn": {
      const [next, c] = blank(h, w);
      if (op.dir > 0) {
        c.translate(h, 0);
        c.rotate(Math.PI / 2);
      } else {
        c.translate(0, w);
        c.rotate(-Math.PI / 2);
      }
      c.drawImage(src, 0, 0);
      return next;
    }
    case "flip": {
      const [next, c] = blank(w, h);
      if (op.horizontal) c.setTransform(-1, 0, 0, 1, w, 0);
      else c.setTransform(1, 0, 0, -1, 0, h);
      c.drawImage(src, 0, 0);
      return next;
    }
    case "resize": {
      const [next, c] = blank(op.w, op.h);
      c.drawImage(src, 0, 0, op.w, op.h);
      return next;
    }
    case "canvas": {
      const [next, c] = blank(op.w, op.h);
      c.fillStyle = op.color;
      c.fillRect(0, 0, op.w, op.h);
      c.drawImage(src, op.ox, op.oy);
      return next;
    }
  }
}

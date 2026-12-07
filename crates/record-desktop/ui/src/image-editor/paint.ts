import { arrowHead, distance, fontOf, frameOf, normalize, rotate } from "./geometry";
import { FONT, LINE_HEIGHT, isBox } from "./model";
import type { Point, Shape } from "./model";

// ---------------------------------------------------------------- painting

function luminance(hex: string): number {
  const value = parseInt(hex.slice(1, 7), 16);
  const r = (value >> 16) & 255;
  const g = (value >> 8) & 255;
  const b = value & 255;
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function smoothPath(g: CanvasRenderingContext2D, pts: Point[]): void {
  const first = pts[0]!;
  g.moveTo(first.x, first.y);
  if (pts.length === 1) {
    g.lineTo(first.x + 0.01, first.y);
    return;
  }
  for (let i = 1; i < pts.length - 1; i++) {
    const p = pts[i]!;
    const next = pts[i + 1]!;
    g.quadraticCurveTo(p.x, p.y, (p.x + next.x) / 2, (p.y + next.y) / 2);
  }
  const last = pts[pts.length - 1]!;
  g.lineTo(last.x, last.y);
}

const scratch = document.createElement("canvas");

/**
 * Draws one shape at full opacity on a context in image space. Opacity and
 * blending are applied when the layer is composited. Redaction reads what
 * lies under it from `source`, which is in image space.
 */
export function paint(g: CanvasRenderingContext2D, shape: Shape, source: HTMLCanvasElement = g.canvas): void {
  g.save();
  g.globalAlpha = 1;
  g.lineCap = "round";
  g.lineJoin = "round";
  g.strokeStyle = shape.stroke;
  g.fillStyle = shape.fill || shape.stroke;
  g.lineWidth = shape.width;
  const f = frameOf(shape);
  if (isBox(shape.kind) && shape.kind !== "blur") {
    g.translate(f.cx, f.cy);
    g.rotate(f.rot);
  }
  switch (shape.kind) {
    case "rect": {
      g.beginPath();
      g.roundRect(-f.w / 2, -f.h / 2, f.w, f.h, Math.min(shape.radius, f.w / 2, f.h / 2));
      if (shape.fill) g.fill();
      if (shape.width > 0) g.stroke();
      break;
    }
    case "ellipse": {
      g.beginPath();
      g.ellipse(0, 0, f.w / 2, f.h / 2, 0, 0, Math.PI * 2);
      if (shape.fill) g.fill();
      if (shape.width > 0) g.stroke();
      break;
    }
    case "line":
    case "pen":
    case "highlight": {
      if (shape.kind === "highlight") g.lineCap = "square";
      g.beginPath();
      if (shape.kind === "line") {
        g.moveTo(shape.pts[0]!.x, shape.pts[0]!.y);
        g.lineTo(shape.pts[1]!.x, shape.pts[1]!.y);
      } else smoothPath(g, shape.pts);
      g.stroke();
      break;
    }
    case "arrow": {
      const [a, b] = shape.pts as [Point, Point];
      const reach = distance(a, b);
      const head = Math.min(arrowHead(shape), reach * 0.9);
      const angle = Math.atan2(b.y - a.y, b.x - a.x);
      const back = { x: b.x - Math.cos(angle) * head * 0.8, y: b.y - Math.sin(angle) * head * 0.8 };
      g.beginPath();
      g.moveTo(a.x, a.y);
      g.lineTo(back.x, back.y);
      g.stroke();
      g.fillStyle = shape.stroke;
      g.beginPath();
      const side = rotate({ x: -head, y: head * 0.5 }, angle);
      const other = rotate({ x: -head, y: -head * 0.5 }, angle);
      g.moveTo(b.x, b.y);
      g.lineTo(b.x + side.x, b.y + side.y);
      g.lineTo(b.x + other.x, b.y + other.y);
      g.closePath();
      g.fill();
      break;
    }
    case "text": {
      if (shape.fill) {
        g.fillStyle = shape.fill;
        g.beginPath();
        g.roundRect(-f.w / 2, -f.h / 2, f.w, f.h, Math.min(shape.radius, f.w / 2, f.h / 2));
        g.fill();
      }
      g.fillStyle = shape.stroke;
      g.font = fontOf(shape);
      g.textBaseline = "middle";
      const pad = shape.fontSize * 0.25;
      const line = shape.fontSize * LINE_HEIGHT;
      shape.text.split("\n").forEach((text, i) => g.fillText(text, -f.w / 2 + pad, -f.h / 2 + pad + line * i + line / 2));
      break;
    }
    case "step": {
      g.beginPath();
      g.arc(0, 0, f.w / 2, 0, Math.PI * 2);
      g.fillStyle = shape.stroke;
      g.fill();
      g.fillStyle = luminance(shape.stroke) > 0.6 ? "#0c0c0c" : "#ffffff";
      g.font = `700 ${shape.fontSize}px ${FONT}`;
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.fillText(String(shape.num), 0, shape.fontSize * 0.04);
      break;
    }
    case "blur": {
      const r = normalize({ x: shape.x, y: shape.y, w: shape.w, h: shape.h });
      const x = Math.floor(r.x);
      const y = Math.floor(r.y);
      const w = Math.ceil(r.w + r.x - x);
      const h = Math.ceil(r.h + r.y - y);
      if (w < 1 || h < 1) break;
      const block = Math.max(2, shape.strength);
      if (shape.blur === "pixelate") {
        scratch.width = Math.max(1, Math.ceil(w / block));
        scratch.height = Math.max(1, Math.ceil(h / block));
        const s = scratch.getContext("2d")!;
        s.imageSmoothingEnabled = true;
        s.drawImage(source, x, y, scratch.width * block, scratch.height * block, 0, 0, scratch.width, scratch.height);
        g.beginPath();
        g.rect(x, y, w, h);
        g.clip();
        g.imageSmoothingEnabled = false;
        g.drawImage(scratch, 0, 0, scratch.width, scratch.height, x, y, scratch.width * block, scratch.height * block);
      } else {
        const pad = block * 2;
        scratch.width = w + pad * 2;
        scratch.height = h + pad * 2;
        const s = scratch.getContext("2d")!;
        s.clearRect(0, 0, scratch.width, scratch.height);
        s.drawImage(source, x - pad, y - pad, w + pad * 2, h + pad * 2, 0, 0, w + pad * 2, h + pad * 2);
        g.beginPath();
        g.rect(x, y, w, h);
        g.clip();
        g.filter = `blur(${block / 2}px)`;
        g.drawImage(scratch, x - pad, y - pad);
      }
      break;
    }
  }
  g.restore();
}

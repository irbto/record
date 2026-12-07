// The 3D orbit gizmo, shared by the Pan/Crop editor's panel and the program
// viewer: a ball that orbits the picture (drag inside: up and down tilt about
// X, left and right turn about Y) inside a ring that rolls it. Shift moves in
// fine steps, Ctrl snaps the roll to 15°, and the angles have no limits: past
// 90° the back of the picture shows.

import { token } from "./draw";

/** The inner edge of the ring, as a fraction of the gizmo's radius. */
export const GIZMO_RING = 0.78;

export type GizmoPart = "orbit" | "ring";

export interface Turns {
  rotateX: number;
  rotateY: number;
  rotation: number;
}

/** Which part of a gizmo of radius `r` a point from its centre falls on, or null outside it. */
export function gizmoPart(x: number, y: number, r: number): GizmoPart | null {
  const d = Math.hypot(x, y);
  if (d > r) return null;
  return d > r * GIZMO_RING ? "ring" : "orbit";
}

export interface GizmoGrab {
  part: GizmoPart;
  /** The pointer at the press, in page pixels, and its angle about the centre. */
  x: number;
  y: number;
  angle: number;
  from: Turns;
}

/** Starts a drag at a point from the gizmo's centre (page `x`, `y` for the orbit). */
export function grabGizmo(part: GizmoPart, x: number, y: number, local: { x: number; y: number }, from: Turns): GizmoGrab {
  return { part, x, y, angle: Math.atan2(local.y, local.x), from: { rotateX: from.rotateX, rotateY: from.rotateY, rotation: from.rotation } };
}

const wrap = (degrees: number) => ((((degrees + 180) % 360) + 360) % 360) - 180;
const tenth = (degrees: number) => Math.round(degrees * 10) / 10;

/** The turns a drag gives: only the ones its part changes. */
export function dragGizmo(grab: GizmoGrab, x: number, y: number, local: { x: number; y: number }, keys: { shiftKey: boolean; ctrlKey: boolean }): Partial<Turns> {
  const fine = keys.shiftKey ? 0.2 : 1;
  if (grab.part === "ring") {
    let rotation = wrap(grab.from.rotation + (((Math.atan2(local.y, local.x) - grab.angle) * 180) / Math.PI) * fine);
    if (keys.ctrlKey) rotation = Math.round(rotation / 15) * 15;
    return { rotation: tenth(rotation) };
  }
  // No limits: the orbit wraps on and on, like the roll.
  return { rotateX: tenth(grab.from.rotateX - (y - grab.y) * 0.8 * fine), rotateY: tenth(grab.from.rotateY + (x - grab.x) * 0.8 * fine) };
}

/** Paints the gizmo centred at `cx`, `cy` with radius `r`, turned like the picture. */
export function drawGizmo(g: CanvasRenderingContext2D, cx: number, cy: number, r: number, state: Turns, active: GizmoPart | null): void {
  const inner = r * GIZMO_RING;
  // The ring: roll.
  g.lineWidth = r - inner;
  g.strokeStyle = active === "ring" ? token("--surface-13") : token("--surface-9");
  g.beginPath();
  g.arc(cx, cy, (r + inner) / 2, 0, Math.PI * 2);
  g.stroke();
  const roll = (state.rotation * Math.PI) / 180 - Math.PI / 2;
  g.fillStyle = token("--cyan");
  g.beginPath();
  g.arc(cx + Math.cos(roll) * ((r + inner) / 2), cy + Math.sin(roll) * ((r + inner) / 2), Math.max(1, (r - inner) / 2 - 1), 0, Math.PI * 2);
  g.fill();
  // The ball: orbit.
  g.fillStyle = active === "orbit" ? token("--surface-11") : token("--surface-6");
  g.beginPath();
  g.arc(cx, cy, inner - 3, 0, Math.PI * 2);
  g.fill();
  // The axes turned like the picture: X red, Y green, Z (towards the viewer) cyan.
  const ax = (state.rotateX * Math.PI) / 180;
  const ay = (state.rotateY * Math.PI) / 180;
  const az = (state.rotation * Math.PI) / 180;
  const turn = (v: [number, number, number]): [number, number, number] => {
    let [x, y, z] = v;
    // As the renderer: roll, then tilt about X (top away), then turn about Y (right away).
    [x, y] = [x * Math.cos(az) - y * Math.sin(az), x * Math.sin(az) + y * Math.cos(az)];
    [y, z] = [y * Math.cos(ax) + z * Math.sin(ax), -y * Math.sin(ax) + z * Math.cos(ax)];
    [x, z] = [x * Math.cos(ay) - z * Math.sin(ay), x * Math.sin(ay) + z * Math.cos(ay)];
    return [x, y, z];
  };
  const len = inner - 12;
  const dot = Math.max(5, Math.min(7, r / 8));
  const axes: [string, [number, number, number], string][] = [
    ["X", [1, 0, 0], token("--red")],
    ["Y", [0, -1, 0], token("--green")],
    ["Z", [0, 0, -1], token("--cyan")],
  ];
  // The picture's face, as a small card.
  const corners = ([[-1, -0.56, 0], [1, -0.56, 0], [1, 0.56, 0], [-1, 0.56, 0]] as [number, number, number][]).map(turn);
  g.fillStyle = token("--surface-13");
  g.globalAlpha = 0.55;
  g.beginPath();
  corners.forEach(([x, y], index) => (index ? g.lineTo(cx + x * len * 0.62, cy + y * len * 0.62) : g.moveTo(cx + x * len * 0.62, cy + y * len * 0.62)));
  g.closePath();
  g.fill();
  g.globalAlpha = 1;
  const drawn = axes.map(([name, v, tone]) => ({ name, tone, p: turn(v) })).sort((a, b) => b.p[2] - a.p[2]);
  g.font = `700 ${dot >= 7 ? 10 : 8}px Segoe UI, system-ui, sans-serif`;
  g.textAlign = "center";
  g.textBaseline = "middle";
  for (const { name, tone, p } of drawn) {
    const x = cx + p[0] * len;
    const y = cy + p[1] * len;
    g.globalAlpha = p[2] > 0.2 ? 0.45 : 1;
    g.strokeStyle = tone;
    g.lineWidth = 2;
    g.beginPath();
    g.moveTo(cx, cy);
    g.lineTo(x, y);
    g.stroke();
    g.fillStyle = tone;
    g.beginPath();
    g.arc(x, y, dot, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = token("--ground");
    g.fillText(name, x, y + 0.5);
  }
  g.globalAlpha = 1;
}

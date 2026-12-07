import { button, el } from "./dom";
import { hexToHsv, hsvToHex, joinColor, recentColors, splitColor } from "./filters";
import { clamp } from "./geometry";
import { ICONS } from "./icons";
import { closeMenu } from "./menu";
import { COLORS, STYLE_LABELS } from "./model";
import { styleOf } from "./panels";
import { setCursor } from "./selection";
import { E } from "./state";
import { setStyle } from "./tools";
import { dpr } from "./view";

// ---------------------------------------------------------------- colour picker

interface PickerOptions {
  title: string;
  get(): string;
  /** Called on every change. Changes with one `gesture` share one history step. */
  set(value: string, gesture: string): void;
  allowNone?: boolean;
}

export function closePicker(): void {
  E.picker?.close();
}

export function openPicker(anchor: HTMLElement, opts: PickerOptions): void {
  if (E.picker) {
    const same = E.picker.anchor === anchor;
    closePicker();
    if (same) return;
  }
  closeMenu();
  const start = opts.get();
  const first = splitColor(start || "#000000");
  let alpha = start ? first.alpha : 1;
  let [h, s, v] = hexToHsv(first.hex);
  let gesture = `g:pick${++E.gestures}`;
  const fresh = () => (gesture = `g:pick${++E.gestures}`);
  const value = () => joinColor(hsvToHex(h, s, v), alpha);

  const node = el("div", "ie-picker");
  node.setAttribute("role", "dialog");
  node.setAttribute("aria-label", opts.title);
  const head = el("div", "ie-picker-head");
  const title = el("span", "", "");
  title.textContent = opts.title;
  const now = el("span", "ie-picker-now");
  head.append(title, now);

  const SIZE = 168;
  const OUT = SIZE / 2 - 1;
  const IN = OUT - 14;
  const SQ = (IN - 5) * Math.SQRT2;
  const ratio = dpr();
  const wheel = el("canvas", "ie-wheel");
  wheel.width = SIZE * ratio;
  wheel.height = SIZE * ratio;
  wheel.style.width = wheel.style.height = `${SIZE}px`;
  wheel.title = "Ring: hue. Square: saturation across, brightness up.";

  const paintWheel = () => {
    const c = wheel.getContext("2d")!;
    c.setTransform(ratio, 0, 0, ratio, 0, 0);
    c.clearRect(0, 0, SIZE, SIZE);
    const cx = SIZE / 2;
    const ring = c.createConicGradient(-Math.PI / 2, cx, cx);
    for (let i = 0; i <= 12; i++) ring.addColorStop(i / 12, `hsl(${i * 30} 100% 50%)`);
    c.beginPath();
    c.arc(cx, cx, OUT, 0, Math.PI * 2);
    c.arc(cx, cx, IN, 0, Math.PI * 2, true);
    c.fillStyle = ring;
    c.fill();
    const x0 = cx - SQ / 2;
    c.fillStyle = `hsl(${h} 100% 50%)`;
    c.fillRect(x0, x0, SQ, SQ);
    const white = c.createLinearGradient(x0, 0, x0 + SQ, 0);
    white.addColorStop(0, "#fff");
    white.addColorStop(1, "rgb(255 255 255 / 0)");
    c.fillStyle = white;
    c.fillRect(x0, x0, SQ, SQ);
    const black = c.createLinearGradient(0, x0, 0, x0 + SQ);
    black.addColorStop(0, "rgb(0 0 0 / 0)");
    black.addColorStop(1, "#000");
    c.fillStyle = black;
    c.fillRect(x0, x0, SQ, SQ);
    const marker = (x: number, y: number, r: number) => {
      c.beginPath();
      c.arc(x, y, r, 0, Math.PI * 2);
      c.lineWidth = 3;
      c.strokeStyle = "#0c0c0c";
      c.stroke();
      c.lineWidth = 1.5;
      c.strokeStyle = "#ffffff";
      c.stroke();
    };
    const angle = (h / 180) * Math.PI - Math.PI / 2;
    marker(cx + Math.cos(angle) * ((OUT + IN) / 2), cx + Math.sin(angle) * ((OUT + IN) / 2), 5);
    marker(x0 + s * SQ, x0 + (1 - v) * SQ, 5);
  };

  const alphaRange = el("input", "ie-alpha");
  alphaRange.type = "range";
  alphaRange.min = "0";
  alphaRange.max = "100";
  alphaRange.setAttribute("aria-label", "Alpha");
  const alphaNumber = el("input", "ie-number");
  alphaNumber.type = "number";
  alphaNumber.min = "0";
  alphaNumber.max = "100";
  const alphaRow = el("div", "ie-picker-row");
  alphaRow.append(el("span", "ie-label", "Alpha"), alphaRange, alphaNumber);

  const hexInput = el("input", "ie-number ie-hex");
  hexInput.type = "text";
  hexInput.maxLength = 9;
  hexInput.spellcheck = false;
  hexInput.setAttribute("aria-label", "Hex");
  const hexRow = el("div", "ie-picker-row");
  const dropper = button("ie-icon small", ICONS.eyedropper, "Take a colour from the picture", () => {
    E.pickColor = (hex) => {
      [h, s, v] = hexToHsv(hex);
      fresh();
      emit();
    };
    dropper.classList.add("on");
    setCursor(null);
    E.say("Click the picture to take a colour");
  });
  hexRow.append(el("span", "ie-label", "Hex"), hexInput, dropper);
  if (opts.allowNone)
    hexRow.append(
      button("ie-btn small", "None", "No colour", () => {
        fresh();
        opts.set("", gesture);
        sync();
      }),
    );

  const swatchRow = (label: string, colors: string[]) => {
    const wrap = el("div", "ie-picker-swatches");
    wrap.append(el("span", "ie-label", label));
    const list = el("div", "ie-swatches");
    for (const color of colors) {
      const chip = button("ie-chip", "", color, () => {
        const parts = splitColor(color);
        [h, s, v] = hexToHsv(parts.hex);
        alpha = parts.alpha;
        fresh();
        emit();
      });
      chip.style.background = color;
      list.append(chip);
    }
    wrap.append(list);
    return wrap;
  };
  node.append(head, wheel, alphaRow, hexRow, swatchRow("Theme", COLORS));
  if (recentColors.length) node.append(swatchRow("Recent", recentColors));

  function sync(): void {
    const current = opts.get();
    now.style.background = current || "transparent";
    now.classList.toggle("none", !current);
    if (document.activeElement !== hexInput) hexInput.value = current || "none";
    const pct = String(Math.round(alpha * 100));
    if (document.activeElement !== alphaRange) alphaRange.value = pct;
    if (document.activeElement !== alphaNumber) alphaNumber.value = pct;
    alphaRange.style.setProperty("--solid", hsvToHex(h, s, v));
    dropper.classList.toggle("on", E.pickColor !== null);
    paintWheel();
  }
  function emit(): void {
    opts.set(value(), gesture);
    sync();
  }

  wheel.addEventListener("pointerdown", (event) => {
    const r = wheel.getBoundingClientRect();
    const at = (e: PointerEvent) => ({ x: e.clientX - r.left - SIZE / 2, y: e.clientY - r.top - SIZE / 2 });
    const p = at(event);
    const d = Math.hypot(p.x, p.y);
    const zone = d >= IN - 3 && d <= OUT + 3 ? "ring" : Math.abs(p.x) <= SQ / 2 + 4 && Math.abs(p.y) <= SQ / 2 + 4 ? "square" : null;
    if (!zone) return;
    event.preventDefault();
    fresh();
    wheel.setPointerCapture(event.pointerId);
    const move = (e: PointerEvent) => {
      const q = at(e);
      if (zone === "ring") h = (((Math.atan2(q.y, q.x) + Math.PI / 2) * 180) / Math.PI + 360) % 360;
      else {
        s = clamp((q.x + SQ / 2) / SQ, 0, 1);
        v = clamp(1 - (q.y + SQ / 2) / SQ, 0, 1);
      }
      emit();
    };
    move(event);
    const onMove = (e: PointerEvent) => move(e);
    const onUp = () => {
      wheel.removeEventListener("pointermove", onMove);
      wheel.removeEventListener("pointerup", onUp);
      wheel.removeEventListener("lostpointercapture", onUp);
    };
    wheel.addEventListener("pointermove", onMove);
    wheel.addEventListener("pointerup", onUp);
    wheel.addEventListener("lostpointercapture", onUp);
  });
  alphaRange.addEventListener("pointerdown", fresh);
  alphaRange.addEventListener("keydown", fresh);
  alphaRange.addEventListener("input", () => {
    alpha = Number(alphaRange.value) / 100;
    emit();
  });
  alphaNumber.addEventListener("change", () => {
    fresh();
    alpha = clamp(Number(alphaNumber.value) || 0, 0, 100) / 100;
    emit();
  });
  hexInput.addEventListener("change", () => {
    const text = hexInput.value.trim().replace(/^#?/, "#");
    const full = /^#[0-9a-f]{3}$/i.test(text) ? `#${[...text.slice(1)].map((c) => c + c).join("")}` : text;
    if (!/^#([0-9a-f]{6}|[0-9a-f]{8})$/i.test(full)) return sync();
    const parts = splitColor(full);
    [h, s, v] = hexToHsv(parts.hex);
    alpha = parts.alpha;
    fresh();
    emit();
  });

  const outside = (event: PointerEvent) => {
    const target = event.target as Node;
    if (node.contains(target) || anchor.contains(target)) return;
    if (E.pickColor && target === E.view) return;
    close();
  };
  function close(): void {
    node.remove();
    window.removeEventListener("pointerdown", outside, true);
    E.picker = null;
    E.pickColor = null;
    const final = opts.get();
    if (final && final !== start) {
      const index = recentColors.indexOf(final);
      if (index >= 0) recentColors.splice(index, 1);
      recentColors.unshift(final);
      recentColors.length = Math.min(recentColors.length, 10);
    }
    setCursor(null);
  }

  E.root.append(node);
  sync();
  const a = anchor.getBoundingClientRect();
  const r = node.getBoundingClientRect();
  let top = a.bottom + 6;
  if (top + r.height > innerHeight - 4) top = a.top - r.height - 6;
  node.style.left = `${clamp(a.left, 4, Math.max(4, innerWidth - r.width - 4))}px`;
  node.style.top = `${clamp(top, 4, Math.max(4, innerHeight - r.height - 4))}px`;
  window.addEventListener("pointerdown", outside, true);
  E.picker = { node, anchor, close };
}

export function initPicker(): void {
  E.picker = null;
  E.gestures = 0;

  for (const [part, key] of [
    [E.swatchStroke, "stroke"],
    [E.swatchFill, "fill"],
  ] as const) {
    part.addEventListener("click", () =>
      openPicker(part, { title: STYLE_LABELS[key], get: () => styleOf()[key], set: (value, gesture) => setStyle(key, value, gesture), allowNone: key === "fill" }),
    );
  }
}

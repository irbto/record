// Canvas drawing: the scopes, the spectrum, the meters, pictures, and the three
// small drawings of the home screen.

const styles = getComputedStyle(document.documentElement);

/** Reads one color or font token from the style sheet. */
export function token(name: string): string {
  return styles.getPropertyValue(name).trim();
}

/** Sizes a canvas to its box at the pixel ratio of the screen and clears it. */
function fit(canvas: HTMLCanvasElement): [CanvasRenderingContext2D, number, number] {
  const ratio = window.devicePixelRatio || 1;
  const box = canvas.getBoundingClientRect();
  const width = Math.max(1, Math.round(box.width * ratio));
  const height = Math.max(1, Math.round(box.height * ratio));
  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
  }
  const g = canvas.getContext("2d")!;
  g.setTransform(ratio, 0, 0, ratio, 0, 0);
  g.clearRect(0, 0, box.width, box.height);
  return [g, box.width, box.height];
}

/** The lowest and highest sample of each audio block of the last seconds. */
export class Trace {
  private low: number[] = [];
  private high: number[] = [];
  private limit = 282;
  /** Every block pushed since the last clear, to place each one in time. */
  private total = 0;
  /** When the newest block came, and how long one block lasts, in ms. */
  private last = 0;
  private period = 1024 / 48;

  /** Sets how many blocks six seconds hold at this sample rate. */
  setRate(sampleRate: number, blockFrames = 1024): void {
    this.limit = Math.max(16, Math.round((6 * sampleRate) / blockFrames));
    this.period = (blockFrames / sampleRate) * 1000;
  }

  push([low, high]: [number, number]): void {
    this.low.push(low);
    this.high.push(high);
    this.total += 1;
    this.last = performance.now();
    const extra = this.low.length - this.limit;
    if (extra > 0) {
      this.low.splice(0, extra);
      this.high.splice(0, extra);
    }
  }

  clear(): void {
    this.low = [];
    this.high = [];
    this.total = 0;
    this.last = 0;
  }

  /** Returns the loudest absolute sample of the newest blocks. */
  peak(blocks: number): number {
    let peak = 0;
    for (let index = Math.max(0, this.low.length - blocks); index < this.low.length; index++) {
      peak = Math.max(peak, -this.low[index]!, this.high[index]!);
    }
    return Math.min(1, peak);
  }

  /** How many blocks the trace holds, and how many fit in its six seconds. */
  get size(): number {
    return this.low.length;
  }
  get capacity(): number {
    return this.limit;
  }

  /** The extent of one block, oldest first. */
  at(index: number): [number, number] {
    return [this.low[index] ?? 0, this.high[index] ?? 0];
  }

  /**
   * How far the newest block has moved since it came, from 0 to 1 of one
   * block. The trace scrolls between blocks with it, so it moves smoothly.
   */
  drift(now: number): number {
    if (!this.last) return 0;
    return Math.min(1, Math.max(0, (now - this.last) / this.period));
  }
}

/** A sample at or above this counts as clipped. */
const clipLevel = 0.999;
/** The floor of the meters, the scopes, and the spectrum, in dB. */
const floor = -60;
const labelFont = () => `10px ${token("--mono")}`;
const decibels = (level: number) => (level > 0 ? 20 * Math.log10(level) : -Infinity);

/** A color token of the form #rrggbb with an opacity. Other forms stay as they are. */
function withAlpha(color: string, alpha: number): string {
  if (!/^#[0-9a-f]{6}$/i.test(color)) return color;
  return color + Math.round(Math.max(0, Math.min(1, alpha)) * 255).toString(16).padStart(2, "0");
}

/** One faint line across a plot. */
function hairline(g: CanvasRenderingContext2D, x: number, y: number, width: number, height: number, alpha: number): void {
  g.globalAlpha = alpha;
  g.fillRect(Math.round(x), Math.round(y), Math.max(1, Math.round(width)), Math.max(1, Math.round(height)));
  g.globalAlpha = 1;
}

/**
 * Draws six seconds of one channel: a filled envelope that scrolls to the
 * left, the dB lines at 0, -6, -12 and -20 dB, one line per second, and a
 * red mark where the signal clipped.
 */
export function scope(canvas: HTMLCanvasElement, trace: Trace, color: string, now = performance.now()): void {
  const [g, width, height] = fit(canvas);
  const gutter = 34;
  const plot = Math.max(1, width - gutter);
  const middle = Math.round(height / 2);
  const reach = height / 2 - 3;
  const muted = token("--muted");
  // The grid: the dB lines with their labels at the right, the seconds.
  g.font = labelFont();
  g.textBaseline = "middle";
  g.textAlign = "right";
  g.fillStyle = muted;
  // The lines run on both halves; the labels sit on the upper half only, so
  // they never crowd around the middle line.
  for (const [level, label] of [[1, "0"], [0.5, "-6"], [0.25, "-12"]] as const) {
    for (const side of [-1, 1]) {
      hairline(g, 0, middle + side * level * reach, plot, 1, level === 1 ? 0.22 : 0.12);
    }
    if (level * reach < 12) continue;
    g.globalAlpha = 0.75;
    g.fillText(label, width - 2, Math.max(6, middle - level * reach));
    g.globalAlpha = 1;
  }
  g.globalAlpha = 0.75;
  g.fillText("dB", width - 2, middle);
  g.globalAlpha = 1;
  for (let second = 1; second < 6; second++) {
    hairline(g, plot - (plot * second) / 6, 0, 1, height, 0.08);
  }
  // The envelope: one point per block, the newest at the right edge.
  const capacity = trace.capacity;
  const size = trace.size;
  const step = plot / capacity;
  const drift = trace.drift(now);
  const xOf = (index: number) => plot - (size - 1 - index + drift) * step;
  g.fillStyle = color;
  hairline(g, 0, middle, plot, 1, 0.45);
  if (size > 1) {
    g.save();
    g.beginPath();
    g.rect(0, 0, plot, height);
    g.clip();
    const fill = g.createLinearGradient(0, middle - reach, 0, middle + reach);
    fill.addColorStop(0, color);
    fill.addColorStop(0.5, withAlpha(color, 0.25));
    fill.addColorStop(1, color);
    g.beginPath();
    for (let index = 0; index < size; index++) {
      const [, high] = trace.at(index);
      const y = middle - Math.min(1, high) * reach;
      if (index === 0) g.moveTo(xOf(index), y);
      else g.lineTo(xOf(index), y);
    }
    for (let index = size - 1; index >= 0; index--) {
      const [low] = trace.at(index);
      g.lineTo(xOf(index), middle - Math.max(-1, low) * reach);
    }
    g.closePath();
    g.fillStyle = fill;
    g.globalAlpha = 0.6;
    g.fill();
    g.globalAlpha = 1;
    g.strokeStyle = color;
    g.lineWidth = 1;
    g.lineJoin = "round";
    g.stroke();
    // Clipped blocks: a red tick at the edge they touched.
    g.fillStyle = token("--red");
    for (let index = 0; index < size; index++) {
      const [low, high] = trace.at(index);
      const x = xOf(index) - step / 2;
      if (high >= clipLevel) g.fillRect(x, 0, Math.max(2, step), 3);
      if (low <= -clipLevel) g.fillRect(x, height - 3, Math.max(2, step), 3);
    }
    g.restore();
  }
  // The seconds under the line, faint.
  g.fillStyle = muted;
  g.textAlign = "left";
  g.textBaseline = "bottom";
  g.globalAlpha = 0.6;
  for (let second = 5; second >= 1; second--) g.fillText(`-${second}s`, plot - (plot * second) / 6 + 3, height - 1);
  g.globalAlpha = 1;
}

/** The ballistics of one bar or one band: it rises at once and falls slowly. A peak above it holds, then falls. */
interface Fall {
  value: number;
  peak: number;
  peakAt: number;
}

const spectra = new WeakMap<HTMLCanvasElement, { bands: Fall[]; last: number }>();
/** The range of the bands that the program sends, in Hz. */
const bandFloor = 40;
const bandCeiling = 20000;

/**
 * Draws the bands as LED bars on a log frequency axis with dB lines. Each
 * bar rises at once and falls slowly, and a cap marks its recent peak.
 * The bands run from 0 (60 dB down) to 1 (full scale).
 */
export function spectrum(canvas: HTMLCanvasElement, bands: readonly number[], color: string, now = performance.now()): void {
  const [g, width, height] = fit(canvas);
  const count = Math.max(1, bands.length || 24);
  let state = spectra.get(canvas);
  if (!state || state.bands.length !== count) {
    state = { bands: Array.from({ length: count }, () => ({ value: 0, peak: 0, peakAt: 0 })), last: now };
    spectra.set(canvas, state);
  }
  const seconds = Math.min(0.1, Math.max(0, (now - state.last) / 1000));
  state.last = now;
  for (let band = 0; band < count; band++) {
    const fall = state.bands[band]!;
    const input = Math.max(0, Math.min(1, bands[band] ?? 0));
    fall.value = input >= fall.value ? input : Math.max(input, fall.value - seconds * 0.55);
    if (fall.value >= fall.peak) {
      fall.peak = fall.value;
      fall.peakAt = now;
    } else if (now - fall.peakAt > 800) fall.peak = Math.max(fall.value, fall.peak - seconds * 0.35);
  }

  const gutter = 30;
  const base = 16;
  const plot = Math.max(1, width - gutter);
  const tall = Math.max(1, height - base - 2);
  const top = 2;
  const muted = token("--muted");
  const xOfHz = (hertz: number) => gutter + (Math.log(hertz / bandFloor) / Math.log(bandCeiling / bandFloor)) * plot;
  const yOf = (value: number) => top + tall * (1 - value);
  // The grid: dB lines with labels at the left, frequencies under the plot.
  g.font = labelFont();
  g.fillStyle = muted;
  g.textAlign = "right";
  g.textBaseline = "middle";
  for (let level = 0; level >= floor; level -= 12) {
    const y = yOf(1 + level / -floor);
    hairline(g, gutter, y, plot, 1, level === floor ? 0.3 : 0.1);
    g.globalAlpha = 0.75;
    g.fillText(String(level), gutter - 6, Math.max(6, Math.min(height - base - 4, y)));
    g.globalAlpha = 1;
  }
  g.textAlign = "center";
  g.textBaseline = "bottom";
  for (const [hertz, label] of [[50, "50"], [100, "100"], [200, "200"], [500, "500"], [1000, "1k"], [2000, "2k"], [5000, "5k"], [10000, "10k"], [20000, "20k"]] as const) {
    const x = xOfHz(hertz);
    hairline(g, x, top, 1, tall, 0.07);
    g.globalAlpha = 0.75;
    g.fillText(label, Math.min(width - 10, Math.max(gutter + 8, x)), height);
    g.globalAlpha = 1;
  }
  // The bars: equal widths, as the bands are equal steps on this axis.
  const slot = plot / count;
  const gap = Math.max(1, Math.min(3, Math.round(slot * 0.18)));
  const bar = Math.max(1, slot - gap);
  const heat = g.createLinearGradient(0, yOf(0), 0, yOf(1));
  heat.addColorStop(0, color);
  heat.addColorStop(0.7, color);
  heat.addColorStop(0.86, token("--amber"));
  heat.addColorStop(1, token("--red"));
  for (let band = 0; band < count; band++) {
    const x = gutter + band * slot + gap / 2;
    g.fillStyle = color;
    g.globalAlpha = 0.06;
    g.fillRect(x, top, bar, tall);
    g.globalAlpha = 1;
    const fall = state.bands[band]!;
    if (fall.value > 0.004) {
      g.fillStyle = heat;
      g.fillRect(x, yOf(fall.value), bar, tall * fall.value);
    }
  }
  // Cut the bars into cells, like the lights of a hardware meter.
  for (let y = yOf(0) - 4; y > top; y -= 4) g.clearRect(gutter, y, plot, 1);
  // The peak caps sit over the cells.
  g.fillStyle = token("--text");
  for (let band = 0; band < count; band++) {
    const fall = state.bands[band]!;
    if (fall.peak <= 0.01) continue;
    g.globalAlpha = now - fall.peakAt > 800 ? 0.6 : 0.95;
    g.fillRect(gutter + band * slot + gap / 2, Math.round(yOf(fall.peak)) - 1, bar, 2);
  }
  g.globalAlpha = 1;
}

/**
 * The level of one channel, as a peak meter shows it: the bar rises at once
 * and falls 24 dB a second, the held peak stays 1.5 s, and the clip light
 * stays on until reset.
 */
export class Level {
  db = -Infinity;
  hold = -Infinity;
  private holdAt = 0;
  private last = 0;
  clipped = false;

  update(peak: number, now = performance.now()): void {
    const seconds = this.last ? Math.min(0.1, (now - this.last) / 1000) : 0;
    this.last = now;
    const input = Math.max(floor - 1, decibels(peak));
    this.db = input >= this.db ? input : Math.max(input, this.db - 24 * seconds);
    if (this.db >= this.hold) {
      this.hold = this.db;
      this.holdAt = now;
    } else if (now - this.holdAt > 1500) this.hold = Math.max(this.db, this.hold - 18 * seconds);
    if (peak >= clipLevel) this.clipped = true;
  }

  reset(): void {
    this.hold = this.db;
    this.holdAt = performance.now();
    this.clipped = false;
  }
}

const dbText = (db: number) => (db <= floor ? "-inf" : db.toFixed(1));
/** The marks of the meter scale, in dB. */
const scaleMarks = [-60, -40, -30, -24, -18, -12, -9, -6, -3, 0];

/** Where a level sits on a meter, from 0 to 1. The top 20 dB take half of it, as on a hardware meter. */
const meterPosition = (db: number) => Math.max(0, Math.min(1, (db - floor) / -floor)) ** 1.6;
/** The level at a place on a meter: the inverse of meterPosition. */
const meterDecibels = (position: number) => floor + Math.max(0, position) ** (1 / 1.6) * -floor;

/**
 * Draws the two level meters as lit cells with the held peak, the clip
 * lights, the dB scale under them, the numbers, and the balance of the two.
 */
export function meters(canvas: HTMLCanvasElement, levels: { label: string; level: Level; color: string }[]): void {
  const [g, width, height] = fit(canvas);
  const gutter = 18;
  const side = Math.min(190, Math.max(120, width * 0.2));
  const clipWidth = 36;
  const track = Math.max(10, width - gutter - side - clipWidth - 12);
  const rows = levels.length;
  const scaleHeight = 14;
  const barHeight = Math.max(6, Math.min(12, (height - scaleHeight - 4 * rows) / rows));
  const xOf = (db: number) => gutter + meterPosition(db) * track;
  const amber = token("--amber");
  const red = token("--red");
  const muted = token("--muted");
  const cell = 4;
  g.font = labelFont();
  g.textBaseline = "middle";
  levels.forEach(({ label, level, color }, row) => {
    const y = 2 + row * (barHeight + 5);
    g.fillStyle = color;
    g.textAlign = "left";
    g.font = `700 11px ${token("--mono")}`;
    g.fillText(label, 2, y + barHeight / 2);
    g.font = labelFont();
    // The cells: dim when off, lit up to the level, the colour of each zone.
    for (let x = gutter; x + cell - 1 <= gutter + track; x += cell) {
      const db = meterDecibels((x - gutter + cell / 2) / track);
      g.fillStyle = db > -6 ? red : db > -18 ? amber : color;
      g.globalAlpha = xOf(level.db) >= x + cell - 1 ? 1 : 0.1;
      g.fillRect(x, y, cell - 1, barHeight);
    }
    g.globalAlpha = 1;
    // The held peak: one bright cell.
    if (level.hold > floor) {
      const x = Math.min(gutter + track - 2, xOf(level.hold));
      g.fillStyle = level.hold > -6 ? red : level.hold > -18 ? amber : token("--text");
      g.fillRect(Math.round(x) - 1, y - 1, 2, barHeight + 2);
    }
    // The clip light.
    const clipX = gutter + track + 6;
    g.fillStyle = level.clipped ? red : muted;
    g.globalAlpha = level.clipped ? 1 : 0.18;
    g.fillRect(clipX, y, clipWidth, barHeight);
    g.globalAlpha = 1;
    g.fillStyle = level.clipped ? token("--ground") : muted;
    g.textAlign = "center";
    g.fillText("CLIP", clipX + clipWidth / 2, y + barHeight / 2 + 0.5);
    // The numbers: the level now and the held peak.
    const textX = gutter + track + clipWidth + 14;
    g.textAlign = "left";
    g.fillStyle = token("--text");
    g.fillText(dbText(level.db).padStart(5), textX, y + barHeight / 2);
    g.fillStyle = muted;
    g.fillText(`max ${dbText(level.hold).padStart(5)} dB`, textX + g.measureText("-00.0  ").width, y + barHeight / 2);
  });
  // The scale under the bars.
  const scaleY = 2 + rows * (barHeight + 5);
  g.fillStyle = muted;
  g.textBaseline = "top";
  g.textAlign = "center";
  for (const mark of scaleMarks) {
    const x = xOf(mark);
    hairline(g, x, scaleY - 3, 1, 3, 0.6);
    g.globalAlpha = 0.8;
    g.fillText(String(mark), Math.min(gutter + track - 6, Math.max(gutter + 8, x)), scaleY + 1);
    g.globalAlpha = 1;
  }
  // The balance: where the louder side is, from the levels of the two.
  if (levels.length === 2) {
    const [left, right] = levels.map(({ level }) => (level.db > floor ? 10 ** (level.db / 20) : 0)) as [number, number];
    const balance = left + right > 0.001 ? (right - left) / (right + left) : 0;
    const textX = gutter + track + clipWidth + 14;
    const barX = textX + g.measureText("BAL L ").width;
    const barWidth = Math.max(20, width - barX - 14);
    const y = scaleY + 6;
    g.textAlign = "left";
    g.textBaseline = "middle";
    g.fillStyle = muted;
    g.fillText("BAL", textX, y);
    g.fillText("L", barX - g.measureText("L ").width, y);
    g.fillText("R", barX + barWidth + 4, y);
    hairline(g, barX, y, barWidth, 1, 0.5);
    hairline(g, barX + barWidth / 2, y - 3, 1, 7, 0.5);
    g.fillStyle = token("--text");
    g.fillRect(Math.round(barX + ((balance + 1) / 2) * barWidth) - 1, y - 4, 3, 9);
  }
}

/** Draws a small pair of level bars for the activity panel. */
export function miniMeters(canvas: HTMLCanvasElement, levels: { level: Level; color: string }[]): void {
  const [g, width, height] = fit(canvas);
  const rows = Math.max(1, levels.length);
  const barHeight = Math.max(2, Math.floor((height - (rows - 1) * 2) / rows));
  levels.forEach(({ level, color }, row) => {
    const y = row * (barHeight + 2);
    const db = level.db;
    const reach = meterPosition(db) * width;
    g.fillStyle = color;
    g.globalAlpha = 0.12;
    g.fillRect(0, y, width, barHeight);
    g.globalAlpha = 1;
    g.fillStyle = db > -6 ? token("--red") : db > -18 ? token("--amber") : color;
    g.fillRect(0, y, reach, barHeight);
    if (level.hold > floor) {
      g.fillStyle = token("--text");
      g.fillRect(Math.max(0, Math.min(width - 2, meterPosition(level.hold) * width)), y, 2, barHeight);
    }
  });
}

/** Draws a picture as large as its panel allows, without distortion. */
export function contain(
  canvas: HTMLCanvasElement,
  picture: CanvasImageSource | null,
  pictureWidth: number,
  pictureHeight: number,
): void {
  const [g, width, height] = fit(canvas);
  if (!picture || !pictureWidth || !pictureHeight) return;
  const scale = Math.min(width / pictureWidth, height / pictureHeight);
  const drawnWidth = pictureWidth * scale;
  const drawnHeight = pictureHeight * scale;
  g.imageSmoothingQuality = "high";
  g.drawImage(picture, (width - drawnWidth) / 2, (height - drawnHeight) / 2, drawnWidth, drawnHeight);
}

function noise(x: number): number {
  const value = Math.sin(x * 127.1) * 43758.5453;
  return value - Math.floor(value);
}

function smooth(x: number): number {
  const whole = Math.floor(x);
  const part = x - whole;
  const eased = part * part * (3 - 2 * part);
  return noise(whole) * (1 - eased) + noise(whole + 1) * eased;
}

/** Draws one cell grid. `paint` gives the opacity of each cell, or a color. */
function grid(
  canvas: HTMLCanvasElement,
  color: string,
  paint: (column: number, row: number, columns: number, rows: number) => number | string,
): void {
  const [g, width, height] = fit(canvas);
  const pitch = 6;
  const dot = 2;
  const columns = Math.floor(width / pitch);
  const rows = Math.floor(height / pitch);
  const left = (width - columns * pitch) / 2;
  for (let row = 0; row < rows; row++) {
    for (let column = 0; column < columns; column++) {
      const value = paint(column, row, columns, rows);
      if (value === 0) continue;
      g.fillStyle = typeof value === "string" ? value : color;
      g.globalAlpha = typeof value === "string" ? 1 : value;
      g.fillRect(left + column * pitch, row * pitch, dot, dot);
    }
  }
  g.globalAlpha = 1;
}

/** Home screen: a burst of sound on the dot grid. With `time` the sound runs to the left. */
export function audioArt(canvas: HTMLCanvasElement, time = 0): void {
  const shift = Math.floor(time * 16);
  grid(canvas, token("--cyan"), (column, row, columns, rows) => {
    const middle = Math.floor(rows / 2);
    const position = (column + shift) / columns;
    const gate = Math.max(0, smooth(position * 5.2 + 3.1) * 1.9 - 0.5);
    const reach = Math.round(Math.min(1, gate * (0.4 + 0.6 * noise((column + shift) * 1.7))) * (middle - 1));
    const distance = Math.abs(row - middle);
    if (distance === 0) return 1;
    return distance <= reach ? 1 : 0;
  });
}

/** Home screen: a monitor with the recording dot. With `time` the dot blinks and a pointer moves. */
export function videoArt(canvas: HTMLCanvasElement, time = 0): void {
  const red = token("--red");
  const lit = Math.floor(time * 2.5) % 2 === 0;
  grid(canvas, token("--green"), (column, row, columns, rows) => {
    const screenRows = Math.max(6, rows - 4);
    const screenColumns = Math.min(columns - 2, Math.round(screenRows * 1.9));
    const left = Math.floor((columns - screenColumns) / 2);
    const right = left + screenColumns - 1;
    const bottom = screenRows - 1;
    const inside = column >= left && column <= right && row <= bottom;
    if (inside) {
      const edge = column === left || column === right || row === 0 || row === bottom;
      if (edge) return 1;
      const fromDot = Math.hypot(column - (right - 4), row - 3);
      if (fromDot < 1.6) return lit ? red : 0.14;
      if (time > 0) {
        const pointerColumn = Math.round(left + screenColumns * (0.5 + 0.3 * Math.sin(time * 1.3)));
        const pointerRow = Math.round(bottom * (0.5 + 0.25 * Math.cos(time * 1.7)));
        if (column === pointerColumn && (row === pointerRow || row === pointerRow + 1)) return "#ffffff";
        if (column === pointerColumn + 1 && row === pointerRow + 1) return "#ffffff";
      }
      // Window shapes on the recorded desktop.
      const inWindow = column > left + 2 && column < left + screenColumns * 0.55 && row > 2 && row < bottom - 2;
      return inWindow && (row === 3 || column % 2 === 0) ? 0.45 : 0.14;
    }
    const middle = Math.floor(columns / 2);
    if (row === bottom + 1 && Math.abs(column - middle) < 1) return 1;
    if (row === bottom + 2 && Math.abs(column - middle) <= 4) return 1;
    return 0;
  });
}

/** Home screen: a selected region on a dimmed screen. With `time` its outline runs. */
export function shotArt(canvas: HTMLCanvasElement, time = 0): void {
  const run = Math.floor(time * 8);
  grid(canvas, token("--purple"), (column, row, columns, rows) => {
    const left = Math.floor(columns * 0.22);
    const right = Math.floor(columns * 0.74);
    const top = Math.floor(rows * 0.2);
    const bottom = Math.floor(rows * 0.78);
    const inside = column >= left && column <= right && row >= top && row <= bottom;
    if (!inside) return 0.14;
    const onColumnEdge = column === left || column === right;
    const onRowEdge = row === top || row === bottom;
    if (onColumnEdge && onRowEdge) return "#ffffff";
    if (onColumnEdge || onRowEdge) return time > 0 && (column + row + run) % 4 === 0 ? 0.3 : 1;
    return (column + row) % 2 === 0 ? 0.5 : 0.3;
  });
}

/**
 * The screens menu: the pulse of the program icon, large, in its three
 * colors. With `time` the bars breathe one after the other.
 */
export function homeArt(canvas: HTMLCanvasElement, time = 0): void {
  const tones = [token("--cyan"), token("--cyan"), token("--red"), token("--green"), token("--green")];
  const heights = [1, 3, 5, 3, 1];
  grid(canvas, token("--muted"), (column, row, columns, rows) => {
    const middle = Math.floor(rows / 2);
    const pitch = 3;
    const first = Math.floor((columns - (heights.length - 1) * pitch) / 2);
    const bar = (column - first) / pitch;
    if (bar < 0 || bar >= heights.length || !Number.isInteger(bar)) return 0.08;
    const swing = time > 0 ? Math.sin(time * 3.2 - bar * 0.9) * 0.22 : 0;
    const reach = Math.round(heights[bar]! * (middle / 5.5) * (1 + swing));
    return Math.abs(row - middle) <= reach ? tones[bar]! : 0.08;
  });
}

/** Draws a stand-in desktop for the preview of the simulation. */
export function standInDesktop(g: CanvasRenderingContext2D, width: number, height: number, time: number): void {
  const unit = width / 160;
  g.fillStyle = "#111723";
  g.fillRect(0, 0, width, height);
  const pane = (x: number, y: number, w: number, h: number, tone: string) => {
    g.fillStyle = "#1b2433";
    g.fillRect(x * unit, y * unit, w * unit, h * unit);
    g.fillStyle = tone;
    g.fillRect(x * unit, y * unit, w * unit, 4 * unit);
    g.fillStyle = "#33415a";
    for (let line = 0; line < Math.floor((h - 12) / 5); line++) {
      g.fillRect((x + 4) * unit, (y + 9 + line * 5) * unit, (w - 8) * unit * (0.45 + 0.5 * noise(line * 3.3 + x)), 1.6 * unit);
    }
  };
  pane(8, 8, 86, 62, "#2d3a52");
  pane(70, 26, 80, 52, "#3a2f5a");
  g.fillStyle = "#0d1119";
  g.fillRect(0, height - 7 * unit, width, 7 * unit);
  const x = (80 + 46 * Math.sin(time * 0.7)) * unit;
  const y = (44 + 20 * Math.cos(time * 0.9)) * unit;
  g.fillStyle = "#e2e8f0";
  g.beginPath();
  g.moveTo(x, y);
  g.lineTo(x, y + 5 * unit);
  g.lineTo(x + 3.4 * unit, y + 3.6 * unit);
  g.fill();
}

/** Draws a stand-in screenshot with the marks that the editor makes. */
export function standInShot(canvas: HTMLCanvasElement, seed: number): void {
  const [g, width, height] = fit(canvas);
  const scale = Math.min(width / 16, height / 10);
  const drawnWidth = scale * 16;
  const drawnHeight = scale * 10;
  const left = (width - drawnWidth) / 2;
  const top = (height - drawnHeight) / 2;
  const unit = drawnWidth / 160;
  g.fillStyle = "#f3f4f1";
  g.fillRect(left, top, drawnWidth, drawnHeight);
  g.fillStyle = "#dfe3e8";
  g.fillRect(left, top, drawnWidth, 9 * unit);
  g.fillStyle = "#c3cad4";
  for (let line = 0; line < 12; line++) {
    g.fillRect(left + 10 * unit, top + (18 + line * 6) * unit, (60 + 70 * noise(line * 1.7 + seed * 9)) * unit, 2 * unit);
  }
  g.strokeStyle = token("--red");
  g.lineWidth = 1.4 * unit;
  g.strokeRect(left + 8 * unit, top + (27 + (seed % 3) * 12) * unit, 96 * unit, 15 * unit);
  g.fillStyle = token("--red");
  g.beginPath();
  g.arc(left + 118 * unit, top + 30 * unit, 5 * unit, 0, 7);
  g.fill();
  g.fillStyle = "#ffffff";
  g.font = `700 ${6 * unit}px ${token("--mono")}`;
  g.textAlign = "center";
  g.fillText(String((seed % 3) + 1), left + 118 * unit, top + 32.2 * unit);
}

/** A stand-in signal for the simulation: bursts of sound, different in each ear. */
export function standInSample(time: number, ear: number): number {
  const gate = Math.max(0, smooth(time * 0.6 + ear * 3.1) * 1.9 - 0.55);
  const syllable = 0.35 + 0.65 * smooth(time * 7.3 + ear * 11);
  return Math.min(1, gate * syllable * 1.25) * (noise(time * 913.7 + ear) * 2 - 1);
}

/**
 * Draws one or more waveforms over the full width with a selected range.
 * Everything outside the range is dimmed. `play` marks one position.
 * All positions run from 0 to 1.
 */
export function lanes(
  canvas: HTMLCanvasElement,
  waves: { bins: readonly (readonly [number, number])[]; color: string }[],
  start: number,
  end: number,
  play: number | null,
  ramps: { from: number; to: number; color: string; top: boolean; held: boolean }[] = [],
  curves: { points: [number, number][]; color: string; top: boolean }[] = [],
): void {
  const [g, width, height] = fit(canvas);
  const band = height / Math.max(1, waves.length);
  waves.forEach((wave, lane) => {
    const middle = band * lane + band / 2;
    const reach = band / 2 - 3;
    g.fillStyle = wave.color;
    g.globalAlpha = 0.35;
    g.fillRect(0, Math.round(middle), width, 1);
    g.globalAlpha = 1;
    const count = wave.bins.length;
    for (let x = 0; x < width && count; x += 2) {
      const first = Math.floor((x / width) * count);
      const last = Math.max(first + 1, Math.floor(((x + 2) / width) * count));
      let low = 0;
      let high = 0;
      for (let index = first; index < last && index < count; index++) {
        low = Math.min(low, wave.bins[index]![0]);
        high = Math.max(high, wave.bins[index]![1]);
      }
      const top = middle - Math.min(1, high) * reach;
      const bottom = middle - Math.max(-1, low) * reach;
      g.fillRect(x, top, 1.5, Math.max(1, bottom - top));
    }
  });
  const left = start * width;
  const right = end * width;
  g.fillStyle = "rgb(12 12 12 / 0.72)";
  g.fillRect(0, 0, left, height);
  g.fillRect(right, 0, width - right, height);
  g.fillStyle = token("--text");
  for (const [x, direction] of [[left, 1], [right, -1]] as const) {
    g.fillRect(Math.round(x) - 1, 0, 2, height);
    g.fillRect(direction === 1 ? Math.round(x) : Math.round(x) - 7, 0, 7, 12);
  }
  // A fade is a slope from one end of the range to its handle.
  for (const ramp of ramps) {
    const [low, high] = ramp.top ? [height / 2 - 2, 3] : [height / 2 + 2, height - 3];
    g.strokeStyle = ramp.color;
    g.fillStyle = ramp.color;
    g.lineWidth = 1.5;
    g.globalAlpha = ramp.held ? 1 : 0.55;
    g.beginPath();
    g.moveTo(ramp.from * width, low);
    g.lineTo(ramp.to * width, high);
    g.stroke();
    if (ramp.held) g.fillRect(ramp.to * width - 4, high - (ramp.top ? 0 : 8), 8, 8);
    g.globalAlpha = 1;
  }
  // A keyframed level is a line through its keyframes, drawn as diamonds.
  for (const curve of curves) {
    if (!curve.points.length) continue;
    const [low, high] = curve.top ? [height / 2 - 4, 6] : [height / 2 + 4, height - 6];
    const y = (level: number) => low + (high - low) * level;
    const first = curve.points[0]!;
    const last = curve.points[curve.points.length - 1]!;
    g.strokeStyle = curve.color;
    g.fillStyle = curve.color;
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(0, y(first[1]));
    for (const [x, level] of curve.points) g.lineTo(x * width, y(level));
    g.lineTo(width, y(last[1]));
    g.stroke();
    for (const [x, level] of curve.points) {
      g.beginPath();
      g.moveTo(x * width, y(level) - 5);
      g.lineTo(x * width + 5, y(level));
      g.lineTo(x * width, y(level) + 5);
      g.lineTo(x * width - 5, y(level));
      g.fill();
    }
  }
  if (play !== null) {
    g.fillStyle = token("--red");
    g.fillRect(Math.round(play * width), 0, 1, height);
  }
}

/** Darkens the picture drawn by `contain`. A level of 1 changes nothing. */
export function dim(canvas: HTMLCanvasElement, pictureWidth: number, pictureHeight: number, level: number): void {
  if (!pictureWidth || !pictureHeight || level >= 1) return;
  const { x, y, scale } = pictureBox(canvas, pictureWidth, pictureHeight);
  const g = canvas.getContext("2d")!;
  g.fillStyle = `rgb(0 0 0 / ${1 - Math.max(0, level)})`;
  g.fillRect(x, y, pictureWidth * scale, pictureHeight * scale);
}

/** Returns where `contain` draws a picture of this size on a canvas. */
export function pictureBox(canvas: HTMLCanvasElement, pictureWidth: number, pictureHeight: number): { x: number; y: number; scale: number } {
  const box = canvas.getBoundingClientRect();
  const scale = Math.min(box.width / Math.max(1, pictureWidth), box.height / Math.max(1, pictureHeight));
  return { x: (box.width - pictureWidth * scale) / 2, y: (box.height - pictureHeight * scale) / 2, scale };
}

/** One small picture of a video that records, at its time in seconds. */
export interface TapeThumb {
  t: number;
  image: HTMLCanvasElement;
}

export interface TapeModel {
  /** The time recorded so far. */
  seconds: number;
  /** The color of the playhead: red while recording, amber while paused. */
  tone: string;
  thumbs: readonly TapeThumb[];
  /** The audio blocks by the time of the video. */
  audio: { t: readonly number[]; low: readonly number[]; high: readonly number[] };
  audioColor: string;
}

/** The index of the first value at or after `value` in a sorted list. */
function firstAtOrAfter(list: readonly number[], value: number): number {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (list[middle]! < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The timeline of a video while it records: a ruler, a track of pictures and
 * a track of sound, and the playhead at the time recorded. The width shows
 * two and a half minutes from the start, so the pictures can be seen piling
 * up; when the take nears the end, the view doubles. It moves seldom, never
 * each frame.
 */
export function tape(canvas: HTMLCanvasElement, model: TapeModel): void {
  const [g, width, height] = fit(canvas);
  const gutter = 30;
  const ruler = 16;
  const gap = 3;
  const plot = Math.max(1, width - gutter);
  const rows = Math.max(2, height - ruler - gap * 2);
  const videoY = ruler + gap;
  const videoH = Math.round(rows * 0.55);
  const audioY = videoY + videoH + gap;
  const audioH = Math.max(1, height - audioY);
  let window = 150;
  while (model.seconds > window * 0.92) window *= 2;
  const pps = plot / window;
  const start = 0;
  const xOf = (t: number) => gutter + (t - start) * pps;
  const head = xOf(model.seconds);
  const muted = token("--muted");
  const font = labelFont();
  g.font = font;

  // The grounds of the tracks, and their names in the gutter.
  g.fillStyle = "#0f131a";
  g.fillRect(gutter, videoY, plot, videoH);
  g.fillRect(gutter, audioY, plot, audioH);
  g.fillStyle = muted;
  g.textBaseline = "middle";
  g.textAlign = "left";
  g.fillText("V1", 6, videoY + videoH / 2);
  g.fillText("A1", 6, audioY + audioH / 2);

  // The ruler: ticks some pixels apart, a time every few ticks.
  const end = start + plot / pps;
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const tick = steps.find((step) => step * pps >= 7) ?? 600;
  const label = steps.find((step) => step % tick === 0 && step * pps >= 56) ?? 600;
  for (let second = Math.max(0, Math.ceil(start / tick) * tick); second <= end; second += tick) {
    const x = xOf(second);
    const major = second % label === 0;
    g.fillStyle = muted;
    hairline(g, x, major ? 3 : ruler - 5, 1, major ? ruler - 3 : 5, major ? 0.7 : 0.35);
    if (major) {
      g.globalAlpha = 0.8;
      g.fillText(`${Math.floor(second / 60)}:${String(second % 60).padStart(2, "0")}`, x + 3, ruler / 2);
      g.globalAlpha = 1;
    }
  }

  // The pictures: one slot after the other, each showing the picture taken at its time.
  g.save();
  g.beginPath();
  g.rect(gutter, videoY, Math.max(0, head - gutter), videoH);
  g.clip();
  const thumbs = model.thumbs;
  if (thumbs.length) {
    const slot = Math.max(16, Math.round((videoH * 16) / 9));
    const times = thumbs.map((one) => one.t);
    const first = Math.floor((start * pps) / slot);
    for (let index = Math.max(0, first); index * slot <= model.seconds * pps; index++) {
      const time = (index * slot) / pps;
      const x = xOf(time);
      // The picture nearest the middle of the slot, but not one from later.
      const middle = Math.min(model.seconds, time + slot / pps / 2);
      const at = Math.max(0, firstAtOrAfter(times, middle + 1e-6) - 1);
      const image = thumbs[at]!.image;
      // Cover the slot: cut the picture to its shape.
      const want = slot / videoH;
      const have = image.width / Math.max(1, image.height);
      const sw = have > want ? image.height * want : image.width;
      const sh = have > want ? image.height : image.width / want;
      g.drawImage(image, (image.width - sw) / 2, (image.height - sh) / 2, sw, sh, Math.round(x), videoY, slot - 1, videoH);
    }
  } else {
    g.fillStyle = muted;
    g.fillText("Pictures appear as the video records", gutter + 8, videoY + videoH / 2);
  }
  g.restore();

  // The sound: the extent of the blocks in each column of pixels.
  const middle = Math.round(audioY + audioH / 2);
  const reach = audioH / 2 - 2;
  g.fillStyle = model.audioColor;
  hairline(g, gutter, middle, Math.max(0, head - gutter), 1, 0.35);
  const audio = model.audio;
  if (audio.t.length) {
    g.globalAlpha = 0.85;
    let index = firstAtOrAfter(audio.t, start);
    for (let x = Math.max(gutter, Math.floor(xOf(start))); x < head && index < audio.t.length; x++) {
      const until = start + (x + 1 - gutter) / pps;
      let low = 0;
      let high = 0;
      let any = false;
      while (index < audio.t.length && audio.t[index]! < until) {
        low = Math.min(low, audio.low[index]!);
        high = Math.max(high, audio.high[index]!);
        index++;
        any = true;
      }
      if (!any) continue;
      const top = middle - Math.min(1, high) * reach;
      const bottom = middle - Math.max(-1, low) * reach;
      g.fillRect(x, top, 1, Math.max(1, bottom - top));
    }
    g.globalAlpha = 1;
  } else {
    g.fillStyle = muted;
    g.textBaseline = "bottom";
    g.fillText("No audio levels here · they show while System audio records too", gutter + 8, middle - 3);
    g.textBaseline = "middle";
  }

  // The playhead, with the time recorded in a tag on the ruler.
  g.fillStyle = model.tone;
  g.fillRect(Math.round(head), 0, 1.5, height);
  const whole = Math.floor(model.seconds);
  const time = `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
  g.font = `700 ${font}`;
  const tagWidth = g.measureText(time).width + 8;
  const tagX = Math.min(width - tagWidth, Math.max(gutter, Math.round(head) - tagWidth / 2));
  g.fillRect(tagX, 0, tagWidth, ruler - 2);
  g.fillStyle = token("--ground");
  g.textAlign = "center";
  g.fillText(time, tagX + tagWidth / 2, (ruler - 2) / 2 + 0.5);
  g.textAlign = "left";
}

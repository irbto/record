// Small signal tools for the audio workspace: an FFT for the spectrogram and
// the analysers of the browser preview, and biquad filters for the effects of
// the demo engine. The desktop program does this work in Rust.

/** An in-place radix-2 FFT. `re` and `im` have the same power-of-two length. */
export function fft(re: Float32Array, im: Float32Array): void {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = re[i]!;
      re[i] = re[j]!;
      re[j] = tr;
      const ti = im[i]!;
      im[i] = im[j]!;
      im[j] = ti;
    }
  }
  for (let size = 2; size <= n; size <<= 1) {
    const half = size >> 1;
    const angle = (-2 * Math.PI) / size;
    const wr = Math.cos(angle);
    const wi = Math.sin(angle);
    for (let start = 0; start < n; start += size) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < half; k++) {
        const a = start + k;
        const b = a + half;
        const xr = re[b]! * cr - im[b]! * ci;
        const xi = re[b]! * ci + im[b]! * cr;
        re[b] = re[a]! - xr;
        im[b] = im[a]! - xi;
        re[a]! += xr;
        im[a]! += xi;
        const next = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = next;
      }
    }
  }
}

const windows = new Map<string, Float32Array>();

/** A window of a size: Hann, Blackman or rectangular. Cached. */
export function windowOf(size: number, kind = "hann"): Float32Array {
  const key = `${kind}:${size}`;
  let w = windows.get(key);
  if (w) return w;
  w = new Float32Array(size);
  for (let i = 0; i < size; i++) {
    const x = (2 * Math.PI * i) / (size - 1);
    w[i] = kind === "rect" ? 1 : kind === "blackman" ? 0.42 - 0.5 * Math.cos(x) + 0.08 * Math.cos(2 * x) : 0.5 - 0.5 * Math.cos(x);
  }
  windows.set(key, w);
  return w;
}

export type BiquadType = "lowpass" | "highpass" | "bandpass" | "notch" | "lowshelf" | "highshelf" | "peaking";

export interface Biquad {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
}

/** The coefficients of one filter of the Audio EQ Cookbook. */
export function biquad(type: BiquadType, hz: number, q: number, db: number, rate: number): Biquad {
  const w = (2 * Math.PI * Math.min(hz, rate * 0.49)) / rate;
  const cos = Math.cos(w);
  const alpha = Math.sin(w) / (2 * Math.max(0.05, q));
  const a = Math.pow(10, db / 40);
  let b0 = 1, b1 = 0, b2 = 0, a0 = 1, a1 = 0, a2 = 0;
  switch (type) {
    case "lowpass":
      b0 = (1 - cos) / 2; b1 = 1 - cos; b2 = b0; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
      break;
    case "highpass":
      b0 = (1 + cos) / 2; b1 = -(1 + cos); b2 = b0; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
      break;
    case "bandpass":
      b0 = alpha; b1 = 0; b2 = -alpha; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
      break;
    case "notch":
      b0 = 1; b1 = -2 * cos; b2 = 1; a0 = 1 + alpha; a1 = -2 * cos; a2 = 1 - alpha;
      break;
    case "peaking":
      b0 = 1 + alpha * a; b1 = -2 * cos; b2 = 1 - alpha * a; a0 = 1 + alpha / a; a1 = -2 * cos; a2 = 1 - alpha / a;
      break;
    case "lowshelf": {
      const s = 2 * Math.sqrt(a) * alpha;
      b0 = a * (a + 1 - (a - 1) * cos + s); b1 = 2 * a * (a - 1 - (a + 1) * cos); b2 = a * (a + 1 - (a - 1) * cos - s);
      a0 = a + 1 + (a - 1) * cos + s; a1 = -2 * (a - 1 + (a + 1) * cos); a2 = a + 1 + (a - 1) * cos - s;
      break;
    }
    case "highshelf": {
      const s = 2 * Math.sqrt(a) * alpha;
      b0 = a * (a + 1 + (a - 1) * cos + s); b1 = -2 * a * (a - 1 + (a + 1) * cos); b2 = a * (a + 1 + (a - 1) * cos - s);
      a0 = a + 1 - (a - 1) * cos + s; a1 = 2 * (a - 1 - (a + 1) * cos); a2 = a + 1 - (a - 1) * cos - s;
      break;
    }
  }
  return { b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0 };
}

/** Runs a chain of filters over samples in place. */
export function runFilters(samples: Float32Array, chain: Biquad[]): void {
  for (const f of chain) {
    let x1 = 0, x2 = 0, y1 = 0, y2 = 0;
    for (let i = 0; i < samples.length; i++) {
      const x = samples[i]!;
      const y = f.b0 * x + f.b1 * x1 + f.b2 * x2 - f.a1 * y1 - f.a2 * y2;
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
      samples[i] = y;
    }
  }
}

/** The gain of a chain of filters at a frequency, in dB. For curves in dialogs. */
export function chainDb(chain: Biquad[], hz: number, rate: number): number {
  const w = (2 * Math.PI * hz) / rate;
  let total = 0;
  for (const f of chain) {
    const c1 = Math.cos(w), s1 = Math.sin(w), c2 = Math.cos(2 * w), s2 = Math.sin(2 * w);
    const nr = f.b0 + f.b1 * c1 + f.b2 * c2, ni = -(f.b1 * s1 + f.b2 * s2);
    const dr = 1 + f.a1 * c1 + f.a2 * c2, di = -(f.a1 * s1 + f.a2 * s2);
    total += 10 * Math.log10((nr * nr + ni * ni) / Math.max(1e-12, dr * dr + di * di));
  }
  return total;
}

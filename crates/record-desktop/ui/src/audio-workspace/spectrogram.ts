// The audio workspace: the spectrogram view of a track.

import type { AudioTrackInfo } from "../types";
import { fft, windowOf } from "../audio-dsp";
import { clamp, type Spectrogram } from "./core";
import { colors, spectra, ws } from "./state";
import { frameToX, hasRange, rate } from "./view";
import { markTrack } from "./lanes";

// ---- spectrogram

const FMIN = 40;
function freqToY(freq: number, top: number, h: number): number {
  const fmax = rate() / 2;
  return top + h * (1 - Math.log(Math.max(FMIN, freq) / FMIN) / Math.log(fmax / FMIN));
}
export function yToFreq(y: number, top: number, h: number): number {
  const fmax = rate() / 2;
  return FMIN * Math.pow(fmax / FMIN, 1 - clamp((y - top) / h, 0, 1));
}

/** Inferno-like colours from black through purple, red and amber to white. */
const heat: [number, number, number][] = (() => {
  const stops: [number, [number, number, number]][] = [
    [0, [8, 8, 12]],
    [0.25, [60, 20, 110]],
    [0.5, [172, 60, 140]],
    [0.68, [247, 75, 103]],
    [0.85, [244, 183, 73]],
    [1, [255, 250, 230]],
  ];
  return Array.from({ length: 256 }, (_, i) => {
    const t = i / 255;
    let k = 0;
    while (k < stops.length - 2 && stops[k + 1]![0] < t) k++;
    const [t0, a] = stops[k]!;
    const [t1, b] = stops[k + 1]!;
    const f = (t - t0) / (t1 - t0);
    return [0, 1, 2].map((j) => Math.round(a[j]! + (b[j]! - a[j]!) * f)) as [number, number, number];
  });
})();

export function drawSpectrogram(c: CanvasRenderingContext2D, track: AudioTrackInfo, w: number, top: number, h: number, selected: boolean): void {
  if (h < 8) return;
  const width = Math.max(1, Math.round(w));
  const height = Math.max(1, Math.round(h));
  const key = `${ws.version}:${ws.viewStart}:${ws.spp}:${width}:${height}`;
  let spec = spectra.get(track.id);
  if (!spec || spec.key !== key) {
    if (!spec?.busy) {
      spec = { key, image: spec?.image ?? null, busy: true, top: rate() / 2 };
      spectra.set(track.id, spec);
      void computeSpectrogram(track, width, height, key, spec);
    }
  }
  c.fillStyle = "#08080c";
  c.fillRect(0, top, w, h);
  if (spec?.image) c.drawImage(spec.image, 0, top, w, h);
  // Frequency marks.
  c.font = `10px ${colors.mono}`;
  c.textBaseline = "middle";
  c.fillStyle = "rgb(226 232 240 / 0.55)";
  for (const f of [100, 1000, 10000]) {
    const y = freqToY(f, top, h);
    if (y > top + 6 && y < top + h - 6) c.fillText(f >= 1000 ? `${f / 1000}k` : String(f), 3, y);
  }
  if (ws.spectral && hasRange() && selected) {
    const a = clamp(frameToX(ws.selStart), 0, w);
    const b = clamp(frameToX(ws.selEnd), 0, w);
    const y0 = freqToY(ws.spectral.high, top, h);
    const y1 = freqToY(ws.spectral.low, top, h);
    c.strokeStyle = colors.cyan;
    c.lineWidth = 1;
    c.setLineDash([4, 3]);
    c.strokeRect(a + 0.5, y0 + 0.5, Math.max(1, b - a - 1), Math.max(1, y1 - y0 - 1));
    c.setLineDash([]);
    c.fillStyle = "rgb(65 214 224 / 0.12)";
    c.fillRect(a, y0, b - a, y1 - y0);
  }
}

/**
 * An STFT of the view from the engine's columns. At sample zoom the columns
 * are the samples; further out, the middle of each column stands for a
 * sample at a lower rate, so the picture holds less of the top end.
 */
async function computeSpectrogram(track: AudioTrackInfo, width: number, height: number, key: string, spec: Spectrogram): Promise<void> {
  const frames = Math.max(1, ws.spp * width);
  const bins = Math.max(64, Math.min(Math.ceil(frames), 1 << 20));
  const stride = frames / bins;
  try {
    const data = await ws.bridge.audioDocPeaks(track.id, ws.viewStart, ws.viewStart + frames, bins);
    const channels = Math.max(1, Math.round(data.length / (bins * 2)));
    const signal = new Float32Array(bins);
    for (let ch = 0; ch < channels; ch++) for (let i = 0; i < bins; i++) signal[i]! += (data[(ch * bins + i) * 2]! + data[(ch * bins + i) * 2 + 1]!) / 2 / channels;
    const size = bins / width > 256 ? 1024 : 512;
    const win = windowOf(size);
    const re = new Float32Array(size);
    const im = new Float32Array(size);
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const g = canvas.getContext("2d")!;
    const image = g.createImageData(width, height);
    const effRate = rate() / stride;
    // Each row reads the FFT bin of its frequency.
    const rowBin = new Int32Array(height);
    for (let y = 0; y < height; y++) {
      const f = yToFreq(y + 0.5, 0, height);
      rowBin[y] = f >= effRate / 2 ? -1 : Math.round((f / effRate) * size);
    }
    const mags = new Float32Array(size / 2);
    for (let x = 0; x < width; x++) {
      const centre = Math.round(((x + 0.5) / width) * bins);
      for (let i = 0; i < size; i++) {
        re[i] = (signal[centre - size / 2 + i] ?? 0) * win[i]!;
        im[i] = 0;
      }
      fft(re, im);
      for (let k = 0; k < size / 2; k++) mags[k] = Math.sqrt(re[k]! * re[k]! + im[k]! * im[k]!) / (size / 4);
      for (let y = 0; y < height; y++) {
        const k = rowBin[y]!;
        const o = (y * width + x) * 4;
        if (k < 0 || k >= size / 2) {
          image.data[o + 3] = 0;
          continue;
        }
        const db = 20 * Math.log10(mags[k]! + 1e-9);
        const v = clamp(Math.round(((db + 96) / 96) * 255), 0, 255);
        const [r, gg, b] = heat[v]!;
        image.data[o] = r;
        image.data[o + 1] = gg;
        image.data[o + 2] = b;
        image.data[o + 3] = 255;
      }
      // Hand the frame back now and then on a wide view.
      if (x % 160 === 159) await new Promise((resolve) => setTimeout(resolve));
      if (spectra.get(track.id) !== spec) return;
    }
    g.putImageData(image, 0, 0);
    spec.image = canvas;
    spec.top = effRate / 2;
  } catch {
    // An empty picture; the next view asks again.
  } finally {
    spec.busy = false;
    if (spectra.get(track.id) === spec && spec.key === key) markTrack(track.id);
    else markTrack(track.id);
  }
}

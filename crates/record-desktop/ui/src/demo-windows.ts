// The demo's desktop: mock program windows drawn on a canvas — a code
// editor, a browser, a chat, a music player, a file explorer and a
// terminal — on the primary display. The window list of the split-out
// panes and the live viewer use the same windows, so their rectangles agree.

import type { SplitWindowEntry } from "./types";

export interface DemoWindow extends SplitWindowEntry {
  kind: "code" | "browser" | "chat" | "music" | "files" | "terminal";
  /** Title bar and accent colour of the program. */
  accent: string;
}

/** The display the mock programs are on: Display 1 of the demo, 2560 × 1440 left of the primary. */
export const demoDesk = { left: -2560, top: 0, width: 2560, height: 1440 };

/** Front first, as the program lists them, in pixels of the desk (moved onto the desktop below). */
const onDesk: DemoWindow[] = [
  { hwnd: 0x3c22, title: "#general - Discord", process: "Discord.exe", pid: 11540, left: 1400, top: 80, width: 480, height: 820, minimized: false, kind: "chat", accent: "#5865f2" },
  { hwnd: 0x1a04, title: "main.rs - record - Visual Studio Code", process: "Code.exe", pid: 9120, left: 40, top: 40, width: 1100, height: 700, minimized: false, kind: "code", accent: "#0078d4" },
  { hwnd: 0x2b10, title: "Rust Programming Language - Google Chrome", process: "chrome.exe", pid: 6020, left: 620, top: 300, width: 1000, height: 640, minimized: false, kind: "browser", accent: "#4285f4" },
  { hwnd: 0x4d31, title: "Spotify Premium", process: "Spotify.exe", pid: 8124, left: 120, top: 640, width: 760, height: 400, minimized: false, kind: "music", accent: "#1db954" },
  { hwnd: 0x6f12, title: "Videos - File Explorer", process: "explorer.exe", pid: 5210, left: 980, top: 120, width: 640, height: 420, minimized: false, kind: "files", accent: "#f2c94c" },
  { hwnd: 0x5e48, title: "Windows Terminal", process: "WindowsTerminal.exe", pid: 4410, left: 300, top: 200, width: 900, height: 500, minimized: true, kind: "terminal", accent: "#c0c0c0" },
];

/** The mock windows in desktop pixels. */
export const demoWindows: DemoWindow[] = onDesk.map((one) => ({ ...one, left: one.left + demoDesk.left, top: one.top + demoDesk.top }));

/** Draws one window's body in its own pixels at (0, 0). */
function drawBody(g: CanvasRenderingContext2D, window: DemoWindow, w: number, h: number, time: number): void {
  const bar = 32;
  g.fillStyle = "#1f1f1f";
  g.fillRect(0, 0, w, h);
  // The title bar: icon, name, window buttons.
  g.fillStyle = "#2b2b2b";
  g.fillRect(0, 0, w, bar);
  g.fillStyle = window.accent;
  g.beginPath();
  g.roundRect(10, 8, 16, 16, 4);
  g.fill();
  g.fillStyle = "#d4d4d4";
  g.font = "13px Segoe UI, sans-serif";
  g.fillText(window.title, 34, 21, w - 160);
  g.fillStyle = "#8a8a8a";
  for (let i = 0; i < 3; i++) g.fillRect(w - 110 + i * 38, 15, 12, 2);
  const top = bar;
  const body = h - bar;
  switch (window.kind) {
    case "code": {
      g.fillStyle = "#333333";
      g.fillRect(0, top, 48, body);
      g.fillStyle = "#252526";
      g.fillRect(48, top, 220, body);
      g.fillStyle = "#1e1e1e";
      g.fillRect(268, top, w - 268, body);
      g.fillStyle = "#cccccc";
      g.font = "12px Consolas, monospace";
      ["src", "  audio", "  video", "    capture.rs", "    windows_meta.rs", "    split.rs", "  lib.rs", "Cargo.toml"].forEach((name, i) => g.fillText(name, 60, top + 26 + i * 22));
      const palette = ["#569cd6", "#c586c0", "#4ec9b0", "#dcdcaa", "#ce9178", "#9cdcfe", "#6a9955"];
      for (let line = 0; line < Math.floor((body - 20) / 20); line++) {
        g.fillStyle = "#6e7681";
        g.fillText(String(line + 1).padStart(3), 278, top + 24 + line * 20);
        let x = 320 + ((line * 7) % 5) * 16;
        for (let token = 0; token < 2 + ((line * 5) % 5); token++) {
          const width = 30 + ((line * 13 + token * 29) % 90);
          g.fillStyle = palette[(line + token) % palette.length]!;
          g.fillRect(x, top + 15 + line * 20, width, 9);
          x += width + 10;
        }
      }
      // The cursor blinks.
      if (Math.floor(time * 2) % 2) {
        g.fillStyle = "#aeafad";
        g.fillRect(560, top + 14 + 6 * 20, 2, 14);
      }
      g.fillStyle = "#007acc";
      g.fillRect(0, h - 22, w, 22);
      break;
    }
    case "browser": {
      g.fillStyle = "#35363a";
      g.fillRect(0, top, w, 38);
      g.fillStyle = "#202124";
      g.beginPath();
      g.roundRect(10, top + 6, 220, 32, [8, 8, 0, 0]);
      g.fill();
      g.fillStyle = "#e8eaed";
      g.fillText("The Rust Programming Lang…", 40, top + 27);
      g.fillStyle = "#9aa0a6";
      g.fillText("GitHub · record", 270, top + 27);
      g.fillStyle = "#202124";
      g.fillRect(0, top + 38, w, 40);
      g.fillStyle = "#35363a";
      g.beginPath();
      g.roundRect(90, top + 45, w - 180, 26, 13);
      g.fill();
      g.fillStyle = "#bdc1c6";
      g.fillText("doc.rust-lang.org/book/ch16-01-threads.html", 112, top + 63);
      g.fillStyle = "#ffffff";
      g.fillRect(0, top + 78, w, body - 78);
      g.fillStyle = "#202124";
      g.font = "bold 26px Segoe UI, sans-serif";
      g.fillText("Using Threads to Run Code", 60, top + 140);
      g.font = "13px Segoe UI, sans-serif";
      for (let line = 0; line < 14; line++) {
        g.fillStyle = line % 5 === 4 ? "#f6f8fa" : "#5f6368";
        if (line % 5 === 4) g.fillRect(60, top + 170 + line * 26 - 12, w - 160, 22);
        else g.fillRect(60, top + 166 + line * 26, (w - 160) * (0.6 + ((line * 37) % 40) / 100), 8);
      }
      break;
    }
    case "chat": {
      g.fillStyle = "#1e1f22";
      g.fillRect(0, top, 64, body);
      for (let i = 0; i < 7; i++) {
        g.fillStyle = ["#5865f2", "#3ba55c", "#faa61a", "#eb459e", "#ed4245", "#57f287", "#fee75c"][i]!;
        g.beginPath();
        g.arc(32, top + 34 + i * 58, 22, 0, Math.PI * 2);
        g.fill();
      }
      g.fillStyle = "#313338";
      g.fillRect(64, top, w - 64, body);
      g.fillStyle = "#f2f3f5";
      g.font = "bold 14px Segoe UI, sans-serif";
      g.fillText("# general", 84, top + 28);
      const names = ["mira", "jon", "ash", "kai", "mira", "jon"];
      names.forEach((name, i) => {
        const y = top + 70 + i * 110;
        g.fillStyle = ["#eb459e", "#3ba55c", "#faa61a", "#5865f2"][i % 4]!;
        g.beginPath();
        g.arc(96, y + 12, 16, 0, Math.PI * 2);
        g.fill();
        g.fillStyle = "#f2f3f5";
        g.font = "bold 13px Segoe UI, sans-serif";
        g.fillText(name, 124, y + 10);
        g.fillStyle = "#b5bac1";
        for (let l = 0; l < 2; l++) g.fillRect(124, y + 22 + l * 18, (w - 170) * (0.5 + ((i * 17 + l * 31) % 45) / 100), 8);
      });
      g.fillStyle = "#383a40";
      g.beginPath();
      g.roundRect(80, h - 56, w - 100, 40, 8);
      g.fill();
      break;
    }
    case "music": {
      g.fillStyle = "#121212";
      g.fillRect(0, top, w, body);
      const art = Math.min(body - 110, 220);
      const gradient = g.createLinearGradient(24, top + 24, 24 + art, top + 24 + art);
      gradient.addColorStop(0, "#1db954");
      gradient.addColorStop(1, "#1e3264");
      g.fillStyle = gradient;
      g.fillRect(24, top + 24, art, art);
      g.fillStyle = "#ffffff";
      g.font = "bold 22px Segoe UI, sans-serif";
      g.fillText("Night Drive", 48 + art, top + 70);
      g.fillStyle = "#b3b3b3";
      g.font = "14px Segoe UI, sans-serif";
      g.fillText("Synthwave Mix · 2026", 48 + art, top + 96);
      // The playing bar moves.
      const progress = (time / 180) % 1;
      g.fillStyle = "#4d4d4d";
      g.fillRect(24, h - 50, w - 48, 4);
      g.fillStyle = "#1db954";
      g.fillRect(24, h - 50, (w - 48) * progress, 4);
      g.fillStyle = "#ffffff";
      g.beginPath();
      g.arc(w / 2, h - 24, 14, 0, Math.PI * 2);
      g.fill();
      for (let b = 0; b < 24; b++) {
        const level = 0.3 + 0.7 * Math.abs(Math.sin(time * 3 + b * 0.7));
        g.fillStyle = "#1db954";
        g.fillRect(48 + art + b * 12, top + art + 10 - level * 60, 8, level * 60);
      }
      break;
    }
    case "files": {
      g.fillStyle = "#202020";
      g.fillRect(0, top, w, 44);
      g.fillStyle = "#2d2d2d";
      g.beginPath();
      g.roundRect(120, top + 8, w - 280, 28, 4);
      g.fill();
      g.fillStyle = "#d0d0d0";
      g.fillText("This PC  ›  Videos  ›  record", 134, top + 27);
      g.fillStyle = "#191919";
      g.fillRect(0, top + 44, 170, body - 44);
      g.fillStyle = "#c8c8c8";
      ["Home", "Desktop", "Downloads", "Documents", "Pictures", "Videos"].forEach((name, i) => g.fillText(name, 34, top + 76 + i * 28));
      g.fillStyle = "#272727";
      g.fillRect(170, top + 44, w - 170, body - 44);
      for (let i = 0; i < 9; i++) {
        const x = 190 + (i % 4) * 108;
        const y = top + 64 + Math.floor(i / 4) * 104;
        g.fillStyle = i < 3 ? "#f2c94c" : "#3a7bd5";
        g.fillRect(x + 14, y, 64, i < 3 ? 48 : 56);
        g.fillStyle = "#d0d0d0";
        g.fillText(i < 3 ? ["Clips", "Projects", "Exports"][i]! : `rec-${i}.mp4`, x + 10, y + 76);
      }
      break;
    }
    case "terminal": {
      g.fillStyle = "#0c0c0c";
      g.fillRect(0, top, w, body);
      g.font = "13px Consolas, monospace";
      ["PS C:\\record> cargo test -p record-core", "   Compiling record-core v0.3.3", "    Finished test [unoptimized] target(s)", "test result: ok. 395 passed; 0 failed"].forEach((text, i) => {
        g.fillStyle = i === 3 ? "#16c60c" : "#cccccc";
        g.fillText(text, 14, top + 26 + i * 20);
      });
      break;
    }
  }
}

/** Draws the demo desktop, or exactly one window when `box` is its rectangle. */
export function drawDemoDesktop(g: CanvasRenderingContext2D, box: { left: number; top: number; width: number; height: number }, width: number, height: number, time: number): void {
  const alone = demoWindows.find((one) => one.left === box.left && one.top === box.top && one.width === box.width && one.height === box.height);
  g.save();
  g.scale(width / box.width, height / box.height);
  g.translate(-box.left, -box.top);
  if (alone) {
    g.translate(alone.left, alone.top);
    drawBody(g, alone, alone.width, alone.height, time);
    g.restore();
    return;
  }
  // The wallpaper.
  const sky = g.createLinearGradient(demoDesk.left, 0, demoDesk.left + demoDesk.width, demoDesk.height);
  sky.addColorStop(0, "#0f2027");
  sky.addColorStop(0.5, "#203a43");
  sky.addColorStop(1, "#2c5364");
  g.fillStyle = sky;
  g.fillRect(demoDesk.left, demoDesk.top, demoDesk.width, demoDesk.height);
  // Back to front.
  for (const window of [...demoWindows].reverse()) {
    if (window.minimized) continue;
    g.save();
    g.translate(window.left, window.top);
    g.shadowColor = "rgba(0,0,0,0.5)";
    g.shadowBlur = 24;
    g.fillStyle = "#000";
    g.fillRect(0, 0, window.width, window.height);
    g.shadowBlur = 0;
    g.beginPath();
    g.rect(0, 0, window.width, window.height);
    g.clip();
    drawBody(g, window, window.width, window.height, time);
    g.restore();
  }
  // The taskbar.
  g.fillStyle = "rgba(20,20,20,0.92)";
  g.fillRect(demoDesk.left, demoDesk.height - 48, demoDesk.width, 48);
  demoWindows.forEach((window, i) => {
    g.fillStyle = window.accent;
    g.beginPath();
    g.roundRect(demoDesk.left + demoDesk.width / 2 - 140 + i * 46, demoDesk.height - 38, 28, 28, 6);
    g.fill();
  });
  g.restore();
}

/** A picture of part of the demo desktop, as `monitorPreview` answers. */
export async function demoDesktopPicture(box: { left: number; top: number; width: number; height: number }, time: number): Promise<Blob> {
  const scale = Math.min(1, 1280 / Math.max(1, box.width));
  const width = Math.max(16, Math.round(box.width * scale));
  const height = Math.max(16, Math.round(box.height * scale));
  const canvas = new OffscreenCanvas(width, height);
  const g = canvas.getContext("2d") as unknown as CanvasRenderingContext2D;
  drawDemoDesktop(g, box, width, height, time);
  return canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 });
}

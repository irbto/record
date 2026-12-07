// Shared helpers: a fresh browser, the demo project, and a visible cursor that
// glides between targets with easing and ripples on clicks.
import { chromium } from "playwright";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const HERE = dirname(fileURLToPath(import.meta.url));
const CACHE = join(HERE, "cache");

export const URL = process.env.RECORD_URL ?? "http://localhost:4392/";
export const VIEW = { width: 1440, height: 900 };

export async function open({ video } = {}) {
  const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : {});
  const context = await browser.newContext({
    viewport: VIEW,
    deviceScaleFactor: 1,
    ...(video ? { recordVideo: { dir: video, size: VIEW } } : {}),
  });
  // Serve the Wikimedia Commons demo files from cache/ (fetch.mjs), with byte ranges for seeking.
  await context.route("https://upload.wikimedia.org/**", async (route) => {
    const file = join(CACHE, decodeURIComponent(route.request().url().split("/").pop()));
    if (!existsSync(file)) return route.continue();
    const body = readFileSync(file);
    const type = { webm: "video/webm", ogg: "audio/ogg", jpg: "image/jpeg", png: "image/png" }[file.split(".").pop()];
    const headers = { "content-type": type, "access-control-allow-origin": "*", "accept-ranges": "bytes" };
    const range = /bytes=(\d+)-(\d*)/.exec(route.request().headers()["range"] ?? "");
    if (!range) return route.fulfill({ status: 200, headers, body });
    const start = +range[1], end = range[2] ? +range[2] : body.length - 1;
    return route.fulfill({ status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end}/${body.length}` }, body: body.subarray(start, end + 1) });
  });
  const page = await context.newPage();
  const t0 = Date.now();
  await page.addInitScript(cursorScript);
  await page.goto(URL);
  await page.waitForTimeout(1500);
  return { browser, context, page, t0 };
}

// The cursor overlay: an arrow drawn in the page that follows the real mouse.
// The real mouse moves in small eased steps, so the arrow glides.
const cursorScript = () => {
  const ready = () => {
    if (document.getElementById("pw-cursor")) return;
    const style = document.createElement("style");
    style.textContent = `
      #pw-cursor{position:fixed;left:0;top:0;width:22px;height:22px;pointer-events:none;z-index:2147483647;transform:translate(-100px,-100px);filter:drop-shadow(0 1px 2px rgb(0 0 0/.6));transition:opacity .2s}
      #pw-cursor.hidden{opacity:0}
      .pw-ripple{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2px solid rgb(255 255 255/.85);background:rgb(168 132 255/.25);pointer-events:none;z-index:2147483646;animation:pw-r .5s ease-out forwards}
      @keyframes pw-r{from{transform:scale(.3);opacity:1}to{transform:scale(1.4);opacity:0}}`;
    document.head.append(style);
    const c = document.createElement("div");
    c.id = "pw-cursor";
    c.innerHTML = `<svg width="22" height="22" viewBox="0 0 22 22"><path d="M3 2 L3 18 L7.5 13.8 L10.6 20.5 L13.4 19.3 L10.4 12.7 L16.5 12.7 Z" fill="#fff" stroke="#111" stroke-width="1.4" stroke-linejoin="round"/></svg>`;
    document.body.append(c);
    addEventListener("mousemove", (e) => (c.style.transform = `translate(${e.clientX - 3}px,${e.clientY - 2}px)`), true);
    addEventListener("mousedown", (e) => {
      const r = document.createElement("div");
      r.className = "pw-ripple";
      r.style.left = e.clientX + "px";
      r.style.top = e.clientY + "px";
      document.body.append(r);
      setTimeout(() => r.remove(), 600);
    }, true);
  };
  if (document.readyState === "loading") addEventListener("DOMContentLoaded", ready);
  else ready();
};

export class Hand {
  constructor(page) {
    this.page = page;
    this.x = 720;
    this.y = 450;
  }
  async moveTo(x, y, ms) {
    const dist = Math.hypot(x - this.x, y - this.y);
    ms ??= Math.min(750, 260 + dist * 0.55);
    const sx = this.x, sy = this.y;
    // A slight arc so it does not look like a ruler.
    const bend = Math.min(40, dist * 0.08);
    const nx = -(y - sy) / (dist || 1), ny = (x - sx) / (dist || 1);
    // Paced by the clock, so slow frames skip ahead instead of stretching the move.
    const begin = Date.now();
    for (let t = 0; t < 1; ) {
      t = Math.min(1, (Date.now() - begin) / ms);
      const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
      const arc = Math.sin(Math.PI * e) * bend;
      await this.page.mouse.move(sx + (x - sx) * e + nx * arc, sy + (y - sy) * e + ny * arc);
      if (t < 1) await this.page.waitForTimeout(12);
    }
    this.x = x;
    this.y = y;
  }
  async box(target) {
    const loc = typeof target === "string" ? this.page.locator(target).first() : target;
    await loc.scrollIntoViewIfNeeded().catch(() => {});
    const b = await loc.boundingBox();
    if (!b) throw new Error("no box for " + target);
    return b;
  }
  async to(target, dx = 0.5, dy = 0.5) {
    if (typeof target?.x === "number") return this.moveTo(target.x, target.y);
    const b = await this.box(target);
    await this.moveTo(b.x + b.width * dx, b.y + b.height * dy);
  }
  async click(target, opts = {}) {
    if (target) await this.to(target, opts.dx, opts.dy);
    await this.page.waitForTimeout(opts.pause ?? 90);
    await this.page.mouse.down();
    await this.page.waitForTimeout(70);
    await this.page.mouse.up();
    await this.page.waitForTimeout(opts.after ?? 260);
  }
  async dblclick(target) {
    if (target) await this.to(target);
    await this.page.mouse.dblclick(this.x, this.y);
    await this.page.waitForTimeout(350);
  }
  async drag(dx, dy, ms = 900, { modifier } = {}) {
    if (modifier) await this.page.keyboard.down(modifier);
    await this.page.mouse.down();
    await this.moveTo(this.x + dx, this.y + dy, ms);
    await this.page.mouse.up();
    if (modifier) await this.page.keyboard.up(modifier);
    await this.page.waitForTimeout(250);
  }
  wait(ms) {
    return this.page.waitForTimeout(ms);
  }
}

/** The video screen with the Wikimedia Commons folder and three clips on the timeline. */
export async function videoProject(page) {
  await page.keyboard.press("Control+2");
  await page.waitForTimeout(1200);
  await page.click("button[title='Media pool']");
  await page.click("button[aria-label='Add folder to project'], button[title='Add folder to project']");
  await page.waitForTimeout(800);
  for (const name of ["geese-dingle.webm", "sunflower.jpg", "sandhill-cranes.webm"]) {
    await page.locator("button.file", { hasText: name }).first().click();
    await page.click("button[aria-label='Append to the timeline'], button[title^='Append to the timeline']");
    await page.waitForTimeout(400);
  }
  await page.locator("button[aria-label^='Fit the project'], button[title^='Fit the project']").first().click();
  await page.keyboard.press("Home");
  await page.waitForTimeout(3500);
}

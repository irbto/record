// Screenshots and cursor-driven clips of the record-desktop demo UI.
//   node capture.mjs            every shot and clip
//   node capture.mjs shots      screenshots only
//   node capture.mjs clips 3d   clips whose name contains "3d"
// Needs the UI in demo mode at RECORD_URL (default http://localhost:4392) and,
// for real footage, `node fetch.mjs` once. Raw WebM lands in raw/, trimmed
// clips in public/clips/ (for Remotion), and README media in ../media/.
import { mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Hand, HERE, open, videoProject } from "./lib.mjs";

const MEDIA = join(HERE, "..", "media");
const RAW = join(HERE, "raw");
const CLIPS = join(HERE, "public", "clips");
for (const dir of [MEDIA, RAW, CLIPS]) mkdirSync(dir, { recursive: true });
const [what = "all", filter = ""] = process.argv.slice(2);

const shot = (page, name) => page.screenshot({ path: join(MEDIA, `${name}.png`) });
const settle = (page, ms = 600) => page.waitForTimeout(ms);

async function openAudioProject(page) {
  await page.keyboard.press("Control+1");
  await settle(page, 1200);
  await page.click("button.file.audio:visible");
  await page.click('button[aria-label="Open as the project"], button[title="Open as the project"]');
  await settle(page, 1800);
}

async function live(page, tab) {
  await page.keyboard.press("Control+2");
  await settle(page, 1000);
  await page.click('button[data-id="viewer-live"]');
  await settle(page, 800);
  if (tab !== undefined) await page.click(`button.dock-tab.live-only >> nth=${tab}`);
  await settle(page, 600);
}

async function dockTab(page, index) {
  await page.click(`button.dock-tab.edit-only >> nth=${index}`);
  await settle(page, 500);
}

// ---- Screenshots ----

async function shots() {
  const { browser, page } = await open();
  await page.mouse.move(-10, -10);
  await shot(page, "home");

  await openAudioProject(page);
  await page.mouse.move(700, 180);
  await page.mouse.down();
  await page.mouse.move(1000, 200, { steps: 8 });
  await page.mouse.up();
  await page.mouse.move(-10, -10);
  await settle(page);
  await shot(page, "audio");
  await page.click("#layout-toggle");
  await settle(page, 700);
  await page.mouse.move(-10, -10);
  await shot(page, "edit-layout");
  await page.getByRole("button", { name: "Done" }).click();

  await live(page, 0);
  await page.mouse.click(1383, 293);
  await page.mouse.click(1383, 334);
  await page.mouse.move(-10, -10);
  await settle(page, 900);
  await shot(page, "live-sources");
  await page.click("button.dock-tab.live-only >> nth=2");
  await page.click("button.scene-transition");
  await page.getByText("Slide left", { exact: true }).click();
  await page.click('button[data-id="scene-add"]');
  await settle(page, 800);
  await page.mouse.move(-10, -10);
  await shot(page, "live-scenes");

  await page.keyboard.press("Control+0");
  await settle(page);
  await videoProject(page);
  await page.mouse.click(300, 670);
  await page.keyboard.press("End");
  await page.keyboard.press("Home");
  for (let i = 0; i < 40; i++) await page.keyboard.press("ArrowRight");
  await page.mouse.move(-10, -10);
  await settle(page, 1500);
  await shot(page, "video-editor");

  await page.selectOption("#viewer-control", "3d");
  await settle(page, 600);
  await page.fill("#v-transform input[aria-label='Tilt'], .ip-num[aria-label='Tilt']", "").catch(() => {});
  const g = { x: 23 + 944 - 58, y: 151 + 58 };
  await page.mouse.move(g.x, g.y);
  await page.mouse.down();
  await page.mouse.move(g.x + 26, g.y + 18, { steps: 12 });
  await page.mouse.up();
  await page.mouse.move(g.x - 6, g.y + 4);
  await settle(page, 900);
  await shot(page, "viewer-3d");

  await dockTab(page, 1);
  await page.mouse.move(-10, -10);
  await settle(page, 600);
  await shot(page, "history");

  await dockTab(page, 0);
  await page.getByRole("button", { name: "Pan/Crop…" }).click();
  await settle(page, 1500);
  const gz = page.locator("canvas.vce-gizmo");
  await gz.scrollIntoViewIfNeeded();
  const b = await gz.boundingBox();
  await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
  await page.mouse.down();
  await page.mouse.move(b.x + b.width / 2 - 20, b.y + b.height / 2 + 14, { steps: 10 });
  await page.mouse.up();
  await settle(page, 900);
  await shot(page, "clip-editor-3d");
  await page.getByRole("button", { name: "Done" }).click();
  await settle(page);

  await page.click("button.vaction.go");
  await settle(page, 1200);
  await page.getByText("YouTube 1080p").hover();
  await settle(page, 400);
  await shot(page, "export");
  await page.keyboard.press("Escape");
  await settle(page);

  await page.keyboard.press("F1");
  await settle(page, 900);
  await page.mouse.move(-10, -10);
  await shot(page, "key-binds");
  await page.keyboard.press("Escape");
  await settle(page);

  await page.keyboard.press("Control+3");
  await settle(page, 1200);
  await page.mouse.move(-10, -10);
  await shot(page, "screenshot");
  await page.locator('button[aria-label^="Edit: draw"], button[title^="Edit: draw"]').first().click();
  await settle(page, 1200);
  await page.keyboard.press("a");
  await page.mouse.move(900, 300);
  await page.mouse.down();
  await page.mouse.move(780, 440, { steps: 10 });
  await page.mouse.up();
  await page.keyboard.press("n");
  await page.mouse.click(170, 470);
  await page.mouse.click(170, 720);
  await page.keyboard.press("v");
  await page.mouse.move(-10, -10);
  await settle(page, 600);
  await shot(page, "image-editor");

  await browser.close();
}

// ---- Clips ----

const clips = {
  async "3d-transform"(page, hand, mark) {
    await videoProject(page);
    await page.keyboard.press("Home");
    for (let i = 0; i < 40; i++) await page.keyboard.press("ArrowRight");
    await settle(page, 1500);
    mark();
    await hand.click({ x: 300, y: 672 });
    await hand.to("#viewer-control");
    await page.selectOption("#viewer-control", "3d");
    await hand.wait(400);
    const g = { x: 23 + 944 - 58, y: 151 + 58 };
    await hand.moveTo(g.x - 4, g.y + 2);
    await hand.wait(250);
    await hand.drag(30, 20, 1000);
    await hand.drag(-50, -6, 1000);
    // The ring rolls.
    await hand.moveTo(g.x, g.y - 41);
    await hand.drag(26, 8, 800);
    await hand.wait(200);
    await hand.click(page.getByRole("button", { name: "Pan/Crop…" }));
    await hand.wait(800);
    const gz = page.locator("canvas.vce-gizmo");
    await gz.scrollIntoViewIfNeeded();
    await hand.to(gz);
    await hand.drag(-24, 16, 1000);
    await hand.wait(600);
  },

  async scenes(page, hand, mark) {
    await live(page, 2);
    mark();
    await hand.click("button.scene-transition");
    await hand.click(page.getByText("Slide left", { exact: true }));
    await hand.click('button[data-id="scene-add"]');
    const eyes = page.locator("button.lrow-eye");
    for (const i of [0, 2, 3]) await hand.click(eyes.nth(i), { after: 120, pause: 40 });
    const thumbs = page.locator("canvas.scene-thumb");
    await hand.click(thumbs.nth(0), { after: 1000 });
    await hand.click(thumbs.nth(1), { after: 1000 });
    await hand.click("button.scene-transition");
    await hand.click(page.getByText("Zoom", { exact: true }));
    await hand.click(thumbs.nth(0), { after: 1200 });
  },

  async "split-windows"(page, hand, mark) {
    await live(page, 0);
    mark();
    for (const y of [293, 334, 417]) await hand.click({ x: 1383, y }, { after: 450 });
    await hand.wait(500);
    await hand.click("button.dock-tab.live-only >> nth=2");
    await hand.wait(500);
    const eyes = page.locator("button.lrow-eye");
    for (const i of [1, 3, 4]) await hand.click(eyes.nth(i), { after: 500 });
    await hand.wait(400);
    for (const i of [4, 1]) await hand.click(eyes.nth(i), { after: 500 });
    await hand.wait(800);
  },

  async "timeline-subframe"(page, hand, mark) {
    await videoProject(page);
    mark();
    await hand.moveTo(460, 672);
    await hand.wait(300);
    for (let i = 0; i < 26; i++) {
      await page.mouse.wheel(0, -120).catch(() => {});
      await page.keyboard.down("Control");
      await page.mouse.wheel(0, -100);
      await page.keyboard.up("Control");
      await hand.wait(60);
    }
    await hand.wait(600);
    // Alt-drag the clip to the right of the cut by part of a frame.
    await hand.moveTo(700, 680);
    await hand.wait(300);
    await hand.drag(140, 0, 1400, { modifier: "Alt" });
    await hand.wait(500);
    await hand.drag(-70, 0, 1000, { modifier: "Alt" });
    await hand.wait(800);
  },

  async history(page, hand, mark) {
    await videoProject(page);
    await dockTab(page, 1);
    mark();
    await hand.click({ x: 300, y: 610 + 15 });
    await hand.click({ x: 300, y: 672 });
    await page.keyboard.press("Control+b");
    await hand.wait(400);
    await hand.click({ x: 900, y: 672 });
    await page.keyboard.press("Delete");
    await hand.wait(600);
    const rows = page.locator("#v-history button, #v-history [role=option], #v-history .vh-row");
    const n = await rows.count();
    const targets = n >= 4 ? [n - 3, 2, n - 1] : [];
    for (const i of targets) await hand.click(rows.nth(i), { after: 900 });
    if (!targets.length) for (const y of [440, 344, 488]) await hand.click({ x: 1200, y }, { after: 900 });
    await hand.wait(600);
  },

  async "audio-effect-layout"(page, hand, mark) {
    await openAudioProject(page);
    mark();
    await hand.moveTo(700, 190);
    await hand.drag(300, 10, 1000);
    await page.mouse.click(hand.x - 150, hand.y, { button: "right" });
    await hand.wait(700);
    await hand.click(page.getByText("Fade Out", { exact: true }).first());
    await hand.wait(500);
    await hand.click(page.getByRole("button", { name: "Apply once" }));
    await hand.wait(900);
    await hand.click("#layout-toggle");
    await hand.wait(600);
    const spectrum = page.locator("button.dock-tab.purple");
    await hand.to(spectrum, 0.12, 0.5);
    await hand.drag(260, -330, 1400);
    await hand.wait(600);
    await hand.click(page.getByRole("button", { name: "Done" }));
    await hand.wait(1000);
  },

  async export(page, hand, mark) {
    await videoProject(page);
    mark();
    await hand.click("button.vaction.go");
    await hand.wait(600);
    for (const name of ["YouTube 1080p", "TikTok", "Instagram Post", "Master"]) await hand.click(page.getByText(name, { exact: true }).filter({ visible: true }).first(), { after: 700 });
    await hand.click(page.getByText("Discord", { exact: true }).filter({ visible: true }).first(), { after: 1200 });
  },
};

async function recordClip(name, run) {
  const dir = join(RAW, name);
  rmSync(dir, { recursive: true, force: true });
  const { browser, context, page, t0 } = await open({ video: dir });
  const hand = new Hand(page);
  let start = 0;
  await run(page, hand, () => (start = (Date.now() - t0) / 1000));
  const end = (Date.now() - t0) / 1000;
  await context.close();
  await browser.close();
  const file = readdirSync(dir).find((f) => f.endsWith(".webm"));
  renameSync(join(dir, file), join(RAW, `${name}.webm`));
  rmSync(dir, { recursive: true, force: true });
  const facts = JSON.stringify({ name, start: +start.toFixed(2), end: +end.toFixed(2) });
  writeFileSync(join(RAW, `${name}.json`), facts);
  console.log(facts);
}

if (what === "all" || what === "shots") await shots();
if (what === "all" || what === "clips") for (const [name, run] of Object.entries(clips)) if (name.includes(filter)) await recordClip(name, run);

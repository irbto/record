// The export of the video editor, in the manner of the deliver page of a
// finishing suite: a grid of formats by where the video goes. A click on a
// format shows the file it makes (its size, length and estimated bytes)
// and one big Export button. "Custom…" opens the technical settings.
//
// Every format is MP4 (H.264 and AAC). The engine renders at the size and
// rate a format asks for: timeline frames map to the file by time, and a
// frame of another shape either fits the picture with bars or fills the
// frame and cuts the sides.

import type { EditUpdate, ExportOptions, VideoProject } from "./types";
import { timelineEnd } from "./vmodel";
import { tc } from "./vops";
import { recordingsChanged, showBin } from "./vpool";
import { baseName, dirty, ed } from "./vstate";

// ---- Size budgets. They mirror `budget_video_bitrate` in record-core. ----

/** Bytes of an MP4 that are not sound or picture, and the table bytes per second. */
const MP4_OVERHEAD = 65_536;
const MP4_PER_SECOND = 1_024;
/** The share of a budget the streams aim at: the encoder may overshoot. */
const HEADROOM = 0.92;

/** The H.264 bit rate that keeps `seconds` with sound at `audio` under `maxBytes`; 0 when nothing is left. */
export function budgetVideoBitrate(maxBytes: number, seconds: number, audio: number): number {
  if (!(seconds > 0)) return 0;
  const payload = (maxBytes - MP4_OVERHEAD - MP4_PER_SECOND * seconds) * 8 * HEADROOM;
  return Math.max(0, Math.floor(payload / seconds - audio));
}

/** The longest export that still gets `minVideo` under `maxBytes`. */
function longestFor(maxBytes: number, minVideo: number, audio: number): number {
  return Math.floor(((maxBytes - MP4_OVERHEAD) * 8 * HEADROOM) / (minVideo + audio + MP4_PER_SECOND * 8 * HEADROOM));
}

const estimateBytes = (video: number, audio: number, seconds: number) => ((video + audio) * seconds) / 8 + MP4_OVERHEAD + MP4_PER_SECOND * seconds;

function megabytes(bytes: number): string {
  if (bytes >= 1e9) return `${(bytes / 1e9).toFixed(1)} GB`;
  if (bytes >= 100e6) return `${Math.round(bytes / 1e6)} MB`;
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

function clock(seconds: number): string {
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}:${String(whole % 60).padStart(2, "0")}`;
}

const even = (value: number) => Math.max(16, Math.round(value / 2) * 2);

// ---- The formats. ----

/** What a format makes for a project of a length. */
interface Plan {
  width: number;
  height: number;
  fps: number;
  videoBitrate: number;
  audioBitrate: number;
  maxBytes?: number;
  /** Why it cannot export, in plain words. */
  blocked?: string;
  /** Something worth knowing that does not stop the export. */
  note?: string;
}

interface Preset {
  id: string;
  name: string;
  /** One plain line under the name. */
  line: string;
  icon: string;
  tone: "red" | "cyan" | "purple" | "amber" | "text";
  plan(project: VideoProject, seconds: number): Plan;
}

const svg = (body: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
const icons = {
  youtube: svg('<rect x="2.5" y="5.5" width="19" height="13" rx="4"/><path d="M10.2 9.3v5.4l4.6-2.7z"/>'),
  youtube4k: svg('<rect x="2.5" y="5.5" width="19" height="13" rx="4"/><path d="M10.2 9.3v5.4l4.6-2.7z"/><path d="M2.5 9V7.5M21.5 9V7.5M2.5 15v1.5M21.5 15v1.5" class="hair"/>'),
  shorts: svg('<rect x="6.5" y="2.5" width="11" height="19" rx="3.2"/><path d="M10.4 9.4v5.2l4.3-2.6z"/>'),
  tiktok: svg('<path d="M13.5 3.5v11.3a3.3 3.3 0 1 1-3.3-3.3"/><path d="M13.5 3.5c.5 2.6 2.3 4.3 5 4.5"/>'),
  reels: svg('<rect x="3.5" y="3.5" width="17" height="17" rx="5"/><path d="M3.5 8.5h17M8.5 3.7l2.4 4.6M13.6 3.7l2.4 4.6"/><path d="M10.4 11.6v5l4.2-2.5z"/>'),
  igPost: svg('<rect x="5" y="2.5" width="14" height="19" rx="4.2"/><circle cx="12" cy="12" r="3.6"/><circle cx="15.6" cy="6.3" r=".5" class="dot"/>'),
  igSquare: svg('<rect x="3.5" y="3.5" width="17" height="17" rx="5"/><circle cx="12" cy="12" r="4"/><circle cx="16.8" cy="7.2" r=".5" class="dot"/>'),
  facebook: svg('<path d="M15 4.5h-2a3 3 0 0 0-3 3V20"/><path d="M7 11h7.5"/>'),
  fbStory: svg('<rect x="6" y="2.5" width="12" height="19" rx="3.2"/><path d="M14 6.8h-1.2a2 2 0 0 0-2 2V18"/><path d="M9.2 11.4h4.4"/>'),
  x: svg('<path d="M5.5 4.5l13 15M18.5 4.5l-13 15"/>'),
  discord: svg('<path d="M4.5 7a3 3 0 0 1 3-3h9a3 3 0 0 1 3 3v6.5a3 3 0 0 1-3 3h-5.2L7.5 20v-3.5a3 3 0 0 1-3-3z"/><circle cx="9.6" cy="10.3" r="1.1" class="dot"/><circle cx="14.4" cy="10.3" r="1.1" class="dot"/>'),
  master: svg('<rect x="3.5" y="3.5" width="17" height="17" rx="2.5"/><path d="M7.5 3.5v17M16.5 3.5v17M3.5 8h4M3.5 12h4M3.5 16h4M16.5 8h4M16.5 12h4M16.5 16h4"/>'),
  custom: svg('<path d="M4 7h8.5M16.5 7H20M4 17h3.5M11.5 17H20"/><circle cx="14.5" cy="7" r="2"/><circle cx="9.5" cy="17" r="2"/>'),
  check: svg('<circle cx="12" cy="12" r="8.5"/><path d="M8.2 12.3l2.6 2.6 5-5.4"/>'),
  folder: svg('<path d="M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/>'),
  open: svg('<path d="M13.5 4.5h6v6M19.5 4.5l-8 8"/><path d="M17.5 13.5v4a2 2 0 0 1-2 2h-9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2h4"/>'),
};

/** The whole frame rate of a project, as the engine renders it. */
const projectFps = (project: VideoProject) => Math.min(240, Math.max(1, Math.round(project.fps)));

/** A fixed frame with a bit rate for up to 30 fps and one above. */
function fixed(width: number, height: number, cap: number, low: number, high: number, audio = 192_000) {
  return (project: VideoProject): Plan => {
    const fps = Math.min(projectFps(project), cap);
    return { width, height, fps, videoBitrate: fps > 30 ? high : low, audioBitrate: audio };
  };
}

/** A plan with a note past a length. */
function noteOver(make: (project: VideoProject) => Plan, seconds: number, note: string) {
  return (project: VideoProject, length: number): Plan => ({ ...make(project), ...(length > seconds ? { note } : {}) });
}

/*
 * Discord: free accounts upload files up to 10 MB (since 2024). The file
 * aims at 9.5 MB and the budget keeps 8% more back for the encoder. The
 * picture drops from 1080p to 720p to 480p as the length needs; below
 * 300 kbps at 480p it is too long. The sound is 96 kbps, the rate 30 fps
 * at most, and the frame keeps the shape of the project.
 */
const DISCORD_BYTES = 9_500_000;
const DISCORD_AUDIO = 96_000;
const DISCORD_STEPS = [
  { short: 1080, needs: 4_000_000, most: 8_000_000 },
  { short: 720, needs: 1_500_000, most: 5_000_000 },
  { short: 480, needs: 300_000, most: 2_500_000 },
];
export const DISCORD_LONGEST = longestFor(DISCORD_BYTES, DISCORD_STEPS[2]!.needs, DISCORD_AUDIO);

function discordPlan(project: VideoProject, seconds: number): Plan {
  const fps = Math.min(projectFps(project), 30);
  const budget = budgetVideoBitrate(DISCORD_BYTES, seconds, DISCORD_AUDIO);
  const shortSide = Math.min(project.width, project.height);
  // Never larger than the project; the smallest step always stays.
  const steps = DISCORD_STEPS.filter((step, index) => step.short <= shortSide || index === DISCORD_STEPS.length - 1);
  const step = steps.find((one) => budget >= one.needs) ?? steps[steps.length - 1]!;
  const scale = Math.min(1, step.short / shortSide);
  const plan: Plan = {
    width: even(project.width * scale),
    height: even(project.height * scale),
    fps,
    videoBitrate: Math.min(step.most, budget),
    audioBitrate: DISCORD_AUDIO,
    maxBytes: DISCORD_BYTES,
  };
  if (budget < step.needs) plan.blocked = `Too long for Discord's 10 MB: trim it under ~${DISCORD_LONGEST} seconds (${clock(DISCORD_LONGEST)}) or use another format`;
  return plan;
}

/*
 * X (Twitter), as of 2025: accounts without Premium post videos up to
 * 2 min 20 s (140 s) and 512 MB, at most 1920 × 1200 and 60 fps. 1280 × 720
 * at 6 Mbps (8 above 30 fps) stays far below the size for the longest
 * video it takes.
 */
const X_SECONDS = 140;
const X_BYTES = 512 * 1024 * 1024;

function xPlan(project: VideoProject, seconds: number): Plan {
  const plan: Plan = { ...fixed(1280, 720, 60, 6_000_000, 8_000_000, 128_000)(project), maxBytes: X_BYTES };
  if (seconds > X_SECONDS) plan.blocked = `Too long for X's ${clock(X_SECONDS)} limit: trim it under ${X_SECONDS} seconds or use another format`;
  return plan;
}

/** The project at its size and rate, at a high bit rate: 30 Mbps at 1080p, scaled by pixels. */
function masterPlan(project: VideoProject): Plan {
  const pixels = project.width * project.height;
  const rate = Math.min(120e6, Math.max(8e6, (30e6 * pixels) / (1920 * 1080)));
  return { width: even(project.width), height: even(project.height), fps: projectFps(project), videoBitrate: Math.round(rate * (projectFps(project) > 30 ? 1.5 : 1)), audioBitrate: 192_000 };
}

const presets: Preset[] = [
  { id: "youtube", name: "YouTube 1080p", line: "Widescreen HD", icon: icons.youtube, tone: "red", plan: fixed(1920, 1080, 60, 16e6, 24e6) },
  { id: "youtube4k", name: "YouTube 4K", line: "Ultra HD, sharpest", icon: icons.youtube4k, tone: "red", plan: fixed(3840, 2160, 60, 45e6, 68e6) },
  { id: "shorts", name: "YouTube Shorts", line: "Vertical, for phones", icon: icons.shorts, tone: "red", plan: noteOver(fixed(1080, 1920, 60, 12e6, 18e6), 180, "Shorts run up to 3 minutes; longer posts as a regular video") },
  { id: "tiktok", name: "TikTok", line: "Vertical full screen", icon: icons.tiktok, tone: "cyan", plan: noteOver(fixed(1080, 1920, 60, 10e6, 15e6), 600, "The TikTok app takes up to 10 minutes; longer needs the website") },
  { id: "reels", name: "Instagram Reels", line: "Vertical full screen", icon: icons.reels, tone: "purple", plan: noteOver(fixed(1080, 1920, 30, 8e6, 8e6), 180, "Reels run up to 3 minutes") },
  { id: "igpost", name: "Instagram Post", line: "Tall 4:5 for the feed", icon: icons.igPost, tone: "purple", plan: fixed(1080, 1350, 30, 8e6, 8e6) },
  { id: "square", name: "Square", line: "1:1 for any feed", icon: icons.igSquare, tone: "purple", plan: fixed(1080, 1080, 30, 6e6, 6e6) },
  { id: "facebook", name: "Facebook", line: "Widescreen HD", icon: icons.facebook, tone: "cyan", plan: fixed(1920, 1080, 60, 12e6, 18e6) },
  { id: "fbstory", name: "Facebook Story", line: "Vertical full screen", icon: icons.fbStory, tone: "cyan", plan: fixed(1080, 1920, 30, 8e6, 8e6) },
  { id: "x", name: "X", line: "720p, up to 2:20", icon: icons.x, tone: "text", plan: xPlan },
  { id: "discord", name: "Discord", line: "Under 10 MB for chat", icon: icons.discord, tone: "purple", plan: discordPlan },
  { id: "master", name: "Master", line: "Top quality archive", icon: icons.master, tone: "amber", plan: masterPlan },
];

// ---- Custom. ----

interface CustomChoice {
  size: string;
  fps: string;
  mbps: string;
  audio: string;
}

const AUTO = "auto";

function autoBitrate(width: number, height: number, fps: number): number {
  const rate = Math.min(80e6, Math.max(4e6, (20e6 * width * height) / (1920 * 1080)));
  return Math.round(rate * (fps > 30 ? 1.5 : 1));
}

function customPlan(project: VideoProject, choice: CustomChoice): Plan {
  const [width, height] = choice.size === "project" ? [project.width, project.height] : (choice.size.split("x").map(Number) as [number, number]);
  const fps = choice.fps === "project" ? projectFps(project) : Number(choice.fps);
  const mbps = Number(choice.mbps.replace(",", "."));
  const videoBitrate = choice.mbps === AUTO || !(mbps > 0) ? autoBitrate(width, height, fps) : Math.round(Math.min(200, Math.max(0.1, mbps)) * 1e6);
  return { width: even(width), height: even(height), fps, videoBitrate, audioBitrate: Number(choice.audio) || 192_000 };
}

// ---- Memory. ----

const PRESET_KEY = "record.export.preset";
const CUSTOM_KEY = "record.export.custom";

function recall<T>(key: string, fallback: T): T {
  try {
    const text = localStorage.getItem(key);
    return text === null ? fallback : (JSON.parse(text) as T);
  } catch {
    return fallback;
  }
}

function keep(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // The choice lasts for this run.
  }
}

// ---- The dialog. ----

let progress: { fill: HTMLElement; text: HTMLElement } | null = null;

/** Reports of the running export, from the `edit` event. */
export function onExportEdit(update: EditUpdate): void {
  if (update.kind === "stage") {
    ed.exporting = update.name;
    if (progress) progress.text.textContent = update.name;
  } else if (update.kind === "progress") {
    const percent = Math.round((update.done / Math.max(1, update.total)) * 100);
    ed.exporting = `${percent}%`;
    if (progress) {
      progress.fill.style.width = `${percent}%`;
      progress.text.textContent = `${percent}%`;
    }
  }
  if (update.kind !== "done") ed.host.say(ed.exporting ? `Exporting · ${ed.exporting}` : "");
}

const aspect = (width: number, height: number) => width / Math.max(1, height);

export function openExport(): void {
  const { h, bridge } = ed.host;
  const project = ed.project;
  const end = timelineEnd(project);
  if (!end) {
    ed.host.say("The timeline is empty: add a clip first", "bad");
    return;
  }
  if (ed.exporting) {
    ed.host.say(`An export runs · ${ed.exporting}`);
    return;
  }
  const marked = ed.marks.in !== null || ed.marks.out !== null;
  const state = {
    preset: recall<string>(PRESET_KEY, "youtube"),
    range: marked ? ("marks" as const) : ("all" as const),
    fit: {} as Record<string, "fit" | "fill">,
    custom: { size: "project", fps: "project", mbps: AUTO, audio: "192000", ...recall<Partial<CustomChoice>>(CUSTOM_KEY, {}) } as CustomChoice,
    name: "",
    named: false,
    running: false,
  };
  if (state.preset !== "custom" && !presets.some((one) => one.id === state.preset)) state.preset = "youtube";

  const span = () => (state.range === "marks" ? { startFrame: ed.marks.in ?? 0, endFrame: ed.marks.out ?? end } : { startFrame: 0, endFrame: end });
  const seconds = () => {
    const { startFrame, endFrame } = span();
    return Math.max(0, endFrame - startFrame) / projectFps(project);
  };
  const presetName = (id: string) => (id === "custom" ? "Custom" : (presets.find((one) => one.id === id)?.name ?? "Export"));
  const defaultName = (id: string) => `${project.name} - ${presetName(id)}`;
  const planOf = (id: string) => (id === "custom" ? customPlan(project, state.custom) : presets.find((one) => one.id === id)!.plan(project, seconds()));
  const reframes = (plan: Plan) => Math.abs(aspect(plan.width, plan.height) - aspect(project.width, project.height)) > 0.01;
  const fitOf = (id: string, plan: Plan): "fit" | "fill" => state.fit[id] ?? (plan.height > plan.width ? "fill" : "fit");

  // The grid of formats.
  const grid = h("div", { className: "vx-grid", role: "radiogroup" });
  grid.setAttribute("aria-label", "Formats");
  const tile = (id: string, name: string, line: string, icon: string, tone: string, wide = false) => {
    const button = h("button", { type: "button", className: `vx-tile ${tone}${wide ? " wide" : ""}`, dataset: { preset: id } });
    button.setAttribute("role", "radio");
    const mark = h("span", { className: "vx-icon" });
    mark.innerHTML = icon;
    button.append(mark, h("span", { className: "vx-tile-text" }, h("b", { textContent: name }), h("span", { textContent: line })));
    button.addEventListener("click", () => pick(id));
    return button;
  };
  for (const one of presets) grid.append(tile(one.id, one.name, one.line, one.icon, one.tone));
  grid.append(tile("custom", "Custom…", "Pick the size, rate and bit rate yourself", icons.custom, "text", true));

  // The details of the picked format.
  const headIcon = h("span", { className: "vx-icon big" });
  const headName = h("b", { className: "vx-head-name" });
  const headSpec = h("span", { className: "vx-head-spec" });
  const name = h("input", { type: "text", id: "export-name", spellcheck: false });
  name.addEventListener("input", () => {
    state.name = name.value;
    state.named = true;
  });
  const choices = h("div", { className: "vx-choices" });
  const customBox = h("div", { className: "vx-custom" });
  const note = h("p", { className: "vx-note" });
  const problem = h("p", { className: "problem vx-problem" });
  const bytes = h("b", { className: "vx-bytes" });
  const length = h("span", { className: "vx-length" });
  const go = h("button", { type: "submit", className: "vx-go", id: "export-go" });
  go.innerHTML = `${svg('<path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14"/>')}<span>Export</span>`;
  const fill = h("i");
  const text = h("span", { className: "vx-progress-text" });
  const cancel = h("button", { type: "button", className: "vx-cancel", textContent: "Cancel" });
  const bar = h("div", { className: "vx-progress", hidden: true }, h("div", { className: "vx-track" }, fill), text, cancel);
  const finish = h("div", { className: "vx-done", hidden: true });
  const action = h("div", { className: "vx-action" }, h("div", { className: "vx-facts" }, bytes, length), go);
  const details = h(
    "div",
    { className: "vx-details" },
    h("div", { className: "vx-head" }, headIcon, h("div", { className: "vx-head-text" }, headName, headSpec)),
    h("div", { className: "vx-fields" }, h("label", { className: "vx-label", htmlFor: name.id, textContent: "Name" }), name, choices, customBox),
    note,
    problem,
    action,
    bar,
    finish,
  );

  /** A row of choices, one of them on. */
  const segmented = (label: string, options: [string, string][], value: string, set: (value: string) => void) => {
    const row = h("div", { className: "vx-seg", role: "radiogroup" });
    row.setAttribute("aria-label", label);
    for (const [key, words] of options) {
      const button = h("button", { type: "button", className: `vx-seg-button${key === value ? " on" : ""}`, textContent: words });
      button.setAttribute("role", "radio");
      button.setAttribute("aria-checked", String(key === value));
      button.addEventListener("click", () => {
        set(key);
        update();
      });
      row.append(button);
    }
    return [h("span", { className: "vx-label", textContent: label }), row];
  };

  const select = (id: string, options: [string, string][], value: string, set: (value: string) => void) => {
    const element = h("select", { id, className: "vx-select" });
    for (const [key, words] of options) element.append(h("option", { value: key, textContent: words, selected: key === value }));
    element.addEventListener("change", () => {
      set(element.value);
      keep(CUSTOM_KEY, state.custom);
      update();
    });
    return element;
  };

  const buildCustom = () => {
    if (state.preset !== "custom") {
      customBox.replaceChildren();
      return;
    }
    const sizes: [string, string][] = [["project", `Project · ${project.width} × ${project.height}`], ...[[3840, 2160], [2560, 1440], [1920, 1080], [1280, 720], [854, 480], [1080, 1920], [1080, 1350], [1080, 1080]].filter(([w, hh]) => w !== project.width || hh !== project.height).map(([w, hh]): [string, string] => [`${w}x${hh}`, `${w} × ${hh}`])];
    const rates: [string, string][] = [["project", `Project · ${projectFps(project)} fps`], ...[24, 25, 30, 50, 60].filter((one) => one !== projectFps(project)).map((one): [string, string] => [String(one), `${one} fps`])];
    const plan = customPlan(project, { ...state.custom, mbps: AUTO });
    const mbps = h("input", { type: "text", id: "export-mbps", spellcheck: false, value: state.custom.mbps === AUTO ? "" : state.custom.mbps, placeholder: `Auto · ${(plan.videoBitrate / 1e6).toFixed(1)}` });
    mbps.inputMode = "decimal";
    mbps.addEventListener("input", () => {
      state.custom.mbps = mbps.value.trim() || AUTO;
      keep(CUSTOM_KEY, state.custom);
      update();
    });
    // The words sit above the control and take no click: only the control does.
    const field = (label: string, input: HTMLElement) => {
      input.setAttribute("aria-label", label);
      return h("div", { className: "vx-cfield" }, h("span", { className: "vx-label", textContent: label }), input);
    };
    customBox.replaceChildren(
      field("Size", select("export-size", sizes, state.custom.size, (value) => ((state.custom.size = value), buildCustom()))),
      field("Rate", select("export-rate", rates, state.custom.fps, (value) => ((state.custom.fps = value), buildCustom()))),
      field("Video Mbps", mbps),
      field("Sound", select("export-audio", [["96000", "96 kbps"], ["128000", "128 kbps"], ["160000", "160 kbps"], ["192000", "192 kbps"]], state.custom.audio, (value) => (state.custom.audio = value))),
    );
  };

  function pick(id: string): void {
    if (state.running) return;
    state.preset = id;
    keep(PRESET_KEY, id);
    if (!state.named) state.name = defaultName(id);
    finish.hidden = true;
    buildCustom();
    update();
  }

  function update(): void {
    const id = state.preset;
    const plan = planOf(id);
    for (const button of grid.querySelectorAll<HTMLElement>(".vx-tile")) {
      const on = button.dataset.preset === id;
      button.classList.toggle("on", on);
      button.setAttribute("aria-checked", String(on));
    }
    const preset = presets.find((one) => one.id === id);
    details.className = `vx-details ${preset?.tone ?? "text"}`;
    headIcon.innerHTML = preset?.icon ?? icons.custom;
    headName.textContent = presetName(id);
    const rate = plan.videoBitrate >= 1e6 ? `${(plan.videoBitrate / 1e6).toFixed(plan.videoBitrate >= 1e7 ? 0 : 1)} Mbps` : `${Math.round(plan.videoBitrate / 1e3)} kbps`;
    headSpec.textContent = `${plan.width} × ${plan.height} · ${plan.fps} fps · ${rate} · MP4`;
    if (name.value !== state.name) name.value = state.name;

    const rows: (HTMLElement | string)[] = [];
    if (reframes(plan)) {
      const fit = fitOf(id, plan);
      rows.push(...segmented("Frame", [["fill", "Fill (crop the sides)"], ["fit", "Fit (add bars)"]], fit, (value) => (state.fit[id] = value as "fit" | "fill")));
    }
    if (marked) {
      rows.push(...segmented("Range", [["all", `Whole timeline · ${tc(end)}`], ["marks", `In to out · ${tc((ed.marks.out ?? end) - (ed.marks.in ?? 0))}`]], state.range, (value) => (state.range = value as "all" | "marks")));
    }
    choices.replaceChildren(...rows);

    const length_ = seconds();
    bytes.textContent = plan.blocked ? "—" : `≈ ${megabytes(estimateBytes(plan.videoBitrate, plan.audioBitrate, length_))}${plan.maxBytes && id === "discord" ? " · under 10 MB" : ""}`;
    length.textContent = `${clock(length_)} long`;
    note.textContent = plan.blocked ?? plan.note ?? (bridge.demo ? "This is the demo in a browser: export runs in the desktop app." : "");
    note.classList.toggle("blocked", Boolean(plan.blocked));
    go.disabled = Boolean(plan.blocked) || state.running;
  }

  const optionsOf = (): ExportOptions | null => {
    const id = state.preset;
    const plan = planOf(id);
    if (plan.blocked) return null;
    const options: ExportOptions = { width: plan.width, height: plan.height, fps: plan.fps, videoBitrate: plan.videoBitrate, audioBitrate: plan.audioBitrate, fit: reframes(plan) ? fitOf(id, plan) : "fit" };
    if (state.range === "marks") options.range = span();
    if (plan.maxBytes) options.maxBytes = plan.maxBytes;
    return options;
  };

  const settle = () => {
    state.running = false;
    progress = null;
    ed.exporting = "";
    bar.hidden = true;
    grid.classList.remove("busy");
    dirty("chrome");
    name.disabled = false;
  };

  const done = (path: string) => {
    const file = baseName(path);
    const show = h("button", { type: "button", className: "vx-link" });
    show.innerHTML = `${icons.folder}<span>Show in folder</span>`;
    show.addEventListener("click", () => void bridge.reveal(path).catch(ed.host.fail));
    const open = h("button", { type: "button", className: "vx-link" });
    open.innerHTML = `${icons.open}<span>Open</span>`;
    open.addEventListener("click", () => void bridge.openFile(path).catch(ed.host.fail));
    const close = h("button", { type: "button", className: "vx-link", textContent: "Done" });
    close.addEventListener("click", () => ed.host.closeDialog());
    const mark = h("span", { className: "vx-done-icon" });
    mark.innerHTML = icons.check;
    finish.replaceChildren(mark, h("div", { className: "vx-done-text" }, h("b", { textContent: "Exported" }), h("span", { textContent: file, title: path })), show, open, close);
    finish.hidden = false;
    action.hidden = true;
  };

  const run = async () => {
    if (state.running) return;
    const options = optionsOf();
    if (!options) return;
    problem.textContent = "";
    finish.hidden = true;
    state.running = true;
    ed.exporting = "Preparing";
    grid.classList.add("busy");
    dirty("chrome");
    name.disabled = true;
    action.hidden = true;
    bar.hidden = false;
    fill.style.width = "0%";
    text.textContent = "Preparing";
    cancel.disabled = false;
    progress = { fill, text };
    try {
      const path = await bridge.exportTimeline(structuredClone(ed.project), name.value.trim() || defaultName(state.preset), options);
      settle();
      ed.host.say(`Exported ${baseName(path)}`, "good", path);
      done(path);
      void recordingsChanged().then(() => showBin(ed.host.videoFolder(), path));
    } catch (error) {
      settle();
      action.hidden = false;
      problem.textContent = typeof error === "string" ? error : error instanceof Error ? error.message : String(error);
      ed.host.say("");
      update();
    }
  };

  cancel.addEventListener("click", () => {
    cancel.disabled = true;
    text.textContent = "Cancelling";
    void bridge.cancelExport().catch(ed.host.fail);
  });

  ed.host.openDialog(
    "Export",
    (body) => body.append(h("div", { className: "vx-deliver" }, grid, details)),
    () => void run(),
    true,
  );
  state.name = defaultName(state.preset);
  buildCustom();
  update();
  grid.querySelector<HTMLElement>(".vx-tile.on")?.focus();
}

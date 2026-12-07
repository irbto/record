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
  /** A brand (its logo colour, --brand-* in timeline.css) or a neutral tone. */
  tone: "discord" | "youtube" | "tiktok" | "instagram" | "facebook" | "x" | "neutral";
  plan(project: VideoProject, seconds: number): Plan;
}

const svg = (body: string) => `<svg viewBox="0 0 24 24" aria-hidden="true">${body}</svg>`;
/** A brand mark: one filled path from Simple Icons (CC0). */
const logo = (d: string) => `<svg viewBox="0 0 24 24" aria-hidden="true" class="brand"><path d="${d}"/></svg>`;
const icons = {
  discord: logo("M20.317 4.3698a19.7913 19.7913 0 00-4.8851-1.5152.0741.0741 0 00-.0785.0371c-.211.3753-.4447.8648-.6083 1.2495-1.8447-.2762-3.68-.2762-5.4868 0-.1636-.3933-.4058-.8742-.6177-1.2495a.077.077 0 00-.0785-.037 19.7363 19.7363 0 00-4.8852 1.515.0699.0699 0 00-.0321.0277C.5334 9.0458-.319 13.5799.0992 18.0578a.0824.0824 0 00.0312.0561c2.0528 1.5076 4.0413 2.4228 5.9929 3.0294a.0777.0777 0 00.0842-.0276c.4616-.6304.8731-1.2952 1.226-1.9942a.076.076 0 00-.0416-.1057c-.6528-.2476-1.2743-.5495-1.8722-.8923a.077.077 0 01-.0076-.1277c.1258-.0943.2517-.1923.3718-.2914a.0743.0743 0 01.0776-.0105c3.9278 1.7933 8.18 1.7933 12.0614 0a.0739.0739 0 01.0785.0095c.1202.099.246.1981.3728.2924a.077.077 0 01-.0066.1276 12.2986 12.2986 0 01-1.873.8914.0766.0766 0 00-.0407.1067c.3604.698.7719 1.3628 1.225 1.9932a.076.076 0 00.0842.0286c1.961-.6067 3.9495-1.5219 6.0023-3.0294a.077.077 0 00.0313-.0552c.5004-5.177-.8382-9.6739-3.5485-13.6604a.061.061 0 00-.0312-.0286zM8.02 15.3312c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9555-2.4189 2.157-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.9555 2.4189-2.1569 2.4189zm7.9748 0c-1.1825 0-2.1569-1.0857-2.1569-2.419 0-1.3332.9554-2.4189 2.1569-2.4189 1.2108 0 2.1757 1.0952 2.1568 2.419 0 1.3332-.946 2.4189-2.1568 2.4189Z"),
  youtube: logo("M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z"),
  shorts: logo("m18.931 9.99-1.441-.601 1.717-.913a4.48 4.48 0 0 0 1.874-6.078 4.506 4.506 0 0 0-6.09-1.874L4.792 5.929a4.504 4.504 0 0 0-2.402 4.193 4.521 4.521 0 0 0 2.666 3.904c.036.012 1.442.6 1.442.6l-1.706.901a4.51 4.51 0 0 0-2.369 3.967A4.528 4.528 0 0 0 6.93 24c.725 0 1.437-.174 2.08-.508l10.21-5.406a4.494 4.494 0 0 0 2.39-4.192 4.525 4.525 0 0 0-2.678-3.904ZM9.597 15.19V8.824l6.007 3.184z"),
  tiktok: logo("M12.525.02c1.31-.02 2.61-.01 3.91-.02.08 1.53.63 3.09 1.75 4.17 1.12 1.11 2.7 1.62 4.24 1.79v4.03c-1.44-.05-2.89-.35-4.2-.97-.57-.26-1.1-.59-1.62-.93-.01 2.92.01 5.84-.02 8.75-.08 1.4-.54 2.79-1.35 3.94-1.31 1.92-3.58 3.17-5.91 3.21-1.43.08-2.86-.31-4.08-1.03-2.02-1.19-3.44-3.37-3.65-5.71-.02-.5-.03-1-.01-1.49.18-1.9 1.12-3.72 2.58-4.96 1.66-1.44 3.98-2.13 6.15-1.72.02 1.48-.04 2.96-.04 4.44-.99-.32-2.15-.23-3.02.37-.63.41-1.11 1.04-1.36 1.75-.21.51-.15 1.07-.14 1.61.24 1.64 1.82 3.02 3.5 2.87 1.12-.01 2.19-.66 2.77-1.61.19-.33.4-.67.41-1.06.1-1.79.06-3.57.07-5.36.01-4.03-.01-8.05.02-12.07z"),
  instagram: logo("M7.0301.084c-1.2768.0602-2.1487.264-2.911.5634-.7888.3075-1.4575.72-2.1228 1.3877-.6652.6677-1.075 1.3368-1.3802 2.127-.2954.7638-.4956 1.6365-.552 2.914-.0564 1.2775-.0689 1.6882-.0626 4.947.0062 3.2586.0206 3.6671.0825 4.9473.061 1.2765.264 2.1482.5635 2.9107.308.7889.72 1.4573 1.388 2.1228.6679.6655 1.3365 1.0743 2.1285 1.38.7632.295 1.6361.4961 2.9134.552 1.2773.056 1.6884.069 4.9462.0627 3.2578-.0062 3.668-.0207 4.9478-.0814 1.28-.0607 2.147-.2652 2.9098-.5633.7889-.3086 1.4578-.72 2.1228-1.3881.665-.6682 1.0745-1.3378 1.3795-2.1284.2957-.7632.4966-1.636.552-2.9124.056-1.2809.0692-1.6898.063-4.948-.0063-3.2583-.021-3.6668-.0817-4.9465-.0607-1.2797-.264-2.1487-.5633-2.9117-.3084-.7889-.72-1.4568-1.3876-2.1228C21.2982 1.33 20.628.9208 19.8378.6165 19.074.321 18.2017.1197 16.9244.0645 15.6471.0093 15.236-.005 11.977.0014 8.718.0076 8.31.0215 7.0301.0839m.1402 21.6932c-1.17-.0509-1.8053-.2453-2.2287-.408-.5606-.216-.96-.4771-1.3819-.895-.422-.4178-.6811-.8186-.9-1.378-.1644-.4234-.3624-1.058-.4171-2.228-.0595-1.2645-.072-1.6442-.079-4.848-.007-3.2037.0053-3.583.0607-4.848.05-1.169.2456-1.805.408-2.2282.216-.5613.4762-.96.895-1.3816.4188-.4217.8184-.6814 1.3783-.9003.423-.1651 1.0575-.3614 2.227-.4171 1.2655-.06 1.6447-.072 4.848-.079 3.2033-.007 3.5835.005 4.8495.0608 1.169.0508 1.8053.2445 2.228.408.5608.216.96.4754 1.3816.895.4217.4194.6816.8176.9005 1.3787.1653.4217.3617 1.056.4169 2.2263.0602 1.2655.0739 1.645.0796 4.848.0058 3.203-.0055 3.5834-.061 4.848-.051 1.17-.245 1.8055-.408 2.2294-.216.5604-.4763.96-.8954 1.3814-.419.4215-.8181.6811-1.3783.9-.4224.1649-1.0577.3617-2.2262.4174-1.2656.0595-1.6448.072-4.8493.079-3.2045.007-3.5825-.006-4.848-.0608M16.953 5.5864A1.44 1.44 0 1 0 18.39 4.144a1.44 1.44 0 0 0-1.437 1.4424M5.8385 12.012c.0067 3.4032 2.7706 6.1557 6.173 6.1493 3.4026-.0065 6.157-2.7701 6.1506-6.1733-.0065-3.4032-2.771-6.1565-6.174-6.1498-3.403.0067-6.156 2.771-6.1496 6.1738M8 12.0077a4 4 0 1 1 4.008 3.9921A3.9996 3.9996 0 0 1 8 12.0077"),
  facebook: logo("M9.101 23.691v-7.98H6.627v-3.667h2.474v-1.58c0-4.085 1.848-5.978 5.858-5.978.401 0 .955.042 1.468.103a8.68 8.68 0 0 1 1.141.195v3.325a8.623 8.623 0 0 0-.653-.036 26.805 26.805 0 0 0-.733-.009c-.707 0-1.259.096-1.675.309a1.686 1.686 0 0 0-.679.622c-.258.42-.374.995-.374 1.752v1.297h3.919l-.386 2.103-.287 1.564h-3.246v8.245C19.396 23.238 24 18.179 24 12.044c0-6.627-5.373-12-12-12s-12 5.373-12 12c0 5.628 3.874 10.35 9.101 11.647Z"),
  x: logo("M14.234 10.162 22.977 0h-2.072l-7.591 8.824L7.251 0H.258l9.168 13.343L.258 24H2.33l8.016-9.318L16.749 24h6.993zm-2.837 3.299-.929-1.329L3.076 1.56h3.182l5.965 8.532.929 1.329 7.754 11.09h-3.182z"),
  square: svg('<rect x="4.5" y="4.5" width="15" height="15" rx="2.5"/><path d="M10.4 9.4v5.2l4.3-2.6z"/>'),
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
  { id: "discord", name: "Discord", line: "Under 10 MB for chat", icon: icons.discord, tone: "discord", plan: discordPlan },
  { id: "youtube", name: "YouTube 1080p", line: "Widescreen HD", icon: icons.youtube, tone: "youtube", plan: fixed(1920, 1080, 60, 16e6, 24e6) },
  { id: "youtube4k", name: "YouTube 4K", line: "Ultra HD, sharpest", icon: icons.youtube, tone: "youtube", plan: fixed(3840, 2160, 60, 45e6, 68e6) },
  { id: "shorts", name: "YouTube Shorts", line: "Vertical, for phones", icon: icons.shorts, tone: "youtube", plan: noteOver(fixed(1080, 1920, 60, 12e6, 18e6), 180, "Shorts run up to 3 minutes; longer posts as a regular video") },
  { id: "tiktok", name: "TikTok", line: "Vertical full screen", icon: icons.tiktok, tone: "tiktok", plan: noteOver(fixed(1080, 1920, 60, 10e6, 15e6), 600, "The TikTok app takes up to 10 minutes; longer needs the website") },
  { id: "reels", name: "Instagram Reels", line: "Vertical full screen", icon: icons.instagram, tone: "instagram", plan: noteOver(fixed(1080, 1920, 30, 8e6, 8e6), 180, "Reels run up to 3 minutes") },
  { id: "igpost", name: "Instagram Post", line: "Tall 4:5 for the feed", icon: icons.instagram, tone: "instagram", plan: fixed(1080, 1350, 30, 8e6, 8e6) },
  { id: "square", name: "Square", line: "1:1 for any feed", icon: icons.square, tone: "neutral", plan: fixed(1080, 1080, 30, 6e6, 6e6) },
  { id: "facebook", name: "Facebook", line: "Widescreen HD", icon: icons.facebook, tone: "facebook", plan: fixed(1920, 1080, 60, 12e6, 18e6) },
  { id: "fbstory", name: "Facebook Story", line: "Vertical full screen", icon: icons.facebook, tone: "facebook", plan: fixed(1080, 1920, 30, 8e6, 8e6) },
  { id: "x", name: "X", line: "720p, up to 2:20", icon: icons.x, tone: "x", plan: xPlan },
  { id: "master", name: "Master", line: "Top quality archive", icon: icons.master, tone: "neutral", plan: masterPlan },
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
    preset: recall<string>(PRESET_KEY, "discord"),
    range: marked ? ("marks" as const) : ("all" as const),
    fit: {} as Record<string, "fit" | "fill">,
    custom: { size: "project", fps: "project", mbps: AUTO, audio: "192000", ...recall<Partial<CustomChoice>>(CUSTOM_KEY, {}) } as CustomChoice,
    name: "",
    named: false,
    running: false,
  };
  if (state.preset !== "custom" && !presets.some((one) => one.id === state.preset)) state.preset = "discord";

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
  grid.append(tile("custom", "Custom…", "Pick the size, rate and bit rate yourself", icons.custom, "neutral", true));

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
  const go = h("button", { type: "submit", className: "vx-go dither", id: "export-go" });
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
      button.classList.toggle("dither", on);
      button.setAttribute("aria-checked", String(on));
    }
    const preset = presets.find((one) => one.id === id);
    details.className = `vx-details ${preset?.tone ?? "neutral"}`;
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

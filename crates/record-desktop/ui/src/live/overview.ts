// The Sources pane: everything the next video records, each with a switch,
// before the record button is pressed. The screen is the base; overlay
// layers and the pointer go into its picture; windows can be split out as
// video layers of their own and apps and the microphone as audio tracks of
// their own. The split-out choice is kept in the profile.

import { bitrateOf, canvasOf, profile, save } from "../scene";
import type { Layer, SplitChoice } from "../scene";
import type { AudioSource, SplitRequest, SplitSources, SplitWindowEntry } from "../types";
import { mixSources } from "../audio-mixer";
import { $, host, idle, recordBox, size } from "./host";
import { icon } from "./controls";
import { kindIcon, kindName } from "./layers";

/** The open windows and apps, fetched when the pane shows and every few seconds after. */
const found = { sources: null as SplitSources | null, at: -Infinity, loading: false, version: 0, problem: "" };
/** Peaks of the mixer's sources by id, while the mixer sends meters. */
const peaks = new Map<string, number>();
let listening = false;

/** Most windows one recording splits out; each is a full encoder. */
export const maxWindows = 8;

export function choice(): SplitChoice {
  const current = profile();
  current.split ??= { windows: [], apps: [], mic: false };
  return current.split;
}

/** Reads the open windows and apps again when the list is older than a few seconds. */
function refresh(force = false): void {
  if (found.loading || (!force && performance.now() - found.at < 4000)) return;
  found.loading = true;
  if (typeof host.bridge.splitSources !== "function") {
    found.loading = false;
    found.at = performance.now();
    if (!found.problem) found.version += 1;
    found.problem = "Window listing needs the desktop program";
    return;
  }
  host.bridge
    .splitSources()
    .then((sources) => {
      if (JSON.stringify(sources) !== JSON.stringify(found.sources)) found.version += 1;
      found.sources = sources;
      found.problem = "";
    })
    .catch((error) => {
      if (found.problem !== String(error)) found.version += 1;
      found.problem = String(error);
    })
    .finally(() => {
      found.loading = false;
      found.at = performance.now();
      // Drawn again only when what was found changed.
      host.render();
    });
}

function listen(): void {
  if (listening) return;
  listening = true;
  host.bridge.on("mixer", (update) => {
    if (update.kind !== "levels") return;
    for (const level of update.levels) peaks.set(level.id, Math.max(level.peak[0], level.peak[1]));
    paintMeters();
  });
}

/** Moves the meters in place, without drawing the pane again. */
function paintMeters(): void {
  for (const meter of document.querySelectorAll<HTMLElement>("#split-overview .srcov-meter[data-source]")) {
    const peak = peaks.get(meter.dataset.source ?? "") ?? 0;
    meter.style.setProperty("--level", String(Math.min(1, Math.sqrt(Math.max(0, peak)))));
  }
}

const sameWindow = (saved: { process: string; title: string }, open: SplitWindowEntry) => saved.process.toLowerCase() === open.process.toLowerCase() && saved.title === open.title;

/** The open window of each saved window choice: the same program and title, else the same program. */
export function matchWindows(windows: SplitWindowEntry[], saved: { process: string; title: string }[] = choice().windows): Map<number, SplitWindowEntry> {
  const used = new Set<number>();
  const out = new Map<number, SplitWindowEntry>();
  saved.forEach((one, index) => {
    const exact = windows.find((open) => !used.has(open.hwnd) && sameWindow(one, open));
    const loose = exact ?? windows.find((open) => !used.has(open.hwnd) && open.process.toLowerCase() === one.process.toLowerCase());
    if (loose) {
      used.add(loose.hwnd);
      out.set(index, loose);
    }
  });
  return out;
}

/** Megabytes a minute of an H.264 stream of this size at the profile's rate per pixel. */
function layerCost(width: number, height: number): number {
  const canvas = canvasOf();
  const perPixel = bitrateOf(profile()) / Math.max(1, canvas.width * canvas.height);
  const bitrate = Math.min(80e6, Math.max(4e6, perPixel * width * height));
  return (bitrate / 8) * 60 / 1e6;
}

/** What the next video records, in one line. */
export function overviewSummary(): string {
  const canvas = canvasOf();
  const split = choice();
  const open = found.sources ? matchWindows(found.sources.windows).size : split.windows.length;
  const layers = Math.min(maxWindows, open);
  const tracks = 1 + split.apps.length + (split.mic ? 1 : 0);
  const parts = [`Screen ${canvas.width}×${canvas.height} · ${host.source.fps} fps`];
  if (layers) parts.push(`${layers} window ${layers === 1 ? "layer" : "layers"}`);
  parts.push(`${tracks} audio ${tracks === 1 ? "track" : "tracks"}`);
  return parts.join(" + ");
}

/** The key of what the pane shows: it is drawn again only when this changes. */
export function overviewKey(): string {
  // Called on every render: it also reads the windows again when the list is old.
  if (idle()) refresh();
  const current = profile();
  const split = choice();
  const cursor = (current as { captureCursor?: boolean }).captureCursor ?? true;
  return `${idle()}|${found.version}|${current.id}|${JSON.stringify(split)}|${cursor}|${host.source.fps}|${JSON.stringify(canvasOf())}|${current.layers.map((one) => `${one.id}${one.visible}${one.name}`).join(",")}|${mixSources().map((one) => `${one.id}${one.muted}${one.ownTrack}`).join(",")}|${JSON.stringify(recordBox())}`;
}

type RowOptions = { id: string; name: string; detail: string; on: boolean; tone?: string; lead: Node; fixed?: boolean; meter?: string; note?: string; title?: string; toggle?: () => void };

function row(options: RowOptions): HTMLElement {
  const { h } = host;
  const free = idle() && !options.fixed && Boolean(options.toggle);
  const button = h(
    "button",
    { type: "button", className: `srcov-row${options.on ? " on" : ""}${options.fixed ? " fixed" : ""}`, disabled: !free, dataset: { id: options.id }, title: options.title ?? "" },
    h("span", { className: "srcov-lead" }, options.lead),
    h("span", { className: "srcov-text" }, h("span", { className: "srcov-name", textContent: options.name }), h("span", { className: "srcov-detail", textContent: options.detail })),
    options.meter !== undefined ? h("span", { className: "srcov-meter", dataset: { source: options.meter } }, h("i")) : null,
    options.note ? h("span", { className: "srcov-tag", textContent: options.note }) : null,
    options.fixed ? h("span", { className: "srcov-fixed" }, icon("lock")) : h("span", { className: "switch" }, h("i")),
  );
  if (options.tone) button.style.setProperty("--tone", options.tone);
  button.setAttribute("role", "switch");
  button.setAttribute("aria-checked", String(options.on));
  if (options.toggle) button.addEventListener("click", options.toggle);
  return button;
}

function group(title: string, hint: string, ...children: (Node | null)[]): HTMLElement {
  const { h } = host;
  return h("section", { className: "srcov-group" }, h("div", { className: "src-head" }, h("span", { className: "dock-label", textContent: title }), h("span", { className: "hint", textContent: hint })), ...children);
}


function changed(): void {
  save();
  host.render();
}

/** Draws the Sources pane. */
export function renderOverview(): void {
  const { h, source } = host;
  const root = $("split-overview");
  if (!root) return;
  listen();
  refresh();
  root.replaceChildren();
  const current = profile();
  const split = choice();
  const canvas = canvasOf();
  const box = recordBox();
  const sources = found.sources;
  const free = idle();

  // What pressing record makes: on the tab, not as a banner.
  const windowsOpen = sources ? matchWindows(sources.windows) : new Map<number, SplitWindowEntry>();
  const splitCount = Math.min(maxWindows, windowsOpen.size) + split.apps.length + (split.mic ? 1 : 0);
  const badge = document.getElementById("overview-count");
  if (badge) badge.textContent = splitCount ? `+${splitCount}` : "";
  const tab = document.querySelector<HTMLElement>('#dock .dock-tab[data-pane="overview"]');
  if (tab) tab.title = `Sources: ${overviewSummary()}`;

  // The screen, with the windows on it as layers of their own right under it.
  const thumb = h("canvas", { className: "srcov-thumb", width: 80, height: 48 });
  const picture = source.picture;
  if (picture) thumb.getContext("2d")?.drawImage(picture, 0, 0, 80, 48);
  const windows = (sources?.windows ?? []).filter((one) => !isHidden(one));
  const chosen = new Map<number, number>();
  for (const [index, open] of windowsOpen) chosen.set(open.hwnd, index);
  const windowRows = windows.map((open) => {
    const index = chosen.get(open.hwnd);
    const on = index !== undefined;
    const full = !on && chosen.size >= maxWindows;
    return row({
      id: `overview-window-${open.hwnd}`,
      name: open.title,
      detail: `${open.process} · ${open.width}×${open.height}${on ? ` · own layer, about ${Math.round(layerCost(open.width, open.height))} MB/min` : ""}`,
      on,
      lead: windowThumb(open),
      tone: "var(--green)",
      note: open.minimized ? "minimized" : "",
      title: full ? `At most ${maxWindows} window layers` : "Also record this window alone at its full size, as a layer the editor places where it was",
      toggle:
        full || (sources && !sources.windowCapture)
          ? undefined
          : () => {
              split.windows = on ? split.windows.filter((_, at) => at !== index) : [...split.windows, { process: open.process, title: open.title }];
              changed();
            },
    });
  });
  for (const [index, one] of split.windows.entries()) {
    if (windowsOpen.has(index)) continue;
    windowRows.push(
      row({
        id: `overview-window-${one.process}-${index}`,
        name: one.title,
        detail: `${one.process} · not open now`,
        on: true,
        lead: icon("display"),
        tone: "var(--green)",
        toggle: () => {
          split.windows = split.windows.filter((_, at) => at !== index);
          changed();
        },
      }),
    );
  }
  const reload = h("button", { type: "button", className: "lbutton small", disabled: found.loading, dataset: { id: "overview-refresh" }, title: "Read the open windows and programs again" }, icon("refresh"), h("span", { textContent: "Refresh" }));
  reload.addEventListener("click", () => refresh(true));
  const cursorOn = (current as { captureCursor?: boolean }).captureCursor ?? true;
  root.append(
    group(
      "Picture",
      `${canvas.width}×${canvas.height} · ${source.fps} fps`,
      row({ id: "overview-screen", name: source.useRegion && source.region ? "Region" : `Display ${source.monitor + 1}`, detail: `${box ? size(box) : "–"} → ${canvas.width}×${canvas.height} · ${source.fps} fps`, on: true, fixed: true, lead: thumb, tone: "var(--cyan)", title: "The base of every recording; choose it on the Capture page" }),
      h(
        "div",
        { className: "srcov-nested" },
        h("p", { className: "lnote", textContent: windowsOpen.size ? `Window layers: ${windowsOpen.size} on, about ${Math.round([...windowsOpen.values()].reduce((sum, one) => sum + layerCost(one.width, one.height), 0))} MB a minute and one encoder each` : "Window layers: switch one on to also record it alone at full size" }),
        sources && !sources.windowCapture ? h("p", { className: "lnote warn", textContent: sources.note ?? "Window layers need Windows 10 1903 or newer." }) : null,
        found.problem ? h("p", { className: "lnote warn", textContent: found.problem }) : null,
        !sources && !found.problem ? h("p", { className: "lnote", textContent: "Looking for windows…" }) : null,
        ...windowRows,
        h("div", { className: "srcov-actions" }, reload),
      ),
      row({
        id: "overview-pointer",
        name: "Mouse pointer",
        detail: "Drawn into the screen",
        on: cursorOn,
        lead: icon("select"),
        tone: "var(--cyan)",
        toggle: () => {
          (current as { captureCursor?: boolean }).captureCursor = !cursorOn;
          changed();
        },
      }),
      ...current.layers.map((layer: Layer) =>
        row({
          id: `overview-layer-${layer.id}`,
          name: layer.name || kindName[layer.kind],
          detail: `${kindName[layer.kind]} over the screen`,
          on: layer.visible,
          lead: icon(kindIcon[layer.kind]),
          tone: "var(--purple)",
          toggle: () => {
            layer.visible = !layer.visible;
            changed();
          },
        }),
      ),
    ),
  );

  // The sound: the mix, then the own tracks.
  const mix = mixSources().filter((one: AudioSource) => !one.muted);
  const apps = sources?.apps ?? [];
  const appRows = apps.map((app) => {
    const on = split.apps.some((one) => one.exe.toLowerCase() === app.exe.toLowerCase());
    return row({
      id: `overview-app-${app.exe}`,
      name: app.name,
      detail: app.playing ? `${app.exe} · playing` : app.exe,
      on,
      lead: icon("gif"),
      tone: "var(--green)",
      note: app.playing ? "sound" : "",
      toggle: () => {
        split.apps = on ? split.apps.filter((one) => one.exe.toLowerCase() !== app.exe.toLowerCase()) : [...split.apps, { exe: app.exe, name: app.name }];
        changed();
      },
    });
  });
  for (const one of split.apps.filter((saved) => !apps.some((app) => app.exe.toLowerCase() === saved.exe.toLowerCase()))) {
    appRows.push(
      row({
        id: `overview-app-${one.exe}`,
        name: one.name || one.exe,
        detail: `${one.exe} · not running, records when it plays`,
        on: true,
        lead: icon("gif"),
        tone: "var(--green)",
        toggle: () => {
          split.apps = split.apps.filter((other) => other !== one);
          changed();
        },
      }),
    );
  }
  const playing = apps.filter((app) => app.playing);
  const quick = h("button", { type: "button", className: "lbutton small", disabled: !free || !playing.length, dataset: { id: "overview-apps-with-sound" }, title: "Give every program that plays sound now its own track" }, icon("check"), h("span", { textContent: `Apps with sound${playing.length ? ` (${playing.length})` : ""}` }));
  quick.addEventListener("click", () => {
    for (const app of playing) if (!split.apps.some((one) => one.exe.toLowerCase() === app.exe.toLowerCase())) split.apps.push({ exe: app.exe, name: app.name });
    changed();
  });
  root.append(
    group(
      "Sound",
      `${1 + split.apps.length + (split.mic ? 1 : 0)} tracks`,
      row({ id: "overview-mix", name: "Mixed track", detail: mix.length ? mix.map((one) => one.name).join(", ") : "Desktop audio", on: true, fixed: true, lead: icon("film"), tone: "var(--green)", meter: "master", title: "The sound of the MP4; change it on the Audio sources page" }),
      row({
        id: "overview-mic",
        name: "Microphone track",
        detail: "Your voice on a track of its own",
        on: split.mic,
        lead: icon("timer"),
        tone: "var(--green)",
        meter: mixSources().find((one) => one.kind === "input")?.id ?? "",
        toggle: () => {
          split.mic = !split.mic;
          changed();
        },
      }),
      ...appRows,
      h("div", { className: "srcov-actions" }, quick),
      sources && !sources.appCapture ? h("p", { className: "lnote warn", textContent: "This Windows cannot record one program alone, so app tracks are skipped." }) : null,
    ),
  );
  if (!free) root.append(h("p", { className: "hint lockout", textContent: "The sources are fixed while recording." }));
  paintMeters();
}

/**
 * What the next video splits out, matched to the windows open now, or null
 * when it splits nothing out (the fast path).
 */
export async function splitRequest(): Promise<SplitRequest | null> {
  const split = profile().split;
  const hiddenChoice = split?.hidden ?? [];
  if (!split || (!split.windows.length && !split.apps.length && !split.mic && !hiddenChoice.length)) return null;
  let all: SplitWindowEntry[] = [];
  let windows: SplitWindowEntry[] = [];
  if (split.windows.length || hiddenChoice.length) {
    try {
      found.sources = await host.bridge.splitSources();
      all = found.sources.windows;
      windows = found.sources.windowCapture ? found.sources.windows : [];
    } catch {
      windows = [];
    }
  }
  const open = matchWindows(windows);
  return {
    windows: [...open.values()].slice(0, maxWindows).map((one) => ({ hwnd: one.hwnd, title: one.title, process: one.process })),
    apps: split.apps.map((one) => ({ ...one })),
    mic: split.mic,
    hidden: all.filter((one) => hiddenChoice.some((saved) => sameWindow(saved, one))).map((one) => ({ hwnd: one.hwnd, title: one.title, process: one.process })),
  };
}

/** Every open window, asked once, for the windows each scene hides. */
export async function openWindows(): Promise<SplitWindowEntry[]> {
  try {
    found.sources = await host.bridge.splitSources();
    return found.sources.windows;
  } catch {
    return [];
  }
}

/** The windows the working scene hides, among `all`. */
export function hiddenOf(all: SplitWindowEntry[]): { hwnd: number; title: string; process: string }[] {
  const choice = profile().split?.hidden ?? [];
  if (!choice.length) return [];
  return all.filter((one) => choice.some((saved) => sameWindow(saved, one))).map((one) => ({ hwnd: one.hwnd, title: one.title, process: one.process }));
}

/** The open windows and programs found last, or null before the first answer. */
export function splitFound(): SplitSources | null {
  if (idle()) refresh();
  return found.sources;
}

/** The version of what was found, for the keys of the panes that show it. */
export const splitVersion = () => found.version;

/** Small pictures of windows by handle: a crop of the desktop where each window is. */
const thumbs = new Map<number, { bitmap: ImageBitmap | null; at: number; key: string }>();

/** Draws the picture of a window into a small canvas, fetching it when it is old. */
export function windowThumb(window: SplitWindowEntry, width = 40, height = 24): HTMLCanvasElement {
  const canvas = host.h("canvas", { className: "srcov-thumb", width: width * 2, height: height * 2 });
  canvas.style.width = `${width}px`;
  canvas.style.height = `${height}px`;
  const paint = () => {
    const bitmap = thumbs.get(window.hwnd)?.bitmap;
    const g = canvas.getContext("2d");
    if (!bitmap || !g) return;
    const scale = Math.min(canvas.width / bitmap.width, canvas.height / bitmap.height);
    const w = bitmap.width * scale;
    const h = bitmap.height * scale;
    g.clearRect(0, 0, canvas.width, canvas.height);
    g.drawImage(bitmap, (canvas.width - w) / 2, (canvas.height - h) / 2, w, h);
  };
  const key = `${window.left},${window.top},${window.width}x${window.height}`;
  const known = thumbs.get(window.hwnd);
  paint();
  if (window.minimized || window.width < 8 || window.height < 8) return canvas;
  if (!known || known.key !== key || performance.now() - known.at > 8000) {
    const entry = { bitmap: known?.bitmap ?? null, at: performance.now(), key };
    thumbs.set(window.hwnd, entry);
    host.bridge
      .monitorPreview({ left: window.left, top: window.top, width: window.width, height: window.height })
      .then((blob) => createImageBitmap(blob))
      .then((bitmap) => {
        entry.bitmap?.close();
        entry.bitmap = bitmap;
        for (const each of document.querySelectorAll<HTMLCanvasElement>(`canvas[data-hwnd="${window.hwnd}"]`)) {
          const g = each.getContext("2d");
          if (!g) continue;
          const scale = Math.min(each.width / bitmap.width, each.height / bitmap.height);
          g.clearRect(0, 0, each.width, each.height);
          g.drawImage(bitmap, (each.width - bitmap.width * scale) / 2, (each.height - bitmap.height * scale) / 2, bitmap.width * scale, bitmap.height * scale);
        }
      })
      .catch(() => undefined);
  }
  canvas.dataset.hwnd = String(window.hwnd);
  return canvas;
}

/** Whether a window is hidden from the recording. */
export function isHidden(window: SplitWindowEntry): boolean {
  const hidden = choice().hidden ?? [];
  return hidden.some((one) => sameWindow(one, window));
}

/** Hides a window from the recording, or shows it again. */
export function toggleHidden(window: SplitWindowEntry): void {
  const split = choice();
  const hidden = split.hidden ?? [];
  const at = hidden.findIndex((one) => sameWindow(one, window));
  split.hidden = at >= 0 ? hidden.filter((_, index) => index !== at) : [...hidden, { process: window.process, title: window.title }];
  changed();
}

// The audio workspace: the right-click menu of the tracks, and in-place
// effect editing.
//
// Right-click on a lane: a row of big buttons (Cut, Copy, Paste, Trim,
// Split), then the searchable list of effects, generators and analysers.
// Picking an effect zooms to the selection and opens its controls right
// above it (below it at the top of the tracks). While a control moves, the
// selection's waveform changes at once: the effect runs as a temporary last
// link of each selected track's live chain, its mix keyframed to hold at 1
// inside the selection and 0 outside, and the waveform shows the processed
// columns. Close (or Esc) puts the chains back and restores the zoom.

import { cloneChain, demoLiveEffects } from "../audio-editor";
import { paramControl } from "../audio-dialogs";
import { addEffect } from "../audio-chain";
import { defaults, type EffectInfo, type ParamValues } from "../audio-effects";
import type { AudioEdit, TrackEffect } from "../types";
import { button, clamp, el, hms, ICONS, reason, svg } from "./core";
import { selTracks, ws } from "./state";
import { audioTracks, frameAtClient, frameToX, hasRange, isLabel, laneLeft, rate, setSelection, span, toast, trackById, zoomToSelection, clampView } from "./view";
import { paste, rangeEdit, run } from "./document";
import { splitNew } from "./menus";
import { dirtyAll, invalidateTrack } from "./lanes";
import { renderEffects } from "./panels";

// ---------------------------------------------------------------- the right-click menu

const BIG = {
  cut: ICONS.cut,
  copy: ICONS.copy,
  paste: ICONS.paste,
  trim: ICONS.trim,
  split: svg("M8 1.5v13M3 5l-1.5 3L3 11M13 5l1.5 3L13 11"),
};

let menuClose: (() => void) | null = null;

/** Closes the right-click menu, and gives the effects list back to its hidden home. */
export function closeTrackMenu(): void {
  menuClose?.();
}

/** The right-click menu at a point: the edit buttons, then the effects. */
function openTrackMenu(x: number, y: number): void {
  closeTrackMenu();
  const box = el("div", "aw-ctx");
  box.setAttribute("role", "menu");
  const has = audioTracks().length > 0;
  const range = has && hasRange();
  const big = (id: keyof typeof BIG, label: string, keys: string, enabled: boolean, why: string, run: () => void) => {
    const node = button(`aw-ctx-big${enabled ? "" : " off"}`, BIG[id], enabled ? `${label} · ${keys}` : why, () => {
      if (!enabled) return toast(why, "bad");
      closeTrackMenu();
      run();
    });
    node.append(el("span", "", label));
    node.setAttribute("aria-disabled", String(!enabled));
    return node;
  };
  const row = el("div", "aw-ctx-row");
  const focused = trackById(ws.focusTrack);
  row.append(
    big("cut", "Cut", "Ctrl+X", range, "Select audio first", () => void rangeEdit("cut")),
    big("copy", "Copy", "Ctrl+C", range, "Select audio first", () => void rangeEdit("copy")),
    big("paste", "Paste", "Ctrl+V", Boolean(ws.doc?.clipboard) && has, "Copy or cut something first", () => void paste()),
    big("trim", "Trim", "Ctrl+T", range, "Select audio first", () => void rangeEdit("trim")),
    big("split", "Split", "Ctrl+Alt+I", Boolean(focused && !isLabel(focused)), "Click a track first", () => splitNew()),
  );
  box.append(row);
  // The effects list: the same element as before, moved in here while the menu shows.
  const fx = ws.fxPop;
  const home = fx?.parentElement ?? null;
  const next = fx?.nextSibling ?? null;
  if (fx) {
    if (!range) box.append(el("p", "aw-ctx-hint", "Select audio to use an effect on it; generators write at the cursor."));
    fx.hidden = false;
    box.append(fx);
    renderEffects();
  }
  document.body.append(box);
  // Inside the window: flip up or left when it would leave, and scroll inside when it is taller.
  box.style.maxHeight = `${window.innerHeight - 16}px`;
  const w = box.offsetWidth;
  const h = box.offsetHeight;
  const left = x + w > window.innerWidth - 8 ? Math.max(8, x - w) : x;
  const top = y + h > window.innerHeight - 8 ? Math.max(8, Math.min(y - h, window.innerHeight - 8 - h)) : y;
  box.style.left = `${Math.round(left)}px`;
  box.style.top = `${Math.round(top)}px`;
  const onDown = (event: PointerEvent) => {
    if (!box.contains(event.target as Node)) closeTrackMenu();
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    event.stopPropagation();
    closeTrackMenu();
  };
  menuClose = () => {
    menuClose = null;
    window.removeEventListener("pointerdown", onDown, true);
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("resize", closeTrackMenu);
    if (fx) {
      fx.hidden = true;
      if (home) home.insertBefore(fx, next);
    }
    box.remove();
  };
  window.addEventListener("pointerdown", onDown, true);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("resize", closeTrackMenu);
  fx?.querySelector<HTMLInputElement>(".aw-fx-search")?.focus();
}

/** Right-click on a lane: focus its track, keep a selection the click falls in, else put the cursor there. */
export function setupTrackMenu(): void {
  ws.tracksNode.addEventListener("contextmenu", (event) => {
    if (event.defaultPrevented) return;
    const lane = (event.target as HTMLElement).closest(".aw-lane");
    if (!lane || lane.closest(".aw-auto")) return;
    event.preventDefault();
    const row = ws.rows.find((r) => r.lane === lane);
    if (row?.track) {
      const frame = frameAtClient(event.clientX);
      const inside = hasRange() && frame >= ws.selStart && frame <= ws.selEnd && (selTracks.size === 0 || selTracks.has(row.id));
      ws.focusTrack = row.id;
      if (!inside) setSelection(frame, frame, [row.id]);
      else dirtyAll();
    }
    openTrackMenu(event.clientX, event.clientY);
  });
}

// ---------------------------------------------------------------- in-place editing

interface InPlace {
  info: EffectInfo;
  kind: "effect" | "generate";
  values: ParamValues;
  overlay: HTMLElement;
  /** The chains of the tracks as they were, put back on close. */
  chains: Map<number, TrackEffect[]>;
  view: { start: number; spp: number };
  timer: number;
  previewing: boolean;
}

let open: InPlace | null = null;

/** True while an effect is edited in place: its tracks show their processed waveform. */
export function inPlaceTracks(): Set<number> {
  return new Set(open?.kind === "effect" ? open.chains.keys() : []);
}

/** The temporary effect: the effect of now, its mix held at 1 inside the selection and 0 outside. */
function tempEffect(state: InPlace): TrackEffect {
  const r = rate();
  const a = ws.selStart / r;
  const b = ws.selEnd / r;
  return {
    id: "aw-inplace",
    effect: state.info.id,
    enabled: true,
    params: JSON.parse(JSON.stringify(state.values)) as ParamValues,
    mix: 0,
    automation: { mix: [[0, 0, "hold"], [Math.max(0, a), 1, "hold"], [b, 0, "hold"]] },
  };
}

/** Sends the chains with the temporary effect at their end; the selection's waveform follows. */
function sendLive(state: InPlace): void {
  window.clearTimeout(state.timer);
  state.timer = window.setTimeout(() => {
    for (const [track, chain] of state.chains) {
      void ws.bridge.audioDocLiveEffects(track, [...cloneChain(chain), tempEffect(state)]).then(
        () => invalidateTrack(track),
        (error) => toast(reason(error), "bad"),
      );
    }
  }, 50);
}

/** Puts the chains back as they were, without an undo step. */
async function restoreChains(state: InPlace): Promise<void> {
  window.clearTimeout(state.timer);
  await Promise.all([...state.chains].map(([track, chain]) => ws.bridge.audioDocLiveEffects(track, cloneChain(chain)).catch(() => {})));
  for (const track of state.chains.keys()) invalidateTrack(track);
}

/** Closes the controls; the chains and the zoom come back. */
export async function closeInPlace(restoreView = true): Promise<void> {
  const state = open;
  if (!state) return;
  open = null;
  state.overlay.remove();
  window.removeEventListener("keydown", onKey, true);
  if (state.previewing) void ws.bridge.audioDocStop().catch(() => {});
  if (state.kind === "effect") await restoreChains(state);
  if (restoreView) {
    ws.viewStart = state.view.start;
    ws.spp = state.view.spp;
    clampView();
  }
  dirtyAll();
}

function onKey(event: KeyboardEvent): void {
  if (!open || event.key !== "Escape") return;
  if ((event.target as HTMLElement | null)?.closest?.(".aw-menu, .aw-pop")) return;
  event.preventDefault();
  event.stopPropagation();
  void closeInPlace();
}

/** Places the controls above the selection, or under it when there is no room above. */
function place(state: InPlace): void {
  const box = state.overlay;
  const area = ws.tracksNode.getBoundingClientRect();
  const selected = ws.rows.filter((r) => r.track && (selTracks.size ? selTracks.has(r.id) : true));
  const rows = (selected.length ? selected : ws.rows).map((r) => r.root.getBoundingClientRect());
  const top = Math.min(...rows.map((r) => r.top));
  const bottom = Math.max(...rows.map((r) => r.bottom));
  const left = laneLeft();
  const a = left + clamp(frameToX(ws.selStart), 0, ws.laneWidth);
  const b = left + clamp(frameToX(state.kind === "effect" ? ws.selEnd : ws.selStart), 0, ws.laneWidth);
  const w = box.offsetWidth;
  const h = box.offsetHeight;
  const x = clamp((a + b) / 2 - w / 2, 8, window.innerWidth - w - 8);
  const above = top - h - 8;
  const y = above >= area.top + 4 ? above : clamp(bottom + 8, 8, window.innerHeight - h - 8);
  box.style.left = `${Math.round(x)}px`;
  box.style.top = `${Math.round(y)}px`;
  box.classList.toggle("below", above < area.top + 4);
}

/** Opens an effect's controls on the selection, or a generator's at the cursor. */
export function openInPlace(info: EffectInfo, kind: "effect" | "generate"): void {
  void closeInPlace(false).then(() => start(info, kind));
}

function start(info: EffectInfo, kind: "effect" | "generate"): void {
  const view = { start: ws.viewStart, spp: ws.spp };
  const chains = new Map<number, TrackEffect[]>();
  if (kind === "effect") {
    const ids = span().tracks;
    for (const id of ids) chains.set(id, cloneChain(trackById(id)?.effects));
    // The view fits the selection, with room around it.
    zoomToSelection();
  }
  const lastKey = `record.aw.last.${info.id}`;
  let stored: ParamValues = {};
  try {
    stored = JSON.parse(localStorage.getItem(lastKey) ?? "{}") as ParamValues;
  } catch {
    stored = {};
  }
  const values: ParamValues = { ...defaults(info), ...stored };
  const overlay = el("div", "aw-inplace dither");
  overlay.setAttribute("role", "dialog");
  overlay.setAttribute("aria-label", info.name);
  const state: InPlace = { info, kind, values, overlay, chains, view, timer: 0, previewing: false };
  open = state;

  const head = el("div", "aw-inplace-head");
  const title = el("span", "aw-inplace-title", info.name);
  const where = el("span", "aw-inplace-where");
  where.textContent = kind === "effect" ? `${chains.size} track${chains.size === 1 ? "" : "s"} · ${hms((ws.selEnd - ws.selStart) / rate())}` : `at ${hms(ws.selStart / rate())}`;
  head.append(title, where, button("aw-inplace-x", svg("M4.5 4.5l7 7M11.5 4.5l-7 7"), "Close · Esc", () => void closeInPlace()));
  const params = el("div", "aw-inplace-params");
  for (const param of info.params) {
    if (param.kind === "curve") continue;
    params.append(paramControl(param, values, () => kind === "effect" && sendLive(state)).root);
  }
  if (!params.childElementCount) params.append(el("p", "aw-inplace-note", "No settings."));
  if (kind === "effect" && ws.bridge.demo && !demoLiveEffects.has(info.id)) params.append(el("p", "aw-inplace-note", "The live waveform of this effect shows in the desktop app; Apply once works here too."));
  if (info.params.some((p) => p.kind === "curve")) params.append(el("p", "aw-inplace-note", "Its curve is edited in the full dialog, from the Controls menu."));

  const foot = el("div", "aw-inplace-foot");
  const edit = (): AudioEdit | null => {
    const snapshot = JSON.parse(JSON.stringify(values)) as ParamValues;
    if (kind === "generate") {
      const focused = trackById(ws.focusTrack);
      const track = focused && !isLabel(focused) ? focused.id : null;
      return { kind: "generate", generator: info.id, params: snapshot, track, at: Math.round(ws.selStart), ...(hasRange() && track !== null ? { frames: Math.round(ws.selEnd - ws.selStart) } : {}) };
    }
    if (!hasRange()) return null;
    return { kind: "effect", effect: info.id, params: snapshot, ...span() };
  };
  const remember = () => {
    try {
      localStorage.setItem(lastKey, JSON.stringify(values));
    } catch {
      // Lasts for this run only.
    }
  };
  const preview = button("aw-inplace-btn", "Preview", "Hear five seconds with these settings", async () => {
    if (state.previewing) {
      state.previewing = false;
      preview.textContent = "Preview";
      return void ws.bridge.audioDocStop().catch(() => {});
    }
    const e = edit();
    if (!e) return;
    try {
      const seconds = await ws.bridge.audioDocPreview(e, 5);
      state.previewing = true;
      preview.textContent = "Stop";
      window.setTimeout(() => {
        if (open !== state) return;
        state.previewing = false;
        preview.textContent = "Preview";
      }, seconds * 1000);
    } catch (error) {
      toast(reason(error), "bad");
    }
  });
  const apply = button("aw-inplace-btn primary dither", kind === "effect" ? "Apply once" : "Generate", kind === "effect" ? "Write the effect into the selection, once" : "Write it at the cursor", async () => {
    const e = edit();
    if (!e) return toast("Select audio first", "bad");
    remember();
    apply.disabled = true;
    await closeInPlace(false);
    const next = await run(e);
    if (next && e.kind === "generate" && next.made.length) setSelection(e.at, next.tracks.find((t) => t.id === next.made[0])?.frames ?? e.at, next.made);
  });
  foot.append(preview, el("span", "aw-spacer"));
  if (kind === "effect" && info.mode !== "render") {
    const chain = button("aw-inplace-btn chain dither", "Add to chain", "Run it live on the track instead, keyframeable, leaving the audio as it is", async () => {
      remember();
      const track = [...chains.keys()][0];
      await closeInPlace(false);
      if (track !== undefined) addEffect(track, info.id, JSON.parse(JSON.stringify(values)) as ParamValues);
    });
    foot.append(chain);
  }
  foot.append(apply, button("aw-inplace-btn", "Close", "Close · Esc", () => void closeInPlace()));
  overlay.append(head, params, foot);
  document.body.append(overlay);
  window.addEventListener("keydown", onKey, true);
  // The zoom settles first, then the controls find their place.
  requestAnimationFrame(() => {
    if (open !== state) return;
    place(state);
    if (kind === "effect") sendLive(state);
  });
  dirtyAll();
}

/** The selection still fits the controls after a scroll or a resize. */
export function placeInPlace(): void {
  if (open) place(open);
}

/** For the menus: true while the controls are open. */
export function inPlaceOpen(): boolean {
  return open !== null;
}


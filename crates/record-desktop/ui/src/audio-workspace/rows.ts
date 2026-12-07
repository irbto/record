// The audio workspace: the track rows and their heads.

import type { MenuEntry } from "../menu";
import type { AudioTrackInfo } from "../types";
import { laneKey, lanesOf, makeLaneRow, showChain } from "../audio-chain";
import { popMenu } from "../audio-dialogs";
import { button, clamp, COLLAPSED_H, el, ICONS, type Row, type TrackView } from "./core";
import { collapsed, heights, rec, selTracks, views, ws } from "./state";
import { hasRange, isLabel, rate, setSelection } from "./view";
import { addTrack, run, setTrack } from "./document";
import { dirtyAll, requestDraw } from "./lanes";
import { refreshEmpty } from "./toolbar";

export function addTrackMenu(): MenuEntry[] {
  return [
    { label: "Mono track", key: "Ctrl+Shift+N", title: "One channel: a voice, a microphone", run: () => void addTrack("mono") },
    { label: "Stereo track", title: "Left and right: music, what plays", run: () => void addTrack("stereo") },
    { label: "Label track", title: "Text marks along the time", run: () => void addTrack("label") },
  ];
}

// ---------------------------------------------------------------- rows

/** A track height in whole pixels, in steps of 8, within the limits. */
function snapHeight(h: number): number {
  return clamp(Math.round(h / 8) * 8, COLLAPSED_H, 600);
}

function trackHeight(track: AudioTrackInfo | null): number {
  if (!track) return 120;
  if (collapsed.has(track.id)) return COLLAPSED_H;
  return heights.get(track.id) ?? (isLabel(track) ? 64 : track.channels === 2 ? 136 : 118);
}

export function buildRows(): void {
  const list: (AudioTrackInfo | null)[] = [...(ws.doc?.tracks ?? [])];
  const virtual = rec.phase !== "idle" && rec.mode === "new";
  if (virtual) list.push(null);
  // Open automation lanes are rows of their own, under their track.
  const key = list.map((t) => (t ? `${t.id}:${t.channels}:${t.type ?? "audio"}:${collapsed.has(t.id)}:${isLabel(t) ? "" : laneKey(t.id)}` : "rec")).join("|");
  if (key === ws.rowsKey) {
    for (const row of ws.rows) {
      row.track = row.id < 0 ? null : (ws.doc?.tracks.find((t) => t.id === row.id) ?? null);
      syncRow(row);
    }
    return;
  }
  ws.rowsKey = key;
  const scroll = ws.tracksNode.scrollTop;
  for (const row of ws.rows) row.root.remove();
  for (const node of ws.laneRows) node.remove();
  ws.laneRows = [];
  ws.rows = list.map((track, index) => makeRow(track, index));
  for (const [index, row] of ws.rows.entries()) {
    // Every other track a little lighter, to tell them apart.
    row.root.classList.toggle("alt", index % 2 === 1);
    ws.tracksNode.insertBefore(row.root, ws.emptyNode);
    if (!row.track || isLabel(row.track)) continue;
    for (const lane of lanesOf(row.id)) {
      const node = makeLaneRow(row.id, lane);
      ws.laneRows.push(node);
      ws.tracksNode.insertBefore(node, ws.emptyNode);
    }
  }
  ws.tracksNode.scrollTop = scroll;
  if (ws.addRow) {
    // Always the last row, right under the last track.
    ws.tracksNode.insertBefore(ws.addRow, ws.emptyNode);
    ws.addRow.hidden = !ws.doc?.tracks.length;
  }
  refreshEmpty();
}

function syncRow(row: Row): void {
  const track = row.track;
  row.root.style.height = `${trackHeight(track)}px`;
  row.root.classList.toggle("collapsed", track !== null && collapsed.has(track.id));
  if (!track) {
    row.name.textContent = rec.phase === "importing" ? "Importing…" : `Recording ${recordingNumber()}`;
    row.badge.textContent = "REC";
    return;
  }
  row.name.textContent = track.name;
  row.name.title = `${track.name} · double-click to rename`;
  row.badge.textContent = isLabel(track) ? "Labels" : track.channels === 2 ? "Stereo" : "Mono";
  if (row.fx) {
    const count = (track.effects ?? []).length;
    const live = (track.effects ?? []).filter((one) => one.enabled).length;
    row.fx.innerHTML = count ? `fx <b>${count}</b>` : "fx";
    row.fx.classList.toggle("on", live > 0);
    row.fx.title = count ? `${count} effect${count === 1 ? "" : "s"} in the chain${live < count ? `, ${count - live} bypassed` : ""} · show the chain` : "Effect chain of this track · add live effects";
  }
  row.badge.title = isLabel(track) ? "Label track" : `${track.channels === 2 ? "Stereo" : "Mono"} · ${rate()} Hz`;
  if (row.mute && row.solo) {
    row.mute.classList.toggle("on", track.mute);
    row.mute.setAttribute("aria-pressed", String(track.mute));
    row.solo.classList.toggle("on", track.solo);
    row.solo.setAttribute("aria-pressed", String(track.solo));
  }
  if (row.gain && row.gainValue && document.activeElement !== row.gain) row.gain.value = String(track.gainDb);
  if (row.pan && row.panValue && document.activeElement !== row.pan) row.pan.value = String(track.pan);
  if (row.gainValue) row.gainValue.textContent = `${track.gainDb > 0 ? "+" : ""}${track.gainDb.toFixed(1)} dB`;
  if (row.panValue) row.panValue.textContent = Math.abs(track.pan) < 0.01 ? "C" : `${track.pan < 0 ? "L" : "R"}${Math.round(Math.abs(track.pan) * 100)}`;
  const anySolo = ws.doc?.tracks.some((t) => t.solo) ?? false;
  row.root.classList.toggle("silent", !isLabel(track) && (track.mute || (anySolo && !track.solo)));
  row.dirty = true;
}

export function recordingNumber(): number {
  return (ws.doc?.tracks.filter((t) => /^Recording \d+$/.test(t.name)).length ?? 0) + 1;
}

function makeRow(track: AudioTrackInfo | null, index: number): Row {
  const id = track?.id ?? -1;
  const rowNode = el("div", `aw-row${track === null ? " live" : ""}${isLabel(track) ? " label" : ""}`);
  rowNode.dataset.track = String(id);
  const head = el("div", "aw-head");
  const lane = el("div", "aw-lane");
  const canvas = el("canvas", "aw-wave");
  lane.append(canvas);

  const top = el("div", "aw-head-top");
  const number = el("span", "aw-num", String(index + 1));
  const name = el("span", "aw-name");
  const badge = el("span", "aw-badge");
  top.append(number, name, badge);
  const row: Row = { id, track, root: rowNode, head, lane, canvas, name, badge, dirty: true };

  if (track) {
    name.addEventListener("dblclick", () => rename(row));
    const menuButton = button("aw-icon small", ICONS.more, "Track menu", (event) => {
      event.stopPropagation();
      popMenu(menuButton, trackMenu(row));
    });
    // The live effect chain of the track: a count, and a click shows it in the Effects panel.
    if (!isLabel(track)) {
      const fx = button("aw-fxbtn", "fx", "Effect chain of this track", (event) => {
        event.stopPropagation();
        ws.focusTrack = track.id;
        showChain(track.id);
        dirtyAll();
      });
      row.fx = fx;
      top.append(fx);
    }
    top.append(menuButton);
  }
  head.append(top);

  if (track && !isLabel(track)) {
    const controls = el("div", "aw-head-controls");
    // Mute and Solo: wide labelled buttons on their own line.
    const toggles = el("div", "aw-ms");
    const mute = button("aw-toggle mute", '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2.5 6h2.5l3.5-3v10L5 10H2.5zM11 6l4 4M15 6l-4 4"/></svg><span>Mute</span>', "Mute · leave this track out of the mix", () => row.track && setTrack(row.track.id, { mute: !row.track.mute }));
    const solo = button("aw-toggle solo", '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M5.5 12.5V4l7-1.5v8.5"/><circle cx="4" cy="12.5" r="1.8"/><circle cx="11" cy="11" r="1.8"/></svg><span>Solo</span>', "Solo · play only the tracks with solo", () => row.track && setTrack(row.track.id, { solo: !row.track.solo }));
    toggles.append(mute, solo);
    // Gain and pan: a name, the slider, and its readout, one line each.
    const slider = (cls: string, label: string, min: number, max: number, step: number, value: number, title: string, reset: () => void) => {
      const name = el("span", "aw-slide-name", label);
      const input = el("input", `aw-slide ${cls}`);
      input.type = "range";
      input.min = String(min);
      input.max = String(max);
      input.step = String(step);
      input.value = String(value);
      input.title = title;
      input.setAttribute("aria-label", label);
      const shown = el("button", "aw-slide-value");
      shown.type = "button";
      shown.title = `${label} · double-click resets`;
      shown.addEventListener("dblclick", reset);
      input.addEventListener("dblclick", reset);
      controls.append(name, input, shown);
      return { input, shown };
    };
    controls.append(toggles);
    const gain = slider("gain", "Gain", -36, 12, 0.5, track.gainDb, "Gain in the mix · double-click resets", () => row.track && setTrack(row.track.id, { gainDb: 0 }));
    const pan = slider("pan", "Pan", -1, 1, 0.02, track.pan, "Pan · double-click centres", () => row.track && setTrack(row.track.id, { pan: 0 }));
    gain.input.addEventListener("input", () => row.track && setTrack(row.track.id, { gainDb: Number(gain.input.value) }));
    pan.input.addEventListener("input", () => row.track && setTrack(row.track.id, { pan: Number(pan.input.value) }));
    for (const input of [gain.input, pan.input]) input.addEventListener("change", () => input.blur());
    head.append(controls);
    Object.assign(row, { mute, solo, gain: gain.input, gainValue: gain.shown, pan: pan.input, panValue: pan.shown });
  } else if (!track) {
    head.append(el("div", "aw-head-note", "Recording what plays · stops into this track"));
  } else {
    head.append(el("div", "aw-head-note", "Click the lane to add a label · double-click to edit"));
  }

  head.addEventListener("pointerdown", (event) => {
    const target = event.target as HTMLElement;
    if (!row.track || target.closest("button, input, label, .aw-rename")) return;
    if (event.ctrlKey || event.metaKey) {
      if (selTracks.has(row.id)) selTracks.delete(row.id);
      else selTracks.add(row.id);
      ws.focusTrack = row.id;
      dirtyAll();
    } else if (event.shiftKey && ws.focusTrack !== null) {
      const ids = ws.rows.filter((r) => r.track).map((r) => r.id);
      const [a, b] = [ids.indexOf(ws.focusTrack), ids.indexOf(row.id)].sort((x, y) => x - y);
      for (const one of ids.slice(a, (b ?? a ?? 0) + 1)) selTracks.add(one);
      dirtyAll();
    } else {
      selTracks.clear();
      selTracks.add(row.id);
      ws.focusTrack = row.id;
      if (!hasRange()) setSelection(0, row.track.frames, [row.id]);
      else dirtyAll();
    }
  });
  head.addEventListener("contextmenu", (event) => {
    if (!row.track) return;
    event.preventDefault();
    popMenu({ x: event.clientX, y: event.clientY }, trackMenu(row));
  });

  // The bottom edge sizes the track.
  const grip = el("div", "aw-grip");
  grip.title = "Drag to size the track · double-click to collapse or expand";
  grip.addEventListener("pointerdown", (event) => {
    if (!row.track || event.button !== 0) return;
    event.preventDefault();
    event.stopPropagation();
    grip.setPointerCapture(event.pointerId);
    const startY = event.clientY;
    const startH = rowNode.offsetHeight;
    collapsed.delete(row.id);
    const move = (e: PointerEvent) => {
      // Whole pixels in steps of 8, so every height draws the same way.
      const h = snapHeight(startH + e.clientY - startY);
      if (h === heights.get(row.id)) return;
      heights.set(row.id, h);
      rowNode.style.height = `${h}px`;
      row.dirty = true;
      requestDraw();
    };
    const up = () => {
      grip.removeEventListener("pointermove", move);
      grip.removeEventListener("pointerup", up);
      grip.removeEventListener("pointercancel", up);
      // The canvases keep their rows: they draw again at the new size.
      dirtyAll();
    };
    grip.addEventListener("pointermove", move);
    grip.addEventListener("pointerup", up);
    grip.addEventListener("pointercancel", up);
  });
  grip.addEventListener("dblclick", () => row.track && toggleCollapse(row.track.id));

  rowNode.append(head, lane, grip);
  syncRow(row);
  return row;
}

function toggleCollapse(id: number): void {
  if (collapsed.has(id)) collapsed.delete(id);
  else collapsed.add(id);
  buildRows();
  dirtyAll();
}

function rename(row: Row): void {
  if (!row.track) return;
  const input = el("input", "aw-rename");
  input.value = row.track.name;
  input.maxLength = 80;
  input.spellcheck = false;
  row.name.replaceWith(input);
  input.focus();
  input.select();
  let done = false;
  const finish = (keepIt: boolean) => {
    if (done) return;
    done = true;
    input.replaceWith(row.name);
    const name = input.value.trim();
    if (keepIt && row.track && name && name !== row.track.name) setTrack(row.track.id, { name });
  };
  input.addEventListener("keydown", (event) => {
    event.stopPropagation();
    if (event.key === "Enter") finish(true);
    else if (event.key === "Escape") finish(false);
  });
  input.addEventListener("blur", () => finish(true));
}

function trackMenu(row: Row): MenuEntry[] {
  const track = row.track!;
  const stereo = track.channels === 2;
  const label = isLabel(track);
  const view = views.get(track.id) ?? "wave";
  const index = ws.doc?.tracks.findIndex((t) => t.id === track.id) ?? 0;
  const count = ws.doc?.tracks.length ?? 0;
  const setView = (v: TrackView) => () => {
    views.set(track.id, v);
    row.dirty = true;
    requestDraw();
  };
  return [
    { label: "Rename…", run: () => rename(row) },
    { label: "Select track", key: "", run: () => setSelection(0, track.frames, [track.id]) },
    "separator",
    ...(label
      ? []
      : ([
          { label: "Waveform", checked: view === "wave", run: setView("wave") },
          { label: "Spectrogram", checked: view === "spec", run: setView("spec") },
          { label: "Multi-view", checked: view === "multi", run: setView("multi") },
          "separator",
        ] as MenuEntry[])),
    { label: collapsed.has(track.id) ? "Expand" : "Collapse", run: () => toggleCollapse(track.id) },
    { label: "Move up", enabled: index > 0, run: () => void run({ kind: "moveTrack", track: track.id, to: index - 1 }) },
    { label: "Move down", enabled: index < count - 1, run: () => void run({ kind: "moveTrack", track: track.id, to: index + 1 }) },
    "separator",
    ...(label
      ? []
      : ([
          { label: "Split stereo to Left / Right", enabled: stereo, title: stereo ? "" : "Only a stereo track can be split", run: () => void run({ kind: "splitStereo", track: track.id, mode: "leftRight" }) },
          { label: "Split to Mid / Side", enabled: stereo, title: stereo ? "Mid holds the centre, Side the width. The source stays, muted." : "Only a stereo track can be split", run: () => void run({ kind: "splitStereo", track: track.id, mode: "midSide" }) },
          { label: "Duplicate track", enabled: track.frames > 0, run: () => void run({ kind: "duplicate", tracks: [track.id], start: 0, end: Math.max(1, track.frames) }) },
          "separator",
        ] as MenuEntry[])),
    { label: "Delete track", run: () => void run({ kind: "deleteTrack", track: track.id }) },
  ];
}

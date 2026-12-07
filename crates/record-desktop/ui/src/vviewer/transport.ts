// The transport under the viewer: the playback buttons, the marks, the edits
// of the source, the choice of the on-screen control, and the switch of the
// viewer between Live, Source and Timeline.

import { keysOf } from "../keys";
import { optionsButton } from "../vsourceopts";
import { audioControls, capturePick, pickerButton, pickName, recordKey, sources } from "../vsource";
import { placeMedia } from "../vops";
import { baseName, dirty, ed, type ViewerMode } from "../vstate";
import { setHoverHandle } from "./control";
import { setShuttle, playReverse, step, goToStart, goToEnd, mark, clearViewerMarks, showShuttle, setViewer } from "./playback";
import { sourceItem } from "./program";

// ---- The transport under the viewer. ----

const solid = (path: string) => `<svg class="solid" viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
const line = (path: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
const icons = {
  toStart: solid("M2 3h2v10H2zM14 3v10L5 8z"),
  frameBack: solid("M10 3v10L3 8zM11 3h2v10h-2z"),
  reverse: solid("M12 3v10L3 8z"),
  stop: solid("M4 4h8v8H4z"),
  play: solid("M4 3v10l9-5z"),
  frameForward: solid("M6 3v10l7-5zM3 3h2v10H3z"),
  toEnd: solid("M12 3h2v10h-2zM2 3v10l9-5z"),
  markIn: line("M9 2.5H5v11h4M12 8H8"),
  markOut: line("M7 2.5h4v11H7M4 8h4"),
  clear: line("M4 4l8 8M12 4l-8 8"),
  insert: line("M2 4h4v8H2zM10 4h4v8h-4M8 2v12M6.5 6L8 8l1.5-2"),
  overwrite: line("M2 4h12v8H2zM6 4v8M10 4v8M7 1.5h2"),
  append: line("M2 4h7v8H2zM11 8h3.5M13 6.5L14.5 8 13 9.5"),
  autoKey: `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M8 3.2L12.8 8 8 12.8 3.2 8z"/><circle cx="13" cy="3" r="2" class="dot"/></svg>`,
};

let footKey = "";

function iconButton(label: string, keys: string, icon: string, action: () => void, extra: { className?: string; act?: string; disabled?: boolean } = {}): HTMLButtonElement {
  const button = ed.host.h("button", { type: "button", className: extra.className ?? "ic", title: keys ? `${label} · ${keys}` : label, disabled: Boolean(extra.disabled) });
  if (extra.act) button.dataset.act = extra.act;
  button.setAttribute("aria-label", label);
  button.innerHTML = icon;
  button.addEventListener("click", action);
  return button;
}

/** The choice of the on-screen control and Auto key, at the bottom left of the viewer. */
function controlTools(): HTMLElement {
  const { h } = ed.host;
  const select = h("select", { className: "vtool-select", id: "viewer-control", title: "The control on the viewer for the selected clip" });
  select.setAttribute("aria-label", "On-screen control");
  for (const [value, label] of [["transform", "Transform"], ["3d", "3D transform"], ["crop", "Crop"], ["off", "Off"]] as const) select.append(h("option", { value, textContent: label, selected: ed.overlay === value }));
  select.addEventListener("change", () => {
    ed.overlay = select.value as typeof ed.overlay;
    try {
      localStorage.setItem("record.video.overlay", ed.overlay);
    } catch {
      // The choice lasts for this run.
    }
    setHoverHandle(null);
    syncTools();
    dirty("viewer");
    // The 3D transform opens the 3D fields of the inspector beside the viewer.
    if (ed.overlay === "3d") document.dispatchEvent(new CustomEvent("record:revealInspector", { detail: { section: "v-transform", channel: "rotateX" } }));
  });
  const auto = iconButton("Auto key: a change on the viewer or in the inspector keys the playhead, even where the property has no keyframes", "", icons.autoKey, () => {
    ed.autoKey = !ed.autoKey;
    ed.host.say(ed.autoKey ? "Auto key on: changes write keyframes at the playhead" : "Auto key off");
    syncTools();
    dirty("viewer");
  }, { className: "ic vtool-auto" });
  auto.id = "viewer-autokey";
  return h("div", { className: "group vtools" }, select, auto);
}

export function syncTools(): void {
  const select = document.getElementById("viewer-control") as HTMLSelectElement | null;
  if (select && select.value !== ed.overlay) select.value = ed.overlay;
  select?.classList.toggle("dither", ed.overlay === "3d");
  document.getElementById("viewer-autokey")?.setAttribute("aria-pressed", String(ed.autoKey));
}

/** The transport, the marks and in Source the three edits. Rebuilt when the mode changes. */
export function buildTransport(): void {
  const item = sourceItem();
  const key = `${ed.viewer}|${ed.source.path}|${Boolean(item)}|${JSON.stringify(sources.pick)}|${pickName()}|${sources.filters}|${recordKey()}`;
  if (key === footKey) return;
  footKey = key;
  const { h } = ed.host;
  const source = ed.viewer === "source";
  const usable = !source || Boolean(item);
  const parts: HTMLElement[] = [];
  parts.push(source ? h("div", { className: "group vtools" }, pickerButton(), optionsButton() ?? "") : controlTools());
  // A capture or audio source has nothing to play or insert: its own controls only.
  if (source && capturePick()) {
    const pick = sources.pick;
    if (pick.kind === "display" && ed.host.useAsLiveSource) {
      const use = h("button", { type: "button", className: "lbutton", textContent: "Use as live source", title: "Record this display" });
      use.addEventListener("click", () => {
        ed.host.useAsLiveSource?.(pick.index);
        ed.host.say(`Recording ${pickName()}`, "good");
      });
      parts.push(h("div", { className: "group" }, use));
    } else if (pick.kind === "layer") {
      const toggle = h("button", { type: "button", className: "lbutton", textContent: sources.filters ? "With filters" : "Without filters", title: "Show the source with or without its filters" });
      toggle.setAttribute("aria-pressed", String(sources.filters));
      toggle.addEventListener("click", () => {
        sources.filters = !sources.filters;
        buildTransport();
        dirty("viewer");
      });
      parts.push(h("div", { className: "group" }, toggle));
    } else if (pick.kind === "audio") {
      const controls = audioControls();
      if (controls) parts.push(controls);
    }
    parts.push(h("span", { className: "frame", id: "viewer-frame" }));
    document.getElementById("editor-transport")!.replaceChildren(...parts);
    return;
  }
  parts.push(
    h(
      "div",
      { className: "group" },
      iconButton("Go to start", keysOf("goToStart"), icons.toStart, goToStart, { act: "start" }),
      iconButton("Frame back", keysOf("frameBack"), icons.frameBack, () => step(-1), { act: "back" }),
      iconButton("Play reverse", keysOf("playReverse"), icons.reverse, playReverse, { act: "reverse" }),
      iconButton("Stop", keysOf("playStop"), icons.stop, () => setShuttle(0), { act: "stop" }),
      iconButton("Play", "Space", icons.play, () => (ed.shuttle > 0 ? setShuttle(0) : setShuttle(1)), { className: "ic play", act: "play" }),
      iconButton("Frame forward", keysOf("frameForward"), icons.frameForward, () => step(1), { act: "forward" }),
      iconButton("Go to end", keysOf("goToEnd"), icons.toEnd, goToEnd, { act: "end" }),
    ),
    h("span", { className: "speed", id: "tr-speed" }),
    h(
      "div",
      { className: "group marks" },
      iconButton("Mark in", keysOf("markIn"), icons.markIn, () => mark("in"), { disabled: !usable }),
      iconButton("Mark out", keysOf("markOut"), icons.markOut, () => mark("out"), { disabled: !usable }),
      iconButton("Clear in and out", keysOf("clearMarks"), icons.clear, clearViewerMarks, { disabled: !usable }),
    ),
  );
  if (source) {
    const run = (mode: "insert" | "overwrite" | "append") => () => {
      const now = sourceItem();
      if (!now) return;
      placeMedia(now, mode);
      setViewer("timeline");
    };
    parts.push(
      h(
        "div",
        { className: "group edits" },
        iconButton("Insert at the playhead", keysOf("insertEdit"), icons.insert, run("insert"), { className: "ic amber", disabled: !item }),
        iconButton("Overwrite at the playhead", keysOf("overwriteEdit"), icons.overwrite, run("overwrite"), { className: "ic red", disabled: !item }),
        iconButton("Append to the end", keysOf("appendEdit"), icons.append, run("append"), { className: "ic", disabled: !item }),
      ),
    );
  }
  parts.push(h("span", { className: "frame", id: "viewer-frame" }));
  document.getElementById("editor-transport")!.replaceChildren(...parts);
  showShuttle();
  syncTools();
}

/** The switch of the viewer: Live, Source, Timeline. */
export function buildModeSwitch(recording: boolean): void {
  const holder = document.getElementById("viewer-mode");
  if (!holder) return;
  const key = `${ed.viewer}|${recording}|${ed.source.path ? baseName(ed.source.path) : ""}`;
  if (holder.dataset.key === key) return;
  holder.dataset.key = key;
  const { h } = ed.host;
  const modes: { mode: ViewerMode; label: string; title: string }[] = [
    { mode: "live", label: "Live", title: "The screen as it records: source, layers and output" },
    { mode: "source", label: "Source", title: `A file of the media pool, to mark the part to insert · ${keysOf("viewerToggle")}` },
    { mode: "timeline", label: "Timeline", title: `The edit as it plays · ${keysOf("viewerToggle")}` },
  ];
  holder.replaceChildren(
    ...modes.map((one) => {
      const button = h("button", { type: "button", textContent: one.label, title: one.title, disabled: recording && one.mode !== "live" });
      button.dataset.id = `viewer-${one.mode}`;
      button.setAttribute("aria-pressed", String(ed.viewer === one.mode));
      if (one.mode === "live" && recording) button.classList.add("rec");
      button.addEventListener("click", () => setViewer(one.mode));
      return button;
    }),
  );
}

// Around the lane: the track headers at its left, and the bar over it with
// the tools, snapping, the edits from the source and where takes go.

import { keysOf } from "../keys";
import { timelineEnd } from "../vmodel";
import { addMarker, addTrack, removeTrack, seek, setTrackFlag, splitAtPlayhead, tc } from "../vops";
import { popMenu } from "../vpop";
import { canEdit, dirty, ed, type Tool } from "../vstate";
import { RULER, BAR, type Row, lane, heads, bar } from "./layout";

// ---- Track headers. ----

const headIcons = {
  lock: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 7.5h7v6h-7zM6 7.5V5a2 2 0 0 1 4 0v2.5"/></svg>',
  unlock: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 7.5h7v6h-7zM6 7.5V5a2 2 0 0 1 3.9-.6"/></svg>',
  eye: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M1.5 8s2.4-4.5 6.5-4.5S14.5 8 14.5 8 12.1 12.5 8 12.5 1.5 8 1.5 8z"/><circle cx="8" cy="8" r="2"/></svg>',
  hidden: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M2 2l12 12M6.3 4A6.4 6.4 0 0 1 8 3.5c4.1 0 6.5 4.5 6.5 4.5a11 11 0 0 1-1.9 2.4M4 5.3C2.4 6.5 1.5 8 1.5 8S3.9 12.5 8 12.5a6 6 0 0 0 2.3-.5"/></svg>',
};

let headKey = "";

export function renderHeads(list: Row[]): void {
  const key = JSON.stringify([list.map((row) => [row.track.id, row.track.name, row.track.locked, row.track.hidden, row.track.muted, row.track.solo, Math.round(row.y)]), lane.clientHeight]);
  if (key === headKey) return;
  headKey = key;
  const { h } = ed.host;
  const top = h("div", { className: "vt-corner" }, h("span", { className: "vt-tc", id: "vt-tc", textContent: tc(ed.playhead) }));
  const holder = h("div", { className: "vt-heads-rows" });
  holder.style.height = `${Math.max(0, lane.clientHeight - RULER - BAR)}px`;
  for (const row of list) {
    const { track } = row;
    const toggle = (flag: "locked" | "hidden" | "muted" | "solo", label: string, on: boolean, content: string, tone: string) => {
      const button = h("button", { type: "button", className: `vt-hb ${tone}`, title: label });
      button.setAttribute("aria-pressed", String(on));
      button.setAttribute("aria-label", label);
      button.innerHTML = content;
      button.addEventListener("click", () => setTrackFlag(track.id, flag));
      return button;
    };
    const buttons =
      track.kind === "video"
        ? [toggle("hidden", track.hidden ? `Show ${track.name}` : `Hide ${track.name}`, track.hidden, track.hidden ? headIcons.hidden : headIcons.eye, "eye")]
        : [toggle("muted", track.muted ? `Unmute ${track.name}` : `Mute ${track.name}`, track.muted, "M", "mute"), toggle("solo", track.solo ? `Unsolo ${track.name}` : `Solo ${track.name}`, track.solo, "S", "solo")];
    const head = h(
      "div",
      { className: `vt-head ${track.kind}${track.locked ? " locked" : ""}${(track.kind === "video" ? track.hidden : track.muted) ? " off" : ""}` },
      h("span", { className: "vt-name", textContent: track.name }),
      h("span", { className: "vt-count", textContent: track.clips.length ? String(track.clips.length) : "" }),
      ...buttons,
      toggle("locked", track.locked ? `Unlock ${track.name}` : `Lock ${track.name}`, track.locked, track.locked ? headIcons.lock : headIcons.unlock, "lock"),
    );
    head.style.top = `${row.y - RULER}px`;
    head.style.height = `${row.h}px`;
    head.addEventListener("contextmenu", (event) => {
      event.preventDefault();
      popMenu(event.clientX, event.clientY, [
        { label: "Add video track", run: () => addTrack("video") },
        { label: "Add audio track", run: () => addTrack("audio") },
        "separator",
        { label: track.locked ? "Unlock track" : "Lock track", run: () => setTrackFlag(track.id, "locked") },
        { label: `Delete ${track.name}`, run: () => removeTrack(track.id) },
      ]);
    });
    holder.append(head);
  }
  heads.replaceChildren(top, holder);
}

// ---- The bar over the timeline. ----

const lineIcon = (path: string) => `<svg viewBox="0 0 16 16" aria-hidden="true"><path d="${path}"/></svg>`;
export const toolIcons: Record<Tool, string> = {
  select: lineIcon("M4 2.5l8 5.5-3.6.7 2.2 4.3-1.6.8-2.2-4.3L4 12z"),
  trim: lineIcon("M6 3v10M10 3v10M2.5 8H6M10 8h3.5M4 6L2.5 8 4 10M12 6l1.5 2-1.5 2"),
  blade: lineIcon("M3 13L11 2.5l2 1.5-7 9.5zM9.5 6.5l2 1.5"),
};
const toolInfo: { tool: Tool; label: string; command: "toolSelect" | "toolTrim" | "toolBlade"; hint: string }[] = [
  { tool: "select", label: "Selection", command: "toolSelect", hint: "Drag clips to move · drag an edge to trim · Ctrl+drag an edge ripples" },
  { tool: "trim", label: "Trim", command: "toolTrim", hint: "Edge: ripple · cut: roll · middle: slip" },
  { tool: "blade", label: "Blade", command: "toolBlade", hint: "Click a clip to cut it" },
];

const barIcons = {
  snap: lineIcon("M3.5 2v6a4.5 4.5 0 0 0 9 0V2M3.5 5h3M9.5 5h3M6.5 2v6a1.5 1.5 0 0 0 3 0V2"),
  link: lineIcon("M6.5 9.5l3-3M7.5 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M8.5 11.5l-1 1A2.5 2.5 0 0 1 4 9l1-1"),
  marker: lineIcon("M4 2.5h8v6.5L8 13.5 4 9z"),
  split: lineIcon("M8 1.5v13M3 4.5h3.5v7H3M13 4.5H9.5v7H13"),
  addVideo: lineIcon("M2 4h9v8H2zM11 7l3-2v6l-3-2M13.5 1.5v3M12 3h3"),
  addAudio: lineIcon("M3 10V6M6 12V4M9 10V6M12.5 1.5v3M11 3h3"),
};

function iconButton(label: string, keys: string, icon: string, action: () => void, className = "ic"): HTMLButtonElement {
  const button = ed.host.h("button", { type: "button", className, title: keys ? `${label} · ${keys}` : label });
  button.setAttribute("aria-label", label);
  button.innerHTML = icon;
  button.addEventListener("click", action);
  return button;
}

export function setTool(tool: Tool): void {
  ed.tool = tool;
  dirty("chrome", "over");
  buildBar();
}

let barKey = "";

/** What the bar asks of the editor: an edit from the source, and where takes go. Set by video-editor.ts. */
export const barActions = {
  edit: (_mode: "insert" | "overwrite" | "append") => undefined as void,
  recordTo: (_where: "playhead" | "newTrack") => undefined as void,
  openClipEditor: (_id: string, _tab: "transform" | "mask") => undefined as void,
  editClipAudio: (_id: string) => undefined as void,
};

const editIcons = {
  insert: lineIcon("M2 4h4v8H2zM10 4h4v8h-4M8 2v12M6.5 6L8 8l1.5-2"),
  overwrite: lineIcon("M2 4h12v8H2zM6 4v8M10 4v8M6.5 1.5L8 3.5l1.5-2"),
  append: lineIcon("M2 4h7v8H2zM11 8h3.5M13 6.5L14.5 8 13 9.5"),
  playhead: lineIcon("M8 5v9M5 2h6L8 5zM2 9.5h3.5M10.5 9.5H14"),
  newTrack: lineIcon("M2 3.5h12M2 7.5h7M2 11.5h7M12.5 8.5v5M10 11h5"),
};

export function buildBar(): void {
  const key = [ed.tool, ed.snapping, ed.linked, ed.marks.in, ed.marks.out, ed.project.fps, ed.recordTo, canEdit()].join("|");
  if (key === barKey && bar.childElementCount) return;
  barKey = key;
  const { h } = ed.host;
  const tools = h("div", { className: "group tools", role: "toolbar" });
  tools.setAttribute("aria-label", "Tools");
  for (const one of toolInfo) {
    const button = iconButton(`${one.label} tool: ${one.hint}`, keysOf(one.command), toolIcons[one.tool], () => setTool(one.tool), `ic tool ${one.tool === "blade" ? "red" : one.tool === "trim" ? "amber" : "cyan"}`);
    button.setAttribute("aria-pressed", String(ed.tool === one.tool));
    tools.append(button);
  }
  const snapButton = iconButton("Snapping", keysOf("snapping"), barIcons.snap, () => {
    ed.snapping = !ed.snapping;
    buildBar();
  }, "ic snap");
  snapButton.setAttribute("aria-pressed", String(ed.snapping));
  const linkButton = iconButton("Linked selection", "", barIcons.link, () => {
    ed.linked = !ed.linked;
    ed.host.say(ed.linked ? "Linked selection on: a clip and its sound move together" : "Linked selection off");
    buildBar();
  }, "ic linkbtn");
  linkButton.setAttribute("aria-pressed", String(ed.linked));
  const edits = h(
    "div",
    { className: "group" },
    iconButton("Split at playhead", keysOf("split"), barIcons.split, splitAtPlayhead),
    iconButton("Add marker", keysOf("addMarker"), barIcons.marker, addMarker),
    iconButton("Add video track", "", barIcons.addVideo, () => addTrack("video")),
    iconButton("Add audio track", "", barIcons.addAudio, () => addTrack("audio")),
  );
  const mark = (label: string, value: string, go: (() => void) | null) => {
    const parts = [h("span", { className: "tag", textContent: label }), h("span", { textContent: value })];
    if (!go) return h("span", { className: "mark" }, ...parts);
    const button = h("button", { type: "button", className: "mark", title: `Go to ${label.toLowerCase()}` }, ...parts);
    button.addEventListener("click", go);
    return button;
  };
  const { in: markIn, out: markOut } = ed.marks;
  const marks = h(
    "div",
    { className: "group marks-read" },
    mark("IN", markIn === null ? "--:--:--:--" : tc(markIn), markIn === null ? null : () => seek(markIn)),
    mark("OUT", markOut === null ? "--:--:--:--" : tc(markOut), markOut === null ? null : () => seek(markOut - 1)),
    mark("DUR", markIn !== null || markOut !== null ? tc((markOut ?? timelineEnd(ed.project)) - (markIn ?? 0)) : tc(timelineEnd(ed.project)), null),
  );
  // Edits from the source viewer, or from the file picked in the media pool.
  const placing = h(
    "div",
    { className: "group tl-edits", role: "group" },
    iconButton("Insert at the playhead: the source viewer's marked part, or the picked file; later clips move along", keysOf("insertEdit"), editIcons.insert, () => barActions.edit("insert"), "ic amber"),
    iconButton("Overwrite at the playhead: replaces what lies under it", keysOf("overwriteEdit"), editIcons.overwrite, () => barActions.edit("overwrite"), "ic red"),
    iconButton("Append after the last clip of V1", keysOf("appendEdit"), editIcons.append, () => barActions.edit("append"), "ic"),
  );
  placing.setAttribute("aria-label", "Edit from the source");
  // Where the next recording lands.
  const target = h("div", { className: "group tl-target", role: "group" }, h("span", { className: "tl-label", textContent: "Record to" }));
  target.setAttribute("aria-label", "Record to");
  for (const [where, label] of [
    ["playhead", "Record to the playhead: the next take is inserted on V1 and A1 at the playhead, and later clips move along"],
    ["newTrack", "Record to a new track: the next take goes on a new video track (and sound track) at the playhead"],
  ] as const) {
    const button = iconButton(label, "", editIcons[where], () => barActions.recordTo(where), "ic take");
    button.setAttribute("aria-pressed", String(ed.recordTo === where));
    target.append(button);
  }
  // A window that does not own the video screen shows the project read-only, with the way to the one that does.
  const readOnly = canEdit()
    ? ""
    : (() => {
        const note = h("button", { type: "button", className: "vt-readonly dither", title: "Edits are made in the window that shows the video screen; this one follows its saves" }, h("b", { textContent: "Read only" }), h("span", { textContent: "Open in the video window" }));
        note.addEventListener("click", () => ed.host.openVideoWindow?.());
        return note;
      })();
  bar.replaceChildren(
    readOnly,
    tools,
    h("div", { className: "group" }, snapButton, linkButton),
    placing,
    edits,
    target,
    marks,
  );
}

import { keysOf } from "../keys";
import { KEY_GROUPS, askKeys, labelOf } from "./binds";
import { colorBox } from "./adjust";
import { box, button, el } from "./dom";
import { boundsOf, clamp, layout, mapped, shifted } from "./geometry";
import { record, snapshot } from "./history";
import { ICONS, TOOLS, svg } from "./icons";
import { BG, addFilter, addMask, changeFilter, changeMask, deleteMask, filtersOf, groupSelection, moveFilter, removeFilter, setBlend, toggleMaskEdit, ungroupSelection } from "./layer-ops";
import { FILTERS, FILTER_KINDS, isBox } from "./model";
import type { Filter, FilterKind, Kind, Rect, Shape } from "./model";
import { blendSelect, checkbox, colorControl, colorWell, field, numberInput, rangeControl, styleOf } from "./panels";
import { replace } from "./pointer";
import { selectedShapes } from "./selection";
import { ALIGN, align, arrange, deleteSelection } from "./shapes";
import { E } from "./state";
import { beginText, setStyle, styleTargets } from "./tools";
import { changed } from "./view";

export function buildProperties(): void {
  const pane = E.panes.properties;
  pane.replaceChildren();
  const { shapes: list, kinds } = styleTargets();
  const has = (...wanted: Kind[]) => kinds.some((k) => wanted.includes(k));
  if (!list.length && E.backgroundActive) return buildBackground(pane);
  const head = el("div", "ie-pane-head");
  head.textContent = list.length
    ? list.length === 1
      ? list[0]!.name
      : `${list.length} objects`
    : `${TOOLS.find((t) => t.id === E.tool)?.label ?? ""} tool${E.tool === "select" ? "" : " — next shape"}`;
  pane.append(head);
  if (!list.length && (E.tool === "select" || E.tool === "hand" || E.tool === "zoom" || E.tool === "crop" || E.tool === "eyedropper")) {
    const note = el("p", "ie-note");
    note.textContent =
      E.tool === "crop"
        ? "Drag on the picture to choose the area to keep. Adjust holds the crop controls."
        : "Select an object to change it, or pick a drawing tool to set its style. Click Background in Layers for its filters.";
    pane.append(note);
    if (E.tool !== "crop") pane.append(shortcutsBox());
    return;
  }

  const layer = box("Layer");
  layer.body.append(
    field("Blend", blendSelect(() => styleOf().blend, (v) => (list.length ? setBlend(selectedShapes(), v) : setStyle("blend", v)))),
    field("Opacity", rangeControl(0, 100, 1, () => Math.round(styleOf().opacity * 100), (v) => setStyle("opacity", clamp(v, 0, 100) / 100), "%")),
  );
  pane.append(layer.root);

  if (!has("blur")) {
    const stroke = box(has("text") && kinds.length === 1 ? "Text colour" : has("step") && kinds.length === 1 ? "Colour" : "Stroke");
    stroke.body.append(colorControl("stroke", false));
    if (has("rect", "ellipse", "line", "arrow", "pen", "highlight"))
      stroke.body.append(field("Width", rangeControl(0, 60, 1, () => styleOf().width, (v) => setStyle("width", Math.max(0, v)), "px")));
    pane.append(stroke.root);
  }
  if (has("rect", "ellipse", "text")) {
    const fill = box(has("text") && kinds.length === 1 ? "Background" : "Fill");
    fill.body.append(colorControl("fill", true));
    if (has("rect", "text")) fill.body.append(field("Corners", rangeControl(0, 60, 1, () => styleOf().radius, (v) => setStyle("radius", Math.max(0, v)), "px")));
    pane.append(fill.root);
  }
  if (has("text", "step")) {
    const type = box("Type");
    type.body.append(field("Size", rangeControl(8, 160, 1, () => styleOf().fontSize, (v) => setStyle("fontSize", clamp(v, 4, 600)), "px")));
    if (has("text")) type.body.append(field("Bold", checkbox(() => styleOf().bold, (v) => setStyle("bold", v))));
    if (list.length === 1 && list[0]!.kind === "step") {
      const id = list[0]!.id;
      const current = () => E.shapes.find((s) => s.id === id);
      type.body.append(
        field(
          "Number",
          numberInput(
            () => current()?.num ?? 0,
            (v) => {
              const shape = current();
              if (!shape) return;
              record("Step number", "step", "num");
              shape.num = Math.max(0, Math.round(v));
              shape.name = `Step ${shape.num}`;
              changed();
            },
          ),
        ),
      );
    }
    if (list.length === 1 && list[0]!.kind === "text") {
      const id = list[0]!.id;
      type.body.append(
        button("ie-btn wide", "Edit text", "Edit the text (Enter)", () => {
          const shape = E.shapes.find((s) => s.id === id);
          if (shape) beginText(shape, snapshot());
        }),
      );
    }
    pane.append(type.root);
  }
  if (has("blur")) {
    const redact = box("Redact");
    const mode = el("div", "ie-seg");
    for (const [value, label] of [
      ["pixelate", "Pixelate"],
      ["blur", "Blur"],
    ] as const) {
      const node = button("ie-btn small", label, "", () => setStyle("blur", value));
      E.updaters.push(() => node.classList.toggle("on", styleOf().blur === value));
      mode.append(node);
    }
    redact.body.append(mode, field("Strength", rangeControl(2, 64, 1, () => styleOf().strength, (v) => setStyle("strength", clamp(v, 2, 200)), "px")));
    pane.append(redact.root);
  }
  if (list.length === 1) pane.append(maskBox(list[0]!));
  if (list.length) pane.append(filtersBox(list.map((s) => s.id)));
  if (list.length === 1) pane.append(transformBox(list[0]!));
  if (list.length) {
    const arrangeBox = box("Arrange");
    const alignRow = el("div", "ie-row");
    for (const [where, label, icon] of ALIGN) alignRow.append(button("ie-icon", ICONS[icon], `Align ${label.toLowerCase()}`, () => align(where)));
    const note = el("p", "ie-note", list.length > 1 ? "Aligns to the selection." : "Aligns to the picture.");
    const orderRow = el("div", "ie-row");
    orderRow.append(
      button("ie-btn small", "Front", "Bring to front (Ctrl+Shift+])", () => arrange(Infinity)),
      button("ie-icon", ICONS.forward, "Bring forward (Ctrl+])", () => arrange(1)),
      button("ie-icon", ICONS.backward, "Send backward (Ctrl+[)", () => arrange(-1)),
      button("ie-btn small", "Back", "Send to back (Ctrl+Shift+[)", () => arrange(-Infinity)),
    );
    if (list.length > 1) orderRow.append(button("ie-btn small", "Group", "Group (Ctrl+G)", () => groupSelection()));
    if (list.some((s) => s.group)) orderRow.append(button("ie-btn small", "Ungroup", "Ungroup (Ctrl+Shift+G)", () => ungroupSelection()));
    orderRow.append(button("ie-icon danger", ICONS.trash, "Delete (Del)", () => deleteSelection()));
    arrangeBox.body.append(alignRow, note, orderRow);
    pane.append(arrangeBox.root);
  }
}

function buildBackground(pane: HTMLElement): void {
  const head = el("div", "ie-pane-head", "Background");
  pane.append(head, filtersBox([BG]), colorBox());
  pane.append(el("p", "ie-note", "Crop, rotation, and size are in Adjust. Background filters run before every layer above them."));
}

function maskBox(shape: Shape): HTMLElement {
  const b = box("Mask");
  const id = shape.id;
  const live = () => E.shapes.filter((s) => s.id === id);
  const mask = () => E.shapes.find((s) => s.id === id)?.mask ?? null;
  if (!shape.mask) {
    const row = el("div", "ie-row");
    row.append(
      button("ie-btn small", `${ICONS.rect} Rectangle`, "Add a rectangle mask", () => addMask(live(), "rect")),
      button("ie-btn small", `${ICONS.ellipse} Ellipse`, "Add an ellipse mask", () => addMask(live(), "ellipse")),
    );
    b.body.append(row, el("p", "ie-note", "Shows the layer only inside the shape. Feather softens the edge."));
    return b.root;
  }
  const kind = el("div", "ie-seg");
  for (const [value, label] of [
    ["rect", "Rectangle"],
    ["ellipse", "Ellipse"],
  ] as const) {
    const node = button("ie-btn small", label, "", () => changeMask(live(), "Mask shape", (m) => (m.kind = value)));
    E.updaters.push(() => node.classList.toggle("on", mask()?.kind === value));
    kind.append(node);
  }
  const flags = el("div", "ie-row ie-flags");
  flags.append(
    field("Invert", checkbox(() => !!mask()?.inverted, (v) => changeMask(live(), v ? "Invert mask" : "Uninvert mask", (m) => (m.inverted = v)))),
    field("On", checkbox(() => !!mask()?.enabled, (v) => changeMask(live(), v ? "Enable mask" : "Disable mask", (m) => (m.enabled = v)))),
  );
  const actions = el("div", "ie-row");
  const edit = button("ie-btn small", `${ICONS.mask} Edit in canvas`, "Move and size the mask with handles in the canvas", () => toggleMaskEdit(id));
  E.updaters.push(() => edit.classList.toggle("on", E.maskEdit === id));
  actions.append(edit, button("ie-btn small danger", "Delete", "Delete the mask", () => deleteMask(live())));
  b.body.append(
    kind,
    field("Feather", rangeControl(0, 200, 1, () => mask()?.feather ?? 0, (v) => changeMask(live(), "Mask feather", (m) => (m.feather = clamp(v, 0, 1000)), "mask:feather"), "px")),
    flags,
    actions,
  );
  return b.root;
}

const UP = svg("M8 12.5v-9M4.5 7L8 3.5 11.5 7");
const DOWN = svg("M8 3.5v9M4.5 9L8 12.5 11.5 9");

/** The filter stack of one layer, or an Add menu for several. `BG` stands for the Background. */
function filtersBox(targets: number[]): HTMLElement {
  const b = box("Filters");
  const add = el("select", "ie-select");
  add.setAttribute("aria-label", "Add a filter");
  const first = el("option", "", "Add a filter…");
  first.value = "";
  add.append(first);
  for (const kind of FILTER_KINDS) {
    const option = el("option");
    option.value = kind;
    option.textContent = FILTERS[kind].label;
    add.append(option);
  }
  add.addEventListener("change", () => {
    const kind = add.value as FilterKind;
    add.value = "";
    if (kind) addFilter(targets, kind);
  });
  if (targets.length !== 1) {
    b.body.append(add, el("p", "ie-note", "Adds the filter to every selected object. Select one to change its filters."));
    return b.root;
  }
  const target = targets[0]!;
  const list = filtersOf(target) ?? [];
  list.forEach((f, index) => {
    const info = FILTERS[f.kind];
    const live = () => filtersOf(target)?.find((x) => x.id === f.id);
    const row = el("div", "ie-filter");
    const head = el("div", "ie-filter-head");
    const eye = button("ie-icon small", ICONS.eye, "Hide the filter", () =>
      changeFilter(target, f.id, `${live()?.on ? "Hide" : "Show"} filter: ${info.label}`, (x) => (x.on = !x.on)),
    );
    E.updaters.push(() => {
      const on = live()?.on ?? true;
      eye.innerHTML = on ? ICONS.eye : ICONS.eyeOff;
      eye.title = on ? "Hide the filter" : "Show the filter";
      row.classList.toggle("off", !on);
    });
    const up = button("ie-icon small", UP, "Move up: runs earlier", () => moveFilter(target, f.id, -1));
    const down = button("ie-icon small", DOWN, "Move down: runs later", () => moveFilter(target, f.id, 1));
    up.disabled = index === 0;
    down.disabled = index === list.length - 1;
    head.append(eye, el("span", "ie-filter-name", info.label), up, down, button("ie-icon small danger", ICONS.trash, "Remove the filter", () => removeFilter(target, f.id)));
    row.append(head);
    const set = (label: string, key: string, patch: (x: Filter) => void) => changeFilter(target, f.id, `Filter: ${info.label}${label}`, patch, `filter:${f.id}:${key}`);
    const name = f.kind === "shadow" || f.kind === "glow" ? "Blur" : f.kind === "pixelate" ? "Block" : "Amount";
    row.append(field(name, rangeControl(info.min, info.max, info.step, () => live()?.amount ?? 0, (v) => set("", "amount", (x) => (x.amount = clamp(v, info.min, info.max))), info.unit)));
    if (f.kind === "shadow") {
      const grid = el("div", "ie-grid");
      grid.append(
        field("X", numberInput(() => live()?.dx ?? 0, (v) => set(" offset", "dx", (x) => (x.dx = clamp(v, -500, 500))))),
        field("Y", numberInput(() => live()?.dy ?? 0, (v) => set(" offset", "dy", (x) => (x.dy = clamp(v, -500, 500))))),
      );
      row.append(grid);
    }
    if (f.kind === "shadow" || f.kind === "glow")
      row.append(field("Colour", colorWell(`${info.label} colour`, () => live()?.color ?? "#000000", (v, gesture) => changeFilter(target, f.id, `Filter: ${info.label} colour`, (x) => (x.color = v), gesture))));
    b.body.append(row);
  });
  if (!list.length) b.body.append(el("p", "ie-note", "None yet. Filters run top to bottom and change nothing for good."));
  b.body.append(add);
  return b.root;
}

function transformBox(shape: Shape): HTMLElement {
  const t = box("Transform");
  const grid = el("div", "ie-grid");
  const current = () => E.shapes.find((s) => s.id === shape.id) ?? shape;
  const bounds = () => (isBox(current().kind) ? { x: current().x, y: current().y, w: current().w, h: current().h } : boundsOf(current()));
  const setBounds = (next: Partial<Rect>) => {
    const s = current();
    const b = bounds();
    const target = { ...b, ...next };
    if (target.w <= 0 || target.h <= 0) return;
    const moving = next.x !== undefined || next.y !== undefined;
    record(moving ? `Move ${s.name}` : `Resize ${s.name}`, moving ? "move" : "resize", "transform");
    if (isBox(s.kind)) {
      if (s.kind === "text" || s.kind === "step") {
        const scale = next.w !== undefined ? target.w / b.w : next.h !== undefined ? target.h / b.h : 1;
        s.fontSize = Math.max(4, s.fontSize * scale);
        layout(s);
        shifted(s, structuredClone(s), target.x - s.x, target.y - s.y);
      } else if (moving) shifted(s, structuredClone(s), target.x - s.x, target.y - s.y);
      else Object.assign(s, target);
    } else {
      const sx = target.w / Math.max(b.w, 1e-6);
      const sy = target.h / Math.max(b.h, 1e-6);
      replace(mapped(s, (q) => ({ x: target.x + (q.x - b.x) * sx, y: target.y + (q.y - b.y) * sy }), sx, sy));
    }
    changed();
  };
  grid.append(
    field("X", numberInput(() => bounds().x, (v) => setBounds({ x: v }))),
    field("Y", numberInput(() => bounds().y, (v) => setBounds({ y: v }))),
    field("W", numberInput(() => bounds().w, (v) => setBounds({ w: v }))),
    field("H", numberInput(() => bounds().h, (v) => setBounds({ h: v }))),
  );
  if (isBox(shape.kind) && shape.kind !== "blur") {
    grid.append(
      field(
        "Turn",
        numberInput(
          () => (current().rot * 180) / Math.PI,
          (v) => {
            record(`Rotate ${current().name}`, "rotate", "transform");
            current().rot = (v * Math.PI) / 180;
            changed();
          },
        ),
      ),
    );
  }
  t.body.append(grid);
  return t.root;
}

function shortcutsBox(): HTMLElement {
  const keys = box("Keys");
  // Each bound command shows its keys; a click asks for new ones.
  for (const group of KEY_GROUPS) {
    keys.body.append(el("span", "ie-keys-head", group.title));
    const list = el("div", "ie-binds");
    for (const command of group.list) {
      const row = button("ie-bind", "", `Change the shortcut of ${labelOf(command)}`, () => askKeys(command));
      const name = el("span", "ie-bind-name");
      name.textContent = labelOf(command).replace(/ tool$/, "");
      const kbd = el("kbd");
      kbd.textContent = keysOf(command) || "—";
      row.append(name, kbd);
      list.append(row);
    }
    keys.body.append(list);
  }
  keys.body.append(el("span", "ie-keys-head", "Fixed"));
  const list = el("dl", "ie-keys");
  const rows: [string, string][] = [
    ["Del", "Delete"],
    ["Arrows", "Nudge 1 px, Shift 10 px"],
    ["[ / ]", "Thinner / wider stroke"],
    ["Shift+F10", "Layer menu"],
    ["Space-drag", "Pan"],
    ["Esc", "Deselect, then close"],
  ];
  for (const [key, what] of rows) {
    const dt = el("dt");
    dt.textContent = key;
    const dd = el("dd");
    dd.textContent = what;
    list.append(dt, dd);
  }
  keys.body.append(list);
  if (E.options.openKeyBinds) keys.body.append(button("ie-btn small wide", `${ICONS.keyboard}<span>All key binds…</span>`, "Open the Key binds of the program", () => E.options.openKeyBinds?.()));
  return keys.root;
}

// The profile bar.

import { addProfile, canvasOf, profile, qualities, removeProfile, save, scene } from "../scene";
import { $, host, idle } from "./host";
import { icon, popMenu } from "./controls";
import type { MenuItem } from "./controls";
import { syncSceneKeys } from "./scenes";

// ---- The profile bar. ----

export const profileUi = { renaming: false, deleteArmed: 0 };

function switchProfile(id: string): void {
  if (!idle()) return;
  scene.current = id;
  scene.selected = "";
  host.source.fps = profile().fps;
  save();
  host.render();
  syncSceneKeys();
}

/** One line that says what the profile records. */
export function profileSummary(): string {
  const current = profile();
  const box = canvasOf();
  const height = `${box.width} × ${box.height}`;
  const quality = qualities.find((one) => one.id === current.quality)?.label ?? "";
  const layers = current.layers.filter((one) => one.visible).length;
  return [height, `${host.source.fps} fps`, quality, layers ? `${layers} layer${layers === 1 ? "" : "s"}` : ""].filter(Boolean).join(" · ");
}

export function renderProfiles(): void {
  const { h } = host;
  const free = idle();
  const root = $("profile-bar");
  root.replaceChildren();
  const current = profile();
  if (profileUi.renaming) {
    const input = h("input", { type: "text", className: "profile-name", value: current.name, maxLength: 40, dataset: { id: "profile-rename" } });
    input.setAttribute("aria-label", "Profile name");
    let done = false;
    const finish = (keep: boolean) => {
      if (done) return;
      done = true;
      const name = input.value.trim();
      if (keep && name) current.name = name;
      profileUi.renaming = false;
      save();
      host.render();
    };
    input.addEventListener("keydown", (event) => {
      event.stopPropagation();
      if (event.key === "Enter") finish(true);
      if (event.key === "Escape") finish(false);
    });
    input.addEventListener("blur", () => finish(true));
    root.append(h("span", { className: "profile-key", textContent: "Name" }), input);
    requestAnimationFrame(() => {
      input.focus();
      input.select();
    });
    return;
  }
  const pick = h(
    "button",
    { type: "button", className: "profile-btn", disabled: !free, title: free ? "Profiles: output settings and layers kept together" : "The profile is fixed while recording", dataset: { id: "profile-pick" } },
    h("span", { className: "profile-key", textContent: "Profile" }),
    h("span", { className: "profile-current", textContent: current.name }),
    icon("caret"),
  );
  pick.setAttribute("aria-haspopup", "menu");
  pick.addEventListener("click", () =>
    popMenu(pick, () => {
      const armed = Date.now() - profileUi.deleteArmed < 3000;
      return [
        ...scene.profiles.map((one): MenuItem => ({ label: one.name, checked: one.id === scene.current, run: () => switchProfile(one.id) })),
        "-",
        {
          label: "New profile",
          icon: "plus",
          run: () => {
            addProfile();
            host.source.fps = profile().fps;
            profileUi.renaming = true;
            host.render();
          },
        },
        {
          label: "Duplicate",
          icon: "copy",
          hint: current.name,
          run: () => {
            addProfile(current);
            profileUi.renaming = true;
            host.render();
          },
        },
        {
          label: "Rename…",
          icon: "rename",
          hint: "F2",
          run: () => {
            profileUi.renaming = true;
            host.render();
          },
        },
        "-",
        {
          label: armed ? "Click again to delete" : "Delete profile",
          icon: "trash",
          danger: true,
          stay: !armed,
          disabled: scene.profiles.length < 2,
          hint: scene.profiles.length < 2 ? "the last one stays" : current.name,
          run: () => {
            if (armed) {
              profileUi.deleteArmed = 0;
              removeProfile();
              host.source.fps = profile().fps;
              host.render();
            } else profileUi.deleteArmed = Date.now();
          },
        },
      ];
    }),
  );
  pick.addEventListener("keydown", (event) => {
    if (event.key === "F2" && free) {
      event.preventDefault();
      profileUi.renaming = true;
      host.render();
    }
  });
  root.append(pick);
}

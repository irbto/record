import { refreshMenus } from "../menu";
import { refreshKeyTitles } from "./binds";
import { initChrome } from "./chrome";
import { fileName } from "./dom";
import { initKeys } from "./keys";
import { initLayersPanel } from "./layers-panel";
import { initMenu } from "./menu";
import { initPicker } from "./picker";
import { initPointer } from "./pointer";
import { blank } from "./filters";
import { FONT } from "./model";
import type { ImageEditorOptions } from "./model";
import { initPanels, showTab } from "./panels";
import { E, initState, newEditor, session, within } from "./state";
import { initTools, setTool } from "./tools";
import { afterView, changed, fit, invalidate, resizeWork } from "./view";

/** Opens the editor on the picture at `path`. One editor is open at a time. */
export function openImageEditor(path: string, options: ImageEditorOptions): void {
  if (session.open) return;
  session.open = true;
  newEditor(path, options);
  // Each module sets up its part of the state and its listeners, in this order.
  initState();
  initChrome();
  initTools();
  initPointer();
  initPanels();
  initLayersPanel();
  initMenu();
  initPicker();
  initKeys();
  window.addEventListener("record:binds", refreshKeyTitles);
  refreshKeyTitles();
  refreshMenus();
  start();
}

/** Watches the stage, shows the first state, and loads the picture. */
function start(): void {
  E.observer = new ResizeObserver(() => {
    if (!E.ready) return invalidate();
    afterView();
  });
  E.observer.observe(E.stage);

  setTool("select");
  showTab("properties");
  changed(false);
  const mine = E;
  void (async () => {
    try {
      const blob = await mine.bridge.picture(mine.path);
      let source: CanvasImageSource & { width: number; height: number };
      if (blob) source = await createImageBitmap(blob);
      else {
        // The program draws a stand-in when it has no picture to show.
        const [stand, c] = blank(1280, 720);
        c.fillStyle = "#f3f4f1";
        c.fillRect(0, 0, 1280, 720);
        c.fillStyle = "#7e8b9e";
        c.font = `24px ${FONT}`;
        c.fillText(fileName(mine.path), 40, 60);
        source = stand;
      }
      if (!session.open) return;
      const [canvas, c] = blank(source.width, source.height);
      c.drawImage(source, 0, 0);
      if ("close" in source && typeof source.close === "function") source.close();
      within(mine, () => {
        E.original = E.baseCanvas = canvas;
        E.baseId++;
        resizeWork();
        E.ready = true;
        E.loading.remove();
        fit(true);
        changed(true);
        E.view.focus();
      });
    } catch (error) {
      mine.loading.textContent = `Could not open the picture: ${String(error)}`;
      mine.loading.classList.add("bad");
      mine.say(`Could not open ${fileName(mine.path)}: ${String(error)}`, "bad");
    }
  })();
}

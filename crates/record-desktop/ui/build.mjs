// Builds the interface into `dist`, the folder that the desktop program
// embeds. Run `npm run build` after a change in `src`.
import { build } from "esbuild";
import { copyFile, mkdir } from "node:fs/promises";

await mkdir("dist", { recursive: true });
await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  format: "iife",
  target: "es2022",
  minify: true,
  legalComments: "none",
  outfile: "dist/app.js",
});
await copyFile("src/index.html", "dist/index.html");
for (const sheet of ["theme.css", "styles.css", "editor.css", "screens.css", "image-editor.css", "inspector.css", "timeline.css", "audio-editor.css", "audio-mixer.css", "scene-editor.css", "dither.css"]) await copyFile(`src/${sheet}`, `dist/${sheet}`);
await copyFile("src/layout/layout.css", "dist/layout.css");

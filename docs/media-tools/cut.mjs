// Trims each raw/<clip>.webm to the part after its setup, then writes
//   public/clips/<clip>.mp4   H.264 for the Remotion tour
//   ../media/<clip>.webp      the README clip: animated WebP, which GitHub shows
//                             inline and plays like a GIF at a fifth of the size
// Needs ffmpeg on PATH (or FFMPEG=path).
//   node cut.mjs [filter]
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { HERE } from "./lib.mjs";

const ffmpeg = process.env.FFMPEG ?? "ffmpeg";
const RAW = join(HERE, "raw");
const filter = process.argv[2] ?? "";
const run = (args) => execFileSync(ffmpeg, ["-hide_banner", "-v", "error", "-y", ...args], { stdio: "inherit" });

for (const file of readdirSync(RAW).filter((f) => f.endsWith(".json") && f.includes(filter))) {
  const { name, start, end } = JSON.parse(readFileSync(join(RAW, file), "utf8"));
  const input = join(RAW, `${name}.webm`);
  const span = ["-ss", String(start), "-to", String(end + 0.4), "-i", input];
  const mp4 = join(HERE, "public", "clips", `${name}.mp4`);
  run([...span, "-an", "-c:v", "libx264", "-preset", "slow", "-crf", "18", "-pix_fmt", "yuv420p", "-r", "30", mp4]);
  const webp = join(HERE, "..", "media", `${name}.webp`);
  run([...span, "-vf", "fps=15,scale=960:-1:flags=lanczos", "-c:v", "libwebp_anim", "-lossless", "0", "-q:v", "70", "-compression_level", "6", "-loop", "0", webp]);
  console.log(name, (end - start).toFixed(1) + " s", (statSync(webp).size / 1048576).toFixed(2) + " MB webp");
}

// Screenshots over ~300 KB (the ones with photos) become 256-colour PNGs.
const MEDIA = join(HERE, "..", "media");
for (const file of readdirSync(MEDIA).filter((f) => f.endsWith(".png") && !filter)) {
  const path = join(MEDIA, file);
  if (statSync(path).size <= 300 * 1024) continue;
  const tmp = path.replace(/\.png$/, ".tmp.png");
  run(["-i", path, "-filter_complex", "split[a][b];[a]palettegen=max_colors=256:reserve_transparent=0[p];[b][p]paletteuse=dither=sierra2_4a", tmp]);
  execFileSync(process.platform === "win32" ? "cmd" : "mv", process.platform === "win32" ? ["/c", "move", "/y", tmp, path] : [tmp, path]);
  console.log(file, (statSync(path).size / 1024).toFixed(0) + " KB png");
}

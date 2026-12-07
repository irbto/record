// Downloads the Wikimedia Commons demo files once into cache/, so captures do
// not hit upload.wikimedia.org (which rate-limits repeated reads).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HERE } from "./lib.mjs";

const upload = "https://upload.wikimedia.org/wikipedia/commons/";
const files = [
  "5/51/Geese-1280669%2C_Dingle_Peninsula%2C_Co._Kerry%2C_Ireland.webm",
  "4/43/Video_of_Sandhill_Cranes_Feeding_%286861065102%29.webm",
  "4/40/-TravelTuesday_with_My_Public_Lands_%2823825649569%29.webm",
  "b/b7/Gymnopedie_No._1..ogg",
  "c/c8/Example.ogg",
  "4/41/Sunflower_from_Silesia2.jpg",
  "f/f6/Moon_Earth_Comparison.png",
];
mkdirSync(join(HERE, "cache"), { recursive: true });
for (const path of files) {
  const out = join(HERE, "cache", decodeURIComponent(path.split("/").pop()));
  if (existsSync(out)) continue;
  const res = await fetch(upload + path, { headers: { "user-agent": "record-docs-media/1.0 (README capture)" } });
  if (!res.ok) {
    console.log(res.status, path);
    continue;
  }
  writeFileSync(out, Buffer.from(await res.arrayBuffer()));
  console.log("saved", out);
  await new Promise((r) => setTimeout(r, 3000));
}

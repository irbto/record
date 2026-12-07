// Dev helper: node probe.mjs out.png "<js body using page, hand, lib>" — runs it, screenshots, lists controls.
import * as lib from "./lib.mjs";
const [, , out, bodyArg = ""] = process.argv;
const body = bodyArg.endsWith(".js") ? (await import("node:fs")).readFileSync(bodyArg, "utf8") : bodyArg;
const { browser, page } = await lib.open();
const hand = new lib.Hand(page);
await new Function("page", "hand", "lib", `return (async () => { ${body} })()`)(page, hand, lib);
await page.screenshot({ path: out });
const list = await page.evaluate(() => [...document.querySelectorAll("button,[role=button],[role=tab],[role=menuitem],input,select,canvas")]
  .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; })
  .map((e) => { const r = e.getBoundingClientRect(); return `${e.tagName.toLowerCase()}${e.id ? "#" + e.id : ""}.${[...e.classList].slice(0, 2).join(".")} [${(e.getAttribute("aria-label") || e.title || e.textContent || "").trim().slice(0, 34)}] @${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}`; }));
if (process.env.LIST) console.log(list.filter((l) => !process.env.LIST.length || new RegExp(process.env.LIST).test(l)).join("\n"));
await browser.close();

import { launch, login } from "./_ui_lib.ts";
import fs from "fs";
const { b, pg } = await launch();
console.log("login:", await login(pg, "1951959919", "redwan12@#"));
await pg.goto("http://localhost:3000/admin-dashboard/vendormanage/performance", { waitUntil: "domcontentloaded", timeout: 90000 });
await new Promise(r => setTimeout(r, 8000));
for (const tab of ["Expiry queue", "Score config", "Scoreboard"]) {
  const handle = await pg.evaluateHandle((t) => [...document.querySelectorAll("[role=tab]")].find(x => x.textContent?.trim() === t), tab);
  const el = handle.asElement();
  if (!el) { console.log(tab, "not found"); continue; }
  const box = await el.boundingBox();
  if (box) await pg.mouse.click(box.x + box.width/2, box.y + box.height/2);
  await new Promise(r => setTimeout(r, 6000));
  const sel = await pg.evaluate(() => [...document.querySelectorAll("[role=tab]")].map(x => `${x.textContent?.trim()}:${x.getAttribute("aria-selected")}`).join(" | "));
  const text = await pg.$eval("body", el => el.innerText);
  const fn = `_ui_shots/perf3_${tab.toLowerCase().replace(/ /g,"_")}`;
  fs.writeFileSync(fn + ".txt", `URL: ${pg.url()}\nTABS: ${sel}\n\n${text}`);
  await pg.screenshot({ path: fn + ".png", fullPage: true });
  console.log(`== ${tab}: tabs=[${sel}] chars=${text.length}`);
  console.log(text.slice(-600).replace(/\n+/g," | "));
}
await b.close();

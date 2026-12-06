import { launch, login } from "./_ui_lib.ts";
import fs from "fs";
const { b, pg } = await launch();
console.log("login:", await login(pg, "1951959919", "redwan12@#"));
await pg.goto("http://localhost:3000/admin-dashboard/vendormanage/performance", { waitUntil: "domcontentloaded", timeout: 90000 });
await new Promise(r => setTimeout(r, 8000));
for (const tab of ["Expiry queue", "Score config", "Scoreboard"]) {
  const ok = await pg.evaluate((t) => {
    const el = [...document.querySelectorAll("[role=tab]")].find(x => x.textContent?.trim() === t);
    if (!el) return false;
    el.dispatchEvent(new PointerEvent("pointerdown", {bubbles:true}));
    el.dispatchEvent(new PointerEvent("pointerup", {bubbles:true}));
    (el as HTMLElement).click();
    return true;
  }, tab);
  await new Promise(r => setTimeout(r, 5000));
  const text = await pg.$eval("body", el => el.innerText);
  const sel = await pg.evaluate(() => [...document.querySelectorAll("[role=tab]")].map(x => `${x.textContent?.trim()}:${x.getAttribute("aria-selected")}`).join(" | "));
  fs.writeFileSync(`_ui_shots/perf2_${tab.toLowerCase().replace(/ /g,"_")}.txt`, `URL: ${pg.url()}\nTABS: ${sel}\n\n${text}`);
  await pg.screenshot({ path: `_ui_shots/perf2_${tab.toLowerCase().replace(/ /g,"_")}.png`, fullPage: true });
  console.log(`== ${tab}: clicked=${ok} tabs=[${sel}] chars=${text.length}`);
  console.log(text.slice(-800).replace(/\n+/g," | "));
}
await b.close();

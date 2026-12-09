import { launch, login } from "./_ui_lib";
import fs from "fs";
const OUT = "_ui_shots"; fs.mkdirSync(OUT, { recursive: true });
const URL = "http://localhost:3000/admin-dashboard/vendormanage/performance";
const EXPR = `(() => {
  const sels = [...document.querySelectorAll("select")];
  const search = document.querySelector("input[placeholder*='Search']");
  const wrap = search ? (search.closest("div.relative") || search.parentElement) : null;
  const m = (el) => { if(!el) return null; const r = el.getBoundingClientRect(); const cs = getComputedStyle(el); return { top: Math.round(r.top), left: Math.round(r.left), w: Math.round(r.width), cssW: cs.width, display: cs.display }; };
  return {
    search: m(wrap),
    grade: m(sels.find(s=>s.getAttribute("aria-label")==="Grade filter")),
    kyc: m(sels.find(s=>s.getAttribute("aria-label")==="KYC filter")),
    sort: m(sels.find(s=>s.getAttribute("aria-label")==="Sort")),
    pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
  };
})()`;
async function main() {
  const { b, pg } = await launch(1440, 900);
  await login(pg, "1951959919", "redwan12@#");
  for (const width of [1440, 834, 390]) {
    await pg.setViewport({ width, height: 900 });
    // hard refresh: bypass cache
    await pg.setCacheEnabled(false);
    await pg.goto(URL, { waitUntil: "networkidle2", timeout: 60000 });
    await new Promise(r => setTimeout(r, 3500));
    const closed = await pg.evaluate(EXPR);
    console.log(width, "CLOSED:", JSON.stringify(closed));
    await pg.screenshot({ path: `${OUT}/vpf_scoreboard_${width}.png` });
    if (width === 1440) {
      await pg.evaluate(() => (document.querySelector("tbody tr") as HTMLElement)?.click());
      await new Promise(r => setTimeout(r, 1200));
      const open = await pg.evaluate(EXPR);
      console.log(width, "DRAWER-OPEN:", JSON.stringify(open));
      await pg.screenshot({ path: `${OUT}/vpf_drawer_${width}.png` });
      await pg.keyboard.press("Escape");
      await new Promise(r => setTimeout(r, 800));
    }
  }
  await b.close();
}
main().catch(e => { console.error(e); process.exit(1); });

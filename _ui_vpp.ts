import { launch, login } from "./_ui_lib";
import fs from "fs";
const OUT = "_ui_shots"; fs.mkdirSync(OUT, { recursive: true });
const URL = "http://localhost:3000/admin-dashboard/vendormanage/performance";
async function main() {
  const { b, pg } = await launch(1440, 900);
  await login(pg, "1951959919", "redwan12@#");
  for (const width of [1440, 834, 390]) {
    await pg.setViewport({ width, height: 900 });
    await pg.goto(URL, { waitUntil: "networkidle2", timeout: 60000 });
    await new Promise(r => setTimeout(r, 3000));
    await pg.screenshot({ path: `${OUT}/vpp_scoreboard_${width}.png` });
    const ov = await pg.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    console.log(width, "sb overflow:", JSON.stringify(ov));
    // config tab
    await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="Score config"); (b as HTMLElement)?.click(); });
    await new Promise(r => setTimeout(r, 3000));
    await pg.screenshot({ path: `${OUT}/vpp_config_${width}.png` });
    const cfg = await pg.evaluate(() => ({
      sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth,
      totalBadge: [...document.querySelectorAll("span")].map(s=>s.textContent).find(t=>t?.startsWith("Total")),
      issues: [...document.querySelectorAll("span")].map(s=>s.textContent).find(t=>/\d+ issue/.test(t??"")),
      groupCards: document.querySelectorAll("button[aria-expanded]").length,
      jsonVisible: document.body.innerText.includes('"version"'),
    }));
    console.log(width, "config:", JSON.stringify(cfg));
    // expand second group card to show table
    await pg.evaluate(() => { const bs=[...document.querySelectorAll("button[aria-expanded]")]; (bs[1] as HTMLElement)?.click(); });
    await new Promise(r => setTimeout(r, 800));
    await pg.screenshot({ path: `${OUT}/vpp_config_open_${width}.png` });
    // kyc tab
    await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="KYC queue"); (b as HTMLElement)?.click(); });
    await new Promise(r => setTimeout(r, 2000));
    await pg.screenshot({ path: `${OUT}/vpp_kyc_${width}.png` });
    const kov = await pg.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    console.log(width, "kyc overflow:", JSON.stringify(kov));
    // back to scoreboard + open drawer
    await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="Scoreboard"); (b as HTMLElement)?.click(); });
    await new Promise(r => setTimeout(r, 1500));
    await pg.evaluate(() => (document.querySelector("tbody tr") as HTMLElement)?.click());
    await new Promise(r => setTimeout(r, 1200));
    await pg.screenshot({ path: `${OUT}/vpp_drawer_${width}.png` });
    const dov = await pg.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
    console.log(width, "drawer overflow:", JSON.stringify(dov));
  }
  await b.close();
}
main().catch(e => { console.error(e); process.exit(1); });

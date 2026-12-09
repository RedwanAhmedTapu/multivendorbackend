import { launch, login } from "./_ui_lib";
const URL = "http://localhost:3000/admin-dashboard/vendormanage/performance";
async function main() {
  const { b, pg } = await launch(1440, 900);
  await login(pg, "1951959919", "redwan12@#");
  for (const width of [1440, 834]) {
    await pg.setViewport({ width, height: 900 });
    await pg.goto(URL, { waitUntil: "networkidle2", timeout: 60000 });
    await new Promise(r => setTimeout(r, 3000));
    const closed = await pg.evaluate(() => {
      const card = document.querySelector("table")?.closest("div.rounded-xl, div[class*='rounded']");
      return card ? Math.round(card.getBoundingClientRect().width) : -1;
    });
    await pg.evaluate(() => (document.querySelector("tbody tr") as HTMLElement)?.click());
    await new Promise(r => setTimeout(r, 1200));
    const open = await pg.evaluate(() => {
      const tables = [...document.querySelectorAll("table")];
      const main = tables[0]?.closest("div");
      // find the drawer: element containing "Overview" tab text near right side
      const drawer = [...document.querySelectorAll("div")].find(d => d.textContent?.includes("Recalculate") && d.getBoundingClientRect().width > 250 && d.getBoundingClientRect().width < 700);
      const dr = drawer?.getBoundingClientRect();
      const tr = tables[0]?.getBoundingClientRect();
      return { tableW: tr ? Math.round(tr.width) : -1, drawerW: dr ? Math.round(dr.width) : -1, drawerX: dr ? Math.round(dr.x) : -1 };
    });
    console.log(width, "closed≈", closed, "open:", JSON.stringify(open));
    // close via Escape
    await pg.keyboard.press("Escape");
    await new Promise(r => setTimeout(r, 800));
  }
  await b.close();
}
main().catch(e => { console.error(e); process.exit(1); });

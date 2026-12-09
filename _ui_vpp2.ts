import { launch, login } from "./_ui_lib";
const URL = "http://localhost:3000/admin-dashboard/vendormanage/performance";
async function main() {
  const { b, pg } = await launch(1440, 900);
  await login(pg, "1951959919", "redwan12@#");
  await pg.goto(URL, { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 3500));
  const info = await pg.evaluate(() => {
    const text = document.body.innerText;
    const rows = [...document.querySelectorAll("tbody tr")].slice(0, 8).map(r => r.innerText.replace(/\n/g, " | "));
    // KPI strip: count of small cards near top
    const kpis = [...document.querySelectorAll("[class*='rounded']")].length;
    const hasNED = text.includes("Not enough data");
    const hasEnum = text.includes("NOT_ENOUGH_DATA");
    const gradeChips = ["A","B","C","D","No data"].map(g => {
      const m = text.match(new RegExp(g + "\s*\d+")); return m ? m[0] : null;
    });
    const filters = document.querySelectorAll("select, input[type='search'], input[placeholder]").length;
    return { hasNED, hasEnum, gradeChips, filterCount: filters, sampleRows: rows.slice(0,4) };
  });
  console.log(JSON.stringify(info, null, 1));
  await b.close();
}
main().catch(e => { console.error(e); process.exit(1); });

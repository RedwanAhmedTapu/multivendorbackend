import { launch, login } from "./_ui_lib";

const URL = "http://localhost:3000/admin-dashboard/vendormanage/performance";

async function main() {
  const { b, pg } = await launch(1440, 900);
  await login(pg, "1951959919", "redwan12@#");
  await pg.goto(URL, { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 3000));

  const report: any = {};
  report.scoreboard = await pg.evaluate(() => ({
    rows: document.querySelectorAll("tbody tr").length,
    shadowBadge: [...document.querySelectorAll("span")].some(s => s.textContent?.includes("Shadow: report only")),
    recalcBtn: [...document.querySelectorAll("button")].some(x => x.textContent?.includes("Recalculate all")),
    header: document.querySelector("h1")?.textContent,
    statCards: document.body.innerText.includes("Avg score"),
  }));

  // open drawer
  await pg.evaluate(() => (document.querySelector("tbody tr") as HTMLElement)?.click());
  await new Promise(r => setTimeout(r, 1200));
  report.drawer = await pg.evaluate(() => ({
    open: !!document.querySelector("[role='dialog'], .overflow-y-auto table"),
    tabs: [...document.querySelectorAll("button")].map(x => x.textContent?.trim()).filter(t => ["Overview","Metrics","Catalog","KYC","History"].includes(t ?? "")),
    storeName: document.querySelector("h2")?.textContent,
  }));

  // KYC tab
  await pg.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "KYC queue");
    (b as HTMLElement)?.click();
  });
  await new Promise(r => setTimeout(r, 2000));
  report.kyc = await pg.evaluate(() => ({
    rows: document.querySelectorAll("tbody tr").length,
    headers: [...document.querySelectorAll("th")].map(t => t.textContent?.trim()),
    setExpiry: [...document.querySelectorAll("button")].filter(x => x.textContent?.includes("Set expiry")).length,
  }));

  // Config tab
  await pg.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Score config");
    (b as HTMLElement)?.click();
  });
  await new Promise(r => setTimeout(r, 3000));
  report.config = await pg.evaluate(() => ({
    groupCards: [...document.querySelectorAll("h2")].map(h => h.textContent).filter(t => ["Order","Catalog","Customer experience","Sales","Compliance","Activity"].includes(t ?? "")),
    weightInputs: document.querySelectorAll('input[type="number"]').length,
    checkboxes: document.querySelectorAll('input[type="checkbox"]').length,
    preview: document.body.innerText.includes("Preview"),
    history: document.body.innerText.includes("History"),
    saveBtn: [...document.querySelectorAll("button")].some(x => x.textContent?.trim() === "Save"),
    sigmaTexts: [...document.querySelectorAll("span")].map(s => s.textContent).filter(t => t?.startsWith("Σ")).slice(0, 8),
    errors: document.body.innerText.includes("must total"),
  }));

  console.log(JSON.stringify(report, null, 2));
  await b.close();
}
main().catch(e => { console.error(e); process.exit(1); });

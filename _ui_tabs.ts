import { launch, login } from "./_ui_lib.ts";
import fs from "fs";
const { b, pg } = await launch();
console.log("login:", await login(pg, "1951959919", "redwan12@#"));

async function snap(name: string, extraWait = 4000) {
  await new Promise(r => setTimeout(r, extraWait));
  const text = await pg.$eval("body", el => el.innerText).catch(() => "");
  // strip nav prefix for readability: keep everything
  fs.writeFileSync(`_ui_shots/${name}.txt`, `URL: ${pg.url()}\n\n${text}`);
  await pg.screenshot({ path: `_ui_shots/${name}.png`, fullPage: true });
  console.log(`== ${name} @ ${pg.url()} — ${text.length} chars`);
}
async function clickText(txt: string) {
  return pg.evaluate((t) => {
    const els = [...document.querySelectorAll("button, a, [role=tab], [role=button]")];
    const el = els.find(x => x.textContent?.trim() === t) || els.find(x => x.textContent?.trim().startsWith(t));
    if (el) { (el as HTMLElement).click(); return true; } return false;
  }, txt);
}

// Commission page tabs
await pg.goto("http://localhost:3000/admin-dashboard/commission", { waitUntil: "domcontentloaded", timeout: 90000 });
await snap("commission_overview", 8000);
for (const tab of ["Global", "Vendor Specific", "Badge Wise", "Rate Checker"]) {
  const ok = await clickText(tab);
  console.log(`commission tab '${tab}': ${ok}`);
  await snap(`commission_${tab.toLowerCase().replace(/ /g,"_")}`, 5000);
}
// Performance tabs
await pg.goto("http://localhost:3000/admin-dashboard/vendormanage/performance", { waitUntil: "domcontentloaded", timeout: 90000 });
await snap("perf_scoreboard", 8000);
for (const tab of ["Expiry queue", "Score config"]) {
  const ok = await clickText(tab);
  console.log(`perf tab '${tab}': ${ok}`);
  await snap(`perf_${tab.toLowerCase().replace(/ /g,"_")}`, 5000);
}
// Accounting tabs: Trial Balance, Ledger
await pg.goto("http://localhost:3000/admin-dashboard/accounting", { waitUntil: "domcontentloaded", timeout: 90000 });
await snap("acct_overview", 8000);
for (const tab of ["Trial Balance", "Ledger", "Chart of Accounts", "Vouchers"]) {
  const ok = await clickText(tab);
  console.log(`acct tab '${tab}': ${ok}`);
  await snap(`acct_${tab.toLowerCase().replace(/ /g,"_")}`, 6000);
}
// On Ledger tab look for print control
const printInfo = await pg.evaluate(() => {
  const els = [...document.querySelectorAll("button, a")].map(x => x.textContent?.trim()).filter(t => t && /print|export|pdf/i.test(t));
  return els;
});
console.log("print-ish controls:", JSON.stringify(printInfo));
await b.close();

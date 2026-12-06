import { launch, login } from "./_ui_lib.ts";
import fs from "fs";
const { b, pg } = await launch();
console.log("login:", await login(pg, "1951959919", "redwan12@#"));

// Perf tabs: inspect clickable tab elements
await pg.goto("http://localhost:3000/admin-dashboard/vendormanage/performance", { waitUntil: "domcontentloaded", timeout: 90000 });
await new Promise(r => setTimeout(r, 8000));
const tabs = await pg.evaluate(() => [...document.querySelectorAll("button, [role=tab], a")].map(x => ({t: x.textContent?.trim().slice(0,40), tag: x.tagName, role: x.getAttribute("role")})).filter(x => x.t && /scoreboard|expiry|config/i.test(x.t)));
console.log("perf tab candidates:", JSON.stringify(tabs));

// Accounting -> Ledger: select Vendor Payables account and view
await pg.goto("http://localhost:3000/admin-dashboard/accounting?tab=ledger", { waitUntil: "domcontentloaded", timeout: 90000 });
await new Promise(r => setTimeout(r, 8000));
const selCount = await pg.evaluate(() => document.querySelectorAll("select").length);
console.log("selects on ledger page:", selCount);
// pick Vendor Payables in first select
const picked = await pg.evaluate(() => {
  const sel = document.querySelector("select");
  if (!sel) return "no select";
  const opt = [...sel.options].find(o => /Vendor Payables/.test(o.text));
  if (!opt) return "option not found: " + [...sel.options].slice(0,5).map(o=>o.text).join(",");
  sel.value = opt.value;
  sel.dispatchEvent(new Event("change", { bubbles: true }));
  return "set " + opt.value;
});
console.log("account pick:", picked);
await new Promise(r => setTimeout(r, 500));
const viewed = await pg.evaluate(() => {
  const btn = [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "View");
  if (btn) { btn.click(); return true; } return false;
});
console.log("view clicked:", viewed);
await new Promise(r => setTimeout(r, 6000));
const ledgerText = await pg.$eval("body", el => el.innerText);
fs.writeFileSync("_ui_shots/acct_ledger_vendorpayables.txt", `URL: ${pg.url()}\n\n${ledgerText}`);
await pg.screenshot({ path: "_ui_shots/acct_ledger_vendorpayables.png", fullPage: true });
console.log("ledger chars:", ledgerText.length);
console.log(ledgerText.slice(-2500));
await b.close();

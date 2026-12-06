import { launch, login } from "./_ui_lib.ts";
import fs from "fs";
const { b, pg } = await launch();
console.log("login:", await login(pg, "1951959919", "redwan12@#"));
const pages = [
  ["payouts", "/admin-dashboard/payouts"],
  ["accounting", "/admin-dashboard/accounting"],
  ["commission", "/admin-dashboard/commission"],
  ["refunds", "/admin-dashboard/refunds"],
  ["performance", "/admin-dashboard/vendormanage/performance"],
];
for (const [w, h, tag] of [[834, 1112, "834"], [390, 844, "390"]]) {
  await pg.setViewport({ width: w, height: h });
  for (const [name, path] of pages) {
    try {
      await pg.goto("http://localhost:3000" + path, { waitUntil: "domcontentloaded", timeout: 90000 });
      await new Promise(r => setTimeout(r, 8000));
      await pg.screenshot({ path: `_ui_shots/${name}_${tag}.png`, fullPage: true });
      const overflow = await pg.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 4);
      console.log(`${name}@${tag}: hscroll=${overflow}`);
    } catch (e: any) { console.log(`${name}@${tag} FAIL ${e.message.slice(0,80)}`); }
  }
}
// refund detail: click first refund row
await pg.setViewport({ width: 1440, height: 900 });
await pg.goto("http://localhost:3000/admin-dashboard/refunds", { waitUntil: "domcontentloaded", timeout: 90000 });
await new Promise(r => setTimeout(r, 8000));
const clicked = await pg.evaluate(() => {
  const rows = [...document.querySelectorAll("tr, [role=row], a, button")].filter(x => /cmx/i.test(x.textContent || ""));
  const row = rows.find(x => (x as HTMLElement).closest("tr"))?.closest("tr") || rows[0];
  if (row) { (row as HTMLElement).click(); return (row.textContent || "").slice(0, 80); }
  return null;
});
console.log("refund row clicked:", clicked);
await new Promise(r => setTimeout(r, 4000));
const rtext = await pg.$eval("body", el => el.innerText);
fs.writeFileSync("_ui_shots/refund_detail.txt", `URL: ${pg.url()}\n\n${rtext}`);
await pg.screenshot({ path: "_ui_shots/refund_detail.png", fullPage: true });
console.log("refund detail chars:", rtext.length, "url:", pg.url());
await b.close();

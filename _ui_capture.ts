import { launch, login } from "./_ui_lib.ts";
import fs from "fs";
const PAGES = [
  ["payouts", "/admin-dashboard/payouts"],
  ["commission", "/admin-dashboard/commission"],
  ["performance", "/admin-dashboard/vendormanage/performance"],
  ["refunds", "/admin-dashboard/refunds"],
  ["accounting", "/admin-dashboard/accounting"],
];
const { b, pg } = await launch();
console.log("login:", await login(pg, "1951959919", "redwan12@#"));
for (const [name, path] of PAGES) {
  try {
    await pg.goto("http://localhost:3000" + path, { waitUntil: "domcontentloaded", timeout: 90000 });
    await new Promise(r => setTimeout(r, 5000));
    const text = await pg.$eval("body", el => el.innerText);
    fs.writeFileSync(`_ui_shots/${name}_1440.txt`, `URL: ${pg.url()}\n\n${text}`);
    await pg.screenshot({ path: `_ui_shots/${name}_1440.png`, fullPage: true });
    console.log(`== ${name} @ ${pg.url()} — ${text.length} chars`);
    console.log(text.slice(0, 500).replace(/\n+/g, " | "));
    console.log("---");
  } catch (e: any) { console.log(`== ${name} FAILED: ${e.message.slice(0,150)}`); }
}
await b.close();

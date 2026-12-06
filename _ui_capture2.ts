import { launch, login } from "./_ui_lib.ts";
import fs from "fs";
const PAGES = [
  ["commission", "/admin-dashboard/commission"],
  ["performance", "/admin-dashboard/vendormanage/performance"],
  ["accounting", "/admin-dashboard/accounting"],
  ["vendor_payouts", "/admin-dashboard/payouts"],
];
const { b, pg } = await launch();
pg.on("pageerror", e => console.log("PAGEERR:", String(e).slice(0,200)));
pg.on("console", m => { if (m.type() === "error") console.log("CONSOLE:", m.text().slice(0,200)); });
const fails: string[] = [];
pg.on("response", r => { if (r.status() >= 400) fails.push(`${r.status()} ${r.url().slice(0,140)}`); });
console.log("login:", await login(pg, "1951959919", "redwan12@#"));
for (const [name, path] of PAGES) {
  fails.length = 0;
  try {
    await pg.goto("http://localhost:3000" + path, { waitUntil: "domcontentloaded", timeout: 90000 });
    await new Promise(r => setTimeout(r, 12000));
    const text = await pg.$eval("body", el => el.innerText).catch(() => "");
    fs.writeFileSync(`_ui_shots/${name}_1440.txt`, `URL: ${pg.url()}\nFAILED: ${fails.join("\n")}\n\n${text}`);
    await pg.screenshot({ path: `_ui_shots/${name}_1440.png`, fullPage: true });
    console.log(`== ${name} @ ${pg.url()} — ${text.length} chars; fails=${fails.length}`);
    fails.slice(0,10).forEach(f => console.log("   ", f));
  } catch (e: any) { console.log(`== ${name} FAILED: ${e.message.slice(0,150)}`); }
}
await b.close();

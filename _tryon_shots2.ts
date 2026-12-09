// Restyle verification: every tab × 1440/834/390 + horizontal overflow check.
import puppeteer from "puppeteer-core";
import fs from "fs";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const OUT = "_ui_shots";
fs.mkdirSync(OUT, { recursive: true });
const b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1440,900"] });
const pg = await b.newPage();
pg.on("pageerror", (e) => console.log("PAGEERR:", String(e).slice(0, 200)));

await pg.goto("http://localhost:3000/login", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 2500));
const pb = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Phone"));
if (pb) { await (pb as any).click(); await new Promise(r => setTimeout(r, 800)); }
const pi = await pg.$('input[type="tel"], input[name="phone"], input[placeholder*="1XXXX"]');
if (pi) { await pi.click({ clickCount: 3 }); await pi.type("1951959919", { delay: 10 }); }
const pw = await pg.$('input[type="password"]');
await pw!.click({ clickCount: 3 }); await pw!.type("redwan12@#", { delay: 10 });
const si = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Sign In"));
await (si as any).click();
await new Promise(r => setTimeout(r, 7000));

const TABS = ["providers", "settings", "categories", "wallet", "usage"];
for (const w of [1440, 834, 390]) {
  await pg.setViewport({ width: w, height: 900 });
  for (const tab of TABS) {
    await pg.goto("http://localhost:3000/admin-dashboard/try-on", { waitUntil: "networkidle2", timeout: 60000 });
    await new Promise(r => setTimeout(r, 2800));
    await pg.evaluate((t) => {
      const el = [...document.querySelectorAll('[role="tab"],button')].find(x => x.textContent?.trim().toLowerCase() === t);
      (el as HTMLElement | undefined)?.click();
    }, tab);
    await new Promise(r => setTimeout(r, 1600));
    const overflow = await pg.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    await pg.screenshot({ path: `${OUT}/tryon_v2_${tab}_${w}.png` });
    console.log(`${tab} @${w} overflow=${overflow}`);
  }
}
await b.close();

// Step (c) screenshots: admin try-on page + vendor subscription wallet card.
import puppeteer from "puppeteer-core";
import fs from "fs";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const OUT = "_ui_shots";
fs.mkdirSync(OUT, { recursive: true });
const b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1440,900"] });
const pg = await b.newPage();
pg.on("pageerror", (e) => console.log("PAGEERR:", String(e).slice(0, 200)));

async function login() {
  await pg.goto("http://localhost:3000/login", { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 2500));
  const phoneBtn = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Phone"));
  if (phoneBtn) { await (phoneBtn as any).click(); await new Promise(r => setTimeout(r, 800)); }
  const phoneInput = await pg.$('input[name="phone"], input[type="tel"], input[placeholder*="1XXXX"]');
  if (phoneInput) { await phoneInput.click({ clickCount: 3 }); await phoneInput.type("1951959919", { delay: 10 }); }
  const pw = await pg.$('input[type="password"]');
  await pw!.click({ clickCount: 3 }); await pw!.type("redwan12@#", { delay: 10 });
  const signIn = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Sign In"));
  await (signIn as any).click();
  await new Promise(r => setTimeout(r, 7000));
  console.log("after login:", pg.url());
}

await login();

for (const w of [1440, 834, 390]) {
  await pg.setViewport({ width: w, height: 900 });
  await pg.goto("http://localhost:3000/admin-dashboard/try-on", { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 3000));
  await pg.screenshot({ path: `${OUT}/tryon_admin_${w}.png`, fullPage: false });
  console.log("shot", w, pg.url());
}
// settings + categories + wallet + usage tabs at 1440
for (const tab of ["settings", "categories", "wallet", "usage"]) {
  await pg.setViewport({ width: 1440, height: 900 });
  await pg.goto("http://localhost:3000/admin-dashboard/try-on", { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 2500));
  const btn = await pg.evaluateHandle((t) => [...document.querySelectorAll("button")].find(x => x.textContent?.trim().toLowerCase().startsWith(t)), tab);
  if (btn) { await (btn as any).click(); await new Promise(r => setTimeout(r, 2000)); }
  await pg.screenshot({ path: `${OUT}/tryon_admin_${tab}_1440.png` });
  console.log("tab shot", tab);
}
// vendor subscription page
await pg.setViewport({ width: 1440, height: 900 });
await pg.goto("http://localhost:3000/vendor-dashboard/subscription", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 3500));
await pg.screenshot({ path: `${OUT}/tryon_vendor_sub_1440.png` });
console.log("vendor sub:", pg.url());
const bodyTxt = await pg.evaluate(() => document.body.innerText.slice(0, 300));
console.log("BODY:", bodyTxt.replace(/\n+/g, " | ").slice(0, 300));
await b.close();

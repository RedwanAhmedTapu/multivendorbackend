// Step (d) storefront E2E screenshots: login → product page → try-on sheet.
import puppeteer from "puppeteer-core";
import path from "path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const BASE = "http://localhost:3000";
const SLUG = "hp-spectre-x360-intel-core-ultra-7-2-in-1-laptop";
const OUT = path.resolve("../multivendorsite/_ui_shots");
const FACE = path.resolve("_tryon_face.png");

const b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1440,900"] });
const pg = await b.newPage();

// login (phone tab)
await pg.setViewport({ width: 1440, height: 900 });
await pg.goto(`${BASE}/login`, { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 2500));
const phoneBtn = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Phone"));
if (phoneBtn) await (phoneBtn as any).click();
await new Promise(r => setTimeout(r, 800));
const phoneInput = await pg.$('input[name="phone"], input[type="tel"]');
if (phoneInput) { await phoneInput.click({ clickCount: 3 }); await phoneInput.type("1951959919", { delay: 10 }); }
const pw = await pg.$('input[type="password"]');
await pw!.click({ clickCount: 3 }); await pw!.type("redwan12@#", { delay: 10 });
const signIn = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Sign In"));
await (signIn as any).click();
for (let i = 0; i < 20 && pg.url().includes("/login"); i++) await new Promise(r => setTimeout(r, 1000));
console.log("after login url:", pg.url());
if (pg.url().includes("/login")) console.log("LOGIN FAILED — page text:", (await pg.evaluate(() => document.body.innerText)).slice(0, 300));

async function shot(name: string) { await pg.screenshot({ path: path.join(OUT, name) }); console.log("shot", name); }
async function overflow() {
  return pg.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
}

for (const w of [1440, 834, 390]) {
  await pg.setViewport({ width: w, height: 900 });
  await pg.goto(`${BASE}/products/${SLUG}`, { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 3000));
  const hasBtn = await pg.evaluate(() => !!document.querySelector('[aria-label="Virtual try-on"]'));
  console.log(`vp${w} tryon button:`, hasBtn, "overflow:", JSON.stringify(await overflow()));
  await shot(`tryon_d_product_${w}.png`);
  if (hasBtn) {
    await pg.click('[aria-label="Virtual try-on"]');
    await new Promise(r => setTimeout(r, 1200));
    await shot(`tryon_d_sheet_pick_${w}.png`);
    console.log(`vp${w} sheet overflow:`, JSON.stringify(await overflow()));
  }
}

// full flow once at 1440
await pg.setViewport({ width: 1440, height: 900 });
await pg.goto(`${BASE}/products/${SLUG}`, { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 3000));
await pg.click('[aria-label="Virtual try-on"]');
await new Promise(r => setTimeout(r, 1000));
const fileInput = await pg.$('input[type="file"]');
await fileInput!.uploadFile(FACE);
await new Promise(r => setTimeout(r, 800));
await shot("tryon_d_sheet_photo_1440.png");
// consent checkbox
await pg.evaluate(() => {
  const cb = [...document.querySelectorAll('input[type="checkbox"]')].find(c => (c as HTMLInputElement).closest("label")?.textContent?.includes("auto-deleted"));
  if (cb && !(cb as HTMLInputElement).checked) (cb as HTMLElement).click();
});
await new Promise(r => setTimeout(r, 400));
// click Try it on
await pg.evaluate(() => {
  const btn = [...document.querySelectorAll("button")].find(x => x.textContent?.includes("Try it on"));
  (btn as HTMLElement)?.click();
});
await new Promise(r => setTimeout(r, 3000));
await shot("tryon_d_sheet_working_1440.png");
// poll for done (mock ~0.5s + tick)
for (let i = 0; i < 30; i++) {
  const done = await pg.evaluate(() => document.body.innerText.includes("credit used") || document.body.innerText.includes("didn't complete"));
  if (done) break;
  await new Promise(r => setTimeout(r, 2000));
}
await shot("tryon_d_sheet_result_1440.png");
console.log("final innerText snippet:", (await pg.evaluate(() => document.body.innerText)).slice(0, 400));
await b.close();

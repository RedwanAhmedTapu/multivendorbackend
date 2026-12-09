// Vendor UI screenshots: mint a VENDOR JWT (same secret/payload shape as
// login), inject redux-persist state, open the product edit page.
import puppeteer from "puppeteer-core";
import jwt from "jsonwebtoken";
import fs from "fs";
import path from "path";

const env = fs.readFileSync(".env", "utf8");
const SECRET = env.match(/ACCESS_TOKEN_SECRET=(.+)/)![1].trim();
const USER_ID = "cmiu7fduh0002h9ea78y4acau";   // vendor's user row
const VENDOR_ID = "cmiu7fdrq0000h9eafdh98xru";  // Finixmart vendor
const PRODUCT_ID = "cmul4k4l70007o0rwh94cjo9s";

const token = jwt.sign({ id: USER_ID, role: "VENDOR", emailorphone: "01876404904", vendorId: VENDOR_ID }, SECRET, { expiresIn: "2h", algorithm: "HS256" });
const user = {
  id: VENDOR_ID, rawId: USER_ID, role: "VENDOR", vendorId: VENDOR_ID,
  name: "Finixmart", phone: "01876404904", email: "redwan25880@gmail.com",
  vendor: { storeName: "Finixmart", vendorType: "SHOP" },
};
const persistRoot = JSON.stringify({ auth: JSON.stringify({ user, accessToken: token }), _persist: JSON.stringify({ version: -1, rehydrated: true }) });

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const OUT = path.resolve("../multivendorsite/_ui_shots");
const b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1440,900"] });
const pg = await b.newPage();
pg.on("console", m => { const t = m.text(); if (/error|Error|denied/i.test(t)) console.log("CON:", t.slice(0, 200)); });

await pg.evaluateOnNewDocument((pr, tok, usr) => {
  localStorage.setItem("persist:root", pr);
  localStorage.setItem("accessToken", tok);
  localStorage.setItem("user", JSON.stringify(usr));
}, persistRoot, token, JSON.stringify(user));

for (const w of [1440, 834, 390]) {
  await pg.setViewport({ width: w, height: 900 });
  await pg.goto(`http://localhost:3000/vendor-dashboard/products/${PRODUCT_ID}/edit`, { waitUntil: "networkidle2", timeout: 90000 });
  await new Promise(r => setTimeout(r, 6000));
  const has = await pg.evaluate(() => document.body.innerText.includes("Virtual Try-On"));
  const ov = await pg.evaluate(() => ({ sw: document.documentElement.scrollWidth, cw: document.documentElement.clientWidth }));
  console.log(`vp${w} card:`, has, "overflow:", JSON.stringify(ov), "url:", pg.url());
  await pg.screenshot({ path: path.join(OUT, `tryon_d_vendor_asset_${w}.png`) });
  // scroll card into view for a tighter shot at 1440
  if (w === 1440 && has) {
    await pg.evaluate(() => { const el = [...document.querySelectorAll("*")].find(e => e.children.length === 0 && e.textContent === "Virtual Try-On"); el?.scrollIntoView({ block: "center" }); });
    await new Promise(r => setTimeout(r, 800));
    await pg.screenshot({ path: path.join(OUT, "tryon_d_vendor_asset_card_1440.png") });
  }
}
await b.close();

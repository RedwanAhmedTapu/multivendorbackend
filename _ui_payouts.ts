import puppeteer from "puppeteer-core";
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1440,900"] });
const pg = await b.newPage();
await pg.setViewport({ width: 1440, height: 900 });
// login
await pg.goto("http://localhost:3000/login", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 2500));
await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="Phone"); b?.click(); });
await new Promise(r => setTimeout(r, 500));
await pg.type('input[name="phone"]', "1951959919");
await pg.type('input[type="password"]', "redwan12@#");
await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="Sign In"); b?.click(); });
await pg.waitForFunction(() => location.pathname.startsWith("/admin"), { timeout: 30000 }).catch(()=>{});
console.log("logged in:", pg.url());
// payouts page
await pg.goto("http://localhost:3000/admin-dashboard/payouts", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 4000));
console.log("payouts url:", pg.url());
const text = await pg.$eval("body", el => el.innerText);
console.log("=== PAGE TEXT ===\n" + text.slice(0, 3000));
await pg.screenshot({ path: "_ui_shots/payouts_1440.png", fullPage: true });
await b.close();

import puppeteer from "puppeteer-core";
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const b = await puppeteer.launch({ executablePath: CHROME, headless: true });
const pg = await b.newPage();
await pg.setViewport({ width: 1440, height: 900 });
await pg.goto("http://localhost:3000/login", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 2500));
const pb = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Phone"));
if (pb) { await (pb as any).click(); await new Promise(r => setTimeout(r, 800)); }
const pi = await pg.$('input[type="tel"], input[name="phone"], input[placeholder*="1XXXX"]');
if (pi) { await pi.click({clickCount:3}); await pi.type("1951959919",{delay:10}); }
const pw = await pg.$('input[type="password"]');
await pw!.click({clickCount:3}); await pw!.type("redwan12@#",{delay:10});
const si = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Sign In"));
await (si as any).click();
await new Promise(r => setTimeout(r, 7000));
await pg.goto("http://localhost:3000/admin-dashboard/try-on", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 3500));
const txt = await pg.evaluate(() => document.body.innerText);
console.log(txt.slice(0, 1200));
await b.close();

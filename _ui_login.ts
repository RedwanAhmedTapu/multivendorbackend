import puppeteer from "puppeteer-core";
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1440,900"] });
const pg = await b.newPage();
await pg.setViewport({ width: 1440, height: 900 });
pg.on("console", m => { const t = m.text(); if (/error|fail/i.test(t)) console.log("CONSOLE:", t.slice(0,150)); });
await pg.goto("http://localhost:3000/login", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 2500));
// click Phone tab
const phoneBtn = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Phone"));
await (phoneBtn as any).click();
await new Promise(r => setTimeout(r, 800));
const inputs = await pg.$$eval("input", els => els.map(e => ({ type: e.type, name: e.name, ph: e.placeholder })));
console.log("INPUTS:", JSON.stringify(inputs));
// fill phone + password
const phoneInput = await pg.$('input[name="phone"], input[type="tel"], input[placeholder*="1XXXX"]');
console.log("phoneInput found:", !!phoneInput);
if (phoneInput) { await phoneInput.click({clickCount:3}); await phoneInput.type("1951959919", {delay:10}); }
const pw = await pg.$('input[type="password"]');
await pw!.click({clickCount:3}); await pw!.type("redwan12@#", {delay:10});
await pg.screenshot({ path: "_shot_filled.png" });
// submit
const signIn = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(b => b.textContent?.trim() === "Sign In"));
await (signIn as any).click();
await new Promise(r => setTimeout(r, 6000));
console.log("URL after login:", pg.url());
const err = await pg.$eval("body", el => el.innerText.slice(0, 400));
console.log("BODY:", err.replace(/\n+/g, " | ").slice(0, 400));
await pg.screenshot({ path: "_shot_after.png" });
await b.close();

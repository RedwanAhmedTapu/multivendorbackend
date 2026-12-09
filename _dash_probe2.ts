import puppeteer from "puppeteer-core";
const b = await puppeteer.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
const pg = await b.newPage();
await pg.goto("http://localhost:3000/login", { waitUntil: "networkidle2", timeout: 90000 });
await new Promise(r => setTimeout(r, 2500));
await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="Phone"); b?.click(); });
await new Promise(r => setTimeout(r, 700));
await pg.type('input[name="phone"]', "1951959919", {delay: 30});
await pg.type('input[type="password"]', "redwan12@#", {delay: 30});
await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="Sign In"); b?.click(); });
for (let i = 0; i < 15; i++) { await new Promise(r => setTimeout(r, 2000)); if (!pg.url().includes("/login")) break; }
console.log("url:", pg.url());
const raw = await pg.evaluate(() => localStorage.getItem("persist:root"));
console.log("persist:root =", raw?.slice(0, 600));
await b.close();

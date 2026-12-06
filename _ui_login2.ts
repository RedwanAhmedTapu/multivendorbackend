import puppeteer from "puppeteer-core";
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const b = await puppeteer.launch({ executablePath: CHROME, headless: true });
const pg = await b.newPage();
await pg.goto("http://localhost:3000/login", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 3000));
await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="Phone"); b?.click(); });
await new Promise(r => setTimeout(r, 700));
await pg.type('input[name="phone"]', "1951959919", {delay: 30});
await pg.type('input[type="password"]', "redwan12@#", {delay: 30});
await new Promise(r => setTimeout(r, 500));
await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="Sign In"); b?.click(); });
for (let i = 0; i < 15; i++) {
  await new Promise(r => setTimeout(r, 2000));
  if (!pg.url().includes("/login")) break;
}
console.log("URL:", pg.url());
const t = await pg.$eval("body", el => el.innerText.slice(0, 300));
console.log(t.replace(/\n+/g," | "));
await b.close();

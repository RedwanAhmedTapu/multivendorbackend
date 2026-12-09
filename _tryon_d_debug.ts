import puppeteer from "puppeteer-core";
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const b = await puppeteer.launch({ executablePath: CHROME, headless: true });
const pg = await b.newPage();
pg.on("console", m => { if (m.type() === "error") console.log("CONSOLE ERR:", m.text().slice(0, 200)); });
pg.on("requestfailed", r => console.log("REQ FAIL:", r.url().slice(0, 120), r.failure()?.errorText));
pg.on("response", r => { if (r.url().includes("try-on")) console.log("TRYON RESP:", r.status(), r.url()); });
await pg.goto("http://localhost:3000/products/hp-spectre-x360-intel-core-ultra-7-2-in-1-laptop", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 5000));
const info = await pg.evaluate(() => ({
  hasName: document.body.innerText.includes("HP Spectre"),
  hasShare: !!document.querySelector('[aria-label="Share"]'),
  hasTryon: !!document.querySelector('[aria-label="Virtual try-on"]'),
  text: document.body.innerText.slice(0, 300),
}));
console.log(JSON.stringify(info, null, 1));
const cfg = await pg.evaluate(async () => {
  const r = await fetch("http://localhost:5000/api/try-on/config?productId=cmul4k4l70007o0rwh94cqo9s").catch(e => ({ err: String(e) }));
  return r.ok ? await r.json() : { status: (r as any).status };
});
console.log("direct fetch (typo id):", JSON.stringify(cfg));
const cfg2 = await pg.evaluate(async () => {
  const r = await fetch("http://localhost:5000/api/try-on/config?productId=cmul4k4l70007o0rwh94cjo9s");
  return r.json();
});
console.log("direct fetch:", JSON.stringify(cfg2));
await b.close();

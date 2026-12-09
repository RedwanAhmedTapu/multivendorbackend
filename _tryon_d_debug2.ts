import puppeteer from "puppeteer-core";
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const b = await puppeteer.launch({ executablePath: CHROME, headless: true });
const pg = await b.newPage();
await pg.goto("http://localhost:3000/products/hp-spectre-x360-intel-core-ultra-7-2-in-1-laptop", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 6000));
const labels = await pg.evaluate(() => [...document.querySelectorAll("button[aria-label]")].map(b => b.getAttribute("aria-label")));
console.log("aria-labels:", JSON.stringify(labels));
// check chunk contains try-on code
const html = await pg.content();
console.log("html has 'Virtual try-on':", html.includes("Virtual try-on"));
await b.close();

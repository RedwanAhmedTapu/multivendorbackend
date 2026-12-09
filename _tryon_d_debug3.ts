import puppeteer from "puppeteer-core";
const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const b = await puppeteer.launch({ executablePath: CHROME, headless: true });
const pg = await b.newPage();
pg.on("console", m => { const t = m.text(); if (t.includes("tryon") || t.includes("error") || t.includes("Error")) console.log("CON:", t.slice(0, 300)); });
await pg.goto("http://localhost:3000/products/hp-spectre-x360-intel-core-ultra-7-2-in-1-laptop", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 8000));
console.log("hasTryon:", await pg.evaluate(() => !!document.querySelector('[aria-label="Virtual try-on"]')));
await b.close();

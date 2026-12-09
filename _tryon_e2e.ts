// Step (c) end-to-end: login → mock provider → category → package feature → TEST grant → test render.
import puppeteer from "puppeteer-core";
import fs from "fs";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const API = "http://localhost:5000/api";
const b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1440,900"] });
const pg = await b.newPage();
await pg.setViewport({ width: 1440, height: 900 });
await pg.goto("http://localhost:3000/login", { waitUntil: "networkidle2", timeout: 60000 });
await new Promise(r => setTimeout(r, 2500));
const phoneBtn = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Phone"));
await (phoneBtn as any).click();
await new Promise(r => setTimeout(r, 800));
const phoneInput = await pg.$('input[name="phone"], input[type="tel"], input[placeholder*="1XXXX"]');
if (phoneInput) { await phoneInput.click({ clickCount: 3 }); await phoneInput.type("1951959919", { delay: 10 }); }
const pw = await pg.$('input[type="password"]');
await pw!.click({ clickCount: 3 }); await pw!.type("redwan12@#", { delay: 10 });
const signIn = await pg.evaluateHandle(() => [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Sign In"));
await (signIn as any).click();
await new Promise(r => setTimeout(r, 7000));
console.log("URL:", pg.url());
const token = await pg.evaluate(() => localStorage.getItem("accessToken"));
console.log("TOKEN:", token ? token.slice(0, 20) + "…" : "MISSING");
fs.writeFileSync("_tryon_token.txt", token ?? "");
await b.close();

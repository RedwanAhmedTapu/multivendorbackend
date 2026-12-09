import "dotenv/config";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";
import puppeteer from "puppeteer-core";
const prisma = new PrismaClient();
const customer = await prisma.user.findFirst({ where: { role: "CUSTOMER", isActive: true }, select: { id: true, name: true, email: true, phone: true } });
const token = jwt.sign({ id: customer!.id, role: "CUSTOMER" }, process.env.ACCESS_TOKEN_SECRET!, { expiresIn: "2h" });
await prisma.$disconnect();
const authState = { user: { id: customer!.id, rawId: customer!.id, name: customer!.name, email: customer!.email, phone: customer!.phone, role: "CUSTOMER", isActive: true, employeeId: null }, accessToken: token };
const stored = JSON.stringify({ auth: JSON.stringify(authState), _persist: JSON.stringify({ version: -1, rehydrated: false }) });
const b = await puppeteer.launch({ executablePath: "C:/Program Files/Google/Chrome/Application/chrome.exe", headless: true });
const pg = await b.newPage();
await pg.evaluateOnNewDocument((s) => { window.localStorage.setItem("persist:root", s); }, stored);
await pg.setViewport({ width: 1366, height: 900 });
await pg.goto("http://localhost:3000/user-dashboard", { waitUntil: "networkidle2", timeout: 90000 });
await new Promise(r => setTimeout(r, 3500));
// click collapse (PanelLeft button in navbar)
await pg.evaluate(() => { const btns=[...document.querySelectorAll("button")]; const b=btns.find(x=>x.getAttribute("aria-label")?.includes("Collapse")); b?.click(); });
await new Promise(r => setTimeout(r, 800));
const m = await pg.evaluate(() => {
  const aside = document.querySelector("aside"); const main = document.querySelector("main");
  const a = aside!.getBoundingClientRect(); const c = main!.getBoundingClientRect();
  return { asideW: +a.width.toFixed(1), mainX: +c.x.toFixed(1), gap: +(c.x - a.right).toFixed(1) };
});
console.log("collapsed:", JSON.stringify(m));
await pg.screenshot({ path: "../multivendorsite/_ui_shots/dash_layout_collapsed_1366.png" });
await b.close();

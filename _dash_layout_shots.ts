// User-dashboard layout verification: inject a CUSTOMER session (persisted
// redux state), screenshot /user-dashboard at required widths + zoom, and
// measure the sidebar→content gap.
import "dotenv/config";
import jwt from "jsonwebtoken";
import { PrismaClient } from "@prisma/client";
import puppeteer from "puppeteer-core";
import path from "path";

const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
const BASE = "http://localhost:3000";
const OUT = path.resolve("../multivendorsite/_ui_shots");
const prisma = new PrismaClient();

const customer = await prisma.user.findFirst({
  where: { role: "CUSTOMER", isActive: true },
  select: { id: true, name: true, email: true },
});
if (!customer) throw new Error("no customer");
const token = jwt.sign({ id: customer.id, role: "CUSTOMER" }, process.env.ACCESS_TOKEN_SECRET!, { expiresIn: "2h" });
const authState = {
  user: { id: customer.id, rawId: customer.id, name: customer.name, email: customer.email, phone: null, role: "CUSTOMER", isActive: true, employeeId: null },
  accessToken: token,
};
// redux-persist stores each slice as a JSON *string* under persist:root
const storedAuth = JSON.stringify({ auth: JSON.stringify(authState), _persist: JSON.stringify({ version: -1, rehydrated: false }) });
await prisma.$disconnect();
console.log("customer:", customer.id);

const b = await puppeteer.launch({ executablePath: CHROME, headless: true });
const pg = await b.newPage();
await pg.evaluateOnNewDocument((s) => {
  window.localStorage.setItem("persist:root", s);
}, storedAuth);

async function measure(tag: string) {
  const m = await pg.evaluate(() => {
    const aside = document.querySelector("aside");
    const main = document.querySelector("main");
    if (!aside || !main) return { err: "missing aside/main", url: location.pathname };
    const a = aside.getBoundingClientRect();
    const c = main.getBoundingClientRect();
    const nav = document.querySelector("header, nav");
    return {
      aside: { x: +a.x.toFixed(1), w: +a.width.toFixed(1), right: +a.right.toFixed(1) },
      main: { x: +c.x.toFixed(1), w: +c.width.toFixed(1), right: +c.right.toFixed(1) },
      gap: +(c.x - a.right).toFixed(1),
      vw: document.documentElement.clientWidth,
      hOverflow: document.documentElement.scrollWidth > document.documentElement.clientWidth,
    };
  });
  console.log(tag, JSON.stringify(m));
}

async function shot(name: string) { await pg.screenshot({ path: path.join(OUT, name) }); console.log("shot", name); }

for (const w of [390, 768, 1366, 1920]) {
  await pg.setViewport({ width: w, height: 900 });
  await pg.goto(`${BASE}/user-dashboard`, { waitUntil: "networkidle2", timeout: 90000 });
  await new Promise(r => setTimeout(r, 3500));
  await measure(`w${w}`);
  await shot(`dash_layout_${w}.png`);
}

for (const z of [0.8, 1.25]) {
  await pg.setViewport({ width: 1366, height: 900 });
  await pg.goto(`${BASE}/user-dashboard`, { waitUntil: "networkidle2", timeout: 90000 });
  await new Promise(r => setTimeout(r, 2500));
  await pg.evaluate((zz) => { document.documentElement.style.zoom = String(zz); document.body.style.zoom = String(zz); }, z);
  await new Promise(r => setTimeout(r, 800));
  await measure(`zoom${Math.round(z * 100)}`);
  await shot(`dash_layout_zoom${Math.round(z * 100)}.png`);
  await pg.evaluate(() => { document.documentElement.style.zoom = ""; document.body.style.zoom = ""; });
}

await b.close();

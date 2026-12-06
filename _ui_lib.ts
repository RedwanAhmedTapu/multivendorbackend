import puppeteer from "puppeteer-core";
export const CHROME = "C:/Program Files/Google/Chrome/Application/chrome.exe";
export async function launch(width = 1440, height = 900) {
  const b = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--window-size=1440,900"] });
  const pg = await b.newPage();
  await pg.setViewport({ width, height });
  return { b, pg };
}
export async function login(pg: any, phone: string, password: string) {
  await pg.goto("http://localhost:3000/login", { waitUntil: "domcontentloaded", timeout: 60000 });
  // wait for hydration: Sign In button present and Phone tab clickable
  for (let attempt = 0; attempt < 3; attempt++) {
    await new Promise(r => setTimeout(r, 4000));
    await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="Phone"); b?.click(); });
    try {
      await pg.waitForSelector('input[name="phone"]', { timeout: 8000 });
      break;
    } catch { if (attempt === 2) throw new Error("phone input never appeared"); }
  }
  await pg.type('input[name="phone"]', phone, { delay: 20 });
  await pg.type('input[type="password"]', password, { delay: 20 });
  await new Promise(r => setTimeout(r, 500));
  await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="Sign In"); b?.click(); });
  for (let i = 0; i < 20; i++) {
    await new Promise(r => setTimeout(r, 1500));
    if (!pg.url().includes("/login")) return pg.url();
  }
  return pg.url();
}

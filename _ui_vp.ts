import { launch, login } from "./_ui_lib";
import fs from "fs";

const OUT = "_ui_shots";
fs.mkdirSync(OUT, { recursive: true });
const URL = "http://localhost:3000/admin-dashboard/vendormanage/performance";

async function shot(pg: any, name: string) {
  await pg.screenshot({ path: `${OUT}/${name}.png`, fullPage: false });
  console.log("shot", name);
}

async function overflow(pg: any) {
  return pg.evaluate(() => ({
    sw: document.documentElement.scrollWidth,
    cw: document.documentElement.clientWidth,
  }));
}

async function main() {
  const { b, pg } = await launch(1440, 900);
  const url = await login(pg, "1951959919", "redwan12@#");
  console.log("logged in:", url);

  for (const width of [1440, 390]) {
    await pg.setViewport({ width, height: 900 });
    await pg.goto(URL, { waitUntil: "networkidle2", timeout: 60000 });
    await new Promise(r => setTimeout(r, 3000));
    await shot(pg, `vp_scoreboard_${width}`);
    console.log(width, "overflow:", await overflow(pg));

    // open first vendor row
    await pg.evaluate(() => {
      const row = document.querySelector("tbody tr");
      (row as HTMLElement)?.click();
    });
    await new Promise(r => setTimeout(r, 1200));
    await shot(pg, `vp_drawer_${width}`);
    console.log(width, "drawer overflow:", await overflow(pg));
    // close drawer via Escape
    await pg.keyboard.press("Escape");
    await new Promise(r => setTimeout(r, 600));

    // KYC queue tab
    await pg.evaluate(() => {
      const btn = [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "KYC queue");
      (btn as HTMLElement)?.click();
    });
    await new Promise(r => setTimeout(r, 2000));
    await shot(pg, `vp_kyc_${width}`);
    console.log(width, "kyc overflow:", await overflow(pg));

    // Config tab
    await pg.evaluate(() => {
      const btn = [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Score config");
      (btn as HTMLElement)?.click();
    });
    await new Promise(r => setTimeout(r, 2500));
    await shot(pg, `vp_config_${width}`);
    console.log(width, "config overflow:", await overflow(pg));
  }
  await b.close();
}
main().catch((e) => { console.error(e); process.exit(1); });

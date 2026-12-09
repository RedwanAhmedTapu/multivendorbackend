import { launch, login } from "./_ui_lib";
async function main() {
  const { b, pg } = await launch(1440, 900);
  await login(pg, "1951959919", "redwan12@#");
  await pg.goto("http://localhost:3000/admin-dashboard/vendormanage/performance", { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 2500));
  await pg.evaluate(() => {
    const b = [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Score config");
    (b as HTMLElement)?.click();
  });
  await new Promise(r => setTimeout(r, 3000));
  const txt = await pg.evaluate(() => {
    const notice = document.querySelector("[role='alert'], [role='status']");
    return {
      notice: notice?.textContent?.slice(0, 800),
      sigma: [...document.querySelectorAll("span")].map(s => s.textContent).filter(t => t?.includes("Σ")).slice(0, 10),
    };
  });
  console.log(JSON.stringify(txt, null, 1));
  await b.close();
}
main().catch(e => { console.error(e); process.exit(1); });

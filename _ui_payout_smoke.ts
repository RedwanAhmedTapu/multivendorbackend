import { launch, login } from "./_ui_lib";
async function main() {
  const { b, pg } = await launch(1440, 900);
  await login(pg, "1951959919", "redwan12@#");
  for (const path of ["/admin-dashboard/payouts", "/admin-dashboard/payouts/settings", "/admin-dashboard/accounting"]) {
    const resp = await pg.goto("http://localhost:3000" + path, { waitUntil: "networkidle2", timeout: 60000 }).catch(e => null);
    await new Promise(r => setTimeout(r, 2500));
    const state = await pg.evaluate(() => ({
      title: document.title.slice(0, 40),
      bodyLen: document.body.innerText.length,
      err: document.body.innerText.includes("Application error") || document.body.innerText.includes("Unhandled Runtime Error"),
    }));
    console.log(path, resp?.status(), JSON.stringify(state));
  }
  await b.close();
}
main().catch(e => { console.error(e); process.exit(1); });

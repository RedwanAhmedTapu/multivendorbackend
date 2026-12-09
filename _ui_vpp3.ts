import { launch, login } from "./_ui_lib";
const URL = "http://localhost:3000/admin-dashboard/vendormanage/performance";
async function main() {
  const { b, pg } = await launch(1440, 900);
  await login(pg, "1951959919", "redwan12@#");
  await pg.goto(URL, { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 3000));
  await pg.evaluate(() => { const b=[...document.querySelectorAll("button")].find(x=>x.textContent?.trim()==="Score config"); (b as HTMLElement)?.click(); });
  await new Promise(r => setTimeout(r, 3000));
  // expand Order group (index 0 already open by default; open second too)
  await pg.evaluate(() => { const bs=[...document.querySelectorAll("button[aria-expanded]")]; (bs[0] as HTMLElement)?.click(); (bs[1] as HTMLElement)?.click(); });
  await new Promise(r => setTimeout(r, 800));
  const cfg = await pg.evaluate(() => {
    const text = document.body.innerText;
    return {
      metricRows: document.querySelectorAll("tbody tr, [class*='metric']").length,
      hasGoodPoor: text.includes("Good at") && text.includes("Poor at"),
      hasPreview: /preview/i.test(text),
      hasUnsaved: /unsaved/i.test(text),
      hasExportMenu: [...document.querySelectorAll("button")].some(x=>/export|⋯|\.\.\./i.test(x.textContent??"")),
      hasReset: [...document.querySelectorAll("button")].some(x=>/reset/i.test(x.textContent??"")),
      hasHistory: [...document.querySelectorAll("button")].some(x=>/history/i.test(x.textContent??"")),
      hasSave: [...document.querySelectorAll("button")].some(x=>/^save/i.test(x.textContent?.trim()??"")),
      jsonVisible: text.includes('"version"'),
    };
  });
  console.log("CONFIG:", JSON.stringify(cfg, null, 1));
  // dirty check: change a number input in the open group
  await pg.evaluate(() => { const inp=[...document.querySelectorAll("input[type='number'], input[inputmode='numeric']")][0] as HTMLInputElement; if(inp){ const setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value')!.set!; setter.call(inp,'37'); inp.dispatchEvent(new Event('input',{bubbles:true})); inp.dispatchEvent(new Event('change',{bubbles:true})); }});
  await new Promise(r => setTimeout(r, 600));
  const dirty = await pg.evaluate(() => ({
    unsaved: document.body.innerText.match(/unsaved[^\n]*/i)?.[0] ?? null,
    total: document.body.innerText.match(/Total[^\n]*/)?.[0] ?? null,
    issues: document.body.innerText.match(/\d+ issue[^\n]*/i)?.[0] ?? null,
  }));
  console.log("DIRTY:", JSON.stringify(dirty));
  await b.close();
}
main().catch(e => { console.error(e); process.exit(1); });

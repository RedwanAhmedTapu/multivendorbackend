import { launch, login } from "./_ui_lib";
const URL = "http://localhost:3000/admin-dashboard/vendormanage/performance";
const EXPR = `(() => {
  const sels = [...document.querySelectorAll("select")];
  const search = document.querySelector("input[placeholder*='Search']");
  const wrap = search ? search.closest("div.relative") || search.parentElement : null;
  const out = { controls: [], chain: [] };
  const measure = (el, name) => {
    if (!el) { out.controls.push({ name, missing: true }); return; }
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    out.controls.push({ name, top: Math.round(r.top), left: Math.round(r.left), w: Math.round(r.width), h: Math.round(r.height), display: cs.display, cssWidth: cs.width, cls: (el.className||"").toString().slice(0,150) });
  };
  measure(wrap, "searchWrap");
  sels.forEach((s, i) => measure(s, "select["+i+"] "+(s.getAttribute("aria-label")||"")));
  let el = sels[0] || null, depth = 0;
  while (el && depth < 7) {
    const cs = getComputedStyle(el);
    out.chain.push({ tag: el.tagName, cls: (el.className||"").toString().slice(0,110), display: cs.display, flexDir: cs.flexDirection, w: Math.round(el.getBoundingClientRect().width) });
    el = el.parentElement; depth++;
  }
  if (sels[0]) {
    const matched = [];
    for (const sh of document.styleSheets) {
      let rules; try { rules = sh.cssRules; } catch(e) { continue; }
      for (const r of rules) {
        if (r.selectorText && sels[0].matches(r.selectorText) && r.style && r.style.width) matched.push(r.selectorText + " { width:" + r.style.width + " }");
      }
    }
    out.widthRules = matched.slice(0, 10);
  }
  return out;
})()`;
async function main() {
  const { b, pg } = await launch(1440, 900);
  await login(pg, "1951959919", "redwan12@#");
  await pg.goto(URL, { waitUntil: "networkidle2", timeout: 60000 });
  await new Promise(r => setTimeout(r, 3500));
  const report = await pg.evaluate(EXPR);
  console.log(JSON.stringify(report, null, 1));
  await b.close();
}
main().catch(e => { console.error(e); process.exit(1); });

import { launch } from "./_ui_lib.ts";
const { b, pg } = await launch();
await pg.goto("http://localhost:3000/login", { waitUntil: "domcontentloaded", timeout: 60000 });
await new Promise(r => setTimeout(r, 4000));
const clicked = await pg.evaluate(() => {
  const btn = [...document.querySelectorAll("button")].find(x => x.textContent?.trim() === "Phone");
  if (!btn) return "no btn";
  btn.click();
  return "clicked";
});
console.log(clicked);
await new Promise(r => setTimeout(r, 2000));
console.log(await pg.evaluate(() => [...document.querySelectorAll("input")].map(x => `${x.name}:${x.type}:${x.placeholder}`).join(" | ")));
await pg.screenshot({ path: "_ui_shots/login_debug.png" });
await b.close();

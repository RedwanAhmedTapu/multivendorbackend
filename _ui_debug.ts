import { launch } from "./_ui_lib.ts";
const { b, pg } = await launch();
await pg.goto("http://localhost:3000/login", { waitUntil: "domcontentloaded", timeout: 60000 });
for (const w of [3000, 5000, 8000]) {
  await new Promise(r => setTimeout(r, w === 3000 ? 3000 : w - (w===5000?3000:5000)));
  const btns = await pg.evaluate(() => [...document.querySelectorAll("button")].map(x => x.textContent?.trim()).slice(0,15));
  const inputs = await pg.evaluate(() => [...document.querySelectorAll("input")].map(x => x.name + ":" + x.type));
  console.log(`t+${w}: btns=${JSON.stringify(btns)} inputs=${JSON.stringify(inputs)}`);
}
await b.close();

// scripts/smoke-courier-imports.ts
//
// ESM link smoke test for the courier surface. Imports every module (no HTTP
// server, no provider call, no DB write) and exits. Run with the same loader
// as `npm run dev`:
//
//   npx ts-node scripts/smoke-courier-imports.ts
//
// A type-only symbol imported without `import type` fails here at link time
// with "does not provide an export named ..." — tsx would hide the same bug.
import { readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, out);
    else if (entry.name.endsWith(".ts")) out.push(p);
  }
  return out;
}

const targets = [
  ...walk(join(root, "src/modules/courier")),
  join(root, "src/services/courier.service.ts"),
  join(root, "src/controllers/courier.controller.ts"),
  join(root, "src/routes/courier.routes.ts"),
  join(root, "src/services/cartWish.service.ts"),
];

let failed = 0;
for (const file of targets) {
  const rel = relative(root, file).replace(/\\/g, "/");
  try {
    await import(pathToFileURL(file).href);
    console.log(`ok   ${rel}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${rel}`);
    console.error(`     ${(error as Error).message}`);
  }
}

console.log(`\n${targets.length - failed}/${targets.length} modules imported`);
process.exit(failed === 0 ? 0 : 1);

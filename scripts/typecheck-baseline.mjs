#!/usr/bin/env node
// TypeScript error baseline gate.
//
// The backend carries a known pre-existing tsc error baseline (~500+ errors,
// mostly `req.user` typing). This script fails CI only when NEW errors appear;
// it does not require the baseline to be cleaned up.
//
// Usage:
//   node scripts/typecheck-baseline.mjs          # check (exit 1 on new errors)
//   node scripts/typecheck-baseline.mjs --update # regenerate typecheck-baseline.txt
//
// Baseline keys are `path(line,col): error TSxxxx` — file, position and error
// code only, so message wording drift does not churn the baseline.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join, relative } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(root, "typecheck-baseline.txt");
const update = process.argv.includes("--update");

let output;
try {
  output = execFileSync("npx", ["tsc", "--noEmit", "--pretty", "false"], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    shell: process.platform === "win32",
  });
} catch (err) {
  // tsc exits non-zero when errors exist; stdout still carries them.
  output = (err.stdout || "") + (err.stderr || "");
}

const keys = new Set();
for (const line of output.split(/\r?\n/)) {
  // tsc format: path(line,col): error TS1234: message
  const m = line.match(/^(.+?)\((\d+),(\d+)\): error (TS\d+):/);
  if (!m) continue;
  const rel = relative(root, join(root, m[1])).replaceAll("\\", "/");
  if (rel.startsWith(".next/")) continue; // generated build artifacts, not source
  keys.add(`${rel}(${m[2]},${m[3]}): error ${m[4]}`);
}

const sorted = [...keys].sort();

if (update) {
  writeFileSync(baselinePath, sorted.join("\n") + "\n");
  console.log(`Baseline written: ${sorted.length} known errors -> typecheck-baseline.txt`);
  process.exit(0);
}

let baseline;
try {
  baseline = new Set(
    readFileSync(baselinePath, "utf8")
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
  );
} catch {
  console.error("typecheck-baseline.txt missing — run: node scripts/typecheck-baseline.mjs --update");
  process.exit(2);
}

const fresh = sorted.filter((k) => !baseline.has(k));
const fixed = [...baseline].filter((k) => !keys.has(k));

console.log(`tsc errors: ${sorted.length} total | baseline: ${baseline.size} | new: ${fresh.length} | fixed: ${fixed.length}`);

if (fresh.length) {
  console.error("\nNEW TypeScript errors (not in baseline):");
  for (const k of fresh.slice(0, 50)) console.error(`  ${k}`);
  if (fresh.length > 50) console.error(`  … and ${fresh.length - 50} more`);
  process.exit(1);
}

if (fixed.length) {
  console.log(`Note: ${fixed.length} baseline error(s) appear fixed — consider regenerating the baseline with --update.`);
}

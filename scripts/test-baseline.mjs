#!/usr/bin/env node
// Test-failure baseline gate.
//
// The backend suite has a set of PRE-EXISTING failures (route-inventory drift,
// warehouse-quote parity, payment-gateway cases — see test-failures-baseline.txt).
// This script runs the full node:test suite via tsx and fails CI only when a
// NEW test starts failing; it does not require the baseline to be cleaned up.
//
// Usage:
//   node scripts/test-baseline.mjs           # check (exit 1 on new failures)
//   node scripts/test-baseline.mjs --update  # regenerate test-failures-baseline.txt
//
// Baseline keys are the TAP test titles of failing tests, e.g.
//   not ok 453 - parity — default warehouse preferred ...
// File-level crashes appear as `not ok N - tests\\foo.test.ts`.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(root, "test-failures-baseline.txt");
const update = process.argv.includes("--update");

let output;
try {
  output = execFileSync(
    "npx",
    ["tsx", "--test", "tests/*.test.ts"],
    {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 256 * 1024 * 1024,
      shell: process.platform === "win32",
      timeout: 600_000,
      env: { ...process.env, NODE_ENV: "test" },
    }
  );
} catch (err) {
  // node --test exits non-zero when any test fails; TAP is still on stdout.
  output = (err.stdout || "") + (err.stderr || "");
}

// Collect failing test titles: `not ok <n> - <title>` (indentation varies).
const failures = new Set();
for (const line of output.split(/\r?\n/)) {
  const m = line.match(/^\s*not ok \d+ - (.+?)\s*$/);
  // TAP escapes backslashes (`tests\\x.test.ts`); unescape then normalize to
  // forward slashes so Windows and Linux runners produce identical keys.
  if (m) failures.add(m[1].replaceAll("\\\\", "\\").replaceAll("\\", "/"));
}
const sorted = [...failures].sort();

// Also surface the summary counts for the log.
const summary = output.match(/^# (tests|pass|fail) \d+/gm) || [];
console.log(summary.join(" | ") || "(no TAP summary found)");

if (update) {
  writeFileSync(baselinePath, sorted.join("\n") + "\n");
  console.log(`Baseline written: ${sorted.length} known failing tests -> test-failures-baseline.txt`);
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
  console.error("test-failures-baseline.txt missing — run: node scripts/test-baseline.mjs --update");
  process.exit(2);
}

const fresh = sorted.filter((k) => !baseline.has(k));
const healed = [...baseline].filter((k) => !failures.has(k));

console.log(`failing tests: ${sorted.length} | baseline: ${baseline.size} | new: ${fresh.length} | healed: ${healed.length}`);

if (fresh.length) {
  console.error("\nNEW test failures (not in baseline):");
  for (const k of fresh.slice(0, 50)) console.error(`  ${k}`);
  if (fresh.length > 50) console.error(`  … and ${fresh.length - 50} more`);
  process.exit(1);
}

if (healed.length) {
  console.log(`Note: ${healed.length} baseline failure(s) now pass — consider regenerating with --update.`);
}

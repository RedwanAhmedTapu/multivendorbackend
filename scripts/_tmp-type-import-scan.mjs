// scripts/_tmp-type-import-scan.mjs — static scan, read-only.
// Flags named imports of symbols that are TYPE-ONLY in the target module but
// are imported WITHOUT `import type` / inline `type` modifier. Under
// ts-node/Node ESM (nodemon) that is a runtime SyntaxError; tsx hides it.
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve("src");
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p);
    else if (e.name.endsWith(".ts")) files.push(p);
  }
})(ROOT);

/** Exported type-only names per file. */
const typeExports = new Map();
for (const f of files) {
  const src = fs.readFileSync(f, "utf8");
  const names = new Set();
  for (const m of src.matchAll(/^export\s+(?:declare\s+)?(?:interface|type)\s+([A-Za-z_$][\w$]*)/gm)) names.add(m[1]);
  for (const m of src.matchAll(/^export\s*\{\s*type\s+([A-Za-z_$][\w$]*)[^}]*\}/gm)) names.add(m[1]);
  typeExports.set(path.normalize(f), names);
}

const resolveLocal = (fromFile, spec) => {
  if (!spec.startsWith(".")) return null;
  let p = path.resolve(path.dirname(fromFile), spec);
  const candidates = [p, p + ".ts", path.join(p, "index.ts")];
  for (const c of candidates) {
    const n = path.normalize(c);
    if (fs.existsSync(n) && fs.statSync(n).isFile() && n.endsWith(".ts")) return n;
  }
  return null;
};

const findings = [];
for (const f of files) {
  const src = fs.readFileSync(f, "utf8");
  const lines = src.split("\n");
  // Named imports without a leading `type` keyword on the statement.
  for (const m of src.matchAll(/^import\s+(?!type\s)([\s\S]*?)\s+from\s+["']([^"']+)["'];/gm)) {
    const clause = m[1];
    const brace = clause.match(/\{([\s\S]*?)\}/);
    if (!brace) continue;
    const target = resolveLocal(f, m[2]);
    if (!target) continue;
    const exportedTypes = typeExports.get(target);
    if (!exportedTypes || exportedTypes.size === 0) continue;
    const specifiers = brace[1].split(",").map((s) => s.trim()).filter(Boolean);
    for (const spec of specifiers) {
      if (spec.startsWith("type ")) continue;
      const [imported, local] = spec.split(/\s+as\s+/).map((s) => s.trim());
      if (exportedTypes.has(imported)) {
        const line = src.slice(0, m.index).split("\n").length;
        findings.push({
          file: path.relative(process.cwd(), f),
          line,
          imported,
          local: local ?? imported,
          from: m[2],
          text: lines[line - 1].trim(),
        });
      }
    }
  }
}

console.log(JSON.stringify(findings, null, 2));
console.log(`\nTOTAL ${findings.length}`);

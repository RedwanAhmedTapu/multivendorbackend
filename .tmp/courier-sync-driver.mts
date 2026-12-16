// .tmp/courier-sync-driver.mts
// Standalone driver: resumes or starts courier location syncs without the HTTP
// server. Keeps the process alive so background runs continue.
// Usage: npx tsx .tmp/courier-sync-driver.mts <resume|start> <providerOrRunId> [environment]
import { syncService } from "../src/modules/courier/sync/sync.service.ts";

const [cmd, target, envArg] = process.argv.slice(2);
const environment = (envArg ?? "SANDBOX").toUpperCase() as "SANDBOX" | "PRODUCTION";

if (environment !== "SANDBOX" && environment !== "PRODUCTION") {
  console.error("environment must be SANDBOX or PRODUCTION");
  process.exit(1);
}

try {
  if (cmd === "resume") {
    const run = await syncService.resumeRun(target, environment);
    console.log("RESUMED", run?.id, run?.status);
  } else if (cmd === "start") {
    const run = await syncService.startSync({ provider: target, environment });
    console.log("STARTED", run?.id, run?.status);
  } else {
    console.error("usage: resume <runId> | start <providerSlug> [env]");
    process.exit(1);
  }
} catch (err: any) {
  console.error("DRIVER ERROR:", err?.message ?? err);
  process.exit(1);
}

// Keep alive for the background sync.
setInterval(() => {}, 60_000);

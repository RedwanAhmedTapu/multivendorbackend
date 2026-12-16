import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();

const runs = await p.courierSyncRun.findMany({
  orderBy: { createdAt: "desc" },
  take: 10,
  include: { courier_providers: { select: { slug: true, name: true } } },
});
console.log("=== SYNC RUNS ===");
for (const r of runs) {
  console.log(JSON.stringify({
    id: r.id, provider: r.courier_providers?.slug, env: r.environment, status: r.status,
    started: r.startedAt, completed: r.completedAt,
    fetched: r.totalFetched, created: r.totalCreated, updated: r.totalUpdated,
    unchanged: r.totalUnchanged, failed: r.totalFailed,
    checkpoint: r.currentCheckpoint, resumable: r.resumable,
  }));
}

const batches = await p.courierSyncBatch.findMany({
  where: { status: "RUNNING" },
  select: { id: true, syncRunId: true, status: true, batchNumber: true, startedAt: true, completedAt: true },
  take: 20,
});
console.log("=== RUNNING BATCHES ===", batches.length);
for (const b of batches) console.log(JSON.stringify(b));

const cat = await p.courierProviderLocation.groupBy({
  by: ["courierProviderId", "environment"],
  _count: true,
});
console.log("=== CATALOGUE ===", JSON.stringify(cat));
const provs = await p.courierProviders.findMany({ select: { id: true, slug: true } });
console.log("=== PROVIDERS ===", JSON.stringify(provs));

const maps = await p.courierServicableAreas.groupBy({
  by: ["courierProviderId", "environment"],
  _count: true,
});
console.log("=== MAPPINGS ===", JSON.stringify(maps));

await p.$disconnect();

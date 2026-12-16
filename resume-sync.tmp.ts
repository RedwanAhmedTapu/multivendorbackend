import { syncService } from "./src/modules/courier/sync/sync.service";
import { prisma } from "./src/config/prisma";
const RUN = "cmxotexgi0007o0pkkbtxz8z6";
(async () => {
  const resumed = await syncService.resumeRun(RUN, "SANDBOX");
  console.log("resumed:", resumed?.id, resumed?.status);
  const poll = setInterval(async () => {
    const r = await prisma.courierSyncRun.findUnique({ where: { id: RUN }, select: { status: true, totalFetched: true, lastError: true, currentCheckpoint: true } });
    const cp: any = r?.currentCheckpoint ?? {};
    console.log(`[${new Date().toISOString()}] status=${r?.status} fetched=${r?.totalFetched} cityIdx=${cp.cityIdx} zoneIdx=${cp.zoneIdx} err=${r?.lastError ?? "-"}`);
    if (r && ["COMPLETED", "FAILED", "CANCELLED", "PARTIAL"].includes(r.status)) {
      clearInterval(poll);
      process.exit(0);
    }
  }, 15000);
})();

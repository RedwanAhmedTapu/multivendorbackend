for i in $(seq 1 60); do
  node --env-file=.env -e "
import('@prisma/client').then(async ({PrismaClient}) => {
  const p = new PrismaClient();
  const r = await p.courierSyncRun.findUnique({ where: { id: 'cmxotexgi0007o0pkkbtxz8z6' }, select: { status: true, totalFetched: true, currentCheckpoint: true, lastError: true } });
  const cp = r?.currentCheckpoint ?? {};
  console.log(new Date().toISOString() + ' status=' + r?.status + ' fetched=' + r?.totalFetched + ' cityIdx=' + (cp.cityIdx ?? '-') + ' zoneIdx=' + (cp.zoneIdx ?? '-') + ' err=' + (r?.lastError ?? '-'));
  await p.\$disconnect();
  if (['COMPLETED','FAILED','CANCELLED','PARTIAL'].includes(r?.status)) process.exit(42);
})" || break
  sleep 300
done

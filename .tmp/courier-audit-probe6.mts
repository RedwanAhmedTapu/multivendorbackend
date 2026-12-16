import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const cons = await p.$queryRawUnsafe<any[]>(`
  SELECT conrelid::regclass::text tbl, conname, pg_get_constraintdef(oid) def
  FROM pg_constraint WHERE contype IN ('u','p')
  AND conrelid::regclass::text IN ('courier_provider_locations','courier_sync_runs','courier_sync_batches','audit_logs','AuditLog')`);
console.log(JSON.stringify(cons, null, 1));
const idx = await p.$queryRawUnsafe<any[]>(`
  SELECT tablename, indexname FROM pg_indexes
  WHERE tablename IN ('courier_provider_locations','courier_serviceable_areas','locations') ORDER BY 1,2`);
console.log(JSON.stringify(idx.map(i=>i.tablename+': '+i.indexname)));
await p.$disconnect();

import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const cols = await p.$queryRawUnsafe<any[]>(`SELECT column_name FROM information_schema.columns WHERE table_name='StorageFile' AND column_name IN ('object_deleted_at','deletion_status','claimed_at')`);
console.log('StorageFile new cols:', cols.map(c=>c.column_name));
const c = await p.$queryRawUnsafe<any[]>(`SELECT count(*)::int n FROM "StorageFile" WHERE deletion_status='PENDING'`);
console.log('PENDING rows:', c[0].n);
const s = await p.$queryRawUnsafe<any[]>(`SELECT count(*)::int n FROM "StorageFile" WHERE deletion_status='ACTIVE'`);
console.log('ACTIVE rows:', s[0].n);
await p.$disconnect();

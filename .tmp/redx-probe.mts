import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const prov = await p.courierProviders.findUnique({ where: { id: "redx" } });
console.log("sandboxBaseUrl:", prov?.sandboxBaseUrl);
console.log("productionBaseUrl:", prov?.productionBaseUrl);
// find credential row shape
const creds = await p.$queryRawUnsafe<any[]>(
  `SELECT table_name FROM information_schema.tables WHERE table_name ILIKE '%credential%' OR table_name ILIKE '%courier%token%'`
);
console.log("cred tables:", JSON.stringify(creds));
await p.$disconnect();

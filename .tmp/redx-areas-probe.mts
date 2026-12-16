import { PrismaClient } from "@prisma/client";
import { decryptSecretFields } from "../src/lib/courier/credential-cipher.ts";
const p = new PrismaClient();
const row = await p.courierCredential.findFirst({
  where: { courierProviderId: "redx", vendorId: null, environment: "SANDBOX", isActive: true },
});
const cred: any = decryptSecretFields(row as any);
const token = cred?.bearerToken;
console.log("token present:", Boolean(token), "len:", token?.length ?? 0);
const base = "https://sandbox.redx.com.bd/v1.0.0-beta";
const res = await fetch(`${base}/areas`, {
  headers: { "API-ACCESS-TOKEN": `Bearer ${token}`, Accept: "application/json" },
});
const data: any = await res.json().catch(() => null);
const areas = data?.areas;
console.log("status:", res.status, "count:", Array.isArray(areas) ? areas.length : "n/a");
if (Array.isArray(areas) && areas.length) console.log("sample:", JSON.stringify(areas[0]).slice(0, 300));
else console.log("body head:", JSON.stringify(data)?.slice(0, 400));
await p.$disconnect();

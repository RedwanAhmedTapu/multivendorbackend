import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const feats = await p.subscriptionFeature.findMany({ select: { key: true, name: true, isActive: true, enforced: true } });
console.log("FEATURES:", JSON.stringify(feats, null, 0));
const pkgs = await p.subscriptionPackage.findMany({ select: { id: true, name: true, isActive: true, features: { select: { featureId: true, feature: { select: { key: true } } } } } });
console.log("PACKAGES:", JSON.stringify(pkgs.map(x=>({id:x.id,name:x.name,active:x.isActive,features:x.features.map(f=>f.feature.key)}))));
await p.$disconnect();

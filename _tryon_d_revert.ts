import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
await p.tryOnProvider.update({ where: { id: "cmxdd55r90009o02g540x09qj" }, data: { isActive: false } });
await p.categoryTryOnConfig.update({ where: { id: "cmxddm6y40015o02ctuifnbyh" }, data: { providerId: null } });
await p.subscriptionPackageFeature.update({
  where: { packageId_featureId: { packageId: "cmwazhcq4002akg1rkwfksrdo", featureId: "cmwaz9gvb001tkg1rppsrg1y9" } },
  data: { enabled: false },
});
// remove any leftover test asset rows for the product
const del = await p.productTryOnAsset.deleteMany({ where: { productId: "cmul4k4l70007o0rwh94cjo9s" } });
console.log("assets deleted:", del.count);
await p.$disconnect();

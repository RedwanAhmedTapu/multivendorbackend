// Step (d) E2E setup — isolated TEST config only. Prints revert info.
import { PrismaClient } from "@prisma/client";
import sharp from "sharp";
import { putTryOnObject, tryOnAssetKey, deleteTryOnObject } from "./src/modules/try-on/storage.ts";

const p = new PrismaClient();
const PROVIDER_ID = "cmxdd55r90009o02g540x09qj"; // mock-e2e
const CATCFG_ID = "cmxddm6y40015o02ctuifnbyh"; // config row for Laptops cat
const PKG_ID = "cmwazhcq4002akg1rkwfksrdo";
const FEATURE_ID = "cmwaz9gvb001tkg1rppsrg1y9";
const PRODUCT_ID = "cmul4k4l70007o0rwh94cjo9s"; // HP Spectre

// 1. provider active
await p.tryOnProvider.update({ where: { id: PROVIDER_ID }, data: { isActive: true } });
// 2. category config → mock provider
await p.categoryTryOnConfig.update({ where: { id: CATCFG_ID }, data: { providerId: PROVIDER_ID } });
// 3. package feature ON for the vendor's package
await p.subscriptionPackageFeature.update({
  where: { packageId_featureId: { packageId: PKG_ID, featureId: FEATURE_ID } },
  data: { enabled: true },
});
// 4. READY garment asset with a real R2 object (test garment silhouette)
const assetId = "tryond" + Date.now().toString(36);
const img = await sharp(Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="600" height="800"><rect width="600" height="800" fill="#f4f7fa"/><path d="M210 140 h180 l40 120 -50 40 v380 h-160 v-380 l-50 -40 z" fill="#1682D4"/><text x="300" y="730" font-family="sans-serif" font-size="26" fill="#445" text-anchor="middle">TEST GARMENT</text></svg>`)).webp({ quality: 85 }).toBuffer({ resolveWithObject: true });
const r2Key = tryOnAssetKey(PRODUCT_ID, assetId);
await putTryOnObject(r2Key, img.data, "image/webp");
const asset = await p.productTryOnAsset.create({
  data: { id: assetId, productId: PRODUCT_ID, assetType: "GARMENT_IMAGE", r2Key, mimeType: "image/webp", bytes: img.data.length, width: img.info.width, height: img.info.height, status: "READY", createdById: "tryon-e2e" },
});
console.log("SETUP DONE");
console.log("provider isActive=true; catcfg providerId=mock; pkgFeature enabled=true");
console.log("asset:", asset.id, "r2Key:", r2Key);
await p.$disconnect();

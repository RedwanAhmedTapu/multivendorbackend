import { mappingService } from "../src/modules/courier/mapping/mapping.service.ts";
try {
  const data = await mappingService.directory({ environment: "SANDBOX", page: 1, take: 5 });
  console.log("OK total:", data.total, "providers:", JSON.stringify(data.providers), "districts:", data.districts.length);
  console.log("first row:", JSON.stringify(data.rows[0]).slice(0, 400));
} catch (e: any) {
  console.log("ERROR:", e?.message);
  console.log(e?.stack?.split("\n").slice(0, 12).join("\n"));
}
process.exit(0);

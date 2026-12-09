import jwt from "jsonwebtoken";
import fs from "fs";
const env = fs.readFileSync(".env", "utf8");
const SECRET = env.match(/ACCESS_TOKEN_SECRET=(.+)/)![1].trim();
const token = jwt.sign({ id: "cmiu7fduh0002h9ea78y4acau", role: "VENDOR", emailorphone: "01876404904", vendorId: "cmiu7fdrq0000h9eafdh98xru" }, SECRET, { expiresIn: "1h" });
const H = { Authorization: `Bearer ${token}` };
const PID = "cmul4k4l70007o0rwh94cjo9s";
const BASE = "http://localhost:5000/api/try-on/vendor/products";

// GET
const g = await fetch(`${BASE}/${PID}/assets`, { headers: H });
const gj = await g.json();
console.log("GET", g.status, JSON.stringify(gj).slice(0, 400));

// POST upload (real multipart through multer+sharp+R2)
const fd = new FormData();
fd.append("file", new Blob([fs.readFileSync("_tryon_face.png")], { type: "image/png" }), "face.png");
fd.append("assetType", "GARMENT_IMAGE");
const up = await fetch(`${BASE}/${PID}/assets`, { method: "POST", headers: H, body: fd });
const uj = await up.json();
console.log("POST", up.status, JSON.stringify(uj).slice(0, 400));
const newId = uj?.data?.asset?.id;

// GET again → should show READY asset with presigned url
const g2 = await fetch(`${BASE}/${PID}/assets`, { headers: H });
const gj2 = await g2.json();
console.log("GET2 assets:", (gj2?.data?.assets ?? []).map((a: any) => `${a.assetType}:${a.status}:${a.id.slice(0,12)}`).join(" | "));

// DELETE the uploaded one (keep the E2E seed asset)
if (newId) {
  const d = await fetch(`${BASE}/${PID}/assets/${newId}`, { method: "DELETE", headers: H });
  console.log("DELETE", d.status, JSON.stringify(await d.json()).slice(0, 200));
}
// negative: admin-ish token without vendorId → 403
const adminTok = jwt.sign({ id: "cmiu7fduh0002h9ea78y4acau", role: "ADMIN" }, SECRET, { expiresIn: "10m" });
const neg = await fetch(`${BASE}/${PID}/assets`, { headers: { Authorization: `Bearer ${adminTok}` } });
console.log("NON-VENDOR", neg.status);

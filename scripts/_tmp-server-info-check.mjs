// scripts/_tmp-server-info-check.mjs — READ-ONLY probe; mints a short-lived
// admin JWT in-process (never printed) and GETs the local server-info route.
import "dotenv/config";
import jwt from "jsonwebtoken";

const secret = process.env.ACCESS_TOKEN_SECRET;
if (!secret) { console.log("NO ACCESS_TOKEN_SECRET in this shell"); process.exit(1); }
const token = jwt.sign(
  { id: "cmiu7ije70003h9ea46q23qsy", role: "ADMIN" },
  secret,
  { algorithm: "HS256", expiresIn: "2m" },
);
const res = await fetch("http://127.0.0.1:5000/api/courier/hub/server-info", {
  headers: { Authorization: `Bearer ${token}` },
});
const body = await res.json().catch(() => null);
console.log("HTTP", res.status, JSON.stringify(body));

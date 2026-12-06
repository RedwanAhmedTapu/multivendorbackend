// scripts/_tmp-checkout-quote-call.mjs — READ-ONLY calls against local :5000
// Mints short-lived JWTs in memory (never printed) for existing CUSTOMER rows.
// Only touches: POST /api/cart-wish/delivery-fees (read-only quote) and
// POST /api/courier/quote (read-only). No order, no booking, no writes.
import "dotenv/config";
import jwt from "jsonwebtoken";

const SECRET = process.env.ACCESS_TOKEN_SECRET;
if (!SECRET) throw new Error("ACCESS_TOKEN_SECRET missing");

const mint = (u) =>
  jwt.sign(
    { id: u.id, role: u.role, emailorphone: u.email ?? null },
    SECRET,
    { expiresIn: "5m", algorithm: "HS256" }
  );

const users = {
  A: { id: "cmwasl1oj000hkg1riu3c5elj", role: "CUSTOMER", email: "sarderr156@gmail.com" },
  B: { id: "cmj72c9po0000o0ucd3proe4e", role: "CUSTOMER", email: null },
  ADMIN: { id: "cmiu7ije70003h9ea46q23qsy", role: "ADMIN", email: null },
};

async function post(path, body, token) {
  const res = await fetch(`http://127.0.0.1:5000/api${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  let payload;
  try { payload = await res.json(); } catch { payload = null; }
  return { status: res.status, payload };
}

const out = {};

out["A /cart-wish/delivery-fees (Gulshan)"] = await post(
  "/cart-wish/delivery-fees",
  { userAddressId: "cmwasmufu000qkg1rztj579lh", codEnabled: true },
  mint(users.A)
);

out["B /cart-wish/delivery-fees (Gulshan)"] = await post(
  "/cart-wish/delivery-fees",
  { userAddressId: "cmua1wzo90006o0s8scjg76pe", codEnabled: true },
  mint(users.B)
);

out["POST /courier/quote (Gulshan wh -> Gulshan)"] = await post(
  "/courier/quote",
  {
    vendorWarehouseLocationId: "cmtlwsnz80004o0x8lowde33y",
    customerDeliveryLocationId: "cmtlwsnz80004o0x8lowde33y",
    orderWeight: 1,
    codAmount: 0,
    warehouseId: "cmtu12l7k0001o0b81xd2dqu6",
  },
  mint(users.ADMIN)
);

out["POST /courier/quote (Gulshan wh -> Kotwali)"] = await post(
  "/courier/quote",
  {
    vendorWarehouseLocationId: "cmtlwsnz80004o0x8lowde33y",
    customerDeliveryLocationId: "cmtlwsp010009o0x8mhcqt63k",
    orderWeight: 1,
    codAmount: 0,
    warehouseId: "cmuzuzfq3000xo0n894rpgt1t",
  },
  mint(users.ADMIN)
);

console.log(JSON.stringify(out, null, 2));

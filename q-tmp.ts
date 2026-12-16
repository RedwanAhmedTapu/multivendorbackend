import { PrismaClient } from '@prisma/client';
const p = new PrismaClient();
async function main() {
  const canon = /^01[3-9]\d{8}$/;
  const badOrderAddr = await p.orderAddress.findMany({ select: { phone: true, orderId: true } });
  const badOA = badOrderAddr.filter(a => !canon.test(a.phone));
  console.log('order_addresses total', badOrderAddr.length, 'non-canonical', badOA.length);
  const oaSample = badOA.slice(0, 15).map(a => a.phone);
  console.log('samples', JSON.stringify(oaSample));

  const badUserAddr = await p.userAddress.findMany({ select: { phone: true } });
  const badUA = badUserAddr.filter(a => !canon.test(a.phone));
  console.log('user_addresses total', badUserAddr.length, 'non-canonical', badUA.length);
  console.log('ua samples', JSON.stringify(badUA.slice(0,15).map(a=>a.phone)));

  const users = await p.user.findMany({ where: { phone: { not: null } }, select: { phone: true } });
  const badU = users.filter(u => !canon.test(u.phone!));
  console.log('users with phone', users.length, 'non-canonical', badU.length);
  console.log('user samples', JSON.stringify(badU.slice(0,15).map(u=>u.phone)));

  // distribution of lengths among non-canonical order addresses
  const lenDist: Record<string, number> = {};
  for (const a of badOA) { const k = `${a.phone.length}d:${a.phone.slice(0,3)}`; lenDist[k] = (lenDist[k]??0)+1; }
  console.log('order_addr bad len/prefix dist', JSON.stringify(lenDist));
}
main().finally(() => p.$disconnect());

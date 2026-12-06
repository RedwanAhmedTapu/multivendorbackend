import { PrismaClient } from "@prisma/client";
const p = new PrismaClient();
const dec = await p.storeDecoration.findFirst({ where:{ isDefault:true }, select:{ id:true, vendorId:true, name:true } });
console.log('decoration', dec?.id, dec?.vendorId, dec?.name);
const comps = await p.decorationComponent.findMany({
  where:{ decorationId: dec!.id },
  select:{ id:true, type:true, sortOrder:true, isVisible:true, config:{ select:{ bannerImage:true, settings:true } } },
  orderBy:{ sortOrder:'asc' },
});
for (const c of comps) {
  const s = (c.config?.settings ?? {}) as any;
  const imgs: string[] = [];
  for (const [k,v] of Object.entries(s)) {
    if (typeof v === 'string' && /(https?:\/\/|vendors\/)/.test(v) && /\.(png|jpe?g|webp|gif|avif)/i.test(v)) imgs.push(`${k}=${v}`);
    if (Array.isArray(v)) v.forEach((e:any,i:number)=>{ const u = typeof e==='string'?e:e?.url; if (typeof u==='string') imgs.push(`${k}[${i}]=${u}`); });
  }
  console.log(c.type, '#'+c.sortOrder, c.isVisible?'V':'H', 'bannerImage='+(c.config?.bannerImage??'-'), imgs.length? '\n   '+imgs.join('\n   '):'');
}
await p.$disconnect();

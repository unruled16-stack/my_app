import 'dotenv/config';
import { db } from './database.js';
import { products } from './catalog.js';
await db.initialize();
for (const p of products) {
  await db.query('INSERT INTO products(id,slug,name,type,category,price_cents,badge,image,tone,description,sizes,inventory,active,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,$13) ON CONFLICT(id) DO NOTHING', [p.id,p.slug,p.name,p.type,p.category,p.priceCents,p.badge,p.image,p.tone,p.description,JSON.stringify(p.sizes),p.inventory,new Date().toISOString()]);
}
console.log(`Catalog ready (${products.length} starter items).`);
await db.close();

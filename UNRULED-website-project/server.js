import 'dotenv/config';
import Fastify from 'fastify';
import cookie from '@fastify/cookie';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import Redis from 'ioredis';
import argon2 from 'argon2';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';
import { z } from 'zod';
import { db, databaseKind } from './database.js';

const root = dirname(fileURLToPath(import.meta.url));
const COOKIE = 'unruled_session';
const SESSION_DAYS = 14;
const publicOrigin = process.env.APP_ORIGIN;
const redis = process.env.REDIS_URL ? new Redis(process.env.REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, enableReadyCheck: true }) : null;
const emailSchema = z.string().trim().email().max(254).transform(value => value.toLowerCase());
const productSchema = z.object({ slug: z.string().trim().min(2).max(100).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/), name: z.string().trim().min(2).max(150), type: z.string().trim().min(2).max(50), category: z.enum(['tops','outerwear','bottoms','accessories']), price: z.number().finite().min(0).max(100000), badge: z.string().trim().max(40).default(''), image: z.string().url().max(1000).refine(value=>new URL(value).protocol==='https:','Image URL must use HTTPS.'), tone: z.string().trim().max(60).default(''), description: z.string().trim().max(3000).default(''), sizes: z.array(z.string().trim().min(1).max(12)).max(20).default(['S','M','L','XL']), inventory: z.number().int().min(0).max(100000).default(0), active: z.boolean().default(true) });
const orderSchema = z.object({ items: z.array(z.object({ productId: z.string().min(1).max(100), size: z.string().min(1).max(12), quantity: z.number().int().min(1).max(5) })).min(1).max(20), shippingAddress: z.object({ name: z.string().trim().min(2).max(120), line1: z.string().trim().min(3).max(200), line2: z.string().trim().max(200).optional().default(''), city: z.string().trim().min(2).max(100), region: z.string().trim().min(2).max(100), postalCode: z.string().trim().min(3).max(24), country: z.string().trim().length(2) }) });
const idHash = token => createHash('sha256').update(token).digest('hex');
const serializeProduct = row => ({ id: row.id, slug: row.slug, name: row.name, type: row.type, category: row.category, price: Number(row.price_cents) / 100, badge: row.badge, image: row.image, tone: row.tone, description: row.description, sizes: JSON.parse(row.sizes || '[]'), inventory: Number(row.inventory) });

function setSessionCookie(reply, token, expires) {
  reply.setCookie(COOKIE, token, { path: '/', httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', expires, priority: 'high' });
}
async function createSession(userId, reply) {
  const token = randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + SESSION_DAYS * 86400000);
  await db.query('INSERT INTO sessions(token_hash,user_id,expires_at) VALUES($1,$2,$3)', [idHash(token), userId, expires.toISOString()]);
  setSessionCookie(reply, token, expires);
}

export async function buildApp() {
  if(process.env.NODE_ENV==='production'){
    const missing=['DATABASE_URL','REDIS_URL','APP_ORIGIN'].filter(key=>!process.env[key]);
    if(missing.length) throw new Error(`Production configuration missing: ${missing.join(', ')}`);
  }
  await db.initialize();
  const app = Fastify({ logger: { level: process.env.LOG_LEVEL || 'info' }, trustProxy: Number(process.env.TRUST_PROXY_HOPS) || false, bodyLimit: 1024 * 1024, requestTimeout: 15000, connectionTimeout: 10000, keepAliveTimeout: 5000, maxRequestsPerSocket: 1000 });
  await app.register(helmet, { contentSecurityPolicy: { directives: { defaultSrc: ["'self'"], baseUri: ["'self'"], objectSrc: ["'none'"], frameAncestors: ["'none'"], imgSrc: ["'self'", 'data:', 'https://images.unsplash.com','https://res.cloudinary.com'], styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'], fontSrc: ["'self'", 'https://fonts.gstatic.com'], scriptSrc: ["'self'"], connectSrc: ["'self'"], formAction: ["'self'"] } } });
  await app.register(cookie);
  await app.register(cors, { origin: publicOrigin ? [publicOrigin] : false, credentials: true, methods: ['GET','POST','PUT','PATCH','DELETE'] });
  await app.register(rateLimit, { global: true, max: 300, timeWindow: '1 minute', ...(redis ? { redis } : {}) });
  app.decorateRequest('user', null);

  app.decorate('requireUser', async (request, reply) => {
    const token = request.cookies[COOKIE];
    if (!token) return reply.code(401).send({ error: 'Sign in required.' });
    const rows = await db.query('SELECT u.id,u.email,u.role,s.expires_at FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=$1', [idHash(token)]);
    if (!rows.length || Date.parse(rows[0].expires_at) <= Date.now()) { reply.clearCookie(COOKIE, { path: '/' }); return reply.code(401).send({ error: 'Your session has expired.' }); }
    request.user = { id: rows[0].id, email: rows[0].email, role: rows[0].role };
  });
  const adminOnly = async (request, reply) => {
    await app.requireUser(request, reply);
    if (!reply.sent && request.user?.role !== 'admin') return reply.code(403).send({ error: 'Administrator access required.' });
  };
  const parseBody = (schema, body) => { const parsed = schema.safeParse(body); if (!parsed.success) { const error = new Error('Please check the submitted fields.'); error.statusCode = 400; error.details = parsed.error.issues.map(i => ({ field: i.path.join('.'), message: i.message })); throw error; } return parsed.data; };

  app.get('/api/health', async (_req, reply) => {
    try { await db.query('SELECT 1 AS ok'); return { status: 'ok', database: databaseKind }; }
    catch { return reply.code(503).send({ status: 'unavailable' }); }
  });

  app.get('/api/products', async (request, reply) => {
    const search = String(request.query.q || '').trim().slice(0, 80);
    const category = ['tops','outerwear','bottoms','accessories'].includes(request.query.category) ? request.query.category : null;
    let rows = await db.query(`SELECT * FROM products WHERE active=1${category ? ' AND category=$1' : ''} ORDER BY updated_at DESC LIMIT 100`, category ? [category] : []);
    if (search) rows = rows.filter(row => `${row.name} ${row.type} ${row.tone}`.toLowerCase().includes(search.toLowerCase()));
    reply.header('Cache-Control', 'public, max-age=15, stale-while-revalidate=60');
    return { products: rows.map(serializeProduct) };
  });

  app.post('/api/auth/register', { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (request, reply) => {
    const body = parseBody(z.object({ email: emailSchema, password: z.string().min(12).max(128) }), request.body);
    if (await db.query('SELECT id FROM users WHERE email=$1', [body.email]).then(r => r.length)) return reply.code(409).send({ error: 'An account with this email already exists.' });
    const id = randomUUID();
    const hash = await argon2.hash(body.password, { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 });
    await db.query('INSERT INTO users(id,email,password_hash,role,created_at) VALUES($1,$2,$3,$4,$5)', [id, body.email, hash, 'customer', new Date().toISOString()]);
    await createSession(id, reply);
    return reply.code(201).send({ user: { id, email: body.email, role: 'customer' } });
  });
  app.post('/api/auth/login', { config: { rateLimit: { max: 5, timeWindow: '15 minutes' } } }, async (request, reply) => {
    const body = parseBody(z.object({ email: emailSchema, password: z.string().min(1).max(128) }), request.body);
    const users = await db.query('SELECT id,email,password_hash,role FROM users WHERE email=$1', [body.email]);
    if (!users.length || !await argon2.verify(users[0].password_hash, body.password)) return reply.code(401).send({ error: 'Email or password is incorrect.' });
    await createSession(users[0].id, reply);
    return { user: { id: users[0].id, email: users[0].email, role: users[0].role } };
  });
  app.get('/api/auth/me', { preHandler: app.requireUser }, async request => ({ user: request.user }));
  app.post('/api/auth/logout', { preHandler: app.requireUser }, async (request, reply) => {
    await db.query('DELETE FROM sessions WHERE token_hash=$1', [idHash(request.cookies[COOKIE])]);
    reply.clearCookie(COOKIE, { path: '/' }); return { ok: true };
  });

  app.get('/api/orders', { preHandler: app.requireUser }, async request => {
    const rows = await db.query('SELECT id,status,payment_status,total_cents,created_at FROM orders WHERE user_id=$1 ORDER BY created_at DESC LIMIT 50', [request.user.id]);
    return { orders: rows.map(o => ({ id:o.id, status:o.status, paymentStatus:o.payment_status, total:Number(o.total_cents)/100, createdAt:o.created_at })) };
  });
  app.post('/api/orders', { preHandler: app.requireUser, config: { rateLimit: { max: 8, timeWindow: '1 minute' } } }, async (request, reply) => {
    const body = parseBody(orderSchema, request.body);
    const result = await db.transaction(async tx => {
      let total = 0; const lines = [];
      for (const item of body.items) {
        const rows = await tx.query('SELECT id,name,price_cents,inventory,sizes,active FROM products WHERE id=$1', [item.productId]);
        const p = rows[0];
        if (!p || !p.active || !JSON.parse(p.sizes).includes(item.size) || Number(p.inventory) < item.quantity) { const error = new Error('A selected item is unavailable.'); error.statusCode = 409; throw error; }
        total += Number(p.price_cents) * item.quantity; lines.push({ ...item, unit: Number(p.price_cents) });
      }
      const id = randomUUID(); const now = new Date().toISOString();
      await tx.query('INSERT INTO orders(id,user_id,status,payment_status,total_cents,shipping_address,created_at) VALUES($1,$2,$3,$4,$5,$6,$7)', [id, request.user.id, 'pending_payment', 'not_configured', total, JSON.stringify(body.shippingAddress), now]);
      for (const line of lines) await tx.query('INSERT INTO order_items(order_id,product_id,size,quantity,unit_price_cents) VALUES($1,$2,$3,$4,$5)', [id,line.productId,line.size,line.quantity,line.unit]);
      return { id,total:total/100,status:'pending_payment',paymentStatus:'not_configured' };
    });
    return reply.code(201).send({ order: result, message: 'Order draft saved. Payment processing must be configured before accepting orders.' });
  });

  app.post('/api/newsletter', { config: { rateLimit: { max: 5, timeWindow: '1 hour' } } }, async (request, reply) => {
    const body = parseBody(z.object({ email: emailSchema }), request.body);
    await db.query('INSERT INTO newsletter_subscribers(email,created_at) VALUES($1,$2) ON CONFLICT(email) DO NOTHING', [body.email,new Date().toISOString()]);
    return reply.code(202).send({ ok:true, message:'Subscription saved.' });
  });

  app.get('/api/admin/products', { preHandler: adminOnly }, async () => ({ products:(await db.query('SELECT * FROM products ORDER BY updated_at DESC LIMIT 500')).map(serializeProduct) }));
  app.post('/api/admin/products', { preHandler: adminOnly }, async (request, reply) => {
    const p = parseBody(productSchema, request.body); const id = randomUUID();
    await db.query('INSERT INTO products(id,slug,name,type,category,price_cents,badge,image,tone,description,sizes,inventory,active,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)', [id,p.slug,p.name,p.type,p.category,Math.round(p.price*100),p.badge,p.image,p.tone,p.description,JSON.stringify(p.sizes),p.inventory,p.active?1:0,new Date().toISOString()]);
    return reply.code(201).send({ product:{id,...p} });
  });
  app.put('/api/admin/products/:id', { preHandler: adminOnly }, async (request, reply) => {
    const p = parseBody(productSchema, request.body); const result = await db.query('UPDATE products SET slug=$1,name=$2,type=$3,category=$4,price_cents=$5,badge=$6,image=$7,tone=$8,description=$9,sizes=$10,inventory=$11,active=$12,updated_at=$13 WHERE id=$14', [p.slug,p.name,p.type,p.category,Math.round(p.price*100),p.badge,p.image,p.tone,p.description,JSON.stringify(p.sizes),p.inventory,p.active?1:0,new Date().toISOString(),request.params.id]);
    if (!result.changes) return reply.code(404).send({ error:'Product not found.' }); return { product:(await db.query('SELECT * FROM products WHERE id=$1',[request.params.id])).map(serializeProduct)[0] };
  });
  app.delete('/api/admin/products/:id', { preHandler: adminOnly }, async (request, reply) => {
    const result=await db.query('UPDATE products SET active=0,updated_at=$1 WHERE id=$2',[new Date().toISOString(),request.params.id]);
    return result.changes ? { ok:true } : reply.code(404).send({error:'Product not found.'});
  });
  app.get('/api/admin/orders', { preHandler: adminOnly }, async () => {
    const rows=await db.query('SELECT o.id,o.status,o.payment_status,o.total_cents,o.created_at,u.email FROM orders o JOIN users u ON o.user_id=u.id ORDER BY o.created_at DESC LIMIT 500');
    return { orders:rows.map(o=>({id:o.id,email:o.email,status:o.status,paymentStatus:o.payment_status,total:Number(o.total_cents)/100,createdAt:o.created_at})) };
  });
  app.patch('/api/admin/orders/:id', { preHandler: adminOnly }, async (request, reply) => {
    const body=parseBody(z.object({status:z.enum(['pending_payment','processing','shipped','delivered','cancelled'])}),request.body);
    const result=await db.query('UPDATE orders SET status=$1 WHERE id=$2',[body.status,request.params.id]);
    return result.changes ? { ok:true } : reply.code(404).send({error:'Order not found.'});
  });
  app.get('/api/admin/stats', { preHandler: adminOnly }, async () => {
    const [products,customers,orders,paid]=await Promise.all([db.query('SELECT COUNT(*) AS n FROM products WHERE active=1'),db.query("SELECT COUNT(*) AS n FROM users WHERE role='customer'"),db.query('SELECT COUNT(*) AS n FROM orders'),db.query("SELECT COALESCE(SUM(total_cents),0) AS n FROM orders WHERE payment_status='paid'")]);
    return {products:Number(products[0].n),customers:Number(customers[0].n),orders:Number(orders[0].n),paidRevenue:Number(paid[0].n)/100};
  });

  const staticFiles = { '/':'index.html', '/index.html':'index.html', '/styles.css':'styles.css', '/app.js':'app.js', '/favicon.svg':'favicon.svg', '/robots.txt':'robots.txt', '/sitemap.xml':'sitemap.xml', '/admin.html':'admin.html', '/admin.js':'admin.js' };
  app.get('/*', async (request, reply) => {
    const file=staticFiles[request.raw.url.split('?')[0]];
    if(!file) return reply.code(404).type('text/html').send('<!doctype html><title>Not found</title><h1>404 · Not found</h1><a href="/">Return to UNRULED</a>');
    const mime={'.html':'text/html; charset=utf-8','.css':'text/css; charset=utf-8','.js':'text/javascript; charset=utf-8','.svg':'image/svg+xml','.txt':'text/plain; charset=utf-8','.xml':'application/xml; charset=utf-8'};
    reply.header('Cache-Control',file.endsWith('.html')?'no-cache':'public, max-age=300');
    return reply.type(mime[file.slice(file.lastIndexOf('.'))]||'application/octet-stream').send(await readFile(join(root,file)));
  });

  app.setErrorHandler((error,request,reply)=>{
    if(error.validation) return reply.code(400).send({error:'Invalid request.'});
    const status=error.statusCode>=400&&error.statusCode<600?error.statusCode:500;
    if(status>=500) request.log.error({err:error},'Request failed');
    return reply.code(status).send({error:status===500?'An unexpected server error occurred.':error.message, ...(error.details?{details:error.details}:{})});
  });
  app.addHook('onClose', async()=>{ if(redis){await redis.quit().catch(()=>{});} await db.close(); });

  if(process.env.ADMIN_EMAIL&&process.env.ADMIN_PASSWORD){
    const email=emailSchema.parse(process.env.ADMIN_EMAIL);
    if(!(await db.query('SELECT id FROM users WHERE email=$1',[email])).length){
      const hash=await argon2.hash(process.env.ADMIN_PASSWORD,{type:argon2.argon2id,memoryCost:19456,timeCost:2,parallelism:1});
      await db.query('INSERT INTO users(id,email,password_hash,role,created_at) VALUES($1,$2,$3,$4,$5)',[randomUUID(),email,hash,'admin',new Date().toISOString()]);
      app.log.info('Created the configured initial administrator account.');
    }
  }
  return app;
}

if (process.argv[1] && process.argv[1] === fileURLToPath(import.meta.url)) {
  const app=await buildApp();
  const port=Number(process.env.PORT)||3000; const host=process.env.HOST||'0.0.0.0';
  await app.listen({port,host});
  const stop=async signal=>{app.log.info({signal},'Shutting down');await app.close();process.exit(0)};
  process.once('SIGINT',()=>stop('SIGINT')); process.once('SIGTERM',()=>stop('SIGTERM'));
}

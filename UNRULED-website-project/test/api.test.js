import { before, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { rmSync, existsSync } from 'node:fs';
process.env.DATABASE_PATH='./data/test-unruled.sqlite';
process.env.NODE_ENV='test';
delete process.env.DATABASE_URL; delete process.env.REDIS_URL; delete process.env.ADMIN_EMAIL; delete process.env.ADMIN_PASSWORD;
const { buildApp } = await import('../server.js');
const { db } = await import('../database.js');
let app, cookie, adminCookie;

before(async()=>{app=await buildApp();const {products}=await import('../catalog.js');for(const p of products)await db.query('INSERT INTO products(id,slug,name,type,category,price_cents,badge,image,tone,description,sizes,inventory,active,updated_at) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1,$13)',[p.id,p.slug,p.name,p.type,p.category,p.priceCents,p.badge,p.image,p.tone,p.description,JSON.stringify(p.sizes),p.inventory,new Date().toISOString()]);});
after(async()=>{if(app)await app.close();if(existsSync('./data/test-unruled.sqlite'))rmSync('./data/test-unruled.sqlite',{force:true});});

test('health and product catalog serve from the backend database',async()=>{
 const health=await app.inject({url:'/api/health'});assert.equal(health.statusCode,200);assert.equal(health.json().status,'ok');
 const products=await app.inject({url:'/api/products'});assert.equal(products.statusCode,200);assert.ok(Array.isArray(products.json().products));
});
test('registration, duplicate protection, login and session revocation work',async()=>{
 const created=await app.inject({method:'POST',url:'/api/auth/register',payload:{email:'customer@example.com',password:'a-long-test-password'}});
 assert.equal(created.statusCode,201);cookie=created.cookies.find(x=>x.name==='unruled_session')?.value;assert.ok(cookie);
 assert.equal((await app.inject({method:'POST',url:'/api/auth/register',payload:{email:'customer@example.com',password:'a-long-test-password'}})).statusCode,409);
 assert.equal((await app.inject({url:'/api/auth/me',cookies:{unruled_session:cookie}})).json().user.email,'customer@example.com');
 assert.equal((await app.inject({method:'POST',url:'/api/auth/logout',cookies:{unruled_session:cookie}})).statusCode,200);
 assert.equal((await app.inject({url:'/api/auth/me',cookies:{unruled_session:cookie}})).statusCode,401);
 const login=await app.inject({method:'POST',url:'/api/auth/login',payload:{email:'customer@example.com',password:'a-long-test-password'}});assert.equal(login.statusCode,200);cookie=login.cookies.find(x=>x.name==='unruled_session')?.value;
});
test('admin routes require an administrator role and support catalog operations',async()=>{
 const blocked=await app.inject({url:'/api/admin/stats',cookies:{unruled_session:cookie}});assert.equal(blocked.statusCode,403);
 const users=await db.query('SELECT id FROM users WHERE email=$1',['customer@example.com']);
 await db.query('UPDATE users SET role=$1 WHERE id=$2',['admin',users[0].id]);
 const login=await app.inject({method:'POST',url:'/api/auth/login',payload:{email:'customer@example.com',password:'a-long-test-password'}});adminCookie=login.cookies.find(x=>x.name==='unruled_session')?.value;
 const product={slug:'test-overshirt',name:'Test Overshirt',type:'OUTERWEAR',category:'outerwear',price:74.5,badge:'TEST',image:'https://images.unsplash.com/test.jpg',tone:'Olive',description:'Test product',sizes:['S','M'],inventory:12,active:true};
 const created=await app.inject({method:'POST',url:'/api/admin/products',cookies:{unruled_session:adminCookie},payload:product});assert.equal(created.statusCode,201);
 assert.equal(created.json().product.name,product.name);
 assert.equal((await app.inject({url:'/api/admin/stats',cookies:{unruled_session:adminCookie}})).statusCode,200);
});
test('authenticated customers can save a price-checked unpaid order draft',async()=>{
 const result=await app.inject({method:'POST',url:'/api/orders',cookies:{unruled_session:adminCookie},payload:{items:[{productId:'01',size:'M',quantity:2}],shippingAddress:{name:'Sample Customer',line1:'1 Test Street',city:'New York',region:'NY',postalCode:'10001',country:'US'}}});
 assert.equal(result.statusCode,201);assert.equal(result.json().order.total,116);assert.equal(result.json().order.paymentStatus,'not_configured');
 const orders=await app.inject({url:'/api/orders',cookies:{unruled_session:adminCookie}});assert.equal(orders.json().orders.length,1);
});
test('newsletter is idempotent and order creation needs authentication',async()=>{
 assert.equal((await app.inject({method:'POST',url:'/api/newsletter',payload:{email:'reader@example.com'}})).statusCode,202);
 assert.equal((await app.inject({method:'POST',url:'/api/newsletter',payload:{email:'reader@example.com'}})).statusCode,202);
 assert.equal((await app.inject({method:'POST',url:'/api/orders',payload:{items:[]}})).statusCode,401);
});

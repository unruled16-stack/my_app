import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import pg from 'pg';
const { Pool } = pg;

const schema = `
CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, password_hash TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'customer', created_at TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS sessions_user_idx ON sessions(user_id);
CREATE INDEX IF NOT EXISTS sessions_expiry_idx ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS products (id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE, name TEXT NOT NULL, type TEXT NOT NULL, category TEXT NOT NULL, price_cents INTEGER NOT NULL CHECK(price_cents >= 0), badge TEXT NOT NULL DEFAULT '', image TEXT NOT NULL, tone TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', sizes TEXT NOT NULL DEFAULT '[]', inventory INTEGER NOT NULL DEFAULT 0 CHECK(inventory >= 0), active INTEGER NOT NULL DEFAULT 1, updated_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS products_active_category_idx ON products(active, category);
CREATE TABLE IF NOT EXISTS orders (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id), status TEXT NOT NULL, payment_status TEXT NOT NULL, total_cents INTEGER NOT NULL, shipping_address TEXT NOT NULL, payment_reference TEXT, created_at TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS orders_user_created_idx ON orders(user_id, created_at);
CREATE INDEX IF NOT EXISTS orders_status_created_idx ON orders(status, created_at);
CREATE TABLE IF NOT EXISTS order_items (order_id TEXT NOT NULL REFERENCES orders(id) ON DELETE CASCADE, product_id TEXT NOT NULL REFERENCES products(id), size TEXT NOT NULL, quantity INTEGER NOT NULL CHECK(quantity > 0), unit_price_cents INTEGER NOT NULL, PRIMARY KEY(order_id, product_id, size));
CREATE TABLE IF NOT EXISTS newsletter_subscribers (email TEXT PRIMARY KEY, created_at TEXT NOT NULL);
`;

class SqliteDatabase {
  constructor(file) {
    const filename = resolve(file || './data/unruled.sqlite');
    mkdirSync(dirname(filename), { recursive: true });
    this.db = new DatabaseSync(filename);
    this.db.exec('PRAGMA foreign_keys = ON; PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  }
  async initialize() { this.db.exec(schema); }
  async query(sql, params = []) {
    const statement = this.db.prepare(sql.replace(/\$(\d+)/g, '?'));
    if (/^\s*(SELECT|PRAGMA|WITH)\b/i.test(sql)) return statement.all(...params);
    return statement.run(...params);
  }
  async transaction(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = await work(this); this.db.exec('COMMIT'); return result; }
    catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }
  async close() { this.db.close(); }
}

class PostgresDatabase {
  constructor(connectionString) {
    const remote = !/localhost|127\.0\.0\.1/.test(connectionString);
    this.pool = new Pool({ connectionString, max: Math.max(2, Number(process.env.DB_POOL_SIZE) || 12), idleTimeoutMillis: 30000, connectionTimeoutMillis: 5000, keepAlive: true, ...(remote ? { ssl: { rejectUnauthorized: true } } : {}) });
    this.pool.on('error', error => console.error('PostgreSQL idle client error:', error.message));
  }
  async initialize() { for (const statement of schema.split(';').map(s => s.trim()).filter(Boolean)) await this.pool.query(statement); }
  async query(sql, params = []) { const result = await this.pool.query(sql, params); return /^\s*(SELECT|WITH)\b/i.test(sql) ? result.rows : { changes: result.rowCount, rows: result.rows }; }
  async transaction(work) {
    const client = await this.pool.connect();
    const tx = { query: async (sql, params = []) => { const result = await client.query(sql, params); return /^\s*(SELECT|WITH)\b/i.test(sql) ? result.rows : { changes: result.rowCount, rows: result.rows }; } };
    try { await client.query('BEGIN'); const result = await work(tx); await client.query('COMMIT'); return result; }
    catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
  }
  async close() { await this.pool.end(); }
}

export const db = process.env.DATABASE_URL
  ? new PostgresDatabase(process.env.DATABASE_URL)
  : new SqliteDatabase(process.env.DATABASE_PATH || './data/unruled.sqlite');
export const databaseKind = process.env.DATABASE_URL ? 'postgres' : 'sqlite';


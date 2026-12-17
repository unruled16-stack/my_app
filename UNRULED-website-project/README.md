# UNRULED — commerce starter

An editorial, responsive storefront and a Fastify commerce API. The front end is plain browser JavaScript with local bag and wishlist state. The API provides catalog reads, account registration/login/logout, server side customer sessions, order drafts, newsletter subscriptions, and protected administrator endpoints for catalog, inventory, orders, and sales counts.

## Run it locally

Requires Node.js 22 or newer.

```sh
npm install
npm run seed
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). The server initializes a local SQLite database at `data/unruled.sqlite`; the seed command adds the sample catalog. Keep the development server running while the browser is open. The admin page is at `/admin.html`.

To create the first admin, add `ADMIN_EMAIL` and a unique, long `ADMIN_PASSWORD` to a local `.env` file before starting the server. The initial admin is created only if that email does not already exist. Do not commit `.env`.

## Services and production configuration

Set `DATABASE_URL` to PostgreSQL in production. The API uses a small per-process connection pool, so set `DB_POOL_SIZE` to fit the database limit after multiplying by the number of app instances. Configure `REDIS_URL` for shared rate limits across instances. Use managed PostgreSQL with connection pooling, a shared Redis deployment, object storage/CDN for catalog images, TLS, backups, and monitoring. The Node service is stateless apart from the database and can scale horizontally. Product responses are briefly cacheable; use a CDN for campaign assets and static content.

The code is designed to support horizontal scale, but it has **not** been load tested for 100,000 simultaneous users. Capacity depends on the target request rate, app instance size/count, database tier, connection pool, cache hit rate, and image CDN. Establish a workload profile and run staged load tests against the chosen production services before launch. A large number of open browser sessions is not the same thing as 100,000 requests per second.

## Launch dependencies still needed

- A payment provider account and secrets/webhook signing key. Until connected, checkout is intentionally disabled and the API only saves unpaid order drafts.
- An email provider for password reset messages, order confirmations, and newsletter delivery. Newsletter addresses currently save to the database; no email is sent.
- PostgreSQL, Redis, image storage, production domain, and deployment credentials. Local account registration/login and admin authorization are implemented; password recovery and address book are not yet implemented.
- Product photos and policies approved for the brand. Catalog images and fonts currently load from Unsplash and Google Fonts.

## API overview

`GET /api/health`, `GET /api/products`, `POST /api/auth/register`, `POST /api/auth/login`, `GET /api/auth/me`, `POST /api/auth/logout`, `GET/POST /api/orders`, and `POST /api/newsletter`. Admin-only routes under `/api/admin` manage products and order status and report statistics. Sessions use random opaque tokens in HttpOnly, Secure-in-production, SameSite=Strict cookies; only token hashes are stored. Passwords use Argon2id. Admin roles cannot be self-assigned during registration.

Run `npm test` for the API smoke and authorization tests.

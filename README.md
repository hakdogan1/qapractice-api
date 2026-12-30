# qapractice-api

Practice shop for API and database tests: Node.js, TypeScript, Express 5 and a real PostgreSQL database.
It runs on your computer. `ONLINE=true` prepares it for the internet. All people and orders are invented.

## Start

You need [Docker Desktop](https://www.docker.com/products/docker-desktop/) and Git.

```bash
cp .env.example .env          # .env.example ==> .env: the connections for your tests
docker compose up -d --wait   # database, tables, demo data and the API
```

The API is on http://localhost:4000/api/v1 and its docs on http://localhost:4000/docs.
The database is on `127.0.0.1:5433`. Its passwords are in `.env.example`: they are public and only for practice.

| Command | What it does |
|---|---|
| `docker compose up -d --wait` | Starts everything. The first start also creates the tables and the demo data |
| `docker compose down` | Stops everything. Your data stays |
| `docker compose down -v` | Stops everything and deletes the data. The next start creates it new |
| `docker compose up -d --wait --build` | Starts a new version of the API after `git pull` |

If the tables or the demo data changed (`db/`), run `docker compose down -v` first.
To test the API, the database and the pages with Playwright, use
[playwright-automation-framework](https://github.com/hakdogan1/playwright-automation-framework).

## Commands for development

They need Node.js 22.18 or newer and `npm ci`.

| Command | What it does |
|---|---|
| `npm start` | The API without Docker. It uses `.env`. Stop the one in Docker first: `docker compose stop api` |
| `npm run db:setup` | Another way: creates the database in a PostgreSQL container that you already have (`DB_CONTAINER`, normally `qa-postgres18`), with random passwords. It writes a new `.env` |
| `npm run db:reset` | Puts the default data back |
| `npm run openapi -- <file>` | Writes the OpenAPI file, for the copy on the website |
| `npm run db:remote -- --ca <file>` | Creates the tables in an empty online database, see "Online mode" |
| `npm test` | Runs the tests against throwaway containers, not against your data |

## Sign in

- `Bearer qa-training-token`: role qa
- `Bearer admin-training-token`: role admin
- Or `POST /api/v1/sessions` with the email of a default user and the password `Practice123!`

## Database

Nine tables: `users`, `addresses`, `categories`, `products`, `orders`, `order_items`, `payments`, `reviews`, `audit_log`.
The API shows ids with a prefix: `u-1001` is `users.id = 1001`, `ord-7001` is `orders.id = 7001`.

| User | Rights | Password |
|---|---|---|
| `qapractice_writer` | SELECT, INSERT, UPDATE, DELETE: practice by hand | `WRITER_URL` in `.env` |
| `qapractice_reader` | SELECT: automated tests | `READER_URL` in `.env` |

From your computer use host `127.0.0.1` and the port in `.env`.

## Practice

- `POST /api/v1/sql` (admin token) runs your own SQL as `qapractice_writer`: at most 200 rows and 5 seconds.
  The tokens are public, so on the internet always use the online mode below.
- `GET /api/v1/orders/{id}/rows` shows the saved rows of an order and the query that read them.
- `GET /api/v1/orders/{id}/cancel-rows` shows status, payment and the stock before and after an order was cancelled.
- `POST /api/v1/orders?practiceBug=total-zero` or `saved-twice` saves a wrong order on purpose.
- `PATCH /api/v1/orders/{id}?practiceBug=stock-lost` or `refund-missing` cancels an order with a mistake on purpose.
  `GET /api/v1/orders/{id}?practiceBug=old-status` shows a cancelled order as created. The saved data stays right.
- `practiceBug=wrong-answer` gives an answer that is not as documented, for the tasks "Find the bug". It works for
  `GET /users/{id}`, `PUT /users/{id}`, `POST /orders`, `DELETE /sessions/current` and `GET /reports/export`.

## Reset

On your computer the default data comes back 60 minutes after the **last** change, also after changes made in pgAdmin.
Online it comes back 60 minutes after the **first** change, see [Online mode](#online-mode).
The API must be running for this. `POST /api/v1/reset` with the admin token does it at once.
Change the time with `RESET_AFTER_MINUTES` in `.env`.

## Online mode

Live as a Node.js app in cPanel. A new version is unpacked over the old one by hand; see the steps below.

`npm run db:remote -- --ca <certificate>` creates the tables in a new, empty Supabase project and writes the values below to
`.env.online`. It asks for the connection string of the **session pooler** (port 5432). A database with other tables is refused.
Turn the Data API of the project off: only this API needs the tables.

These lines belong in the environment of the server, not in the local `.env`:

| Name | Value |
|---|---|
| `ONLINE` | `true` |
| `DATABASE_URL` | the user `qapractice_api` |
| `READER_URL` | the user `qapractice_reader`, runs the SQL of visitors |
| `DATABASE_CA_FILE` | the certificate of the database, a file in this folder. The connection is always encrypted |
| `PUBLIC_URL` | the https address of the API |
| `TRUST_PROXY` | number of proxies before the API, normally `1`. Check it: a wrong number gives all visitors one shared limit |

Hosting with "Setup Node.js App" in cPanel (Node 24):

1. `npm run package` writes `hosting.zip`. It holds no passwords.
2. Unpack it in a folder that is **not** the document root of the domain, for example `qapractice-api`.
3. Create the application: this folder as root, `app.cjs` as startup file, mode Production, and the values above as environment variables.
4. Press "Run NPM Install", then restart the application.

What changes:

- `POST /sql` can only read: one SELECT for each request, at most 2 MB, 3 at the same time.
- 120 requests a minute for each visitor (`REQUESTS_PER_MINUTE`), 30 for SQL, 10 for sign in, and ten times 120 for all together. Then 429 with `Retry-After`.
- At most 6000 rows in all tables (`MAX_ROWS`). Then 503 until the next reset.
- The default data comes back 60 minutes after the **first** change. `POST /reset` works once in 5 minutes (`RESET_PAUSE_MINUTES`).
- All visitors share the same data.

## License

[MIT](LICENSE). Swagger UI in `vendor/swagger-ui` has its own license (Apache 2.0).

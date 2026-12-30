// The same API with ONLINE=true: public tokens, so limits and read-only SQL protect the data.
import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import pg from "pg";

Object.assign(process.env, { ONLINE: "true", PUBLIC_URL: "https://api.example.com/", RESET_AFTER_MINUTES: "60" });
delete process.env.ALLOWED_ORIGINS;
const { createApp } = await import("../src/app.ts");
const { config } = await import("../src/config.ts");
const { toApiError } = await import("../src/errors.ts");
const { pool } = await import("../src/db.ts");
const { clearLimits } = await import("../src/limits.ts");
const { resetData, resetIfDue } = await import("../src/reset.ts");

const ADMIN = "admin-training-token";
const writer = new pg.Pool({ connectionString: process.env.WRITER_URL });
const server = createApp().listen(0, "127.0.0.1");
let base = "";

before(async () => { if (!server.listening) await once(server, "listening"); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
beforeEach(async () => {
  Object.assign(config, { requestsPerMinute: 1000, maxRows: 6000, resetPauseMinutes: 0 });
  await resetData();
  clearLimits();
});
after(async () => {
  server.close();
  server.closeAllConnections();
  await Promise.all([pool.end(), writer.end()]);
});

async function call(method: string, path: string, token?: string, body?: unknown, ip = "203.0.113.1") {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { "x-forwarded-for": ip, ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const content = await response.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, headers: response.headers, body: (content ? JSON.parse(content) : null) as any };
}
const run = (sql: string, ip?: string) => call("POST", "/sql", ADMIN, { sql }, ip);
const count = async (table: string) => (await writer.query(`SELECT count(*)::int n FROM ${table}`)).rows[0].n as number;

test("the API says that it is online and gives its public address", async () => {
  assert.equal((await call("GET", "/health")).body.mode, "online");
  const spec = await (await fetch(`${base}/openapi.json`)).json() as { servers: { url: string }[] };
  assert.equal(spec.servers[0]!.url, "https://api.example.com/api/v1");
  const allowed = async (origin: string) => (await fetch(`${base}/api/v1/health`, { headers: { origin } })).headers.get("access-control-allow-origin");
  assert.equal(await allowed("https://qapractice.hakdogan.com"), "https://qapractice.hakdogan.com");
  assert.equal(await allowed("http://localhost:3200"), null);
});

test("each visitor has a limit, other visitors are not disturbed", async () => {
  config.requestsPerMinute = 3;
  const first = await call("GET", "/health");
  assert.deepEqual([first.headers.get("x-ratelimit-limit"), first.headers.get("x-ratelimit-remaining")], ["3", "2"]);
  await call("GET", "/health");
  await call("GET", "/health");
  const over = await call("GET", "/health");
  assert.deepEqual([over.status, over.body.error], [429, "too_many_requests"]);
  const wait = Number(over.headers.get("retry-after"));
  assert.ok(wait >= 1 && wait <= 60, `Retry-After ${wait}`);
  assert.equal((await call("GET", "/health", undefined, undefined, "203.0.113.2")).status, 200);
  // Only the last address comes from the proxy. A visitor can invent the others.
  assert.equal((await call("GET", "/health", undefined, undefined, "198.51.100.9, 203.0.113.1")).status, 429);
  // One IPv6 network is one visitor.
  for (const end of ["1", "2", "3"]) assert.equal((await call("GET", "/health", undefined, undefined, `2001:db8:1:2::${end}`)).status, 200);
  assert.equal((await call("GET", "/health", undefined, undefined, "2001:db8:1:2:aaaa::4")).status, 429);
  assert.equal((await call("GET", "/health", undefined, undefined, "2001:db8:1:3::1")).status, 200);
});

test("all visitors together have a limit, sign in has a lower one", async () => {
  const wrong = () => call("POST", "/sessions", undefined, { email: "apitestaccount@mail.hakdogan.com", password: "wrong" });
  for (let i = 0; i < 10; i++) assert.equal((await wrong()).status, 401);
  assert.equal((await wrong()).status, 429);
  assert.equal((await call("GET", "/health")).status, 200);

  clearLimits();
  config.requestsPerMinute = 1;
  for (let i = 1; i <= 10; i++) assert.equal((await call("GET", "/health", undefined, undefined, `203.0.113.${i}`)).status, 200);
  assert.equal((await call("GET", "/health", undefined, undefined, "203.0.113.11")).status, 429);
});

test("SQL can read", async () => {
  const good = await run("-- comment\nWITH a AS (SELECT price FROM products WHERE sku = 'PW-01') SELECT price FROM a;");
  assert.deepEqual([good.status, good.body.results[0].rows, good.body.rolledBack], [200, [["149.00"]], false]);
  for (const sql of ["(SELECT 1)", "/* x */ TABLE categories", "VALUES (1)", "EXPLAIN SELECT 1", "SHOW timezone"]) assert.equal((await run(sql)).status, 200, sql);
  assert.deepEqual((await run("-- only a comment")).body.results, []);
  const typo = await run("SELECT *\nFROM userz");
  assert.deepEqual([typo.status, typo.body.details.line], [400, 2]);
});

test("SQL cannot change anything", async () => {
  const users = await count("users");
  const attacks = [
    "DELETE FROM reviews", "UPDATE products SET price = 1", "DROP TABLE users", "SET TRANSACTION READ WRITE", "COMMIT",
    "ALTER ROLE qapractice_reader PASSWORD 'x'", "DO $$ BEGIN DELETE FROM reviews; END $$", "CREATE TEMP TABLE t (id int)", "COPY users TO STDOUT",
    "SELECT 1; DELETE FROM reviews", "SELECT 1; COMMIT; ALTER ROLE qapractice_reader PASSWORD 'x'",
    "WITH gone AS (DELETE FROM reviews RETURNING 1) SELECT * FROM gone", "EXPLAIN ANALYZE DELETE FROM reviews",
    "SELECT * INTO copy FROM users", "SELECT * FROM users FOR UPDATE", "SELECT internal.reset_data()", "SELECT nextval('users_id_seq')",
    "SELECT set_config('transaction_read_only', 'off', false)", "SELECT pg_read_file('/etc/passwd')", "SELECT * FROM pg_authid",
  ];
  const reviews = await count("reviews");
  for (const [i, sql] of attacks.entries()) assert.equal((await run(sql, `203.0.113.${i}`)).status, 400, sql);
  assert.deepEqual([await count("users"), await count("reviews")], [users, reviews]);
  assert.equal((await run("SELECT 1", "203.0.113.99")).status, 200, "the reader can still connect");
  assert.equal((await call("GET", "/health")).body.nextResetAt, null, "nothing was changed");
});

test("SQL cannot block the server", async () => {
  assert.match((await run("SELECT pg_sleep(20), set_config('statement_timeout', '0', false)")).body.message, /longer than 5 seconds/);
  assert.match((await run("SELECT repeat('x', 300000000)")).body.message, /too large/);
  assert.match((await run("SELECT repeat('x', 1000) FROM generate_series(1, 100000)")).body.message, /too large/);
  const many = await Promise.all(Array.from({ length: 6 }, () => run("SELECT pg_sleep(1)")));
  assert.deepEqual(many.map((answer) => answer.status).sort(), [200, 200, 200, 503, 503, 503]);
  assert.equal((await run("SELECT 1")).status, 200, "the places are free again");
});

test("a full database can be read and reset, but not filled", async () => {
  const person = (n: number) => ({ email: `new${n}@example.com`, firstName: "New", lastName: "Person" });
  assert.equal((await call("POST", "/users", ADMIN, person(1))).status, 201);
  config.maxRows = 100;
  const full = await call("POST", "/users", ADMIN, person(2));
  assert.deepEqual([full.status, full.body.message], [503, "The practice database is full. Reset the data and try again"]);
  assert.equal((await call("PATCH", "/users/u-1040", ADMIN, { firstName: "X" })).status, 503);
  assert.equal((await call("GET", "/users", ADMIN)).status, 200);
  assert.equal((await run("SELECT 1")).status, 200);
  assert.equal((await call("POST", "/reset", ADMIN)).status, 200);
});

test("the default data leaves room for visitors", async () => {
  const { rows: [{ total }] } = await pool.query(`SELECT (SELECT count(*) FROM users) + (SELECT count(*) FROM addresses) + (SELECT count(*) FROM products) +
    (SELECT count(*) FROM orders) + (SELECT count(*) FROM order_items) + (SELECT count(*) FROM payments) + (SELECT count(*) FROM reviews) + (SELECT count(*) FROM audit_log) AS total`);
  assert.ok(total < 2000, `default rows: ${total}`);
});

test("a reset needs a pause", async () => {
  config.resetPauseMinutes = 5;
  await call("PATCH", "/users/u-1040", ADMIN, { firstName: "Changed" });
  const early = await call("POST", "/reset", ADMIN);
  assert.equal(early.status, 429);
  assert.ok(Number(early.headers.get("retry-after")) > 290);
  assert.equal((await writer.query("SELECT 1 FROM users WHERE first_name = 'Changed'")).rowCount, 1);
  config.resetPauseMinutes = 0;
  assert.equal((await call("POST", "/reset", ADMIN)).status, 200);
});

test("the default data comes back 60 minutes after the first change", async () => {
  await call("PATCH", "/users/u-1040", ADMIN, { firstName: "One" });
  const first = (await call("GET", "/health")).body.nextResetAt;
  await call("PATCH", "/users/u-1040", ADMIN, { firstName: "Two" });
  assert.equal((await call("GET", "/health")).body.nextResetAt, first, "a later change does not move the time");
  assert.equal(await resetIfDue(), false);
});

test("nobody can break the practice tokens for the others", async () => {
  assert.equal((await call("PUT", "/users/u-1002", ADMIN, { role: "admin" })).status, 200);
  const { email } = (await call("GET", "/users/u-1002", ADMIN)).body;
  const { token } = (await call("POST", "/sessions", undefined, { email, password: "Practice123!" })).body;
  for (const id of ["u-1000", "u-1001"]) assert.equal((await call("DELETE", `/users/${id}`, token)).status, 409);
  assert.equal((await call("GET", "/audit-log", ADMIN)).status, 200);
});

test("a database that cannot be reached gives 503 with a reason, never a password", () => {
  for (const code of ["ECONNREFUSED", "ETIMEDOUT", "EHOSTUNREACH", "ENOTFOUND", "28P01", "XX000", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_VERIFY_LEAF_SIGNATURE"]) {
    const { status, body } = toApiError(Object.assign(new Error("secret text"), { code }));
    assert.equal(status, 503, code);
    assert.deepEqual(body.details, { code });
    assert.ok(!JSON.stringify(body).includes("secret"));
  }
  assert.equal(toApiError(new Error("timeout expired while trying to connect")).status, 503);
  assert.equal(toApiError(new TypeError("a mistake in the code")).status, 500);
});

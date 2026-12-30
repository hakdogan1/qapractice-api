import assert from "node:assert/strict";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, test } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { createApp, routes } from "../src/app.ts";
import { pool } from "../src/db.ts";
import { answerSchema } from "../src/models.ts";
import { buildOpenApi } from "../src/openapi.ts";
import { resetData, resetIfDue } from "../src/reset.ts";

const reader = new pg.Pool({ connectionString: process.env.READER_URL });
const writer = new pg.Pool({ connectionString: process.env.WRITER_URL });
const server = createApp().listen(0, "127.0.0.1");
let base = "";

before(async () => { if (!server.listening) await once(server, "listening"); base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; });
beforeEach(resetData);
after(async () => {
  server.close();
  server.closeAllConnections();
  await Promise.all([pool.end(), reader.end(), writer.end()]);
});

const QA = "qa-training-token";
const ADMIN = "admin-training-token";

// Every answer in every test is compared with the docs: status, fields and types.
const documented = buildOpenApi(routes).paths as Record<string, Record<string, { responses: Record<string, unknown> }>>;
const seen = new Set<string>();
function matchesDocs(method: string, path: string, status: number, body: unknown) {
  const parts = path.split("?")[0]!.split("/");
  const matches = (template: string) => template.split("/").length === parts.length &&
    template.split("/").every((part, i) => part.startsWith("{") || part === parts[i]);
  const candidates = routes.filter((r) => r.method === method.toLowerCase() && matches(r.path));
  const route = candidates.find((r) => !r.path.endsWith("}")) ?? candidates[0];
  assert.ok(route, `${method} ${path} is documented`);
  assert.ok(documented[route.path]![route.method]!.responses[status], `${route.id} documents ${status}`);
  if (status !== route.status) return;
  seen.add(route.id);
  if (route.answer && route.answer !== "text/csv") answerSchema(route.answer).parse(body);
  if (!route.answer) assert.equal(body, "");
}

async function call(method: string, path: string, token?: string, body?: unknown, raw = false) {
  const response = await fetch(`${base}/api/v1${path}`, {
    method,
    headers: { ...(token && { authorization: `Bearer ${token}` }), ...(body !== undefined && { "content-type": "application/json" }) },
    body: body === undefined ? undefined : raw ? String(body) : JSON.stringify(body),
  });
  const content = await response.text();
  const json = response.headers.get("content-type")?.includes("json");
  if (path !== "/nothing" && !path.includes("%E0")) matchesDocs(method, path, response.status, json ? JSON.parse(content) : content);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return { status: response.status, headers: response.headers, body: (json ? JSON.parse(content) : content) as any };
}
const sql = async (text: string, values: unknown[] = []) => (await reader.query(text, values)).rows;
const signIn = async (email: string, password = "Practice123!") => (await call("POST", "/sessions", undefined, { email, password })).body.token as string;
const order = (extra: object = {}) => ({ sku: "QA-COURSE-01", quantity: 1, paymentToken: "tok_training_visa", ...extra });

test("default data is complete and consistent", async () => {
  const [counts] = await sql(`SELECT (SELECT count(*)::int FROM users) users, (SELECT count(*)::int FROM products) products,
    (SELECT count(*)::int FROM orders) orders, (SELECT min(id) FROM users) first_user, (SELECT min(id) FROM orders) first_order`);
  assert.deepEqual(counts, { users: 50, products: 40, orders: 200, first_user: 1000, first_order: 7001 });
  const zero = async (query: string) => assert.equal((await sql(query)).length, 0, query);
  await zero("SELECT o.id FROM orders o LEFT JOIN order_items i ON i.order_id = o.id GROUP BY o.id HAVING o.total IS DISTINCT FROM sum(i.quantity * i.unit_price)");
  await zero("SELECT o.id FROM orders o LEFT JOIN payments p ON p.order_id = o.id AND p.status <> 'failed' GROUP BY o.id HAVING count(p.id) <> 1");
  await zero("SELECT o.id FROM orders o JOIN users u ON u.id = o.user_id WHERE o.created_at < u.created_at");
  await zero("SELECT id FROM orders WHERE created_at > '2026-12-01'");
  const some = async (query: string) => { const n = (await sql(query)).length; assert.ok(n > 0, query); return n; };
  assert.equal(await some("SELECT u.id FROM users u LEFT JOIN orders o ON o.user_id = u.id WHERE o.id IS NULL"), 11);
  assert.equal(await some("SELECT p.id FROM products p LEFT JOIN order_items i ON i.product_id = p.id WHERE i.product_id IS NULL"), 4);
  await some("SELECT id FROM users WHERE phone IS NULL");
  await some("SELECT order_id FROM payments GROUP BY order_id HAVING count(*) > 1");
  await some("SELECT 1 FROM order_items i JOIN products p ON p.id = i.product_id WHERE i.unit_price <> p.price");
  await some("SELECT id FROM reviews WHERE comment IS NULL");
  for (let size = 1; size <= 3; size++) await some(`SELECT order_id FROM order_items GROUP BY order_id HAVING count(*) = ${size}`);
  for (const status of ["created", "paid", "shipped", "delivered", "cancelled"]) await some(`SELECT id FROM orders WHERE status = '${status}'`);
});

test("the contract of the site's Swagger page is kept", async () => {
  const user = await call("GET", "/users/u-1001", QA);
  assert.equal(user.status, 200);
  assert.deepEqual([user.body.id, user.body.email, user.body.role, user.body.isActive], ["u-1001", "alex@hakdogan.com", "qa", true]);
  assert.equal(new Date(user.body.lastLogin).toISOString(), "2026-05-02T21:18:00.000Z");
  const created = await call("POST", "/orders", QA, order());
  assert.equal(created.status, 201);
  assert.deepEqual([created.body.orderId, created.body.status, created.body.total, created.body.currency], ["ord-7201", "created", 149, "USD"]);
  assert.equal(created.headers.get("location"), "/api/v1/orders/ord-7201");
  const role = await call("PUT", "/users/u-1001", ADMIN, { role: "admin" });
  assert.deepEqual([role.status, role.body.role, role.body.updatedBy], [200, "admin", "admin@hakdogan.com"]);
  assert.equal((await call("DELETE", "/users/u-1040", QA)).status, 403, "the qa token keeps its role");
  assert.equal((await call("GET", "/reports/export?format=csv", QA)).status, 202);
  assert.equal((await call("DELETE", "/sessions/current", QA)).status, 204);
});

test("user: create, change, switch off, delete", async () => {
  const person = { email: "New.Person@Example.com", firstName: "New", lastName: "Person", password: "Practice123!" };
  const created = await call("POST", "/users", ADMIN, person);
  assert.deepEqual([created.status, created.body.id, created.body.email], [201, "u-1050", "new.person@example.com"]);
  assert.ok(!("password" in created.body) && !JSON.stringify(created.body).includes("scrypt"));
  assert.equal((await sql("SELECT 1 FROM users WHERE id = 1050")).length, 1);
  assert.equal((await call("POST", "/users", ADMIN, person)).status, 409);

  const token = await signIn(person.email);
  assert.equal((await call("GET", "/users/u-1050", token)).status, 200);
  assert.equal((await call("GET", "/users/u-1001", token)).status, 403);
  const changed = await call("PATCH", "/users/u-1050", ADMIN, { status: "inactive", phone: "+49 30 123456" });
  assert.deepEqual([changed.body.isActive, changed.body.phone, changed.body.firstName], [false, "+49 30 123456", "New"]);
  assert.equal((await call("GET", "/users/u-1050", token)).status, 401);
  assert.equal((await call("POST", "/sessions", undefined, person)).status, 400, "unknown fields are refused");
  assert.equal((await call("POST", "/sessions", undefined, { email: person.email, password: person.password })).status, 403);

  assert.equal((await call("DELETE", "/users/u-1050", ADMIN)).status, 204);
  assert.equal((await call("GET", "/users/u-1050", ADMIN)).status, 404);
  assert.equal((await sql("SELECT 1 FROM users WHERE id = 1050")).length, 0);
  assert.deepEqual((await sql("SELECT action FROM audit_log WHERE entity_id = 1050 ORDER BY id")).map((r) => r.action),
    ["user.created", "user.updated", "user.deleted"]);
  assert.equal((await call("DELETE", "/users/u-1001", ADMIN)).status, 409);
  assert.equal((await call("DELETE", "/users/u-1000", ADMIN)).status, 409);
  assert.equal((await call("DELETE", "/users/u-1041", ADMIN)).status, 204);
  assert.equal((await sql("SELECT 1 FROM addresses WHERE user_id = 1041")).length, 0);
});

test("lists: filter, sort, pages", async () => {
  const first = (await call("GET", "/users?limit=20", QA)).body;
  assert.deepEqual([first.data.length, first.total, first.totalPages], [20, 50, 3]);
  const last = (await call("GET", "/users?limit=20&page=3", QA)).body;
  assert.equal(last.data.length, 10);
  assert.equal((await call("GET", "/users?search=mia%20sch", QA)).body.data[0].id, "u-1002");
  assert.equal((await call("GET", "/users?search=%25", QA)).body.total, 0);
  const cheap = (await call("GET", "/products?maxPrice=20&inStock=true&sort=-price&limit=100")).body.data;
  const prices = cheap.map((p: { price: number }) => p.price);
  assert.ok(prices.length > 3 && prices.every((p: number) => p <= 20));
  assert.deepEqual(prices, [...prices].sort((a, b) => b - a));
  const day = (await call("GET", "/orders?from=2026-03-01&to=2026-03-31&limit=100", QA)).body;
  const [{ n }] = await sql("SELECT count(*)::int n FROM orders WHERE to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM') = '2026-03'");
  assert.equal(day.total, n);
  const categories = (await call("GET", "/categories")).body.data;
  assert.deepEqual(categories.find((c: { name: string }) => c.name === "Gift Cards"), { id: 4, name: "Gift Cards", parent: null, productCount: 0 });
});

test("order: stock, payment, status steps, cancel", async () => {
  const stock = async (sku: string) => (await sql("SELECT stock FROM products WHERE sku = $1", [sku]))[0].stock;
  const created = await call("POST", "/orders", QA, { items: [{ sku: "BK-01", quantity: 2 }, { sku: "ST-01", quantity: 1 }], userId: "u-1002", paymentToken: "tok_training_paypal" });
  assert.deepEqual([created.status, created.body.total, created.body.userId, created.body.items.length], [201, 79.7, "u-1002", 2]);
  assert.equal(await stock("BK-01"), 78);
  const path = `/orders/${created.body.orderId}`;
  assert.equal((await call("PATCH", path, QA, { status: "delivered" })).status, 409);
  assert.equal((await call("PATCH", path, QA, { status: "paid" })).body.payments[0].status, "captured");
  const cancelled = await call("PATCH", path, QA, { status: "cancelled" });
  assert.deepEqual([cancelled.body.status, cancelled.body.payments[0].status], ["cancelled", "refunded"]);
  assert.equal(await stock("BK-01"), 80);

  const declined = await call("POST", "/orders", QA, order({ paymentToken: "tok_training_declined" }));
  assert.deepEqual([declined.status, declined.body.error], [402, "payment_failed"]);
  assert.equal((await call("POST", "/orders", QA, order({ sku: "BK-04" }))).status, 409);
  assert.equal((await call("POST", "/orders", QA, order({ sku: "DK-08" }))).status, 409);
  assert.equal((await call("POST", "/orders", QA, order({ sku: "NO-01" }))).status, 404);
  assert.equal((await call("POST", "/orders", QA, order({ userId: "u-1004" }))).status, 409, "inactive user");
  assert.equal((await sql("SELECT count(*)::int n FROM orders"))[0].n, 201);

  const race = await Promise.all(Array.from({ length: 6 }, () => call("POST", "/orders", QA, order({ sku: "DK-07" }))));
  assert.deepEqual(race.map((r) => r.status).sort(), [201, 201, 409, 409, 409, 409]);
  assert.equal(await stock("DK-07"), 0);
});

test("customers see only their own orders", async () => {
  const token = await signIn("apitestaccount@mail.hakdogan.com");
  const own = (await call("GET", "/orders?limit=100", token)).body;
  assert.ok(own.total > 0 && own.data.every((o: { userId: string }) => o.userId === "u-1002"));
  const [other] = await sql("SELECT id FROM orders WHERE user_id = 1001 LIMIT 1");
  assert.equal((await call("GET", `/orders/ord-${other.id}`, token)).status, 404);
  assert.equal((await call("GET", "/orders?userId=u-1001", token)).status, 403);
  assert.equal((await call("POST", "/orders", token, order({ userId: "u-1001" }))).status, 403);
  assert.equal((await call("GET", "/users", token)).status, 403);
  const mine = (await call("POST", "/orders", token, order())).body;
  assert.equal((await call("PATCH", `/orders/${mine.orderId}`, token, { status: "paid" })).status, 403);
  assert.equal((await call("PATCH", `/orders/${mine.orderId}`, token, { status: "cancelled" })).status, 200);
  assert.equal((await call("DELETE", "/sessions/current", token)).status, 204);
  assert.equal((await call("GET", "/orders", token)).status, 401);
});

test("products, addresses and reviews", async () => {
  const book = { sku: "BK-99", name: "My Test Book", category: "Books", price: 19.9, stock: 10 };
  assert.equal((await call("POST", "/products", ADMIN, book)).status, 201);
  assert.equal((await call("POST", "/products", ADMIN, book)).status, 409);
  assert.equal((await call("POST", "/products", ADMIN, { ...book, sku: "BK-98", category: "Nope" })).status, 400);
  assert.equal((await call("PATCH", "/products/BK-99", ADMIN, { price: 25.5 })).body.price, 25.5);
  assert.equal((await call("DELETE", "/products/BK-99", ADMIN)).status, 204);
  assert.equal((await call("DELETE", "/products/PW-01", ADMIN)).status, 409);

  const address = await call("POST", "/users/u-1001/addresses", QA, { type: "billing", street: "Main Street 1", city: "Berlin", postalCode: "10115", country: "DE" });
  assert.equal(address.status, 201);
  assert.equal((await call("DELETE", `/users/u-1002/addresses/${address.body.id}`, QA)).status, 404);
  assert.equal((await call("DELETE", `/users/u-1001/addresses/${address.body.id}`, QA)).status, 204);

  const [open] = await sql(`SELECT u.email, p.sku FROM orders o JOIN order_items i ON i.order_id = o.id JOIN products p ON p.id = i.product_id
    JOIN users u ON u.id = o.user_id LEFT JOIN reviews r ON r.user_id = u.id AND r.product_id = p.id
    WHERE o.status = 'delivered' AND r.id IS NULL AND u.status = 'active' ORDER BY o.id LIMIT 1`);
  const token = await signIn(open.email);
  assert.equal((await call("POST", `/products/${open.sku}/reviews`, token, { rating: 5 })).status, 201);
  assert.equal((await call("POST", `/products/${open.sku}/reviews`, token, { rating: 5 })).status, 409);
  assert.equal((await call("POST", "/products/BK-09/reviews", token, { rating: 5 })).status, 403);
  assert.ok((await call("GET", `/products/${open.sku}/reviews`)).body.averageRating >= 1);
});

test("report export becomes a file with all orders", async () => {
  const { body } = await call("GET", "/reports/export?format=csv", QA);
  assert.equal((await call("GET", `/reports/${body.jobId}/file`, QA)).status, 409);
  await sleep(2100);
  assert.equal((await call("GET", `/reports/${body.jobId}`, QA)).body.status, "ready");
  const file = await call("GET", `/reports/${body.jobId}/file`, QA);
  assert.match(file.headers.get("content-type")!, /text\/csv/);
  assert.equal(file.body.trim().split("\n").length, 201);
});

test("wrong requests get the right error", async () => {
  assert.equal((await call("GET", "/users/u-1001")).status, 401);
  assert.equal((await call("GET", "/users/u-1001", "constructor")).status, 401);
  assert.equal((await call("DELETE", "/users/u-1040", QA)).status, 403);
  for (const id of ["u-9999", "1001", "u-abc", "u-99999999999"]) assert.equal((await call("GET", `/users/${id}`, QA)).status, 404, id);
  assert.equal((await call("GET", "/nothing")).status, 404);

  // Not with call(): a method that does not exist is not in the documentation.
  const wrongMethod = await fetch(`${base}/api/v1/orders`, { method: "DELETE" });
  assert.equal(wrongMethod.status, 405);
  assert.equal(((await wrongMethod.json()) as { error: string }).error, "method_not_allowed");
  assert.equal(wrongMethod.headers.get("allow"), "GET, HEAD, POST");
  assert.equal((await call("GET", "/products/%E0%A4%A")).status, 400);
  assert.equal((await call("POST", "/orders", QA, "{broken", true)).status, 400);
  assert.equal((await call("POST", "/orders", QA)).status, 400);
  for (const bad of [{ quantity: 0 }, { quantity: 1.5 }, { quantity: "1" }, { quantity: 11 }, { extra: 1 }, { paymentToken: "x" }, { items: [{ sku: "PW-01", quantity: 1 }] }])
    assert.equal((await call("POST", "/orders", QA, order(bad))).status, 400, JSON.stringify(bad));
  const invalid = await call("POST", "/users", ADMIN, { email: "no", firstName: "", lastName: "X" });
  assert.deepEqual(invalid.body.details.map((d: { field: string }) => d.field).sort(), ["email", "firstName"]);
  for (const query of ["limit=0", "limit=101", "page=x", "sort=password_hash", "foo=1"]) assert.equal((await call("GET", `/users?${query}`, QA)).status, 400, query);
  assert.equal((await call("GET", "/orders?from=2026-02-31", QA)).status, 400);
  assert.equal((await call("GET", "/reports/export", QA)).status, 400);
});

test("database users have only their own rights", async () => {
  await assert.rejects(reader.query("DELETE FROM reviews"), /permission denied/);
  await assert.rejects(reader.query("SELECT internal.reset_data()"), /permission denied/);
  await assert.rejects(writer.query("DROP TABLE reviews"), /must be owner/);
  await assert.rejects(writer.query("CREATE TABLE mine (id int)"), /permission denied/);
  assert.equal((await writer.query("UPDATE products SET price = 1 WHERE sku = 'PW-01'")).rowCount, 1);
});

test("reset: by request, and by itself after the last change", async () => {
  assert.equal((await call("GET", "/health")).body.nextResetAt, null);
  assert.equal((await call("POST", "/reset", QA)).status, 403);
  await call("DELETE", "/users/u-1041", ADMIN);
  assert.notEqual((await call("GET", "/health")).body.nextResetAt, null);
  const token = await signIn("apitestaccount@mail.hakdogan.com");
  assert.equal((await call("POST", "/reset", ADMIN)).status, 200);
  assert.equal((await call("GET", "/users/u-1041", QA)).status, 200);
  assert.equal((await call("GET", "/orders", token)).status, 401);

  await writer.query("DELETE FROM reviews");
  assert.equal(await resetIfDue(), false, "60 minutes are not over");
  assert.equal((await sql("SELECT 1 FROM reviews LIMIT 1")).length, 0);
  const { config } = await import("../src/config.ts");
  config.resetAfterMinutes = 0.001;
  await sleep(150);
  assert.equal(await resetIfDue(), true);
  assert.ok((await sql("SELECT 1 FROM reviews")).length > 20);
  assert.equal(await resetIfDue(), false, "nothing changed since the reset");
  config.resetAfterMinutes = 60;
});

test("mistakes on purpose are visible only in the tables", async () => {
  const good = (await call("POST", "/orders", QA, order({ quantity: 2 }))).body;
  const rowsOf = async (id: string) => (await call("GET", `/orders/${id}/rows`, QA)).body.rows;
  assert.deepEqual(await rowsOf(good.orderId), [{ id: 7201, email: "alex@hakdogan.com", sku: "QA-COURSE-01", quantity: 2, total: 298, status: "created" }]);

  const zero = (await call("POST", "/orders?practiceBug=total-zero", QA, order({ quantity: 2 }))).body;
  assert.equal(zero.total, 298);
  assert.equal((await call("GET", `/orders/${zero.orderId}`, QA)).body.total, 298);
  assert.deepEqual((await rowsOf(zero.orderId)).map((r: { total: number }) => r.total), [0]);

  const twice = (await call("POST", "/orders?practiceBug=saved-twice", QA, order())).body;
  const saved = await call("GET", `/orders/${twice.orderId}/rows`, QA);
  assert.equal(saved.body.rows.length, 2);
  assert.equal((await reader.query(saved.body.sql)).rowCount, 2, "the shown SQL runs as it is");
  assert.equal((await call("POST", "/orders?practiceBug=other", QA, order())).status, 400);
});

test("cancel: status, refund and stock are right in the tables", async () => {
  const stock = async (sku: string) => (await sql("SELECT stock FROM products WHERE sku = $1", [sku]))[0].stock;
  const start = [await stock("BK-01"), await stock("ST-01")];
  const { orderId } = (await call("POST", "/orders", QA, { items: [{ sku: "BK-01", quantity: 2 }, { sku: "ST-01", quantity: 1 }], paymentToken: "tok_training_visa" })).body;
  const id = Number(orderId.replace("ord-", ""));
  const rowsOf = async () => (await call("GET", `/orders/${orderId}/cancel-rows`, QA)).body.rows;
  const base = { id, amount: 79.7 };
  assert.deepEqual(await rowsOf(), [
    { ...base, status: "created", payment: "authorized", sku: "BK-01", quantity: 2, stock_before: null, stock_after: null },
    { ...base, status: "created", payment: "authorized", sku: "ST-01", quantity: 1, stock_before: null, stock_after: null },
  ]);

  assert.equal((await call("PATCH", `/orders/${orderId}`, QA, { status: "cancelled" })).status, 200);
  const cancelled = await call("GET", `/orders/${orderId}/cancel-rows`, QA);
  assert.deepEqual(cancelled.body.rows, [
    { ...base, status: "cancelled", payment: "refunded", sku: "BK-01", quantity: 2, stock_before: start[0] - 2, stock_after: start[0] },
    { ...base, status: "cancelled", payment: "refunded", sku: "ST-01", quantity: 1, stock_before: start[1] - 1, stock_after: start[1] },
  ]);
  assert.equal((await reader.query(cancelled.body.sql)).rowCount, 2, "the shown SQL runs as it is");

  const again = await call("PATCH", `/orders/${orderId}`, QA, { status: "cancelled" });
  assert.deepEqual([again.status, again.body.message], [409, "An order cannot go from cancelled to cancelled"]);
  assert.deepEqual([await stock("BK-01"), await stock("ST-01")], start, "the stock comes back only once");

  const token = await signIn("apitestaccount@mail.hakdogan.com");
  assert.equal((await call("GET", `/orders/${orderId}/cancel-rows`, token)).status, 403);
  assert.equal((await call("GET", "/orders/ord-99999/cancel-rows", QA)).status, 404);
  const old = (await sql("SELECT id FROM orders WHERE status = 'cancelled' AND id < 7201 LIMIT 1"))[0].id;
  const [row] = (await call("GET", `/orders/ord-${old}/cancel-rows`, QA)).body.rows;
  assert.deepEqual([row.status, row.payment, row.stock_before], ["cancelled", "refunded", null], "the default orders have no stock in the log");
});

test("cancel with a mistake on purpose: only the chosen value is wrong", async () => {
  const stock = async () => (await sql("SELECT stock FROM products WHERE sku = 'QA-COURSE-01'"))[0].stock;
  const create = async () => (await call("POST", "/orders", QA, order({ quantity: 2 }))).body.orderId as string;
  const cancel = async (id: string, query = "") => {
    const { status, body } = await call("PATCH", `/orders/${id}${query}`, QA, { status: "cancelled" });
    assert.deepEqual([status, body.status, body.payments[0].status], [200, "cancelled", "refunded"], `the answer looks right: ${query}`);
    const [row] = (await call("GET", `/orders/${id}/cancel-rows`, QA)).body.rows;
    return [row.status, row.payment, row.stock_after - row.stock_before];
  };
  const start = await stock();

  const old = await create();
  assert.equal((await call("GET", `/orders/${old}?practiceBug=old-status`, QA)).body.status, "created");
  assert.deepEqual(await cancel(old), ["cancelled", "refunded", 2]);
  assert.equal((await call("GET", `/orders/${old}?practiceBug=old-status`, QA)).body.status, "created");
  assert.equal((await call("GET", `/orders/${old}`, QA)).body.status, "cancelled");

  const refund = await create();
  assert.deepEqual(await cancel(refund, "?practiceBug=refund-missing"), ["cancelled", "authorized", 2]);
  assert.equal((await call("GET", `/orders/${refund}`, QA)).body.payments[0].status, "authorized");
  const paid = await create();
  assert.equal((await call("PATCH", `/orders/${paid}`, QA, { status: "paid" })).status, 200);
  assert.deepEqual(await cancel(paid, "?practiceBug=refund-missing"), ["cancelled", "captured", 2]);
  assert.equal(await stock(), start);

  assert.deepEqual(await cancel(await create(), "?practiceBug=stock-lost"), ["cancelled", "refunded", 0]);
  assert.equal(await stock(), start - 2);

  const last = await create();
  assert.equal((await call("PATCH", `/orders/${last}?practiceBug=stock-lost`, QA, { status: "paid" })).status, 400);
  assert.equal((await call("PATCH", `/orders/${last}?practiceBug=other`, QA, { status: "cancelled" })).status, 400);
  assert.equal((await call("GET", `/orders/${last}?practiceBug=other`, QA)).status, 400);
  assert.equal((await call("GET", `/orders/${last}`, QA)).body.status, "created", "a refused request changes nothing");
});

test("wrong answers on purpose: only the answer is wrong, only when asked", async () => {
  // Not with call(): it would report that the answer does not match the docs.
  const wrong = async (method: string, path: string, token: string, body?: unknown) => {
    const start = Date.now();
    const response = await fetch(`${base}/api/v1${path}${path.includes("?") ? "&" : "?"}practiceBug=wrong-answer`, {
      method, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: response.status, headers: response.headers, body: await response.json(), ms: Date.now() - start };
  };
  const right = (await call("GET", "/users/u-1001", QA)).body;
  const { lastLogin, ...rest } = right;
  assert.ok(lastLogin);
  const user = await wrong("GET", "/users/u-1001", QA);
  assert.deepEqual([user.status, user.body], [200, { ...rest, isActive: "true" }]);

  const created = await wrong("POST", "/orders", QA, order({ quantity: 2 }));
  assert.deepEqual([created.status, created.body.total, created.headers.get("location")], [200, "298.00", "/api/v1/orders/ord-7201"]);
  assert.deepEqual((await sql("SELECT id, total FROM orders WHERE id > 7200")), [{ id: 7201, total: 298 }]);

  const role = await wrong("PUT", "/users/u-1048", ADMIN, { role: "qa" });
  assert.deepEqual([role.status, Object.keys(role.body)], [200, ["id", "role", "updatedAt"]]);
  assert.equal((await call("GET", "/users/u-1048", ADMIN)).body.role, "qa");

  const token = await signIn("apitestaccount@mail.hakdogan.com");
  const session = await wrong("DELETE", "/sessions/current", token);
  assert.deepEqual([session.status, session.body.message], [401, "The token was rejected"]);
  assert.equal((await call("DELETE", "/sessions/current", token)).status, 204, "the token was valid all the time");

  const slow = await wrong("GET", "/reports/export?format=csv", QA);
  assert.deepEqual([slow.status, slow.body.status, slow.ms > 1700], [202, "queued", true]);
  assert.equal((await call("GET", "/users/u-1001?practiceBug=other", QA)).status, 400);
});

test("an open transaction in an SQL tool gives 503, not a hanging request", async () => {
  const client = await writer.connect();
  try {
    await client.query("BEGIN; UPDATE users SET first_name = 'X' WHERE id = 1001");
    assert.equal((await call("GET", "/users/u-1001", QA)).body.firstName, "Alex");
    assert.equal((await call("POST", "/users", ADMIN, { email: "a@example.com", firstName: "A", lastName: "B" })).status, 201);
    assert.equal((await call("POST", "/reset", ADMIN)).status, 503);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
});

test("own SQL: results, errors, transactions and limits", async () => {
  const run = (text: string, token = ADMIN) => call("POST", "/sql", token, { sql: text });
  const joined = await run("SELECT u.id, u.phone, p.price FROM users u, products p WHERE u.id = 1005 AND p.sku = 'PW-01'; SELECT 1 AS one WHERE false");
  assert.deepEqual(joined.body.results.map((r: { columns: string[]; rows: unknown[] }) => [r.columns, r.rows]),
    [[["id", "phone", "price"], [["1005", null, "149.00"]]], [["one"], []]]);
  const many = (await run("SELECT * FROM generate_series(1, 100000)")).body.results[0];
  assert.deepEqual([many.rows.length, many.rowCount, many.truncated], [200, 100000, true]);

  const typo = await run("SELECT *\nFORM users");
  assert.deepEqual([typo.status, typo.body.details.line, typo.body.details.code], [400, 2, "42601"]);
  assert.equal((await run("SELECT emial FROM users")).body.details.hint, 'Perhaps you meant to reference the column "users.email".');
  assert.equal((await run("DROP TABLE reviews")).body.details.code, "42501");
  assert.equal((await run("SELECT * FROM pg_authid")).body.details.code, "42501");
  assert.equal((await run("COPY users FROM STDIN")).status, 400);
  assert.equal((await run("DELETE FROM users WHERE id = 1001")).body.details.code, "23503");
  assert.match((await run("SELECT pg_sleep(20)")).body.message, /longer than 5 seconds/);
  assert.equal((await run("  ")).status, 400);
  assert.deepEqual((await run("-- only a comment")).body.results, []);
  assert.equal((await run("SELECT 1", QA)).status, 403);

  const count = async () => (await sql("SELECT count(*)::int n FROM reviews"))[0].n;
  const before = await count();
  assert.equal((await run("BEGIN; DELETE FROM reviews; ROLLBACK")).body.rolledBack, false);
  assert.equal((await run("BEGIN; DELETE FROM reviews")).body.rolledBack, true);
  assert.equal(await count(), before);
  const deleted = (await run("DELETE FROM reviews WHERE rating = 1")).body.results[0];
  assert.deepEqual([deleted.command, deleted.rowCount, deleted.truncated], ["DELETE", before - await count(), false]);
  assert.notEqual((await call("GET", "/health")).body.nextResetAt, null);
});

test("the remaining addresses answer as documented", async () => {
  assert.equal((await call("GET", "/users/u-1001/addresses", QA)).body.data.length, 1);
  assert.equal((await call("GET", "/products/PW-01")).body.price, 149);
  assert.equal((await call("GET", "/orders/ord-7001", QA)).body.orderId, "ord-7001");
  assert.ok((await call("GET", "/audit-log?limit=100", ADMIN)).body.total > 40);
  assert.deepEqual(routes.map((r) => r.id).filter((id) => !seen.has(id)), [], "every operation was tested with success");
});

test("docs describe every address and only known sites may call from a browser", async () => {
  const spec = await (await fetch(`${base}/openapi.json`)).json() as { paths: Record<string, object> };
  assert.equal(Object.values(spec.paths).flatMap((p) => Object.keys(p)).length, routes.length);
  assert.equal((await fetch(`${base}/docs/swagger-ui-bundle.js`)).status, 200);
  const from = async (origin: string) => (await fetch(`${base}/api/v1/health`, { headers: { origin } })).headers.get("access-control-allow-origin");
  assert.equal(await from("http://localhost:3200"), "http://localhost:3200");
  assert.equal(await from("https://evil.example"), null);
  // A page may send its own headers and read all answer headers.
  const preflight = await fetch(`${base}/api/v1/products`, { method: "OPTIONS", headers: { origin: "http://localhost:3200", "access-control-request-method": "GET", "access-control-request-headers": "x-trace" } });
  assert.match(preflight.headers.get("access-control-allow-headers") ?? "", /x-trace/i);
  assert.equal((await fetch(`${base}/api/v1/health`, { headers: { origin: "http://localhost:3200" } })).headers.get("access-control-expose-headers"), "*");
});

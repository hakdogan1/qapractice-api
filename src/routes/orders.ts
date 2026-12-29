import { z } from "zod";
import type { CurrentUser } from "../auth.ts";
import { audit, one, page, pool, rows, transaction, Where, type Db, type Row } from "../db.ts";
import { ApiError, notFound } from "../errors.ts";
import { apiId, dbId, orderBy, paging, route, WRONG_ANSWER } from "../route.ts";

const status = z.enum(["created", "paid", "shipped", "delivered", "cancelled"]);
type Status = z.infer<typeof status>;

const NEXT: Record<Status, Status[]> = {
  created: ["paid", "cancelled"],
  paid: ["shipped", "cancelled"],
  shipped: ["delivered"],
  delivered: [],
  cancelled: [],
};

const SORT = { createdAt: "o.created_at", total: "o.total" };
const quantity = z.int().min(1).max(10);
const sku = z.string().min(1).max(30);

const toOrder = (row: Row) => ({
  orderId: apiId("order", row.id), userId: apiId("user", row.user_id), status: row.status,
  total: row.total, currency: row.currency, createdAt: row.created_at, updatedAt: row.updated_at,
});

/** An order of someone else is "not found" for a customer, so ids cannot be guessed. */
async function visibleOrder(db: Db, id: number, user: CurrentUser, lock = "") {
  const order = await one(db, `SELECT * FROM orders WHERE id = $1 ${lock}`, [id]);
  if (!order || (user.role === "customer" && order.user_id !== user.id)) throw notFound("Order");
  return order;
}

async function fullOrder(db: Db, order: Row) {
  const items = await rows(db,
    `SELECT p.sku, p.name, i.quantity, i.unit_price AS "unitPrice", i.quantity * i.unit_price AS "lineTotal"
     FROM order_items i JOIN products p ON p.id = i.product_id WHERE i.order_id = $1 ORDER BY p.id`, [order.id]);
  const payments = await rows(db,
    `SELECT id, amount, method, status, created_at AS "createdAt" FROM payments WHERE order_id = $1 ORDER BY id`, [order.id]);
  // The total of one order is added up from its items.
  const total = Number(items.reduce((sum, item) => sum + item.lineTotal, 0).toFixed(2));
  return { ...toOrder(order), total, items, payments };
}

const ROWS_SQL = `SELECT o.id, u.email, p.sku, i.quantity,
       o.total, o.status
FROM orders o
JOIN users u ON u.id = o.user_id
JOIN order_items i ON i.order_id = o.id
JOIN products p ON p.id = i.product_id
WHERE (o.user_id, o.created_at) = (
  SELECT user_id, created_at
  FROM orders
  WHERE id = $1
)
ORDER BY o.id, p.id;`;

const CANCEL_SQL = `SELECT o.id, o.status, y.status AS payment, y.amount,
       p.sku, i.quantity,
       (l.details -> p.sku ->> 'before')::int AS stock_before,
       (l.details -> p.sku ->> 'after')::int AS stock_after
FROM orders o
JOIN payments y ON y.order_id = o.id AND y.status <> 'failed'
JOIN order_items i ON i.order_id = o.id
JOIN products p ON p.id = i.product_id
LEFT JOIN audit_log l ON l.entity_id = o.id AND l.action = 'order.cancelled'
WHERE o.id = $1
ORDER BY p.id;`;

/** The stock of every product of an order. The rows stay locked, so another order cannot change the numbers. */
const lockedStock = (db: Db, orderId: number) => rows(db,
  "SELECT id, sku, stock FROM products WHERE id IN (SELECT product_id FROM order_items WHERE order_id = $1) ORDER BY id FOR UPDATE", [orderId]);

const METHODS: Record<string, string> = {
  tok_training_visa: "visa", tok_training_mastercard: "mastercard", tok_training_paypal: "paypal",
};

const orderBody = z.strictObject({
  sku: sku.optional(),
  quantity: quantity.optional(),
  items: z.array(z.strictObject({ sku, quantity })).min(1).max(20).optional(),
  userId: z.string().optional(),
  paymentToken: z.enum(["tok_training_visa", "tok_training_mastercard", "tok_training_paypal", "tok_training_declined"]),
}).superRefine((body, context) => {
  const single = body.sku !== undefined || body.quantity !== undefined;
  if (single === (body.items !== undefined)) context.addIssue({ code: "custom", message: "Send sku and quantity, or items" });
  if (single && body.sku === undefined) context.addIssue({ code: "custom", path: ["sku"], message: "Required" });
  if (single && body.quantity === undefined) context.addIssue({ code: "custom", path: ["quantity"], message: "Required" });
  if (body.items && new Set(body.items.map((item) => item.sku)).size < body.items.length)
    context.addIssue({ code: "custom", path: ["items"], message: "Each sku can appear only once" });
});

export const orderRoutes = [
  route({
    id: "list-orders", method: "get", path: "/orders", tag: "orders", access: "user", status: 200, answer: "OrderSummary[page]", errors: [403, 404],
    summary: "List orders", description: "Customers get only their own orders. `from` and `to` are days in UTC, both included.",
    query: z.strictObject({
      ...paging,
      userId: z.string().optional(),
      status: status.optional(),
      from: z.iso.date().optional(),
      to: z.iso.date().optional(),
      sort: z.enum(["createdAt", "-createdAt", "total", "-total"]).default("-createdAt"),
    }),
    async handle({ query, user }) {
      const wanted = query.userId === undefined ? undefined : dbId("user", query.userId);
      if (user.role === "customer" && wanted !== undefined && wanted !== user.id)
        throw new ApiError(403, "Customers can only see their own data");
      const where = new Where()
        .add("o.user_id = ?", user.role === "customer" ? user.id : wanted)
        .add("o.status = ?", query.status)
        .add("o.created_at >= ?::date::timestamp AT TIME ZONE 'UTC'", query.from)
        .add("o.created_at < (?::date + 1)::timestamp AT TIME ZONE 'UTC'", query.to);
      const result = await page({ ...query, select: "o.*", from: "orders o", where, orderBy: orderBy(query.sort, SORT, "o.id") });
      return { ...result, data: result.data.map(toOrder) };
    },
  }),
  route({
    id: "get-order", method: "get", path: "/orders/{id}", tag: "orders", access: "user", status: 200, answer: "Order", errors: [404],
    summary: "Get order with items and payments",
    description: "With `practiceBug` a cancelled order still has the status created in the answer, for practice. The saved data stays right.",
    query: z.strictObject({ practiceBug: z.enum(["old-status"]).optional() }),
    async handle({ req, query, user }) {
      const order = await fullOrder(pool, await visibleOrder(pool, dbId("order", req.params.id), user));
      return query.practiceBug && order.status === "cancelled" ? { ...order, status: "created" } : order;
    },
  }),
  route({
    id: "get-order-rows", method: "get", path: "/orders/{id}/rows", tag: "orders", access: "staff", status: 200, answer: "OrderRows", errors: [404],
    summary: "Read an order directly from the tables",
    description:
      "Runs one SELECT and gives the SQL and its rows, without any change. It also finds other orders that were saved " +
      "for the same user at the same moment. You can run the same SQL in pgAdmin.",
    async handle({ req, user }) {
      const { id } = await visibleOrder(pool, dbId("order", req.params.id), user);
      const sql = ROWS_SQL.replace("$1", String(id));
      return { sql, rows: await rows(pool, sql) };
    },
  }),
  route({
    id: "get-cancel-rows", method: "get", path: "/orders/{id}/cancel-rows", tag: "orders", access: "staff", status: 200, answer: "OrderRows", errors: [404],
    summary: "Read status, payment and stock of an order from the tables",
    description:
      "Runs one SELECT and gives the SQL and its rows, without any change. `stock_before` and `stock_after` are the stock right " +
      "before and after the order was cancelled, from `audit_log`. They are null while the order is not cancelled.",
    async handle({ req, user }) {
      const { id } = await visibleOrder(pool, dbId("order", req.params.id), user);
      const sql = CANCEL_SQL.replace("$1", String(id));
      return { sql, rows: await rows(pool, sql) };
    },
  }),
  route({
    id: "create-order", method: "post", path: "/orders", tag: "orders", access: "user", status: 201, answer: "Order", errors: [402, 403, 404, 409],
    summary: "Create order",
    description:
      "Send `sku` and `quantity`, or `items` for more products. The price always comes from the database. " +
      "With `tok_training_declined` the payment fails (402) and nothing is saved. Too little stock gives 409. " +
      "Only qa and admin can send `userId`. " +
      "With `practiceBug` the API makes a mistake on purpose, for practice.",
    query: z.strictObject({ practiceBug: z.enum(["total-zero", "saved-twice", WRONG_ANSWER]).optional() }),
    body: orderBody,
    example: { sku: "QA-COURSE-01", quantity: 1, paymentToken: "tok_training_visa" },
    async handle({ query, body, user, res }) {
      const buyer = body.userId === undefined ? user.id : dbId("user", body.userId);
      if (user.role === "customer" && buyer !== user.id) throw new ApiError(403, "Customers can only order for themselves");
      const items = body.items ?? [{ sku: body.sku!, quantity: body.quantity! }];

      const order = await transaction(async (db) => {
        const buyerRow = await one(db, "SELECT status FROM users WHERE id = $1 FOR KEY SHARE", [buyer]);
        if (!buyerRow) throw notFound("User");
        if (buyerRow.status !== "active") throw new ApiError(409, "This user is inactive and cannot order");

        // Locked in id order, so two orders at the same time cannot sell the same last piece.
        const products = await rows(db,
          "SELECT id, sku, price, stock, is_active FROM products WHERE sku = ANY($1) ORDER BY id FOR UPDATE", [items.map((item) => item.sku)]);
        const lines = items.map((item) => {
          const product = products.find((candidate) => candidate.sku === item.sku);
          if (!product) throw notFound(`Product ${item.sku}`);
          if (!product.is_active) throw new ApiError(409, `${item.sku} is not for sale any more`);
          if (product.stock < item.quantity) throw new ApiError(409, `Not enough stock for ${item.sku}`, { available: product.stock });
          return { id: product.id as number, price: product.price as number, quantity: item.quantity };
        });
        if (body.paymentToken === "tok_training_declined") throw new ApiError(402, "The payment was declined");

        const { id } = (await one(db, "INSERT INTO orders (user_id, total) VALUES ($1, 0) RETURNING id", [buyer]))!;
        for (const line of lines) {
          await db.query("INSERT INTO order_items (order_id, product_id, quantity, unit_price) VALUES ($1, $2, $3, $4)",
            [id, line.id, line.quantity, line.price]);
          await db.query("UPDATE products SET stock = stock - $2, updated_at = now() WHERE id = $1", [line.id, line.quantity]);
        }
        const saved = (await one(db,
          "UPDATE orders SET total = (SELECT sum(quantity * unit_price) FROM order_items WHERE order_id = $1) WHERE id = $1 RETURNING *", [id]))!;
        await db.query("INSERT INTO payments (order_id, amount, method, status) VALUES ($1, $2, $3, 'authorized')",
          [id, saved.total, METHODS[body.paymentToken]]);
        await audit(db, user.id, "order.created", id, { total: saved.total });

        // Mistakes on purpose: the answer looks right, only the tables are wrong.
        if (query.practiceBug === "total-zero") await db.query("UPDATE orders SET total = 0 WHERE id = $1", [id]);
        if (query.practiceBug === "saved-twice") {
          await db.query(
            `WITH copy AS (INSERT INTO orders (user_id, total) SELECT user_id, total FROM orders WHERE id = $1 RETURNING id)
             INSERT INTO order_items (order_id, product_id, quantity, unit_price)
             SELECT copy.id, i.product_id, i.quantity, i.unit_price FROM copy, order_items i WHERE i.order_id = $1`, [id]);
        }
        return fullOrder(db, saved);
      });
      res.location(`/api/v1/orders/${order.orderId}`);
      if (query.practiceBug === WRONG_ANSWER) return void res.status(200).json({ ...order, total: order.total.toFixed(2) });
      return order;
    },
  }),
  route({
    id: "patch-order", method: "patch", path: "/orders/{id}", tag: "orders", access: "user", status: 200, answer: "Order", errors: [403, 404, 409],
    summary: "Change the status of an order",
    description:
      "created → paid → shipped → delivered. Only created and paid orders can be cancelled; the stock comes back. " +
      "Customers can only cancel their own order. A step that is not allowed gives 409. " +
      "With `practiceBug` a cancelled order is saved with a mistake on purpose, for practice.",
    query: z.strictObject({ practiceBug: z.enum(["stock-lost", "refund-missing"]).optional() }),
    body: z.strictObject({ status }), example: { status: "paid" },
    async handle({ req, query, body, user }) {
      if (query.practiceBug && body.status !== "cancelled") throw new ApiError(400, "practiceBug works only with the status cancelled");
      return transaction(async (db) => {
        const order = await visibleOrder(db, dbId("order", req.params.id), user, "FOR UPDATE");
        if (user.role === "customer" && body.status !== "cancelled") throw new ApiError(403, "Customers can only cancel an order");
        if (!NEXT[order.status as Status].includes(body.status))
          throw new ApiError(409, `An order cannot go from ${order.status} to ${body.status}`);

        if (body.status === "paid") {
          await db.query("UPDATE payments SET status = 'captured' WHERE order_id = $1 AND status = 'authorized'", [order.id]);
        }
        const stock: Record<string, { before: number; after: number }> = {};
        if (body.status === "cancelled") {
          await db.query("UPDATE payments SET status = 'refunded' WHERE order_id = $1 AND status IN ('authorized', 'captured')", [order.id]);
          const before = await lockedStock(db, order.id);
          // Mistake on purpose: nothing comes back.
          if (query.practiceBug !== "stock-lost") await db.query(
            "UPDATE products p SET stock = p.stock + i.quantity, updated_at = now() FROM order_items i WHERE i.order_id = $1 AND i.product_id = p.id", [order.id]);
          const after = await lockedStock(db, order.id);
          before.forEach((product, i) => { stock[product.sku] = { before: product.stock, after: after[i]!.stock }; });
        }
        const saved = await one(db, "UPDATE orders SET status = $2, updated_at = now() WHERE id = $1 RETURNING *", [order.id, body.status]);
        await audit(db, user.id, `order.${body.status}`, order.id, stock);
        const answer = await fullOrder(db, saved!);
        // Mistake on purpose: the answer says refunded, but the payment is as before.
        if (query.practiceBug === "refund-missing") {
          await db.query("UPDATE payments SET status = $2 WHERE order_id = $1 AND status = 'refunded'",
            [order.id, order.status === "paid" ? "captured" : "authorized"]);
        }
        return answer;
      });
    },
  }),
];

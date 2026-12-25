import { z } from "zod";
import { audit, one, page, pool, rows, transaction, Where, type Db, type Row } from "../db.ts";
import { ApiError, notFound } from "../errors.ts";
import { apiId, orderBy, paging, route, text } from "../route.ts";

const price = z.number().min(0).max(100_000).refine((value) => Number(value.toFixed(2)) === value, "At most 2 decimal places");
const fields = {
  name: text(120),
  category: text(80),
  price,
  stock: z.int().min(0).max(1_000_000),
  isActive: z.boolean(),
};

const SELECT = "p.id, p.sku, p.name, c.name AS category, p.price, p.stock, p.is_active, p.created_at, p.updated_at";
const FROM = "products p JOIN categories c ON c.id = p.category_id";
const SORT = { name: "p.name", price: "p.price", stock: "p.stock" };

const toProduct = (row: Row) => ({
  sku: row.sku, name: row.name, category: row.category, price: row.price, currency: "USD",
  stock: row.stock, isActive: row.is_active, createdAt: row.created_at, updatedAt: row.updated_at,
});

async function bySku(db: Db, sku: unknown) {
  const row = await one(db, `SELECT ${SELECT} FROM ${FROM} WHERE p.sku = $1`, [String(sku)]);
  if (!row) throw notFound("Product");
  return row;
}

async function categoryId(db: Db, name: string): Promise<number> {
  const row = await one(db, "SELECT id FROM categories WHERE name = $1", [name]);
  if (!row) throw new ApiError(400, "Request parameters are invalid", [{ in: "body", field: "category", message: "This category does not exist" }]);
  return row.id;
}

const flag = z.enum(["true", "false"]).transform((value) => value === "true");

export const productRoutes = [
  route({
    id: "list-categories", method: "get", path: "/categories", tag: "products", access: "public", status: 200, answer: "Category[]",
    summary: "List categories", description: "`productCount` counts only the products directly in the category.",
    handle: async () => ({
      data: await rows(pool,
        `SELECT c.id, c.name, parent.name AS parent, count(p.id) AS "productCount"
         FROM categories c
         LEFT JOIN categories parent ON parent.id = c.parent_id
         LEFT JOIN products p ON p.category_id = c.id
         GROUP BY c.id, parent.name ORDER BY c.id`),
    }),
  }),
  route({
    id: "list-products", method: "get", path: "/products", tag: "products", access: "public", status: 200, answer: "Product[page]",
    summary: "List products",
    query: z.strictObject({
      ...paging,
      search: text(100).optional(),
      category: text(80).optional(),
      minPrice: z.coerce.number().min(0).optional(),
      maxPrice: z.coerce.number().min(0).optional(),
      inStock: flag.optional(),
      isActive: flag.optional(),
      sort: z.enum(["name", "-name", "price", "-price", "stock", "-stock"]).default("name"),
    }),
    async handle({ query }) {
      const where = new Where()
        .add("strpos(lower(p.sku || ' ' || p.name), lower(?)) > 0", query.search)
        .add("c.name = ?", query.category)
        .add("p.price >= ?", query.minPrice)
        .add("p.price <= ?", query.maxPrice)
        .add("(p.stock > 0) = ?", query.inStock)
        .add("p.is_active = ?", query.isActive);
      const result = await page({ ...query, select: SELECT, from: FROM, where, orderBy: orderBy(query.sort, SORT, "p.id") });
      return { ...result, data: result.data.map(toProduct) };
    },
  }),
  route({
    id: "get-product", method: "get", path: "/products/{sku}", tag: "products", access: "public", status: 200, answer: "Product", errors: [404],
    summary: "Get product",
    handle: async ({ req }) => toProduct(await bySku(pool, req.params.sku)),
  }),
  route({
    id: "create-product", method: "post", path: "/products", tag: "products", access: "admin", status: 201, answer: "Product", errors: [409],
    summary: "Create product",
    body: z.strictObject({
      ...fields,
      sku: z.string().regex(/^[A-Z0-9][A-Z0-9-]{1,29}$/, "Use capital letters, numbers and -"),
      stock: fields.stock.default(0),
      isActive: fields.isActive.default(true),
    }),
    example: { sku: "BK-99", name: "My Test Book", category: "Books", price: 19.9, stock: 10 },
    async handle({ body, user, res }) {
      const product = await transaction(async (db) => {
        const row = await one(db,
          "INSERT INTO products (category_id, sku, name, price, stock, is_active) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id",
          [await categoryId(db, body.category), body.sku, body.name, body.price, body.stock, body.isActive]);
        await audit(db, user.id, "product.created", row!.id, { sku: body.sku });
        return toProduct(await bySku(db, body.sku));
      });
      res.location(`/api/v1/products/${product.sku}`);
      return product;
    },
  }),
  route({
    id: "patch-product", method: "patch", path: "/products/{sku}", tag: "products", access: "admin", status: 200, answer: "Product", errors: [404],
    summary: "Change some fields of a product", description: "A new price does not change old orders.",
    body: z.strictObject(fields).partial().refine((body) => Object.keys(body).length > 0, "Send at least one field"),
    example: { price: 129 },
    async handle({ req, body, user }) {
      return transaction(async (db) => {
        const old = await one(db, "SELECT * FROM products WHERE sku = $1 FOR UPDATE", [String(req.params.sku)]);
        if (!old) throw notFound("Product");
        await db.query(
          "UPDATE products SET category_id = $2, name = $3, price = $4, stock = $5, is_active = $6, updated_at = now() WHERE id = $1",
          [old.id, body.category ? await categoryId(db, body.category) : old.category_id, body.name ?? old.name,
            body.price ?? old.price, body.stock ?? old.stock, body.isActive ?? old.is_active]);
        await audit(db, user.id, "product.updated", old.id, { fields: Object.keys(body) });
        return toProduct(await bySku(db, old.sku));
      });
    },
  }),
  route({
    id: "delete-product", method: "delete", path: "/products/{sku}", tag: "products", access: "admin", status: 204, errors: [404, 409],
    summary: "Delete product", description: "A product that was sold cannot be deleted: 409.",
    async handle({ req, user }) {
      await transaction(async (db) => {
        const row = await one(db, "DELETE FROM products WHERE sku = $1 RETURNING id, sku", [String(req.params.sku)]).catch((error) => {
          if (error.code === "23503") throw new ApiError(409, "This product has orders or reviews and cannot be deleted");
          throw error;
        });
        if (!row) throw notFound("Product");
        await audit(db, user.id, "product.deleted", row.id, { sku: row.sku });
      });
    },
  }),
  route({
    id: "list-reviews", method: "get", path: "/products/{sku}/reviews", tag: "products", access: "public", status: 200, answer: "ProductReviews", errors: [404],
    summary: "List reviews of a product",
    async handle({ req }) {
      const { id } = await bySku(pool, req.params.sku);
      const data = await rows(pool,
        `SELECT r.id, u.first_name AS "firstName", r.rating, r.comment, r.created_at AS "createdAt"
         FROM reviews r JOIN users u ON u.id = r.user_id WHERE r.product_id = $1 ORDER BY r.id`, [id]);
      const sum = data.reduce((total, review) => total + review.rating, 0);
      return { data, total: data.length, averageRating: data.length ? Number((sum / data.length).toFixed(2)) : null };
    },
  }),
  route({
    id: "create-review", method: "post", path: "/products/{sku}/reviews", tag: "products", access: "user", status: 201, answer: "Review", errors: [403, 404, 409],
    summary: "Write a review", description: "Only for a delivered product of your own, and only once: 403 and 409.",
    body: z.strictObject({ rating: z.int().min(1).max(5), comment: text(500).nullable().default(null) }),
    example: { rating: 5, comment: "Good and useful." },
    async handle({ req, body, user }) {
      return transaction(async (db) => {
        const product = await bySku(db, req.params.sku);
        const bought = await one(db,
          `SELECT 1 FROM orders o JOIN order_items i ON i.order_id = o.id
           WHERE o.user_id = $1 AND i.product_id = $2 AND o.status = 'delivered' LIMIT 1`, [user.id, product.id]);
        if (!bought) throw new ApiError(403, "Only a delivered product can be reviewed");
        const row = await one(db,
          "INSERT INTO reviews (user_id, product_id, rating, comment) VALUES ($1, $2, $3, $4) RETURNING *",
          [user.id, product.id, body.rating, body.comment]);
        await audit(db, user.id, "review.created", row!.id, { sku: product.sku });
        return { id: row!.id, userId: apiId("user", user.id), sku: product.sku, rating: row!.rating, comment: row!.comment, createdAt: row!.created_at };
      });
    },
  }),
];

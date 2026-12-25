import { z } from "zod";

/** What the API answers. The docs are built from these models and the tests check real answers against them. */
const date = z.iso.datetime().meta({ example: "2026-05-02T21:18:00.000Z" });
const userId = z.string().regex(/^u-\d+$/).meta({ example: "u-1001" });
const orderId = z.string().regex(/^ord-\d+$/).meta({ example: "ord-7001" });
const orderStatus = z.enum(["created", "paid", "shipped", "delivered", "cancelled"]);

const order = {
  orderId, userId, status: orderStatus, total: z.number().meta({ example: 149 }), currency: z.string().meta({ example: "USD" }), createdAt: date, updatedAt: date,
};

export const models = {
  User: z.strictObject({
    id: userId, email: z.string().meta({ example: "alex@hakdogan.com" }), firstName: z.string().meta({ example: "Alex" }), lastName: z.string().meta({ example: "Morgan" }), phone: z.string().nullable(),
    role: z.enum(["customer", "qa", "admin"]), isActive: z.boolean(), lastLogin: date.nullable(), createdAt: date, updatedAt: date,
  }),
  UserUpdated: z.strictObject({ id: userId, role: z.string(), updatedAt: date, updatedBy: z.string() }),
  Address: z.strictObject({
    id: z.int(), type: z.enum(["shipping", "billing"]), street: z.string(), city: z.string(), postalCode: z.string(), country: z.string(),
  }),
  Category: z.strictObject({ id: z.int(), name: z.string(), parent: z.string().nullable(), productCount: z.int() }),
  Product: z.strictObject({
    sku: z.string().meta({ example: "PW-01" }), name: z.string(), category: z.string(), price: z.number().meta({ example: 149 }), currency: z.string().meta({ example: "USD" }), stock: z.int(),
    isActive: z.boolean(), createdAt: date, updatedAt: date,
  }),
  Review: z.strictObject({ id: z.int(), userId, sku: z.string().meta({ example: "PW-01" }), rating: z.int(), comment: z.string().nullable(), createdAt: date }),
  ProductReviews: z.strictObject({
    data: z.array(z.strictObject({ id: z.int(), firstName: z.string(), rating: z.int(), comment: z.string().nullable(), createdAt: date })),
    total: z.int(), averageRating: z.number().nullable(),
  }),
  OrderSummary: z.strictObject(order),
  Order: z.strictObject({
    ...order,
    items: z.array(z.strictObject({ sku: z.string().meta({ example: "PW-01" }), name: z.string(), quantity: z.int(), unitPrice: z.number(), lineTotal: z.number() })),
    payments: z.array(z.strictObject({ id: z.int(), amount: z.number(), method: z.string(), status: z.string(), createdAt: date })),
  }),
  OrderRows: z.strictObject({ sql: z.string(), rows: z.array(z.record(z.string(), z.unknown())) }),
  SqlResult: z.strictObject({
    results: z.array(z.strictObject({
      command: z.string(), rowCount: z.int().nullable(), columns: z.array(z.string()),
      rows: z.array(z.array(z.string().nullable())), truncated: z.boolean(),
    })),
    ms: z.number(),
    rolledBack: z.boolean(),
  }),
  Session: z.strictObject({ token: z.string(), userId, expiresAt: date }),
  ReportJob: z.strictObject({ jobId: z.string(), status: z.string(), etaSeconds: z.int() }),
  ReportStatus: z.strictObject({ jobId: z.string(), status: z.enum(["queued", "ready"]), file: z.string().nullable() }),
  Health: z.strictObject({ mode: z.enum(["local", "online"]), api: z.string(), database: z.string(), lastResetAt: date, nextResetAt: date.nullable() }),
  ResetState: z.strictObject({ lastResetAt: date, nextResetAt: date.nullable() }),
  AuditEntry: z.strictObject({
    id: z.int(), action: z.string(), entity: z.string(), entityId: z.int().nullable(), changedBy: z.string().nullable(),
    details: z.record(z.string(), z.unknown()), createdAt: date,
  }),
} satisfies Record<string, z.ZodType>;

/** "User" is one user, "User[]" is { data: [...] }, "User[page]" is a list with page numbers. */
type Name = keyof typeof models;
export type Answer = Name | `${Name}[]` | `${Name}[page]` | "text/csv";

export function splitAnswer(answer: Exclude<Answer, "text/csv">) {
  const [name, kind] = answer.split("[") as [Name, string | undefined];
  return { name, list: kind !== undefined, paged: kind === "page]" };
}

export const pageFields = { page: z.int(), limit: z.int(), total: z.int(), totalPages: z.int() };

export function answerSchema(answer: Exclude<Answer, "text/csv">): z.ZodType {
  const { name, list, paged } = splitAnswer(answer);
  return list ? z.strictObject({ data: z.array(models[name]), ...(paged && pageFields) }) : models[name];
}

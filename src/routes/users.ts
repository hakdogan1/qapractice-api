import { z } from "zod";
import { hashPassword, isTrainingUser } from "../auth.ts";
import { audit, one, page, pool, rows, transaction, Where, type Db, type Row } from "../db.ts";
import { ApiError, notFound } from "../errors.ts";
import { apiId, dbId, orderBy, paging, practiceBug, route, text, type Context } from "../route.ts";

const role = z.enum(["customer", "qa", "admin"]);
const status = z.enum(["active", "inactive"]);
const email = z.string().trim().toLowerCase().max(200).pipe(z.email());
const phone = z.string().trim().regex(/^\+?[0-9][0-9 -]{5,24}$/, "Must be a phone number").nullable();

const COLUMNS = "id, email, first_name, last_name, phone, role, status, last_login, created_at, updated_at";
const SORT = { id: "id", email: "email", lastName: "last_name", createdAt: "created_at" };

function toUser(row: Row) {
  return {
    id: apiId("user", row.id),
    email: row.email,
    firstName: row.first_name,
    lastName: row.last_name,
    phone: row.phone,
    role: row.role,
    isActive: row.status === "active",
    lastLogin: row.last_login,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const toAddress = (row: Row) => ({
  id: row.id, type: row.type, street: row.street, city: row.city, postalCode: row.postal_code, country: row.country,
});

/** Customers see only themselves. qa and admin see everyone. */
export function ownUserId({ req, user }: Pick<Context<unknown, unknown>, "req" | "user">) {
  const id = dbId("user", req.params.id);
  if (user.role === "customer" && user.id !== id) throw new ApiError(403, "Customers can only see their own data");
  return id;
}

async function mustExist(db: Db, id: number) {
  const user = await one(db, `SELECT ${COLUMNS} FROM users WHERE id = $1`, [id]);
  if (!user) throw notFound("User");
  return user;
}

const profile = { firstName: text(80), lastName: text(80), phone, role, status };

export const userRoutes = [
  route({
    id: "list-users", method: "get", path: "/users", tag: "users", access: "staff", status: 200, answer: "User[page]",
    summary: "List users", description: "`search` looks in the email and in the full name.",
    query: z.strictObject({
      ...paging,
      search: text(100).optional(),
      role: role.optional(),
      status: status.optional(),
      sort: z.enum(["id", "-id", "email", "-email", "lastName", "-lastName", "createdAt", "-createdAt"]).default("id"),
    }),
    async handle({ query }) {
      const where = new Where()
        .add("strpos(lower(email || ' ' || first_name || ' ' || last_name), lower(?)) > 0", query.search)
        .add("role = ?", query.role)
        .add("status = ?", query.status);
      const result = await page({ ...query, select: COLUMNS, from: "users", where, orderBy: orderBy(query.sort, SORT, "id") });
      return { ...result, data: result.data.map(toUser) };
    },
  }),
  route({
    id: "get-user", method: "get", path: "/users/{id}", tag: "users", access: "user", status: 200, answer: "User", errors: [403, 404],
    summary: "Get user profile",
    query: practiceBug,
    async handle(context) {
      const user = toUser(await mustExist(pool, ownUserId(context)));
      if (!context.query.practiceBug) return user;
      const { lastLogin: _missing, ...rest } = user;
      return { ...rest, isActive: String(user.isActive) };
    },
  }),
  route({
    id: "create-user", method: "post", path: "/users", tag: "users", access: "admin", status: 201, answer: "User", errors: [409],
    summary: "Create user", description: "Without a password the user exists but cannot sign in.",
    body: z.strictObject({
      ...profile,
      email,
      phone: phone.default(null),
      role: role.default("customer"),
      status: status.default("active"),
      password: z.string().min(8).max(100).optional(),
    }),
    example: { email: "new.person@example.com", firstName: "New", lastName: "Person", password: "Practice123!" },
    async handle({ body, user, res }) {
      const passwordHash = body.password ? await hashPassword(body.password) : null;
      const created = await transaction(async (db) => {
        const row = await one(db,
          `INSERT INTO users (email, first_name, last_name, phone, role, status, password_hash)
           VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${COLUMNS}`,
          [body.email, body.firstName, body.lastName, body.phone, body.role, body.status, passwordHash]);
        await audit(db, user.id, "user.created", row!.id, { email: body.email });
        return toUser(row!);
      });
      res.location(`/api/v1/users/${created.id}`);
      return created;
    },
  }),
  route({
    id: "update-user", method: "put", path: "/users/{id}", tag: "users", access: "admin", status: 200, answer: "UserUpdated", errors: [404],
    summary: "Update user role",
    query: practiceBug,
    body: z.strictObject({ role }), example: { role: "admin" },
    async handle({ req, query, body, user }) {
      const id = dbId("user", req.params.id);
      return transaction(async (db) => {
        const row = await one(db, "UPDATE users SET role = $2, updated_at = now() WHERE id = $1 RETURNING role, updated_at", [id, body.role]);
        if (!row) throw notFound("User");
        await audit(db, user.id, "user.role_changed", id, { role: body.role });
        const changed = { id: apiId("user", id), role: row.role, updatedAt: row.updated_at };
        return query.practiceBug ? changed : { ...changed, updatedBy: user.email };
      });
    },
  }),
  route({
    id: "patch-user", method: "patch", path: "/users/{id}", tag: "users", access: "admin", status: 200, answer: "User", errors: [404, 409],
    summary: "Change some fields of a user", description: "Send `status: inactive` to switch a user off without deleting it.",
    body: z.strictObject({ ...profile, email }).partial().refine((body) => Object.keys(body).length > 0, "Send at least one field"),
    example: { status: "inactive" },
    async handle({ req, body, user }) {
      const id = dbId("user", req.params.id);
      return transaction(async (db) => {
        const old = await one(db, "SELECT * FROM users WHERE id = $1 FOR UPDATE", [id]);
        if (!old) throw notFound("User");
        const row = await one(db,
          `UPDATE users SET email = $2, first_name = $3, last_name = $4, phone = $5, role = $6, status = $7, updated_at = now()
           WHERE id = $1 RETURNING ${COLUMNS}`,
          [id, body.email ?? old.email, body.firstName ?? old.first_name, body.lastName ?? old.last_name,
            body.phone === undefined ? old.phone : body.phone, body.role ?? old.role, body.status ?? old.status]);
        await audit(db, user.id, "user.updated", id, { fields: Object.keys(body) });
        return toUser(row!);
      });
    },
  }),
  route({
    id: "delete-user", method: "delete", path: "/users/{id}", tag: "users", access: "admin", status: 204, errors: [404, 409],
    summary: "Delete user", description: "Addresses are deleted too. A user with orders or reviews cannot be deleted: 409.",
    async handle({ req, user }) {
      const id = dbId("user", req.params.id);
      if (id === user.id) throw new ApiError(409, "You cannot delete your own user");
      if (isTrainingUser(id)) throw new ApiError(409, "The practice tokens need this user, so it cannot be deleted");
      await transaction(async (db) => {
        const row = await one(db, "DELETE FROM users WHERE id = $1 RETURNING email", [id]).catch((error) => {
          if (error.code === "23503") throw new ApiError(409, "This user has orders or reviews and cannot be deleted");
          throw error;
        });
        if (!row) throw notFound("User");
        await audit(db, user.id, "user.deleted", id, { email: row.email });
      });
    },
  }),
  route({
    id: "list-addresses", method: "get", path: "/users/{id}/addresses", tag: "users", access: "user", status: 200, answer: "Address[]", errors: [403, 404],
    summary: "List addresses of a user",
    async handle(context) {
      const { id } = await mustExist(pool, ownUserId(context));
      return { data: (await rows(pool, "SELECT * FROM addresses WHERE user_id = $1 ORDER BY id", [id])).map(toAddress) };
    },
  }),
  route({
    id: "create-address", method: "post", path: "/users/{id}/addresses", tag: "users", access: "user", status: 201, answer: "Address", errors: [403, 404],
    summary: "Add an address",
    body: z.strictObject({
      type: z.enum(["shipping", "billing"]),
      street: text(120),
      city: text(80),
      postalCode: text(12),
      country: z.string().regex(/^[A-Z]{2}$/, "Must be two capital letters, for example DE"),
    }),
    example: { type: "shipping", street: "Main Street 1", city: "Berlin", postalCode: "10115", country: "DE" },
    async handle(context) {
      const { body, user } = context;
      const id = ownUserId(context);
      return transaction(async (db) => {
        await mustExist(db, id);
        const row = await one(db,
          "INSERT INTO addresses (user_id, type, street, city, postal_code, country) VALUES ($1, $2, $3, $4, $5, $6) RETURNING *",
          [id, body.type, body.street, body.city, body.postalCode, body.country]);
        await audit(db, user.id, "address.created", row!.id);
        return toAddress(row!);
      });
    },
  }),
  route({
    id: "delete-address", method: "delete", path: "/users/{id}/addresses/{addressId}", tag: "users", access: "user", status: 204, errors: [403, 404],
    summary: "Delete an address",
    async handle(context) {
      const id = ownUserId(context);
      const addressId = Number(context.req.params.addressId);
      if (!Number.isInteger(addressId) || addressId < 1 || addressId > 999_999_999) throw notFound("Address");
      await transaction(async (db) => {
        const row = await one(db, "DELETE FROM addresses WHERE id = $1 AND user_id = $2 RETURNING id", [addressId, id]);
        if (!row) throw notFound("Address");
        await audit(db, context.user.id, "address.deleted", addressId);
      });
    },
  }),
];

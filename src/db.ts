import pg from "pg";
import { config } from "./config.ts";

// numeric (money) comes back as text by default. All amounts here fit in a JavaScript number.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, Number);
pg.types.setTypeParser(pg.types.builtins.INT8, Number);

export const pool = new pg.Pool({
  connectionString: config.databaseUrl,
  ssl: config.databaseSsl,
  // The pooler of the online database gives only a few connections to all of us.
  max: config.online ? 5 : 10,
  connectionTimeoutMillis: config.online ? 10_000 : 3000,
  application_name: "qapractice-api",
  // An open transaction in pgAdmin can hold a row: answer with 503 instead of waiting forever.
  // Online the pooler can ignore this option, so there it is a setting of the user qapractice_api.
  options: config.online ? undefined : "-c lock_timeout=5000",
});
pool.on("error", (error) => console.error("Database connection lost:", error.message));

export type Db = pg.Pool | pg.PoolClient;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Row = Record<string, any>;

export async function rows(db: Db, sql: string, values: unknown[] = []): Promise<Row[]> {
  return (await db.query(sql, values)).rows;
}

export async function one(db: Db, sql: string, values: unknown[] = []): Promise<Row | undefined> {
  return (await rows(db, sql, values))[0];
}

export async function transaction<T>(work: (db: pg.PoolClient) => Promise<T>): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Collects WHERE conditions. "?" in a condition becomes the number of the value. */
export class Where {
  private parts: string[] = [];
  readonly values: unknown[] = [];

  add(condition: string, value: unknown) {
    if (value === undefined) return this;
    this.values.push(value);
    this.parts.push(condition.replaceAll("?", `$${this.values.length}`));
    return this;
  }

  get sql() {
    return this.parts.length ? `WHERE ${this.parts.join(" AND ")}` : "";
  }
}

/** One page of a list plus the total count. `orderBy` must come from fixed text, never from the request. */
export async function page(
  query: { select: string; from: string; where: Where; orderBy: string; page: number; limit: number },
) {
  const { select, from, where, orderBy, limit } = query;
  const n = where.values.length;
  const [{ total } = { total: 0 }] = await rows(pool, `SELECT count(*) AS total FROM ${from} ${where.sql}`, where.values);
  const data = await rows(
    pool,
    `SELECT ${select} FROM ${from} ${where.sql} ORDER BY ${orderBy} LIMIT $${n + 1} OFFSET $${n + 2}`,
    [...where.values, limit, (query.page - 1) * limit],
  );
  return { data, page: query.page, limit, total: total as number, totalPages: Math.ceil(total / limit) };
}

export function audit(db: Db, userId: number, action: string, entityId: number | null, details: object = {}) {
  return db.query(
    "INSERT INTO audit_log (user_id, action, entity, entity_id, details) VALUES ($1, $2, $3, $4, $5)",
    [userId, action, action.split(".")[0], entityId, details],
  );
}

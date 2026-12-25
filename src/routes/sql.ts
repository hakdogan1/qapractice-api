import type { Socket } from "node:net";
import pg from "pg";
import { z } from "zod";
import { config } from "../config.ts";
import { ApiError } from "../errors.ts";
import { route } from "../route.ts";

const MAX_ROWS = 200;
const TIMEOUT_SECONDS = 5;
/** Only online. */
const MAX_BYTES = 2_000_000;
const MAX_AT_ONCE = 3;
let running = 0;

type Result = { command: string; rowCount: number | null; columns: string[]; rows: (string | null)[][]; truncated: boolean };

/** Every value stays as PostgreSQL writes it: 149.00 does not become 149. */
const asText = { getTypeParser: () => (value: string) => value };

/** The query reads row by row and keeps only the first ones, so a very large answer cannot fill the memory. */
function run(client: pg.Client, text: string, queryMode?: "extended") {
  return new Promise<Result[]>((resolve, reject) => {
    const kept = new Map<unknown, string[][]>();
    const query = client.query(new pg.Query({ text, rowMode: "array", types: asText, queryMode } as unknown as pg.QueryConfig));
    query.on("row", (row, result) => {
      const rows = kept.get(result) ?? [];
      kept.set(result, rows);
      if (rows.length < MAX_ROWS) rows.push(row as unknown as string[]);
    });
    query.on("error", reject);
    query.on("end", (end: unknown) => {
      const all = (Array.isArray(end) ? end : [end]) as pg.QueryResult[];
      resolve(all.filter((result) => result.command).map((result) => {
        const rows = kept.get(result) ?? [];
        return {
          command: result.command, rowCount: result.rowCount, columns: result.fields.map((field) => field.name), rows,
          truncated: result.fields.length > 0 && (result.rowCount ?? 0) > rows.length,
        };
      }));
    });
  });
}

function sqlError(error: unknown, sql: string) {
  const { code, message, position, hint, detail } = error as pg.DatabaseError;
  if (!code || !/^[0-9A-Z]{5}$/.test(code) || code.startsWith("08") || code.startsWith("57P")) return error;
  if (code === "57014") return new ApiError(400, `The query took longer than ${TIMEOUT_SECONDS} seconds and was stopped`, { code });
  const line = position ? sql.slice(0, Number(position) - 1).split("\n").length : undefined;
  return new ApiError(400, message, { code, line, hint, detail });
}

/** The database decides what is allowed. This check only gives a clear message before. */
function checkReadOnly(sql: string) {
  const start = sql.replace(/^(\s|\(|;|--[^\n]*(\n|$)|\/\*[\s\S]*?\*\/)+/, "");
  if (start && !/^(select|with|values|table|explain|show)\b/i.test(start))
    throw new ApiError(400, "Online you can only read data: write one SELECT. Change data with the API instead");
}

/**
 * Online three things protect the data: the user qapractice_reader, a read-only transaction,
 * and the extended protocol, which refuses a second statement such as COMMIT or SET.
 */
async function runReadOnly(client: pg.Client, sql: string) {
  await client.query(`BEGIN READ ONLY; SET LOCAL statement_timeout = ${TIMEOUT_SECONDS * 1000}; SET LOCAL lock_timeout = 3000; SET LOCAL timezone = 'UTC'`);
  // One value can be hundreds of MB, so the connection is cut before it fills the memory.
  const { stream } = (client as unknown as { connection: { stream: Socket } }).connection;
  let bytes = 0;
  stream.on("data", (part: Buffer) => {
    bytes += part.length;
    if (bytes > MAX_BYTES) stream.destroy();
  });
  try {
    return await run(client, sql, "extended");
  } catch (error) {
    if (bytes > MAX_BYTES) throw new ApiError(400, "The answer is too large. Select fewer rows or columns");
    if ((error as pg.DatabaseError).message?.startsWith("cannot insert multiple commands"))
      throw new ApiError(400, "Online you can run only one statement at a time");
    throw error;
  }
}

export const sqlRoutes = [
  route({
    id: "run-sql", perMinute: 30, method: "post", path: "/sql", tag: "sql", access: "admin", status: 200, answer: "SqlResult",
    summary: "Run your own SQL",
    description:
      `Runs as the database user \`qapractice_writer\`: SELECT, INSERT, UPDATE and DELETE on the nine tables. ` +
      `At most ${MAX_ROWS} rows come back and a query may take ${TIMEOUT_SECONDS} seconds. ` +
      "Each request has its own connection, so write BEGIN and COMMIT or ROLLBACK in one request. " +
      "Online it runs as `qapractice_reader`: one SELECT for each request.",
    body: z.strictObject({ sql: z.string().trim().min(1, "Write a query first").max(20_000) }),
    example: { sql: "SELECT u.email, count(o.id) AS orders\nFROM users u\nLEFT JOIN orders o ON o.user_id = u.id\nGROUP BY u.email\nORDER BY orders DESC\nLIMIT 5;" },
    async handle({ body }) {
      if (!config.sqlUrl) throw new ApiError(503, "Running SQL is switched off here");
      if (config.online) checkReadOnly(body.sql);
      if (config.online && running >= MAX_AT_ONCE) throw new ApiError(503, "Too many queries are running. Try again in a few seconds");
      const client = new pg.Client({
        connectionString: config.sqlUrl,
        ssl: config.databaseSsl,
        connectionTimeoutMillis: config.online ? 10_000 : 3000,
        application_name: "qapractice-sql",
        options: config.online ? undefined : `-c statement_timeout=${TIMEOUT_SECONDS * 1000} -c lock_timeout=3000 -c timezone=UTC`,
      });
      client.on("error", () => {});
      running++;
      try {
        await client.connect();
        const start = performance.now();
        const results = await (config.online ? runReadOnly : run)(client, body.sql).catch((error) => {
          throw sqlError(error, body.sql);
        });
        const ms = Number((performance.now() - start).toFixed(1));
        // Closing the connection throws away a transaction that was not committed.
        return { results, ms, rolledBack: !config.online && client.getTransactionStatus() !== "I" };
      } finally {
        running--;
        await client.end().catch(() => {});
      }
    },
  }),
];

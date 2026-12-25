import type { Request, Response } from "express";
import { config } from "./config.ts";
import { one, pool } from "./db.ts";
import { ApiError } from "./errors.ts";

/** Requests of the running minute. The counts start again every minute, so the list cannot grow forever. */
const counts = new Map<string, number>();
let minute = 0;
export const clearLimits = () => counts.clear();

/** One IPv6 connection owns a whole /64 network, so the last half of the address does not count. */
function visitor(ip = "") {
  const v4 = ip.replace(/^::ffff:(?=\d+\.)/i, "");
  if (!v4.includes(":")) return v4;
  const [start = "", end = ""] = v4.split("::");
  const head = start ? start.split(":") : [];
  const tail = end ? end.split(":") : [];
  const full = v4.includes("::") ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail] : head;
  return full.slice(0, 4).join(":");
}

function count(key: string, max: number) {
  const now = Date.now();
  const current = Math.floor(now / 60_000);
  if (current !== minute) {
    counts.clear();
    minute = current;
  }
  const used = (counts.get(key) ?? 0) + 1;
  counts.set(key, used);
  if (used > max) {
    const retryAfterSeconds = Math.ceil(((current + 1) * 60_000 - now) / 1000);
    throw new ApiError(429, `Too many requests. Try again in ${retryAfterSeconds} seconds`, { limitPerMinute: max, retryAfterSeconds });
  }
  return max - used;
}

/** Online only: every visitor has a limit, and all visitors together have one. */
export function limitVisitor(req: Request, res: Response) {
  if (!config.online) return;
  const left = count(`all ${visitor(req.ip)}`, config.requestsPerMinute);
  res.set({ "X-RateLimit-Limit": String(config.requestsPerMinute), "X-RateLimit-Remaining": String(left) });
  count("everyone", config.requestsPerMinute * 10);
}

/** Online only: a lower limit for expensive requests. */
export function limitRoute(req: Request, id: string, perMinute: number) {
  if (config.online) count(`${id} ${visitor(req.ip)}`, perMinute);
}

const TABLES = ["users", "addresses", "categories", "products", "orders", "order_items", "payments", "reviews", "audit_log", "internal.changes"];

/** Online only: nobody can fill the database. Every change writes to a table, so changes count too. */
export async function checkFreeSpace() {
  if (!config.online) return;
  const { total } = (await one(pool, `SELECT ${TABLES.map((name) => `(SELECT count(*) FROM ${name})`).join(" + ")} AS total`))!;
  if (total >= config.maxRows) throw new ApiError(503, "The practice database is full. Reset the data and try again");
}

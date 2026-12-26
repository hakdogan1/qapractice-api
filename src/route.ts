import type { Request, Response } from "express";
import { z } from "zod";
import type { CurrentUser } from "./auth.ts";
import { ApiError, notFound, type ErrorStatus } from "./errors.ts";
import type { Answer } from "./models.ts";

/** public: no token. user: any token. staff: role qa or admin. admin: role admin. */
export type Access = "public" | "user" | "staff" | "admin";

export interface Context<Q, B> {
  req: Request;
  res: Response;
  user: CurrentUser;
  query: Q;
  body: B;
}

export interface Route<Q extends z.ZodType = z.ZodType, B extends z.ZodType = z.ZodType> {
  id: string;
  method: "get" | "post" | "put" | "patch" | "delete";
  /** Like /users/{id}, below /api/v1. */
  path: string;
  tag: string;
  summary: string;
  description?: string;
  access: Access;
  query?: Q;
  body?: B;
  example?: unknown;
  status: number;
  /** Missing for 204. */
  answer?: Answer;
  errors?: ErrorStatus[];
  /** Online: a lower limit for this address, per visitor. */
  perMinute?: number;
  handle: (context: Context<z.output<Q>, z.output<B>>) => unknown;
}

/** Keeps the types of query and body inside one route. */
export function route<Q extends z.ZodType, B extends z.ZodType>(definition: Route<Q, B>): Route {
  return definition as unknown as Route;
}

export function parse<T extends z.ZodType>(schema: T, value: unknown, where: string): z.output<T> {
  const result = schema.safeParse(value);
  if (result.success) return result.data;
  throw new ApiError(
    400,
    "Request parameters are invalid",
    result.error.issues.map((issue) => ({ in: where, field: issue.path.join("."), message: issue.message })),
  );
}

const PREFIX = { user: "u-", order: "ord-" } as const;
export type IdKind = keyof typeof PREFIX;

/** "u-1001" becomes 1001. Anything else cannot exist, so it is a 404. */
export function dbId(kind: IdKind, value: unknown): number {
  const id = String(value);
  const digits = id.slice(PREFIX[kind].length);
  if (!id.startsWith(PREFIX[kind]) || !/^[1-9]\d{0,8}$/.test(digits)) throw notFound(kind === "user" ? "User" : "Order");
  return Number(digits);
}

export const apiId = (kind: IdKind, id: number) => PREFIX[kind] + id;

export const paging = {
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
};

/** Practice for "Find the bug": with this value the answer is not as documented. The saved data stays right. */
export const WRONG_ANSWER = "wrong-answer";
export const practiceBug = z.strictObject({
  practiceBug: z.enum([WRONG_ANSWER]).optional().meta({ description: "Practice only: the answer is wrong on purpose. Find the mistake." }),
});

export const text = (max: number) => z.string().trim().min(1, "Required").max(max, `At most ${max} characters`);

/** "-price" becomes "price DESC". Only keys of `columns` are allowed by the zod enum. */
export function orderBy(sort: string, columns: Record<string, string>, id: string) {
  const down = sort.startsWith("-");
  return `${columns[down ? sort.slice(1) : sort]} ${down ? "DESC" : "ASC"}, ${id}`;
}

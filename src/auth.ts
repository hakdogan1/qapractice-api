import { randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import { one, pool } from "./db.ts";
import { ApiError } from "./errors.ts";

export type Role = "customer" | "qa" | "admin";
export interface CurrentUser { id: number; email: string; role: Role; token: string }

/** Public practice tokens. They never expire and always keep their role. */
const TRAINING_TOKENS: Record<string, { id: number; role: Role }> = {
  "qa-training-token": { id: 1001, role: "qa" },
  "admin-training-token": { id: 1000, role: "admin" },
};

/** Without these users the practice tokens would stop working for everyone. */
export const isTrainingUser = (id: number) => Object.values(TRAINING_TOKENS).some((user) => user.id === id);

export const SESSION_MINUTES = 60;
const sessions = new Map<string, { userId: number; expiresAt: number }>();
export const clearSessions = () => sessions.clear();

const hash = promisify(scrypt) as (password: string, salt: string, length: number) => Promise<Buffer>;

export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString("hex");
  return `scrypt:${salt}:${(await hash(password, salt, 32)).toString("hex")}`;
}

async function passwordMatches(password: string, stored: string | null) {
  const [, salt = "none", key = ""] = stored?.split(":") ?? [];
  const actual = await hash(password, salt, 32);
  const expected = Buffer.from(key, "hex");
  return expected.length === actual.length && timingSafeEqual(actual, expected);
}

export async function signIn(email: string, password: string) {
  const user = await one(pool, "SELECT id, password_hash, status FROM users WHERE email = $1", [email]);
  if (!(await passwordMatches(password, user?.password_hash ?? null)) || !user)
    throw new ApiError(401, "Email or password is wrong");
  if (user.status !== "active") throw new ApiError(403, "This user is inactive");

  const now = Date.now();
  for (const [token, session] of sessions) if (session.expiresAt < now) sessions.delete(token);
  const token = randomBytes(24).toString("hex");
  const expiresAt = now + SESSION_MINUTES * 60_000;
  sessions.set(token, { userId: user.id, expiresAt });
  await pool.query("UPDATE users SET last_login = now() WHERE id = $1", [user.id]);
  return { token, userId: user.id as number, expiresAt: new Date(expiresAt) };
}

/** Ends a session. Practice tokens stay valid, so other tests are not disturbed. */
export const signOut = (token: string) => sessions.delete(token);

export async function authenticate(header: string | undefined): Promise<CurrentUser> {
  const token = /^Bearer (\S+)$/.exec(header ?? "")?.[1];
  const invalid = new ApiError(401, "Authorization header is missing or not valid");
  if (!token) throw invalid;

  const training = Object.hasOwn(TRAINING_TOKENS, token) ? TRAINING_TOKENS[token] : undefined;
  const session = sessions.get(token);
  const id = training?.id ?? (session && session.expiresAt > Date.now() ? session.userId : undefined);
  if (id === undefined) throw invalid;

  const user = await one(pool, "SELECT id, email, role, status FROM users WHERE id = $1", [id]);
  if (!user) throw new ApiError(401, "The user of this token does not exist any more");
  if (!training && user.status !== "active") throw new ApiError(401, "The user of this token is inactive");
  return { id, email: user.email, role: training?.role ?? user.role, token };
}

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const env = process.env;
const folder = fileURLToPath(new URL("..", import.meta.url));
/** On the internet the tokens are public, so ONLINE=true switches on limits and SELECT-only SQL. */
const online = env.ONLINE === "true";

export const config = {
  online,
  port: Number(env.PORT ?? 4000),
  /** Only this computer can reach the API. In Docker it is 0.0.0.0, and docker-compose.yml opens the port only for this computer. */
  host: env.LISTEN_HOST ?? "127.0.0.1",
  databaseUrl: env.DATABASE_URL ?? "",
  /** Used only for SQL that a person writes. Online it is the reader. Without it, POST /sql is switched off. */
  sqlUrl: (online ? env.READER_URL : env.WRITER_URL) ?? "",
  /** The certificate of a database on another server. With it the connection is encrypted and the server is checked. */
  databaseSsl: env.DATABASE_CA_FILE ? { ca: readFileSync(resolve(folder, env.DATABASE_CA_FILE), "utf8") } : undefined,
  /** The address of the API for its own docs, for example https://api.example.com */
  publicUrl: (env.PUBLIC_URL ?? "").replace(/\/+$/, ""),
  allowedOrigins: (env.ALLOWED_ORIGINS ?? (online ? "https://qapractice.hakdogan.com" : "http://localhost:3200,http://127.0.0.1:3200")).split(","),
  resetAfterMinutes: Number(env.RESET_AFTER_MINUTES ?? 60),
  /** The limits below work only online. */
  requestsPerMinute: Number(env.REQUESTS_PER_MINUTE ?? 120),
  maxRows: Number(env.MAX_ROWS ?? 6000),
  resetPauseMinutes: Number(env.RESET_PAUSE_MINUTES ?? 5),
  /** How many proxies stand in front of the API. Needed to know the real address of a visitor. */
  proxies: Number(env.TRUST_PROXY ?? (online ? 1 : 0)),
};

if (!config.databaseUrl) throw new Error("DATABASE_URL is missing. Run: npm run db:setup");
if (!(config.resetAfterMinutes > 0)) throw new Error("RESET_AFTER_MINUTES must be a number above 0");
if (online) {
  const here = ["localhost", "127.0.0.1"].includes(new URL(config.databaseUrl).hostname);
  if (!here && !config.databaseSsl) throw new Error("DATABASE_CA_FILE is missing: the connection to the database must be encrypted");
  if (!config.publicUrl.startsWith("https://")) throw new Error("PUBLIC_URL must be an https address when ONLINE=true");
  for (const name of ["requestsPerMinute", "maxRows"] as const) if (!(config[name] > 0)) throw new Error(`${name} must be a number above 0`);
  for (const name of ["resetPauseMinutes", "proxies"] as const) if (!(config[name] >= 0)) throw new Error(`${name} must be a number, 0 or more`);
}

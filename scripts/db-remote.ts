// Creates the practice tables in an EMPTY online database, for example a new Supabase project.
// Usage: npm run db:remote -- --ca <certificate file> [--recreate]
// It asks for the connection string of the admin, so the password is not in the command history.
import { createHash, createHmac, pbkdf2Sync, randomBytes } from "node:crypto";
import { copyFileSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import pg from "pg";
import { sql } from "./lib.ts";

const CA_NAME = "database-ca.crt";
const folder = process.env.OUTPUT_FOLDER ?? fileURLToPath(new URL("..", import.meta.url));

/** Asks one question after the other. What the person writes or pastes stays invisible. */
function secretQuestions() {
  const { isTTY } = process.stdin;
  const silent = new Writable({ write: (_part, _encoding, done) => done() });
  const lines = createInterface({ input: process.stdin, output: silent, terminal: isTTY });
  lines.on("SIGINT", () => process.exit(130));
  const answers = lines[Symbol.asyncIterator]();
  return {
    async ask(question: string) {
      if (isTTY) process.stdout.write(question);
      const { value } = await answers.next();
      if (isTTY) process.stdout.write("\n");
      // Nothing is visible, so people often paste twice.
      const answer = String(value ?? "").trim();
      const once = answer.replace(/^(.{8,}?)(?:\s*\1)+$/, "$1");
      if (once !== answer) console.log("This was pasted more than once. It is used only once.");
      return once;
    },
    close: () => lines.close(),
  };
}

/** PostgreSQL stores this instead of the password. So the password itself is never in a server log. */
function verifier(password: string) {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(password, salt, 4096, 32, "sha256");
  const hmac = (text: string) => createHmac("sha256", salted).update(text).digest();
  const stored = createHash("sha256").update(hmac("Client Key")).digest("base64");
  return `SCRAM-SHA-256$4096:${salt.toString("base64")}$${stored}:${hmac("Server Key").toString("base64")}`;
}

async function main() {
  const { values } = parseArgs({ options: { ca: { type: "string" }, recreate: { type: "boolean", default: false } } });
  if (!values.ca) throw new Error("Give the certificate of the database: npm run db:remote -- --ca <file>");
  const caFile = resolve(values.ca.replace(/^~(?=\/)/, homedir()));
  const ca = readFileSync(caFile, "utf8");

  const questions = secretQuestions();
  let text = await questions.ask("Paste the connection string of the session pooler, then press Enter (it stays invisible): ");
  // Supabase shows a placeholder such as [YOUR-PASSWORD] instead of the password.
  const placeholder = /\[[A-Z-]*PASSWORD\]/;
  const parts = /^postgres(?:ql)?:\/\/([\w.-]+):[^@\s]+@([\w.-]+)(?::\d+)?\/[\w-]+(?:\?\S*)?$/.exec(text);
  if (!parts) throw new Error("This is not a complete connection string: postgresql://user:password@host:5432/postgres. Write special characters of the password as %XX");
  console.log(`User: ${parts[1]}\nServer: ${parts[2]}`);
  if (placeholder.test(text)) {
    const password = await questions.ask("Paste the database password, then press Enter (it stays invisible): ");
    text = text.replace(placeholder, () => encodeURIComponent(password));
  }
  questions.close();
  // The error of URL would repeat the text with the password.
  const admin = URL.canParse(text) ? new URL(text) : null;
  if (!admin?.password) throw new Error("The password is missing or the connection string is wrong. Nothing was changed");
  if (admin.port === "6543") throw new Error("Use the session pooler (port 5432), not the transaction pooler (port 6543)");
  admin.search = "";

  const client = new pg.Client({ connectionString: admin.href, ssl: { ca }, connectionTimeoutMillis: 15_000 });
  client.on("error", () => {});
  await client.connect();
  try {
    const { rows: [found] } = await client.query(
      `SELECT (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'internal') AS internal_owner,
              (SELECT count(*)::int FROM pg_class c WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','p','v','m')
                AND pg_get_userbyid(relowner) <> 'qapractice_owner') AS foreign_tables`);
    const installed = found.internal_owner === "qapractice_owner";
    if (found.foreign_tables > 0 || (found.internal_owner && !installed))
      throw new Error("This database already has other tables. Nothing was changed. Use a new, empty project");
    if (installed && !values.recreate)
      throw new Error("The practice tables already exist. Nothing was changed. Add --recreate to delete them and create them anew, with new passwords");

    const passwords = { api: randomBytes(24).toString("hex"), reader: randomBytes(24).toString("hex") };
    const role = async (name: string, options: string) => {
      const { rowCount } = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [name]);
      await client.query(`${rowCount ? "ALTER" : "CREATE"} ROLE ${name} ${options}`);
    };
    // All or nothing: an error takes back everything, also the users.
    await client.query("BEGIN");
    if (installed) await client.query("DROP OWNED BY qapractice_owner CASCADE");
    await role("qapractice_owner", "NOLOGIN");
    await role("qapractice_writer", "NOLOGIN"); // Online nobody writes SQL that changes data.
    await role("qapractice_api", `LOGIN PASSWORD '${verifier(passwords.api)}'`);
    await role("qapractice_reader", `LOGIN PASSWORD '${verifier(passwords.reader)}'`);
    await client.query(`
      ALTER ROLE qapractice_api SET lock_timeout = '5s';
      ALTER ROLE qapractice_reader SET default_transaction_read_only = on;
      ALTER ROLE qapractice_reader SET statement_timeout = '5s';
      GRANT qapractice_owner TO CURRENT_USER WITH SET TRUE, INHERIT TRUE;
      GRANT USAGE, CREATE ON SCHEMA public TO qapractice_owner;
      DO $$ BEGIN
        EXECUTE format('GRANT CREATE ON DATABASE %I TO qapractice_owner', current_database());
        EXECUTE format('GRANT CONNECT ON DATABASE %I TO qapractice_api, qapractice_reader', current_database());
      END $$;`);
    for (const file of ["schema.sql", "seed.sql", "grants.sql"]) await client.query(sql(file));
    await client.query("SELECT internal.reset_data()");

    // Supabase has its own web access for these roles. They must not see the tables.
    const { rows: open } = await client.query(
      `SELECT DISTINCT r.rolname FROM pg_roles r CROSS JOIN pg_class c
       WHERE r.rolname IN ('anon', 'authenticated', 'service_role') AND c.relkind = 'r' AND c.relnamespace IN ('public'::regnamespace, 'internal'::regnamespace)
         AND has_table_privilege(r.oid, c.oid, 'SELECT, INSERT, UPDATE, DELETE')`);
    if (open.length) throw new Error(`These web roles could read or change the tables: ${open.map((r) => r.rolname).join(", ")}. Nothing was changed`);
    await client.query("COMMIT");

    // A pooler needs the project after the user name: postgres.abc → qapractice_api.abc
    const project = decodeURIComponent(admin.username).split(".").slice(1).map((part) => `.${part}`).join("");
    const url = (user: string, password: string) => `postgresql://${user}${project}:${password}@${admin.host}${admin.pathname}`;
    const target = resolve(folder, CA_NAME);
    if (target !== caFile) copyFileSync(caFile, target);
    writeFileSync(resolve(folder, ".env.online"), [
      "# Secret. Never commit this file. Copy these values to the settings of the server.",
      "ONLINE=true",
      `DATABASE_URL=${url("qapractice_api", passwords.api)}`,
      `READER_URL=${url("qapractice_reader", passwords.reader)}`,
      `DATABASE_CA_FILE=${CA_NAME}`,
      "PUBLIC_URL=https://api.qapractice.hakdogan.com",
      "",
    ].join("\n"), { mode: 0o600 });
    console.log("The online database is ready. The values for the server are in the file .env.online");
  } finally {
    await client.end().catch(() => {}); // Without COMMIT everything is taken back.
  }
}

main().catch((error) => {
  console.error("Setup failed:", error.message);
  process.exitCode = 1;
});

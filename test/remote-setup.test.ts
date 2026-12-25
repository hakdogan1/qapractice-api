// npm run db:remote against an empty database whose admin is not a superuser.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { parseEnv } from "node:util";
import pg from "pg";

const ADMIN_URL = process.env.REMOTE_ADMIN_URL!;
const FOLDER = process.env.REMOTE_FOLDER!;
const CA = process.env.REMOTE_CA!;
const envFile = join(FOLDER, ".env.online");
const ssl = { ca: readFileSync(CA, "utf8") };
const admin = new pg.Pool({ connectionString: ADMIN_URL, ssl });
after(() => admin.end());

function setup(input: string, ...args: string[]) {
  const result = spawnSync(process.execPath, ["scripts/db-remote.ts", "--ca", CA, ...args], { input: `${input}\n`, encoding: "utf8", env: { ...process.env, OUTPUT_FOLDER: FOLDER } });
  return { code: result.status, text: result.stdout + result.stderr };
}
const values = () => parseEnv(readFileSync(envFile, "utf8")) as Record<string, string>;
const query = async (url: string, sql: string) => {
  const client = new pg.Client({ connectionString: url, ssl });
  await client.connect();
  try { return (await client.query(sql)).rows; } finally { await client.end(); }
};
const roles = async () => (await admin.query("SELECT count(*)::int n FROM pg_roles WHERE rolname LIKE 'qapractice%'")).rows[0].n;

test("wrong connection strings are refused without showing the password", () => {
  for (const wrong of ["", "postgresql://user:my-secret@", "https://user:my-secret@host/db", "postgresql://user:my-secret@host/db-postgresql://user:my-secret@host/db", ADMIN_URL.replace(/:\d+\//, ":6543/")]) {
    const { code, text } = setup(wrong);
    assert.equal(code, 1);
    assert.ok(!text.includes("my-secret") && !text.includes(new URL(ADMIN_URL).password), text);
  }
});

test("a database with other tables stays as it is", async () => {
  await admin.query("CREATE TABLE users (note text)");
  for (const args of [[], ["--recreate"]]) assert.match(setup(ADMIN_URL, ...args).text, /already has other tables/);
  assert.equal(await roles(), 0);
  assert.equal(existsSync(envFile), false);
  await admin.query("DROP TABLE users");
});

test("the setup creates the tables and two users with few rights", async () => {
  // As Supabase shows it: a placeholder in the address, the password comes with the second question. Both pasted twice.
  const { password } = new URL(ADMIN_URL);
  const { code, text } = setup(`${ADMIN_URL.replace(password, "[YOUR-DATABASE-PASSWORD]").repeat(2)}\n${password.repeat(2)}`);
  assert.equal(code, 0, text);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  const { DATABASE_URL, READER_URL, ONLINE } = values();
  assert.equal(ONLINE, "true");
  assert.ok(!text.includes(new URL(DATABASE_URL!).password), "no password on the screen");
  assert.deepEqual(await query(READER_URL!, "SELECT count(*)::int n FROM users"), [{ n: 50 }]);
  assert.deepEqual(await query(DATABASE_URL!, "SHOW lock_timeout"), [{ lock_timeout: "5s" }]);
  assert.deepEqual(await query(READER_URL!, "SHOW default_transaction_read_only"), [{ default_transaction_read_only: "on" }]);
  await assert.rejects(query(READER_URL!, "BEGIN READ WRITE; DELETE FROM reviews"), /permission denied/);
  await assert.rejects(query(DATABASE_URL!, "DROP TABLE users"), /must be owner/);
  const { rows } = await admin.query(`SELECT count(*)::int n FROM pg_class c, unnest(ARRAY['anon', 'authenticated', 'service_role']) r
    WHERE c.relkind = 'r' AND c.relnamespace = 'public'::regnamespace AND has_table_privilege(r, c.oid, 'SELECT, INSERT, UPDATE, DELETE')`);
  assert.equal(rows[0].n, 0, "the web roles of Supabase see nothing");
});

test("a second setup needs --recreate, and that gives new passwords", async () => {
  const old = values().DATABASE_URL!;
  await query(old, "DELETE FROM reviews");
  assert.match(setup(ADMIN_URL).text, /already exist/);
  assert.equal(values().DATABASE_URL, old);
  const { code, text } = setup(ADMIN_URL, "--recreate");
  assert.equal(code, 0, text);
  await assert.rejects(query(old, "SELECT 1"), /password authentication failed/);
  assert.ok((await query(values().READER_URL!, "SELECT 1 FROM reviews")).length > 20);
});

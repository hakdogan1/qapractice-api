// Runs the tests against throwaway PostgreSQL containers. The practice database is not touched.
// local:  the database as db:setup creates it. All tests.
// remote: the database as db:remote creates it, with an admin like the one of Supabase: encrypted and not a superuser. Online tests.
import { execFile, execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseEnv, promisify } from "node:util";
import { install, psql } from "./lib.ts";

const run = promisify(execFile);
const secret = () => randomBytes(24).toString("hex");
const docker = async (...args: string[]) => (await run("docker", args)).stdout.trim();

async function withDatabase(kind: string, work: (name: string, port: string, password: string) => Promise<boolean>) {
  const name = `qapractice-api-test-${kind}-${randomBytes(4).toString("hex")}`;
  const password = secret();
  await docker("run", "-d", "--rm", "--name", name, "-e", "POSTGRES_USER=qa_user", "-e", `POSTGRES_PASSWORD=${password}`,
    "-p", "127.0.0.1::5432", "--tmpfs", "/var/lib/postgresql", "postgres:18.6");
  try {
    // The image starts a temporary server first; only the final one listens on TCP.
    for (let attempt = 0; ; attempt++) {
      if (await docker("exec", name, "pg_isready", "-h", "127.0.0.1", "-U", "qa_user").then(() => true, () => false)) break;
      if (attempt > 120) throw new Error("PostgreSQL did not start");
      await sleep(250);
    }
    return await work(name, (await docker("port", name, "5432/tcp")).split("\n")[0]!.split(":").at(-1)!, password);
  } finally {
    await docker("stop", "-t", "1", name);
  }
}

/** The output comes at the end, so two runs do not mix. */
async function runTests(title: string, files: string[], env: Record<string, string>) {
  const result = await run(process.execPath, ["--test", "--test-concurrency=1", "--test-reporter=spec", ...files], { env: { ...process.env, ...env } })
    .then(({ stdout, stderr }) => ({ ok: true, text: stdout + stderr }), (error) => ({ ok: false, text: `${error.stdout}${error.stderr}` }));
  console.log(`\n=== ${title} ===\n${result.text}`);
  return result.ok;
}

const local = () => withDatabase("local", async (name, port) => {
  const passwords = { api: secret(), writer: secret(), reader: secret() };
  install(name, "qa_user", passwords);
  const url = (user: "api" | "writer" | "reader") => `postgresql://qapractice_${user}:${passwords[user]}@127.0.0.1:${port}/qapractice`;
  return runTests("local database", ["test/api.test.ts", "test/online.test.ts"], { DATABASE_URL: url("api"), WRITER_URL: url("writer"), READER_URL: url("reader") });
});

const remote = () => withDatabase("remote", async (name, port, password) => {
  const folder = mkdtempSync(join(tmpdir(), "qapractice-remote-"));
  try {
    const [cert, key] = [join(folder, "server.crt"), join(folder, "server.key")];
    execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "2", "-subj", "/CN=localhost",
      "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1", "-keyout", key, "-out", cert], { stdio: "ignore" });
    for (const file of [cert, key]) await docker("cp", file, `${name}:/tmp/`);
    await docker("exec", "-u", "root", name, "sh", "-c", "chown postgres /tmp/server.* && chmod 600 /tmp/server.key");
    const admin = secret();
    psql(name, "qa_user", "postgres", `
      ALTER SYSTEM SET ssl_cert_file = '/tmp/server.crt'; ALTER SYSTEM SET ssl_key_file = '/tmp/server.key'; ALTER SYSTEM SET ssl = on;
      SELECT pg_reload_conf();
      CREATE ROLE anon NOLOGIN; CREATE ROLE authenticated NOLOGIN; CREATE ROLE service_role NOLOGIN;
      CREATE ROLE dashboard LOGIN CREATEROLE CREATEDB PASSWORD '${admin}';
      CREATE DATABASE project OWNER dashboard;`);
    // Supabase gives its web roles all rights on new tables of the admin.
    psql(name, "qa_user", "project", "ALTER DEFAULT PRIVILEGES FOR ROLE dashboard IN SCHEMA public GRANT ALL ON TABLES TO anon, authenticated, service_role;");

    const adminUrl = `postgresql://dashboard:${admin}@127.0.0.1:${port}/project`;
    const setup = await runTests("setup of an online database", ["test/remote-setup.test.ts"],
      { REMOTE_ADMIN_URL: adminUrl, REMOTE_FOLDER: folder, REMOTE_CA: cert });
    if (!setup) return false;
    const values = parseEnv(readFileSync(join(folder, ".env.online"), "utf8")) as Record<string, string>;
    return await runTests("online database", ["test/online.test.ts"], {
      ...values, DATABASE_CA_FILE: join(folder, values.DATABASE_CA_FILE!),
      WRITER_URL: `postgresql://qa_user:${password}@127.0.0.1:${port}/project`, // Only for the tests, to count rows.
    });
  } finally {
    rmSync(folder, { recursive: true });
  }
});

const results = await Promise.allSettled([local(), remote()]);
for (const result of results) if (result.status === "rejected") console.error(result.reason);
process.exit(results.every((result) => result.status === "fulfilled" && result.value) ? 0 : 1);

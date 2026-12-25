import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

export const sql = (name: string) => readFileSync(new URL(`../db/${name}`, import.meta.url), "utf8");

export interface Passwords { api: string; writer: string; reader: string }

/** Runs SQL inside the container. SQL goes through stdin, so passwords never show in a process list. */
export function psql(container: string, admin: string, database: string, input: string) {
  const result = spawnSync(
    "docker",
    ["exec", "-i", container, "psql", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-U", admin, "-d", database],
    { input, encoding: "utf8" },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(result.stderr.trim() || "psql failed");
  return result.stdout.trim();
}

const exists = (container: string, admin: string, query: string) => psql(container, admin, "postgres", query) === "1";

export const databaseExists = (container: string, admin: string) =>
  exists(container, admin, "SELECT 1 FROM pg_database WHERE datname = 'qapractice';");

/** Creates the users and the database "qapractice". Other databases are not touched. */
export function install(container: string, admin: string, passwords: Passwords) {
  for (const value of Object.values(passwords)) if (!/^[a-f0-9]{32,}$/.test(value)) throw new Error("Unexpected password format");
  const role = (name: string, options: string) =>
    exists(container, admin, `SELECT 1 FROM pg_roles WHERE rolname = '${name}';`)
      ? `ALTER ROLE ${name} ${options};`
      : `CREATE ROLE ${name} ${options};`;

  psql(container, admin, "postgres", [
    role("qapractice_owner", "NOLOGIN"),
    role("qapractice_api", `LOGIN PASSWORD '${passwords.api}'`),
    role("qapractice_writer", `LOGIN PASSWORD '${passwords.writer}'`),
    role("qapractice_reader", `LOGIN PASSWORD '${passwords.reader}'`),
  ].join("\n"));
  psql(container, admin, "postgres", "CREATE DATABASE qapractice OWNER qapractice_owner;");
  psql(container, admin, "qapractice", [
    "BEGIN;",
    "REVOKE ALL ON DATABASE qapractice FROM PUBLIC;",
    "GRANT CONNECT ON DATABASE qapractice TO qapractice_api, qapractice_writer, qapractice_reader;",
    "ALTER SCHEMA public OWNER TO qapractice_owner;",
    sql("schema.sql"), sql("seed.sql"), sql("grants.sql"),
    "SELECT internal.reset_data();",
    "COMMIT;",
  ].join("\n"));
}

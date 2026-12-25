// Creates the practice database inside the running container. Usage: npm run db:setup [-- --recreate]
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { databaseExists, install, psql } from "./lib.ts";

const CONTAINER = process.env.DB_CONTAINER ?? "qa-postgres18";
const ADMIN = process.env.DB_ADMIN ?? "qa_user";
const HOST = process.env.DB_ADDRESS ?? "127.0.0.1:5432";
const envFile = fileURLToPath(new URL("../.env", import.meta.url));

try {
  if (databaseExists(CONTAINER, ADMIN)) {
    if (!process.argv.includes("--recreate")) {
      console.log("The database qapractice already exists. Nothing was changed.");
      console.log("Default data back:            npm run db:reset");
      console.log("Delete it and create it anew: npm run db:setup -- --recreate");
      process.exit(0);
    }
    psql(CONTAINER, ADMIN, "postgres", "DROP DATABASE qapractice WITH (FORCE);");
  }

  // Passwords that already exist in .env stay the same, so saved pgAdmin connections keep working.
  const old = existsSync(envFile) ? parseEnv(readFileSync(envFile, "utf8")) : {};
  const password = (name: string) => {
    try {
      return new URL(old[name] ?? "").password || randomBytes(24).toString("hex");
    } catch {
      return randomBytes(24).toString("hex");
    }
  };
  const passwords = { api: password("DATABASE_URL"), writer: password("WRITER_URL"), reader: password("READER_URL") };
  install(CONTAINER, ADMIN, passwords);

  const url = (user: string, secret: string) => `postgresql://${user}:${secret}@${HOST}/qapractice`;
  writeFileSync(envFile, [
    "# Local only. Never commit this file.",
    "# Used by the API",
    `DATABASE_URL=${url("qapractice_api", passwords.api)}`,
    "# SQL practice by hand: SELECT, INSERT, UPDATE, DELETE",
    `WRITER_URL=${url("qapractice_writer", passwords.writer)}`,
    "# Automated tests: SELECT only",
    `READER_URL=${url("qapractice_reader", passwords.reader)}`,
    `PORT=${old.PORT ?? 4000}`,
    `RESET_AFTER_MINUTES=${old.RESET_AFTER_MINUTES ?? 60}`,
    ...(old.ALLOWED_ORIGINS ? [`ALLOWED_ORIGINS=${old.ALLOWED_ORIGINS}`] : []),
    "",
  ].join("\n"), { mode: 0o600 });

  console.log("Database qapractice is ready. The connections are in the file .env");
  console.log("Start the API: npm start");
} catch (error) {
  console.error("Setup failed:", (error as Error).message);
  console.error(`Is Docker running, with the container ${CONTAINER}? After that: npm run db:setup -- --recreate`);
  process.exit(1);
}

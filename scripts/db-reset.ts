import { pool } from "../src/db.ts";
import { resetData } from "../src/reset.ts";

try {
  await resetData();
  console.log("Default data restored");
} catch (error) {
  console.error("Reset failed:", (error as Error).message);
  process.exitCode = 1;
} finally {
  await pool.end();
}

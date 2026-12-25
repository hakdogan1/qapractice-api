import { clearSessions } from "./auth.ts";
import { config } from "./config.ts";
import { one, pool, transaction } from "./db.ts";
import { ApiError } from "./errors.ts";

export async function resetData() {
  await transaction((db) => db.query("SELECT internal.reset_data()"));
  clearSessions();
}

/**
 * Local: the countdown starts again with every change, also with changes made in an SQL tool.
 * Online: it starts with the first change, so a busy visitor cannot keep changed data alive forever.
 */
export async function resetState() {
  const change = config.online ? "min" : "max";
  const row = await one(pool,
    `SELECT (SELECT reset_at FROM internal.last_reset) AS "lastResetAt",
            (SELECT ${change}(changed_at) FROM internal.changes) + $1 * interval '1 minute' AS "nextResetAt"`,
    [config.resetAfterMinutes]);
  return { lastResetAt: row!.lastResetAt as Date, nextResetAt: row!.nextResetAt as Date | null };
}

/** Online: one visitor cannot delete the work of the others again and again. */
export async function checkResetPause() {
  if (!config.online) return;
  const { lastResetAt } = await resetState();
  const retryAfterSeconds = Math.ceil((lastResetAt.getTime() - Date.now()) / 1000 + config.resetPauseMinutes * 60);
  if (retryAfterSeconds > 0)
    throw new ApiError(429, `The data was reset a moment ago. The next reset is possible in ${Math.ceil(retryAfterSeconds / 60)} min`, { retryAfterSeconds });
}

export async function resetIfDue() {
  const { nextResetAt } = await resetState();
  if (!nextResetAt || nextResetAt.getTime() > Date.now()) return false;
  await resetData();
  console.log("Default data restored");
  return true;
}

export function startAutoReset(everyMs = 30_000) {
  const check = () => resetIfDue().catch((error) => console.error("Automatic reset failed:", error.message));
  void check();
  return setInterval(check, everyMs).unref();
}

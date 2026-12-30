import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { signIn, signOut } from "../auth.ts";
import { config } from "../config.ts";
import { page, pool, rows, Where } from "../db.ts";
import { ApiError, notFound } from "../errors.ts";
import { checkResetPause, resetData, resetState } from "../reset.ts";
import { apiId, paging, practiceBug, route, text } from "../route.ts";

const JOB_SECONDS = 2;
const jobs = new Map<string, { readyAt: number }>();
let jobNumber = 2047;

function job(id: unknown) {
  const found = jobs.get(String(id));
  if (!found) throw notFound("Export");
  return { jobId: String(id), ready: found.readyAt <= Date.now() };
}

export const systemRoutes = [
  route({
    id: "health", method: "get", path: "/health", tag: "system", access: "public", status: 200, answer: "Health", errors: [503],
    summary: "Is the API connected to the database?",
    description: "`nextResetAt` is empty while the data is still the default data.",
    handle: async () => ({ mode: config.online ? "online" : "local", api: "connected", database: "connected", ...(await resetState()) }),
  }),
  route({
    id: "reset", method: "post", path: "/reset", tag: "system", access: "admin", status: 200, answer: "ResetState", errors: [503],
    summary: "Put the default data back", description: "Deletes every change, starts the ids again and ends all sessions. Online this works only once in 5 minutes.",
    async handle() {
      await checkResetPause();
      await resetData();
      return resetState();
    },
  }),
  route({
    id: "create-session", perMinute: 10, method: "post", path: "/sessions", tag: "sessions", access: "public", status: 201, answer: "Session", errors: [401, 403],
    summary: "Sign in", description: "Every default user has the password `Practice123!`. The token is valid for 60 minutes.",
    body: z.strictObject({ email: z.string().trim().toLowerCase().min(1).max(200), password: z.string().min(1).max(100) }),
    example: { email: "apitestaccount@mail.hakdogan.com", password: "Practice123!" },
    async handle({ body }) {
      const session = await signIn(body.email, body.password);
      return { token: session.token, userId: apiId("user", session.userId), expiresAt: session.expiresAt };
    },
  }),
  route({
    id: "delete-session", method: "delete", path: "/sessions/current", tag: "sessions", access: "user", status: 204,
    summary: "Delete current session", description: "The practice tokens stay valid after this request.",
    query: practiceBug,
    handle({ query, user }) {
      if (query.practiceBug) throw new ApiError(401, "The token was rejected");
      signOut(user.token);
    },
  }),
  route({
    id: "export-report", method: "get", path: "/reports/export", tag: "reports", access: "staff", status: 202, answer: "ReportJob",
    summary: "Start report export", description: `The answer comes in less than 1 second. The file is ready after about ${JOB_SECONDS} seconds.`,
    query: practiceBug.extend({ format: z.enum(["csv"]) }),
    async handle({ query, res }) {
      if (query.practiceBug) await sleep(1800);
      const jobId = `export-${++jobNumber}`;
      jobs.set(jobId, { readyAt: Date.now() + JOB_SECONDS * 1000 });
      if (jobs.size > 100) jobs.delete(jobs.keys().next().value!);
      res.set("Retry-After", String(JOB_SECONDS)).location(`/api/v1/reports/${jobId}`);
      return { jobId, status: "queued", etaSeconds: JOB_SECONDS };
    },
  }),
  route({
    id: "get-report", method: "get", path: "/reports/{jobId}", tag: "reports", access: "staff", status: 200, answer: "ReportStatus", errors: [404],
    summary: "Status of a report export",
    handle({ req }) {
      const { jobId, ready } = job(req.params.jobId);
      return { jobId, status: ready ? "ready" : "queued", file: ready ? `/api/v1/reports/${jobId}/file` : null };
    },
  }),
  route({
    id: "get-report-file", method: "get", path: "/reports/{jobId}/file", tag: "reports", access: "staff", status: 200, answer: "text/csv", errors: [404, 409],
    summary: "Download the orders as CSV",
    async handle({ req, res }) {
      const { jobId, ready } = job(req.params.jobId);
      if (!ready) throw new ApiError(409, "The export is not ready yet");
      const orders = await rows(pool,
        `SELECT o.id, u.email, o.status, o.total, o.currency, o.created_at
         FROM orders o JOIN users u ON u.id = o.user_id ORDER BY o.id`);
      const cell = (value: string) => (/[",\n]/.test(value) ? `"${value.replaceAll('"', '""')}"` : value);
      const lines = orders.map((o) =>
        [apiId("order", o.id), cell(o.email), o.status, o.total.toFixed(2), o.currency, o.created_at.toISOString()].join(","));
      res.attachment(`${jobId}.csv`).type("text/csv")
        .send(["orderId,email,status,total,currency,createdAt", ...lines, ""].join("\n"));
    },
  }),
  route({
    id: "list-audit-log", method: "get", path: "/audit-log", tag: "system", access: "admin", status: 200, answer: "AuditEntry[page]",
    summary: "Who changed what", description: "Newest first.",
    query: z.strictObject({ ...paging, action: text(50).optional() }),
    async handle({ query }) {
      const where = new Where().add("a.action = ?", query.action);
      return page({
        ...query, where, orderBy: "a.id DESC", from: "audit_log a LEFT JOIN users u ON u.id = a.user_id",
        select: `a.id, a.action, a.entity, a.entity_id AS "entityId", u.email AS "changedBy", a.details, a.created_at AS "createdAt"`,
      });
    },
  }),
];

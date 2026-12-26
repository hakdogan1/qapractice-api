import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import express, { type NextFunction, type Request, type Response } from "express";
import { authenticate, type CurrentUser } from "./auth.ts";
import { config } from "./config.ts";
import { ApiError, notFound, toApiError } from "./errors.ts";
import { checkFreeSpace, limitRoute, limitVisitor } from "./limits.ts";
import { buildOpenApi } from "./openapi.ts";
import { parse, type Route } from "./route.ts";
import { orderRoutes } from "./routes/orders.ts";
import { productRoutes } from "./routes/products.ts";
import { sqlRoutes } from "./routes/sql.ts";
import { systemRoutes } from "./routes/system.ts";
import { userRoutes } from "./routes/users.ts";

export const routes: Route[] = [...userRoutes, ...productRoutes, ...orderRoutes, ...sqlRoutes, ...systemRoutes];

const DOCS = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>QA Practice API</title>
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" href="data:,"><link rel="stylesheet" href="/docs/swagger-ui.css"></head>
<body><div id="docs"></div><script src="/docs/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({ url: "/openapi.json", dom_id: "#docs", persistAuthorization: true })</script></body></html>`;

const SAVES = new Set<Route["method"]>(["post", "put", "patch"]);
/** POST, but without a new row for the visitor. A full database must stay readable and must allow a reset. */
const NOT_SAVING = new Set(["reset", "run-sql", "create-session"]);

const address = (route: Route) => `/api/v1${route.path.replace(/\{(\w+)\}/g, ":$1")}`;

function register(app: express.Express, route: Route) {
  app[route.method](address(route), async (req: Request, res: Response) => {
    if (route.perMinute) limitRoute(req, route.id, route.perMinute);
    // Order of the checks: 401, then 403, then 400.
    const user = route.access === "public" ? undefined : await authenticate(req.get("authorization"));
    if ((route.access === "admin" && user!.role !== "admin") || (route.access === "staff" && user!.role === "customer"))
      throw new ApiError(403, "This token has no permission for the request");
    const query = route.query ? parse(route.query, req.query, "query") : {};
    const body = route.body ? parse(route.body, req.body, "body") : undefined;

    if (SAVES.has(route.method) && !NOT_SAVING.has(route.id)) await checkFreeSpace();
    const answer = await route.handle({ req, res, query, body, user: user as CurrentUser });
    if (res.headersSent) return;
    res.status(route.status);
    if (route.status === 204) res.end();
    else res.json(answer);
  });
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.disable("etag");
  app.set("trust proxy", config.proxies);

  app.use((req, res, next) => {
    res.set({ "X-Request-Id": randomUUID(), "Cache-Control": "no-store", Vary: "Origin" });
    const origin = req.get("origin");
    if (origin && config.allowedOrigins.includes(origin)) {
      res.set({
        "Access-Control-Allow-Origin": origin,
        // The API page lets people send their own headers, so every requested header is allowed.
        "Access-Control-Allow-Headers": req.get("access-control-request-headers") ?? "Authorization, Content-Type",
        "Access-Control-Allow-Methods": "GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS",
        "Access-Control-Expose-Headers": "*",
      });
    }
    if (req.method === "OPTIONS") return void res.status(204).end();
    limitVisitor(req, res);
    next();
  });
  app.use(express.json({ limit: "100kb" }));

  const openApi = buildOpenApi(routes);
  app.get("/", (_req, res) => res.redirect("/docs"));
  app.get("/openapi.json", (req, res) => void res.json({ ...openApi, servers: [{ url: `${config.publicUrl || `http://${req.get("host")}`}/api/v1` }] }));
  app.get("/docs", (_req, res) => void res.type("html").send(DOCS));
  app.use("/docs", express.static(fileURLToPath(new URL("../vendor/swagger-ui", import.meta.url))));
  for (const route of routes) register(app, route);
  // The address exists, but not with this method.
  for (const [path, same] of Map.groupBy(routes, address)) {
    const allowed = same.map((route) => route.method.toUpperCase()).flatMap((method) => (method === "GET" ? ["GET", "HEAD"] : [method]));
    app.all(path, (req, res) => {
      res.set("Allow", allowed.join(", "));
      throw new ApiError(405, `${req.method} is not allowed for this address`);
    });
  }

  app.use(() => {
    throw notFound("Address");
  });
  // Express knows an error handler by its four parameters.
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const answer = toApiError(error);
    if (answer.status === 401) res.set("WWW-Authenticate", "Bearer");
    if (answer.status === 429) res.set("Retry-After", String((answer.details as { retryAfterSeconds: number }).retryAfterSeconds));
    res.status(answer.status).json(answer.body);
  });
  return app;
}

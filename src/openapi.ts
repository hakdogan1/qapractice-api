import { z } from "zod";
import { models, pageFields, splitAnswer, type Answer } from "./models.ts";
import type { Access, Route } from "./route.ts";

const ACCESS: Record<Access, string> = {
  public: "No token needed.",
  user: "Any valid token.",
  staff: "Role qa or admin.",
  admin: "Role admin.",
};

const ERROR_TEXT: Record<number, string> = {
  400: "Invalid request", 401: "Missing or invalid token", 402: "Payment declined", 403: "Not allowed for this token",
  404: "Not found", 409: "Conflict with the saved data", 429: "Too many requests (online only)", 503: "Database not reachable, data locked or database full",
};

/** Real values from the default data, so "Try it out" works without typing. */
const PATH_EXAMPLES: Record<string, Record<string, string>> = {
  users: { id: "u-1001", addressId: "1" },
  products: { sku: "PW-01" },
  orders: { id: "ord-7001" },
  reports: { jobId: "export-2048" },
};
const EXAMPLES_BY_ROUTE: Record<string, string> = { "delete-user": "u-1041", "delete-product": "DK-10", "patch-order": "ord-7200" };

const TAGS = [
  { name: "users", description: "Users and their addresses" },
  { name: "products", description: "Products, categories and reviews" },
  { name: "orders", description: "Orders with items and payments" },
  { name: "sql", description: "Your own SQL on the practice tables" },
  { name: "sessions", description: "Sign in and sign out" },
  { name: "reports", description: "Report exports" },
  { name: "system", description: "Connection, reset and audit log" },
];

const jsonSchema = (schema: z.ZodType, io: "input" | "output" = "input") => {
  const result = z.toJSONSchema(schema, {
    target: "openapi-3.0", io, unrepresentable: "any",
    override({ jsonSchema }) {
      // The address of a rule nobody reads, and limits that only mean "a normal number".
      if (jsonSchema.format === "email" || jsonSchema.format === "date" || jsonSchema.format === "date-time") delete jsonSchema.pattern;
      if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
      if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
    },
  }) as Record<string, unknown>;
  delete result.$schema;
  return result as { properties?: Record<string, object>; required?: string[] };
};

function answerContent(answer: Answer) {
  if (answer === "text/csv") return { "text/csv": { schema: { type: "string" } } };
  const { name, list, paged } = splitAnswer(answer);
  const item = { $ref: `#/components/schemas/${name}` };
  const page = jsonSchema(z.object(paged ? pageFields : {}), "output").properties;
  const schema = list
    ? { type: "object", required: ["data", ...Object.keys(page ?? {})], properties: { data: { type: "array", items: item }, ...page } }
    : item;
  return { "application/json": { schema } };
}

function operation(route: Route) {
  const errors = new Set<number>([429, 503, ...(route.errors ?? [])]);
  if (route.query || route.body) errors.add(400);
  if (route.access !== "public") errors.add(401);
  if (route.access === "staff" || route.access === "admin") errors.add(403);
  const query = route.query && jsonSchema(route.query);

  return {
    operationId: route.id,
    tags: [route.tag],
    summary: route.summary,
    description: [route.description, ACCESS[route.access]].filter(Boolean).join("\n\n"),
    security: route.access === "public" ? [] : [{ token: [] }],
    parameters: [
      ...[...route.path.matchAll(/\{(\w+)\}/g)].map(([, name]) => ({
        name, in: "path", required: true, schema: { type: "string" },
        example: (name !== "addressId" && EXAMPLES_BY_ROUTE[route.id]) || PATH_EXAMPLES[route.path.split("/")[1]!]?.[name!],
      })),
      ...Object.entries(query?.properties ?? {}).map(([name, schema]) => ({
        name, in: "query", required: "default" in schema ? false : (query?.required?.includes(name) ?? false), schema,
      })),
    ],
    ...(route.body && {
      requestBody: { required: true, content: { "application/json": { schema: jsonSchema(route.body), example: route.example } } },
    }),
    responses: {
      [route.status]: { description: "Successful operation", ...(route.answer && { content: answerContent(route.answer) }) },
      ...Object.fromEntries([...errors].sort().map((status) => [
        status, { description: ERROR_TEXT[status], content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } } },
      ])),
    },
  };
}

export function buildOpenApi(routes: Route[]) {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) (paths[route.path] ??= {})[route.method] = operation(route);
  return {
    openapi: "3.0.3",
    info: {
      title: "QA Practice API",
      version: "0.1.0",
      description:
        "A practice shop with a real PostgreSQL database. Click **Authorize** and enter `qa-training-token` or `admin-training-token`. " +
        "**Online:** everyone shares the same data, and the default data comes back 60 minutes after the first change. SQL can only read. Never enter real personal data. " +
        "**On your computer:** the default data comes back 60 minutes after the last change.",
      contact: { name: "Hasan Akdogan", url: "https://www.hakdogan.com" },
    },
    servers: [{ url: "http://localhost:4000/api/v1" }],
    tags: TAGS,
    paths,
    components: {
      securitySchemes: { token: { type: "http", scheme: "bearer" } },
      schemas: {
        ...Object.fromEntries(Object.entries(models).map(([name, schema]) => [name, jsonSchema(schema, "output")])),
        ApiError: {
          type: "object",
          required: ["error", "message"],
          properties: { error: { type: "string", example: "not_found" }, message: { type: "string" }, details: {} },
        },
      },
    },
  };
}

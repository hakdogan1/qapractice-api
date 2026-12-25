// Writes the API description to a file. Usage: npm run openapi -- <file>
import { writeFileSync } from "node:fs";
process.env.DATABASE_URL ??= "postgresql://not-used";
const { routes } = await import("../src/app.ts");
const { buildOpenApi } = await import("../src/openapi.ts");
const file = process.argv[2];
if (!file) throw new Error("Give the path of the file to write");
writeFileSync(file, `${JSON.stringify(buildOpenApi(routes), null, 2)}\n`);
console.log(`${routes.length} operations written`);

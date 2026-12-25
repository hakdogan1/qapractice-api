import { createApp } from "./app.ts";
import { config } from "./config.ts";
import { pool } from "./db.ts";
import { startAutoReset } from "./reset.ts";

// Only this computer can reach the API.
const server = createApp().listen(config.port, "127.0.0.1", (error?: Error) => {
  if (error) {
    console.error("The API could not start:", error.message);
    process.exit(1);
  }
  console.log(`API:  http://localhost:${config.port}/api/v1/health`);
  console.log(`Docs: http://localhost:${config.port}/docs`);
  startAutoReset();
});

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => server.close(() => void pool.end()));
}

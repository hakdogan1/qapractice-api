// The start file for the "Setup Node.js App" page of cPanel. It loads this file with require().
import("./src/server.ts").catch((error) => {
  console.error("The API could not start:", error.message);
  process.exit(1);
});

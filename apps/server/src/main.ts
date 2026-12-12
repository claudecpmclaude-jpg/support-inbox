import { buildApp } from "./app.js";
import { loadConfig } from "./config.js";
import { createPool, migrate } from "./db.js";

const config = loadConfig();
const pool = createPool(config.DATABASE_URL);
await migrate(pool);

const { server } = await buildApp(config, pool);

const shutdown = async (signal: string): Promise<void> => {
  server.log.info({ signal }, "shutting down");
  await server.close();
  await pool.end();
  process.exit(0);
};
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

await server.listen({ port: config.PORT, host: config.HOST });

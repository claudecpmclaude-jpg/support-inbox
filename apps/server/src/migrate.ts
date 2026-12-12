import { createPool, migrate } from "./db.js";

const pool = createPool(process.env.DATABASE_URL ?? "");
const applied = await migrate(pool);
console.log(applied.length ? `applied: ${applied.join(", ")}` : "database is up to date");
await pool.end();

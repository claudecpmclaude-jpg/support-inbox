import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import pg from "pg";
import type { Conversation, InboxEvent, Message } from "@inbox/protocol";

// bigint columns come back as strings by default; every id here fits in 2^53.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v));

export type Pool = pg.Pool;
export type Queryable = pg.Pool | pg.PoolClient;

export function createPool(connectionString: string): pg.Pool {
  return new pg.Pool({ connectionString, max: 10 });
}

export async function withTransaction<T>(
  pool: pg.Pool,
  fn: (client: pg.PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await fn(client);
    await client.query("COMMIT");
    return result;
  } catch (err) {
    await client.query("ROLLBACK");
    throw err;
  } finally {
    client.release();
  }
}

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

/** Apply every migrations/*.sql file not applied yet, in name order, each in a transaction. */
export async function migrate(pool: pg.Pool): Promise<string[]> {
  await pool.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const files = (await readdir(MIGRATIONS_DIR)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  for (const file of files) {
    await withTransaction(pool, async (client) => {
      // Serialize concurrent migrators (several instances starting at once).
      await client.query("SELECT pg_advisory_xact_lock(7001)");
      const done = await client.query("SELECT 1 FROM schema_migrations WHERE name = $1", [file]);
      if (done.rowCount) return;
      await client.query(await readFile(path.join(MIGRATIONS_DIR, file), "utf8"));
      await client.query("INSERT INTO schema_migrations (name) VALUES ($1)", [file]);
      applied.push(file);
    });
  }
  return applied;
}

// ---------------------------------------------------------------- row mapping

export interface ConversationRow {
  id: number;
  subject: string;
  customer_name: string;
  customer_email: string;
  status: Conversation["status"];
  assignee_id: number | null;
  version: number;
  revision: number;
  created_at: Date;
  updated_at: Date;
  last_message_at: Date;
  last_message_preview: string;
}

export function toConversation(r: ConversationRow): Conversation {
  return {
    id: r.id,
    subject: r.subject,
    customerName: r.customer_name,
    customerEmail: r.customer_email,
    status: r.status,
    assigneeId: r.assignee_id,
    version: r.version,
    revision: r.revision,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    lastMessageAt: r.last_message_at.toISOString(),
    lastMessagePreview: r.last_message_preview,
  };
}

export interface MessageRow {
  id: number;
  conversation_id: number;
  author_type: Message["authorType"];
  author_agent_id: number | null;
  body: string;
  internal: boolean;
  created_at: Date;
}

export function toMessage(r: MessageRow): Message {
  return {
    id: r.id,
    conversationId: r.conversation_id,
    authorType: r.author_type,
    authorAgentId: r.author_agent_id,
    body: r.body,
    internal: r.internal,
    createdAt: r.created_at.toISOString(),
  };
}

export interface EventRow {
  id: number;
  conversation_id: number;
  type: InboxEvent["type"];
  audience: "agents" | "all";
  payload: Record<string, unknown>;
}

export function toEvent(r: EventRow): InboxEvent {
  return { id: r.id, type: r.type, ...r.payload } as InboxEvent;
}

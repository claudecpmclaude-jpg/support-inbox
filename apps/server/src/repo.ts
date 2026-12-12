import type { Conversation, ConversationStatus, InboxEvent, Message } from "@inbox/protocol";
import { hashToken, newToken } from "./auth.js";
import {
  type ConversationRow,
  type EventRow,
  type MessageRow,
  type Pool,
  type Queryable,
  toConversation,
  toEvent,
  toMessage,
  withTransaction,
} from "./db.js";

/** Any constant works; it only has to be the same for every writer of events. */
const EVENT_LOCK = 42_4242;
const PREVIEW_LENGTH = 140;

export class NotFoundError extends Error {}
export class ConflictError extends Error {
  constructor(readonly current: Conversation) {
    super("conversation was changed by someone else");
  }
}
export class BadReferenceError extends Error {}

type EventBody =
  | { type: "conversation.created"; conversation: Conversation }
  | { type: "conversation.updated"; conversation: Conversation }
  | { type: "message.created"; message: Message; conversation: Conversation };

/**
 * Append an event inside the caller's transaction. The advisory lock is held
 * until commit, so event ids are handed out in commit order and a reader
 * that has seen id N can never later find an id below N.
 */
export async function appendEvent(
  client: Queryable,
  conversationId: number,
  audience: "agents" | "all",
  body: EventBody,
): Promise<InboxEvent> {
  await client.query("SELECT pg_advisory_xact_lock($1)", [EVENT_LOCK]);
  const { type, ...payload } = body;
  const { rows } = await client.query<{ id: number }>(
    "INSERT INTO events (conversation_id, type, audience, payload) VALUES ($1, $2, $3, $4) RETURNING id",
    [conversationId, type, audience, JSON.stringify(payload)],
  );
  return { id: rows[0]!.id, ...body };
}

function preview(body: string): string {
  const flat = body.replace(/\s+/g, " ").trim();
  return flat.length > PREVIEW_LENGTH ? `${flat.slice(0, PREVIEW_LENGTH - 1)}…` : flat;
}

// ---------------------------------------------------------------- conversations

export interface ListOptions {
  status: ConversationStatus;
  assignee: "me" | "unassigned" | "any";
  agentId: number;
  limit: number;
  cursor?: string | undefined;
}

function encodeCursor(c: Conversation): string {
  return Buffer.from(JSON.stringify([c.lastMessageAt, c.id])).toString("base64url");
}

function decodeCursor(cursor: string): [string, number] {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString());
    if (Array.isArray(value) && typeof value[0] === "string" && Number.isInteger(value[1])) {
      return [value[0], value[1] as number];
    }
  } catch {
    // fall through
  }
  throw new BadReferenceError("invalid cursor");
}

/** Newest activity first, keyset-paginated on (last_message_at, id). */
export async function listConversations(
  db: Queryable,
  opts: ListOptions,
): Promise<{ items: Conversation[]; nextCursor: string | null }> {
  const params: unknown[] = [opts.status];
  const where = ["status = $1"];
  if (opts.assignee === "me") {
    params.push(opts.agentId);
    where.push(`assignee_id = $${params.length}`);
  } else if (opts.assignee === "unassigned") {
    where.push("assignee_id IS NULL");
  }
  if (opts.cursor) {
    const [at, id] = decodeCursor(opts.cursor);
    params.push(at, id);
    where.push(`(last_message_at, id) < ($${params.length - 1}::timestamptz, $${params.length})`);
  }
  params.push(opts.limit + 1);
  const { rows } = await db.query<ConversationRow>(
    `SELECT * FROM conversations WHERE ${where.join(" AND ")}
      ORDER BY last_message_at DESC, id DESC LIMIT $${params.length}`,
    params,
  );
  const items = rows.slice(0, opts.limit).map(toConversation);
  const last = items[items.length - 1];
  return { items, nextCursor: rows.length > opts.limit && last ? encodeCursor(last) : null };
}

export async function getConversation(db: Queryable, id: number): Promise<Conversation> {
  const { rows } = await db.query<ConversationRow>("SELECT * FROM conversations WHERE id = $1", [id]);
  if (!rows[0]) throw new NotFoundError(`conversation ${id} not found`);
  return toConversation(rows[0]);
}

export async function listMessages(
  db: Queryable,
  conversationId: number,
  opts: { includeInternal: boolean },
): Promise<Message[]> {
  const { rows } = await db.query<MessageRow>(
    `SELECT * FROM messages WHERE conversation_id = $1 ${opts.includeInternal ? "" : "AND NOT internal"}
      ORDER BY id`,
    [conversationId],
  );
  return rows.map(toMessage);
}

export async function startConversation(
  pool: Pool,
  input: { name: string; email: string; subject: string; body: string },
): Promise<{ conversation: Conversation; message: Message; token: string; events: InboxEvent[] }> {
  const token = newToken();
  return withTransaction(pool, async (client) => {
    const conv = await client.query<ConversationRow>(
      `INSERT INTO conversations (subject, customer_name, customer_email, customer_token_hash, last_message_preview)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [input.subject, input.name, input.email, hashToken(token), preview(input.body)],
    );
    const conversation = toConversation(conv.rows[0]!);
    const msg = await client.query<MessageRow>(
      `INSERT INTO messages (conversation_id, author_type, body) VALUES ($1, 'customer', $2) RETURNING *`,
      [conversation.id, input.body],
    );
    const message = toMessage(msg.rows[0]!);
    const events = [
      await appendEvent(client, conversation.id, "all", { type: "conversation.created", conversation }),
      await appendEvent(client, conversation.id, "all", { type: "message.created", message, conversation }),
    ];
    return { conversation, message, token, events };
  });
}

export async function addMessage(
  pool: Pool,
  input: {
    conversationId: number;
    author: { agentId: number } | "customer";
    body: string;
    internal: boolean;
  },
): Promise<{ message: Message; conversation: Conversation; event: InboxEvent }> {
  return withTransaction(pool, async (client) => {
    // Internal notes do not change what the list shows as the latest message.
    const conv = await client.query<ConversationRow>(
      input.internal
        ? `UPDATE conversations SET revision = revision + 1, updated_at = clock_timestamp()
            WHERE id = $1 RETURNING *`
        : `UPDATE conversations
              SET revision = revision + 1, updated_at = clock_timestamp(),
                  last_message_at = clock_timestamp(), last_message_preview = $2,
                  -- a customer writing back reopens a pending or closed conversation
                  status = CASE WHEN $3 THEN 'open' ELSE status END,
                  version = CASE WHEN $3 AND status <> 'open' THEN version + 1 ELSE version END
            WHERE id = $1 RETURNING *`,
      input.internal
        ? [input.conversationId]
        : [input.conversationId, preview(input.body), input.author === "customer"],
    );
    if (!conv.rows[0]) throw new NotFoundError(`conversation ${input.conversationId} not found`);
    const conversation = toConversation(conv.rows[0]);

    const agentId = input.author === "customer" ? null : input.author.agentId;
    const msg = await client.query<MessageRow>(
      `INSERT INTO messages (conversation_id, author_type, author_agent_id, body, internal)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [input.conversationId, agentId === null ? "customer" : "agent", agentId, input.body, input.internal],
    );
    const message = toMessage(msg.rows[0]!);
    const event = await appendEvent(client, input.conversationId, input.internal ? "agents" : "all", {
      type: "message.created",
      message,
      conversation,
    });
    return { message, conversation, event };
  });
}

/** Optimistic concurrency: the update applies only if `version` is still current. */
export async function updateConversation(
  pool: Pool,
  id: number,
  changes: {
    status?: ConversationStatus | undefined;
    assigneeId?: number | null | undefined;
    version: number;
  },
): Promise<{ conversation: Conversation; event: InboxEvent }> {
  return withTransaction(pool, async (client) => {
    const sets = ["version = version + 1", "revision = revision + 1", "updated_at = clock_timestamp()"];
    const params: unknown[] = [id, changes.version];
    if (changes.status !== undefined) {
      params.push(changes.status);
      sets.push(`status = $${params.length}`);
    }
    if (changes.assigneeId !== undefined) {
      params.push(changes.assigneeId);
      sets.push(`assignee_id = $${params.length}`);
    }
    let rows: ConversationRow[];
    try {
      ({ rows } = await client.query<ConversationRow>(
        `UPDATE conversations SET ${sets.join(", ")} WHERE id = $1 AND version = $2 RETURNING *`,
        params,
      ));
    } catch (err) {
      if ((err as { code?: string }).code === "23503") throw new BadReferenceError("unknown assignee");
      throw err;
    }
    if (!rows[0]) {
      const current = await getConversation(client, id); // throws NotFound if missing
      throw new ConflictError(current);
    }
    const conversation = toConversation(rows[0]);
    const event = await appendEvent(client, id, "all", { type: "conversation.updated", conversation });
    return { conversation, event };
  });
}

// ---------------------------------------------------------------- events

export async function latestEventId(db: Queryable): Promise<number> {
  const { rows } = await db.query<{ id: number }>("SELECT coalesce(max(id), 0)::bigint AS id FROM events");
  return rows[0]!.id;
}

export interface StoredEvent {
  event: InboxEvent;
  conversationId: number;
  audience: "agents" | "all";
}

export async function eventsAfter(
  db: Queryable,
  afterId: number,
  limit: number,
  scope?: { conversationId: number },
): Promise<StoredEvent[]> {
  const { rows } = await db.query<EventRow>(
    scope
      ? `SELECT * FROM events WHERE id > $1 AND conversation_id = $3 AND audience = 'all' ORDER BY id LIMIT $2`
      : `SELECT * FROM events WHERE id > $1 ORDER BY id LIMIT $2`,
    scope ? [afterId, limit, scope.conversationId] : [afterId, limit],
  );
  return rows.map((r) => ({ event: toEvent(r), conversationId: r.conversation_id, audience: r.audience }));
}

export async function listAgents(db: Queryable): Promise<{ id: number; name: string; email: string }[]> {
  const { rows } = await db.query<{ id: number; name: string; email: string }>(
    "SELECT id, name, email FROM agents ORDER BY name",
  );
  return rows;
}

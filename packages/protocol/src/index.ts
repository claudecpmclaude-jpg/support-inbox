/**
 * Types and validation shared by the server and the web app: REST bodies,
 * the records the API returns, and every message that crosses the WebSocket.
 */
import { z } from "zod";

export const MAX_MESSAGE_LENGTH = 10_000;

export const ConversationStatus = z.enum(["open", "pending", "closed"]);
export type ConversationStatus = z.infer<typeof ConversationStatus>;

export const Agent = z.object({
  id: z.number().int(),
  name: z.string(),
  email: z.string(),
});
export type Agent = z.infer<typeof Agent>;

export const Conversation = z.object({
  id: z.number().int(),
  subject: z.string(),
  customerName: z.string(),
  customerEmail: z.string(),
  status: ConversationStatus,
  assigneeId: z.number().int().nullable(),
  /** Bumped by status or assignee changes; PATCH must send the version it last saw. */
  version: z.number().int(),
  /** Bumped by every change, new messages included; the highest revision is the newest snapshot. */
  revision: z.number().int(),
  createdAt: z.string(),
  updatedAt: z.string(),
  lastMessageAt: z.string(),
  lastMessagePreview: z.string(),
});
export type Conversation = z.infer<typeof Conversation>;

export const AuthorType = z.enum(["agent", "customer"]);
export type AuthorType = z.infer<typeof AuthorType>;

export const Message = z.object({
  id: z.number().int(),
  conversationId: z.number().int(),
  authorType: AuthorType,
  authorAgentId: z.number().int().nullable(),
  body: z.string(),
  /** Internal notes are visible to agents only. */
  internal: z.boolean(),
  createdAt: z.string(),
});
export type Message = z.infer<typeof Message>;

// ---------------------------------------------------------------- events
// Stored in the events table, numbered in commit order, replayed on reconnect.

export const InboxEvent = z.discriminatedUnion("type", [
  z.object({ id: z.number().int(), type: z.literal("conversation.created"), conversation: Conversation }),
  z.object({ id: z.number().int(), type: z.literal("conversation.updated"), conversation: Conversation }),
  z.object({
    id: z.number().int(),
    type: z.literal("message.created"),
    message: Message,
    conversation: Conversation,
  }),
]);
export type InboxEvent = z.infer<typeof InboxEvent>;

// ---------------------------------------------------------------- REST bodies

export const LoginBody = z.object({
  email: z.string().trim().toLowerCase().pipe(z.email()),
  password: z.string().min(1).max(200),
});

const MessageText = z.string().trim().min(1).max(MAX_MESSAGE_LENGTH);

export const ReplyBody = z.object({
  body: MessageText,
  internal: z.boolean().default(false),
});

export const UpdateConversationBody = z
  .object({
    status: ConversationStatus.optional(),
    assigneeId: z.number().int().positive().nullable().optional(),
    version: z.number().int().positive(),
  })
  .refine((v) => v.status !== undefined || v.assigneeId !== undefined, {
    message: "nothing to update",
  });

export const StartConversationBody = z.object({
  name: z.string().trim().min(1).max(100),
  email: z.string().trim().toLowerCase().pipe(z.email()),
  subject: z.string().trim().min(1).max(200),
  body: MessageText,
});

export const CustomerMessageBody = z.object({ body: MessageText });

export const ListQuery = z.object({
  status: ConversationStatus.default("open"),
  assignee: z.enum(["me", "unassigned", "any"]).default("any"),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  /** Opaque cursor from the previous page. */
  cursor: z.string().optional(),
});

// ---------------------------------------------------------------- WebSocket

export const ClientMessage = z.discriminatedUnion("type", [
  /** Customers authenticate with the token they got when they opened the conversation. */
  z.object({ type: z.literal("auth"), conversationId: z.number().int(), token: z.string().min(1) }),
  /** First message after connecting: replay everything after lastEventId. */
  z.object({ type: z.literal("hello"), lastEventId: z.number().int().nonnegative().nullable() }),
  z.object({ type: z.literal("typing"), conversationId: z.number().int() }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

export type ServerMessage =
  | { type: "ready"; lastEventId: number }
  | { type: "event"; event: InboxEvent }
  | { type: "typing"; conversationId: number; agentId: number; name: string }
  /** Too many missed events to replay: reload state over REST, then say hello again. */
  | { type: "resync"; lastEventId: number }
  | { type: "error"; message: string };

/** Close codes the server uses, so clients know whether to reconnect. */
export const CloseCode = {
  unauthorized: 4401,
  badMessage: 4400,
} as const;

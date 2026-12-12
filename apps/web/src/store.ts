import type { Conversation, InboxEvent, Message } from "@inbox/protocol";

/**
 * Client-side state, updated from two sources that can overlap: REST
 * snapshots and WebSocket events. Every update is idempotent and
 * order-tolerant, so applying the same event twice, or an event that is
 * older than a snapshot already loaded, changes nothing.
 */
export interface InboxState {
  conversations: ReadonlyMap<number, Conversation>;
  /** Messages per conversation, sorted by id. Only loaded threads are present. */
  messages: ReadonlyMap<number, readonly Message[]>;
}

export const emptyState: InboxState = { conversations: new Map(), messages: new Map() };

/** Keep whichever snapshot of a conversation is newer. */
export function upsertConversation(state: InboxState, incoming: Conversation): InboxState {
  const current = state.conversations.get(incoming.id);
  if (current && current.revision >= incoming.revision) return state;
  const conversations = new Map(state.conversations);
  conversations.set(incoming.id, incoming);
  return { ...state, conversations };
}

export function upsertConversations(state: InboxState, list: readonly Conversation[]): InboxState {
  return list.reduce(upsertConversation, state);
}

/** Insert messages by id: duplicates are dropped, the result stays sorted. */
export function mergeMessages(
  state: InboxState,
  conversationId: number,
  incoming: readonly Message[],
): InboxState {
  const current = state.messages.get(conversationId) ?? [];
  const byId = new Map(current.map((m) => [m.id, m]));
  let changed = false;
  for (const m of incoming) {
    if (!byId.has(m.id)) {
      byId.set(m.id, m);
      changed = true;
    }
  }
  if (!changed && state.messages.has(conversationId)) return state;
  const messages = new Map(state.messages);
  messages.set(
    conversationId,
    [...byId.values()].sort((a, b) => a.id - b.id),
  );
  return { ...state, messages };
}

export function applyEvent(state: InboxState, event: InboxEvent): InboxState {
  const next = upsertConversation(state, event.conversation);
  if (event.type !== "message.created") return next;
  // Only threads that are open on screen keep their messages in memory;
  // others are loaded in full when opened.
  if (!next.messages.has(event.message.conversationId)) return next;
  return mergeMessages(next, event.message.conversationId, [event.message]);
}

export interface ListFilter {
  status: Conversation["status"];
  assignee: "me" | "unassigned" | "any";
}

export function matchesFilter(c: Conversation, filter: ListFilter, myId: number): boolean {
  if (c.status !== filter.status) return false;
  if (filter.assignee === "me") return c.assigneeId === myId;
  if (filter.assignee === "unassigned") return c.assigneeId === null;
  return true;
}

/** Same order as the server: newest activity first, ties by id. */
export function visibleConversations(state: InboxState, filter: ListFilter, myId: number): Conversation[] {
  return [...state.conversations.values()]
    .filter((c) => matchesFilter(c, filter, myId))
    .sort((a, b) => b.lastMessageAt.localeCompare(a.lastMessageAt) || b.id - a.id);
}

import { describe, expect, it } from "vitest";
import type { Conversation, InboxEvent, Message } from "@inbox/protocol";
import {
  applyEvent,
  emptyState,
  mergeMessages,
  upsertConversation,
  visibleConversations,
} from "../src/store";
import { backoff } from "../src/socket";

const conv = (over: Partial<Conversation> = {}): Conversation => ({
  id: 1,
  subject: "Broken lamp",
  customerName: "Marta",
  customerEmail: "marta@example.org",
  status: "open",
  assigneeId: null,
  version: 1,
  revision: 1,
  createdAt: "2026-12-01T10:00:00.000Z",
  updatedAt: "2026-12-01T10:00:00.000Z",
  lastMessageAt: "2026-12-01T10:00:00.000Z",
  lastMessagePreview: "",
  ...over,
});

const msg = (id: number, conversationId = 1): Message => ({
  id,
  conversationId,
  authorType: "customer",
  authorAgentId: null,
  body: `message ${id}`,
  internal: false,
  createdAt: "2026-12-01T10:00:00.000Z",
});

describe("store", () => {
  it("keeps the newer snapshot whatever order they arrive in", () => {
    const newer = conv({ revision: 3, status: "pending" });
    const older = conv({ revision: 2, status: "closed" });
    const s1 = upsertConversation(upsertConversation(emptyState, newer), older);
    const s2 = upsertConversation(upsertConversation(emptyState, older), newer);
    expect(s1.conversations.get(1)).toEqual(newer);
    expect(s2.conversations.get(1)).toEqual(newer);
  });

  it("applying the same event twice changes nothing", () => {
    let state = mergeMessages(emptyState, 1, [msg(1)]);
    const event: InboxEvent = {
      id: 10,
      type: "message.created",
      message: msg(2),
      conversation: conv({ revision: 2 }),
    };
    state = applyEvent(state, event);
    const again = applyEvent(state, event);
    expect(again).toBe(state);
    expect(state.messages.get(1)!.map((m) => m.id)).toEqual([1, 2]);
  });

  it("sorts messages that arrive out of order and drops duplicates", () => {
    const state = mergeMessages(mergeMessages(emptyState, 1, [msg(3), msg(1)]), 1, [msg(2), msg(3)]);
    expect(state.messages.get(1)!.map((m) => m.id)).toEqual([1, 2, 3]);
  });

  it("does not keep messages for threads that are not open", () => {
    const event: InboxEvent = {
      id: 10,
      type: "message.created",
      message: msg(5, 7),
      conversation: conv({ id: 7 }),
    };
    const state = applyEvent(emptyState, event);
    expect(state.conversations.has(7)).toBe(true);
    expect(state.messages.has(7)).toBe(false);
  });

  it("filters and orders the list like the server", () => {
    let state = emptyState;
    state = upsertConversation(state, conv({ id: 1, lastMessageAt: "2026-12-01T10:00:00.000Z" }));
    state = upsertConversation(
      state,
      conv({ id: 2, lastMessageAt: "2026-12-01T11:00:00.000Z", assigneeId: 9 }),
    );
    state = upsertConversation(state, conv({ id: 3, lastMessageAt: "2026-12-01T11:00:00.000Z" }));
    state = upsertConversation(state, conv({ id: 4, status: "closed" }));
    expect(visibleConversations(state, { status: "open", assignee: "any" }, 9).map((c) => c.id)).toEqual([
      3, 2, 1,
    ]);
    expect(visibleConversations(state, { status: "open", assignee: "me" }, 9).map((c) => c.id)).toEqual([2]);
    expect(
      visibleConversations(state, { status: "open", assignee: "unassigned" }, 9).map((c) => c.id),
    ).toEqual([3, 1]);
  });

  it("moves a conversation out of the list when an event changes its status", () => {
    let state = upsertConversation(emptyState, conv());
    state = applyEvent(state, {
      id: 11,
      type: "conversation.updated",
      conversation: conv({ status: "closed", revision: 2 }),
    });
    expect(visibleConversations(state, { status: "open", assignee: "any" }, 1)).toEqual([]);
  });
});

describe("reconnect backoff", () => {
  it("grows exponentially, stays within its window and is capped", () => {
    expect(backoff(0, () => 0)).toBe(250);
    expect(backoff(0, () => 1)).toBe(500);
    expect(backoff(3, () => 1)).toBe(4000);
    expect(backoff(20, () => 1)).toBe(30_000);
    expect(backoff(20, () => 0)).toBe(15_000);
  });
});

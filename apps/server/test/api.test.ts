import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Conversation, Message } from "@inbox/protocol";
import type { Pool } from "../src/db.js";
import {
  ORIGIN,
  loginCookie,
  setupDatabase,
  startConversation,
  startInstance,
  type Instance,
} from "./helpers.js";

let pool: Pool;
let inst: Instance;

beforeEach(async () => {
  if (inst) await inst.app.server.close();
  if (pool) await pool.end();
  pool = await setupDatabase();
  inst = await startInstance(pool);
});

afterAll(async () => {
  await inst.app.server.close();
  await pool.end();
});

const req = (method: "GET" | "POST" | "PATCH", url: string, cookie?: string, payload?: object) =>
  inst.app.server.inject({
    method,
    url,
    headers: { origin: ORIGIN, ...(cookie ? { cookie } : {}) },
    ...(payload ? { payload } : {}),
  });

describe("agent authentication", () => {
  it("rejects a wrong password with the same message as an unknown email", async () => {
    const wrong = await req("POST", "/api/auth/login", undefined, {
      email: "ana@example.com",
      password: "nope-nope",
    });
    const unknown = await req("POST", "/api/auth/login", undefined, {
      email: "who@example.com",
      password: "nope-nope",
    });
    expect(wrong.statusCode).toBe(401);
    expect(unknown.statusCode).toBe(401);
    expect(wrong.json()).toEqual(unknown.json());
  });

  it("sets an HttpOnly session cookie and stores only its hash", async () => {
    const res = await req("POST", "/api/auth/login", undefined, {
      email: "ana@example.com",
      password: "correct horse battery",
    });
    expect(res.statusCode).toBe(200);
    const cookie = res.cookies.find((c) => c.name === "inbox_session")!;
    expect(cookie.httpOnly).toBe(true);
    expect(cookie.sameSite).toBe("Lax");
    const { rows } = await pool.query<{ token_hash: Buffer }>("SELECT token_hash FROM sessions");
    expect(rows).toHaveLength(1);
    expect(rows[0]!.token_hash.toString("utf8")).not.toContain(cookie.value);

    const me = await req("GET", "/api/me", `inbox_session=${cookie.value}`);
    expect(me.json()).toMatchObject({ agent: { name: "Ana" } });
  });

  it("requires a session for the agent API and ends it on logout", async () => {
    expect((await req("GET", "/api/conversations")).statusCode).toBe(401);
    const cookie = await loginCookie(inst, "ana@example.com");
    expect((await req("GET", "/api/conversations", cookie)).statusCode).toBe(200);
    await req("POST", "/api/auth/logout", cookie);
    expect((await req("GET", "/api/conversations", cookie)).statusCode).toBe(401);
  });

  it("refuses state-changing requests from other origins", async () => {
    const cookie = await loginCookie(inst, "ana@example.com");
    const { id } = await startConversation(inst);
    const res = await inst.app.server.inject({
      method: "POST",
      url: `/api/conversations/${id}/messages`,
      headers: { origin: "https://evil.example", cookie },
      payload: { body: "hi" },
    });
    expect(res.statusCode).toBe(403);
  });
});

describe("conversations", () => {
  it("lists newest activity first with a stable cursor", async () => {
    const cookie = await loginCookie(inst, "ana@example.com");
    const ids: number[] = [];
    for (let i = 0; i < 7; i++) ids.push((await startConversation(inst, `Question ${i}`)).id);

    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const res = await req("GET", `/api/conversations?limit=3${cursor ? `&cursor=${cursor}` : ""}`, cookie);
      const page = res.json<{ items: Conversation[]; nextCursor: string | null }>();
      seen.push(...page.items.map((c) => c.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual([...ids].reverse());
  });

  it("filters by assignee", async () => {
    const cookie = await loginCookie(inst, "ana@example.com");
    const a = await startConversation(inst);
    await startConversation(inst);
    const me = (await req("GET", "/api/me", cookie)).json<{ agent: { id: number } }>().agent;
    await req("PATCH", `/api/conversations/${a.id}`, cookie, { assigneeId: me.id, version: 1 });

    const mine = (await req("GET", "/api/conversations?assignee=me", cookie)).json<{
      items: Conversation[];
    }>();
    const unassigned = (await req("GET", "/api/conversations?assignee=unassigned", cookie)).json<{
      items: Conversation[];
    }>();
    expect(mine.items.map((c) => c.id)).toEqual([a.id]);
    expect(unassigned.items).toHaveLength(1);
  });

  it("rejects a stale update with 409 and the current state", async () => {
    const ana = await loginCookie(inst, "ana@example.com");
    const bruno = await loginCookie(inst, "bruno@example.com");
    const { id } = await startConversation(inst);

    const first = await req("PATCH", `/api/conversations/${id}`, ana, { status: "pending", version: 1 });
    expect(first.statusCode).toBe(200);
    const second = await req("PATCH", `/api/conversations/${id}`, bruno, { status: "closed", version: 1 });
    expect(second.statusCode).toBe(409);
    expect(second.json<{ current: Conversation }>().current).toMatchObject({ status: "pending", version: 2 });
  });

  it("rejects an unknown assignee", async () => {
    const cookie = await loginCookie(inst, "ana@example.com");
    const { id } = await startConversation(inst);
    const res = await req("PATCH", `/api/conversations/${id}`, cookie, { assigneeId: 999, version: 1 });
    expect(res.statusCode).toBe(400);
  });

  it("reopens a closed conversation when the customer writes again", async () => {
    const cookie = await loginCookie(inst, "ana@example.com");
    const { id, token } = await startConversation(inst);
    await req("PATCH", `/api/conversations/${id}`, cookie, { status: "closed", version: 1 });
    await inst.app.server.inject({
      method: "POST",
      url: `/api/public/conversations/${id}/messages`,
      headers: { origin: ORIGIN, authorization: `Bearer ${token}` },
      payload: { body: "It happened again" },
    });
    const conv = (await req("GET", `/api/conversations/${id}`, cookie)).json<{
      conversation: Conversation;
    }>();
    expect(conv.conversation).toMatchObject({
      status: "open",
      version: 3,
      lastMessagePreview: "It happened again",
    });
  });
});

describe("customer access", () => {
  it("needs the conversation token", async () => {
    const { id } = await startConversation(inst);
    const other = await startConversation(inst);
    const res = await inst.app.server.inject({
      method: "GET",
      url: `/api/public/conversations/${id}`,
      headers: { authorization: `Bearer ${other.token}` },
    });
    expect(res.statusCode).toBe(401);
  });

  it("never shows internal notes to the customer", async () => {
    const cookie = await loginCookie(inst, "ana@example.com");
    const { id, token } = await startConversation(inst);
    await req("POST", `/api/conversations/${id}/messages`, cookie, {
      body: "Customer is upset",
      internal: true,
    });
    await req("POST", `/api/conversations/${id}/messages`, cookie, { body: "Sorry! Sending a new one." });

    const customer = await inst.app.server.inject({
      method: "GET",
      url: `/api/public/conversations/${id}`,
      headers: { authorization: `Bearer ${token}` },
    });
    const bodies = customer.json<{ messages: Message[] }>().messages.map((m) => m.body);
    expect(bodies).toEqual(["The lamp glass was broken.", "Sorry! Sending a new one."]);

    const agent = (await req("GET", `/api/conversations/${id}`, cookie)).json<{ messages: Message[] }>();
    expect(agent.messages).toHaveLength(3);
    // The internal note did not replace the preview the list shows.
    const conv = (await req("GET", `/api/conversations/${id}`, cookie)).json<{
      conversation: Conversation;
    }>();
    expect(conv.conversation.lastMessagePreview).toBe("Sorry! Sending a new one.");
  });

  it("validates message length", async () => {
    const { id, token } = await startConversation(inst);
    const res = await inst.app.server.inject({
      method: "POST",
      url: `/api/public/conversations/${id}/messages`,
      headers: { origin: ORIGIN, authorization: `Bearer ${token}` },
      payload: { body: "x".repeat(10_001) },
    });
    expect(res.statusCode).toBe(400);
  });
});

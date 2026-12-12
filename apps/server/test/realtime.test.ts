import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CloseCode } from "@inbox/protocol";
import type { Pool } from "../src/db.js";
import {
  Client,
  ORIGIN,
  loginCookie,
  setupDatabase,
  sleep,
  startConversation,
  startInstance,
  type Instance,
} from "./helpers.js";

let pool: Pool;
let a: Instance;
let b: Instance;
const clients: Client[] = [];

async function connect(inst: Instance, headers: Record<string, string> = {}): Promise<Client> {
  const c = await Client.connect(inst.wsUrl, headers);
  clients.push(c);
  return c;
}

async function agentSocket(inst: Instance, email = "ana@example.com"): Promise<Client> {
  return connect(inst, { cookie: await loginCookie(inst, email) });
}

async function customerSocket(inst: Instance, id: number, token: string): Promise<Client> {
  const c = await connect(inst);
  c.send({ type: "auth", conversationId: id, token });
  return c;
}

function reply(inst: Instance, cookie: string, id: number, body: string, internal = false) {
  return inst.app.server.inject({
    method: "POST",
    url: `/api/conversations/${id}/messages`,
    headers: { origin: ORIGIN, cookie },
    payload: { body, internal },
  });
}

function customerWrites(inst: Instance, id: number, token: string, body: string) {
  return inst.app.server.inject({
    method: "POST",
    url: `/api/public/conversations/${id}/messages`,
    headers: { origin: ORIGIN, authorization: `Bearer ${token}` },
    payload: { body },
  });
}

beforeEach(async () => {
  pool = await setupDatabase();
  // Two instances behind an imaginary load balancer, sharing one database.
  a = await startInstance(pool);
  b = await startInstance(pool, { REPLAY_LIMIT: "5" });
});

afterEach(async () => {
  for (const c of clients.splice(0)) c.close();
  await a.app.server.close();
  await b.app.server.close();
  await pool.end();
});

describe("fan-out across instances", () => {
  it("delivers a customer message written on A to an agent connected to B", async () => {
    const agent = await agentSocket(b);
    await agent.ready();
    const { id, token } = await startConversation(a);
    await customerWrites(a, id, token, "Any news?");

    await agent.until(
      (c) => c.events.some((e) => e.type === "message.created" && e.message.body === "Any news?"),
      "message",
    );
    expect(agent.events.map((e) => e.type)).toEqual([
      "conversation.created",
      "message.created",
      "message.created",
    ]);
  });

  it("sends the customer replies but not internal notes", async () => {
    const { id, token } = await startConversation(a);
    const other = await startConversation(a, "Someone else");
    const customer = await customerSocket(b, id, token);
    await customer.ready();

    const cookie = await loginCookie(a, "ana@example.com");
    await reply(a, cookie, id, "Customer sounds upset", true);
    await reply(a, cookie, other.id, "Reply in another conversation");
    await reply(a, cookie, id, "We are sending a new lamp.");

    await customer.until((c) => c.events.length >= 1, "reply");
    await sleep(200);
    const bodies = customer.events.flatMap((e) => (e.type === "message.created" ? [e.message.body] : []));
    expect(bodies).toEqual(["We are sending a new lamp."]);
  });

  it("delivers events in id order with no gaps under concurrent writes on both instances", async () => {
    const agent = await agentSocket(a);
    const start = await agent.ready();
    const { id, token } = await startConversation(a);
    const cookie = await loginCookie(b, "bruno@example.com");

    await Promise.all(
      Array.from({ length: 60 }, (_, i) =>
        i % 2
          ? customerWrites(a, id, token, `customer ${i}`)
          : reply(b, cookie, id, `agent ${i}`, i % 4 === 0),
      ),
    );
    const { rows } = await pool.query<{ id: number }>("SELECT id FROM events WHERE id > $1 ORDER BY id", [
      start,
    ]);
    await agent.until((c) => c.events.length >= rows.length, `${rows.length} events`);
    expect(agent.events.map((e) => e.id)).toEqual(rows.map((r) => r.id));
  });

  it("relays typing indicators to the other instance", async () => {
    const { id, token } = await startConversation(a);
    const ana = await agentSocket(a, "ana@example.com");
    const bruno = await agentSocket(b, "bruno@example.com");
    const customer = await customerSocket(b, id, token);
    await Promise.all([ana.ready(), bruno.ready(), customer.ready()]);

    ana.send({ type: "typing", conversationId: id });
    await bruno.until((c) => c.messages.some((m) => m.type === "typing"), "typing on bruno");
    await customer.until((c) => c.messages.some((m) => m.type === "typing"), "typing on customer");
    await sleep(100);
    expect(ana.messages.some((m) => m.type === "typing")).toBe(false); // not echoed to the typist
  });
});

describe("reconnecting", () => {
  it("replays exactly the events missed while disconnected", async () => {
    const { id, token } = await startConversation(a);
    const first = await agentSocket(a);
    const seen = await first.ready();
    first.close();

    const cookie = await loginCookie(a, "ana@example.com");
    await reply(a, cookie, id, "one");
    await customerWrites(a, id, token, "two");
    await reply(a, cookie, id, "three", true);

    const second = await agentSocket(b);
    const now = await second.ready(seen);
    const bodies = second.events.flatMap((e) => (e.type === "message.created" ? [e.message.body] : []));
    expect(bodies).toEqual(["one", "two", "three"]);
    expect(now).toBe(second.events.at(-1)!.id);
  });

  it("tells the client to reload when it missed more than the replay limit", async () => {
    const { id } = await startConversation(a);
    const first = await agentSocket(b);
    const seen = await first.ready();
    first.close();

    const cookie = await loginCookie(a, "ana@example.com");
    for (let i = 0; i < 6; i++) await reply(a, cookie, id, `msg ${i}`);

    const second = await agentSocket(b); // instance B replays at most 5
    await second.ready(seen);
    expect(second.messages.map((m) => m.type)).toEqual(["resync", "ready"]);
    expect(second.events).toHaveLength(0);
  });

  it("replays only the customer's own conversation", async () => {
    const mine = await startConversation(a);
    const theirs = await startConversation(a, "Not mine");
    const customer = await customerSocket(a, mine.id, mine.token);
    const seen = await customer.ready();
    customer.close();

    const cookie = await loginCookie(a, "ana@example.com");
    await reply(a, cookie, theirs.id, "for someone else");
    await reply(a, cookie, mine.id, "note", true);
    await reply(a, cookie, mine.id, "for you");

    const again = await customerSocket(b, mine.id, mine.token);
    await again.ready(seen);
    const bodies = again.events.flatMap((e) => (e.type === "message.created" ? [e.message.body] : []));
    expect(bodies).toEqual(["for you"]);
  });
});

describe("socket security", () => {
  it("closes a socket from a foreign origin even with a valid session", async () => {
    const cookie = await loginCookie(a, "ana@example.com");
    const c = await connect(a, { cookie, origin: "https://evil.example" });
    expect(await c.waitForClose()).toBe(CloseCode.unauthorized);
  });

  it("closes a customer socket with the wrong token", async () => {
    const { id } = await startConversation(a);
    const other = await startConversation(a);
    const c = await customerSocket(a, id, other.token);
    expect(await c.waitForClose()).toBe(CloseCode.unauthorized);
  });

  it("closes a socket that says hello before authenticating", async () => {
    const c = await connect(a);
    c.send({ type: "hello", lastEventId: null });
    expect(await c.waitForClose()).toBe(CloseCode.unauthorized);
  });

  it("closes a socket that sends malformed messages", async () => {
    const c = await agentSocket(a);
    c.socket.send("not json");
    expect(await c.waitForClose()).toBe(CloseCode.badMessage);
  });

  it("does not let a customer send typing indicators as an agent", async () => {
    const { id, token } = await startConversation(a);
    const agent = await agentSocket(a);
    const customer = await customerSocket(a, id, token);
    await Promise.all([agent.ready(), customer.ready()]);
    customer.send({ type: "typing", conversationId: id });
    await sleep(200);
    expect(agent.messages.some((m) => m.type === "typing")).toBe(false);
  });
});

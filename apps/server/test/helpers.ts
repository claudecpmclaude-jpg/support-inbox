import type { AddressInfo } from "node:net";
import WebSocket from "ws";
import type { InboxEvent, ServerMessage } from "@inbox/protocol";
import { buildApp, type App } from "../src/app.js";
import { hashPassword } from "../src/auth.js";
import { loadConfig, type Config } from "../src/config.js";
import { createPool, migrate, type Pool } from "../src/db.js";

export const DATABASE_URL = process.env.TEST_DATABASE_URL ?? "postgresql://booking@localhost:5432/inbox_test";
export const ORIGIN = "http://localhost:5173";
export const PASSWORD = "correct horse battery";

export interface Instance {
  app: App;
  url: string;
  wsUrl: string;
}

export function testConfig(overrides: Partial<Record<string, string>> = {}): Config {
  return loadConfig({
    DATABASE_URL,
    ALLOWED_ORIGINS: ORIGIN,
    LOG_LEVEL: "silent",
    ...overrides,
  });
}

export async function setupDatabase(): Promise<Pool> {
  const pool = createPool(DATABASE_URL);
  await migrate(pool);
  await pool.query("TRUNCATE agents, sessions, conversations, messages, events RESTART IDENTITY CASCADE");
  const hash = await hashPassword(PASSWORD);
  await pool.query(
    `INSERT INTO agents (email, name, password_hash) VALUES
       ('ana@example.com', 'Ana', $1), ('bruno@example.com', 'Bruno', $1)`,
    [hash],
  );
  return pool;
}

export async function startInstance(
  pool: Pool,
  overrides: Partial<Record<string, string>> = {},
): Promise<Instance> {
  const app = await buildApp(testConfig(overrides), pool);
  await app.server.listen({ port: 0, host: "127.0.0.1" });
  const { port } = app.server.server.address() as AddressInfo;
  return { app, url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws` };
}

/** Log in through the API and return the session cookie header value. */
export async function loginCookie(inst: Instance, email: string): Promise<string> {
  const res = await inst.app.server.inject({
    method: "POST",
    url: "/api/auth/login",
    headers: { origin: ORIGIN },
    payload: { email, password: PASSWORD },
  });
  if (res.statusCode !== 200) throw new Error(`login failed: ${res.statusCode} ${res.body}`);
  const cookie = res.cookies.find((c) => c.name === "inbox_session");
  if (!cookie) throw new Error("no session cookie");
  return `inbox_session=${cookie.value}`;
}

export async function startConversation(
  inst: Instance,
  subject = "Order arrived damaged",
): Promise<{ id: number; token: string }> {
  const res = await inst.app.server.inject({
    method: "POST",
    url: "/api/public/conversations",
    headers: { origin: ORIGIN },
    payload: { name: "Marta", email: "marta@example.org", subject, body: "The lamp glass was broken." },
  });
  if (res.statusCode !== 201) throw new Error(`start failed: ${res.statusCode} ${res.body}`);
  const body = res.json<{ conversationId: number; token: string }>();
  return { id: body.conversationId, token: body.token };
}

/** A WebSocket test client that records every server message. */
export class Client {
  readonly messages: ServerMessage[] = [];
  closeCode: number | null = null;
  private waiters: (() => void)[] = [];

  private constructor(readonly socket: WebSocket) {
    socket.on("message", (raw) => {
      this.messages.push(JSON.parse((raw as Buffer).toString("utf8")) as ServerMessage);
      this.wake();
    });
    socket.on("close", (code) => {
      this.closeCode = code;
      this.wake();
    });
  }

  static async connect(url: string, headers: Record<string, string> = {}): Promise<Client> {
    const socket = new WebSocket(url, { headers: { origin: ORIGIN, ...headers } });
    const client = new Client(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
    return client;
  }

  send(msg: unknown): void {
    this.socket.send(JSON.stringify(msg));
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const w of waiters) w();
  }

  /** Wait until `predicate` holds for the recorded messages. */
  async until(predicate: (c: Client) => boolean, what: string, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate(this)) {
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timed out waiting for ${what}; got ${JSON.stringify(this.messages)}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async ready(lastEventId: number | null = null): Promise<number> {
    const before = this.messages.length;
    this.send({ type: "hello", lastEventId });
    await this.until((c) => c.messages.slice(before).some((m) => m.type === "ready"), "ready");
    const ready = this.messages.slice(before).find((m) => m.type === "ready");
    return (ready as { lastEventId: number }).lastEventId;
  }

  get events(): InboxEvent[] {
    return this.messages.flatMap((m) => (m.type === "event" ? [m.event] : []));
  }

  async waitForClose(): Promise<number> {
    await this.until((c) => c.closeCode !== null, "close");
    return this.closeCode!;
  }

  close(): void {
    this.socket.close();
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

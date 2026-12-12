import pg from "pg";
import type { WebSocket } from "ws";
import type { FastifyBaseLogger } from "fastify";
import type { InboxEvent, ServerMessage } from "@inbox/protocol";
import { type Pool } from "./db.js";
import { eventsAfter, latestEventId, type StoredEvent } from "./repo.js";

export type Identity =
  { kind: "agent"; agentId: number; name: string } | { kind: "customer"; conversationId: number };

/** A connected socket, after it has authenticated. */
export interface Subscriber {
  socket: WebSocket;
  identity: Identity;
  /** False while missed events are being replayed; live events wait in `pending`. */
  live: boolean;
  pending: StoredEvent[];
  lastSentId: number;
}

interface TypingSignal {
  conversationId: number;
  agentId: number;
  name: string;
}

const EVENTS_CHANNEL = "inbox_events";
const TYPING_CHANNEL = "inbox_typing";
/** Close sockets that cannot keep up instead of buffering without bound. */
const MAX_BUFFERED_BYTES = 1_000_000;

function canSee(identity: Identity, e: StoredEvent): boolean {
  if (identity.kind === "agent") return true;
  return e.audience === "all" && e.conversationId === identity.conversationId;
}

/**
 * Fans out events to the WebSockets connected to this instance.
 *
 * Every instance LISTENs on Postgres. A NOTIFY only says "there is something
 * new"; the instance then reads all events after the last one it has seen,
 * in id order. Because ids are assigned in commit order (see repo.ts),
 * reading "everything after N" never skips an event, no matter which
 * instance wrote it.
 */
export class Hub {
  private readonly subscribers = new Set<Subscriber>();
  private listener: pg.Client | null = null;
  private lastSeenId = 0;
  private fetching = false;
  private fetchAgain = false;
  private closed = false;

  constructor(
    private readonly pool: Pool,
    private readonly connectionString: string,
    private readonly log: FastifyBaseLogger,
    private readonly replayLimit: number,
  ) {}

  async start(): Promise<void> {
    this.lastSeenId = await latestEventId(this.pool);
    await this.connectListener();
  }

  private async connectListener(): Promise<void> {
    const client = new pg.Client({ connectionString: this.connectionString });
    client.on("notification", (msg) => {
      if (msg.channel === EVENTS_CHANNEL) void this.pump();
      else if (msg.channel === TYPING_CHANNEL && msg.payload) this.onTyping(msg.payload);
    });
    client.on("error", (err) => {
      this.log.error({ err }, "event listener connection failed, reconnecting");
      this.listener = null;
      void client.end().catch(() => undefined);
      if (!this.closed) setTimeout(() => void this.reconnect(), 1000);
    });
    await client.connect();
    await client.query(`LISTEN ${EVENTS_CHANNEL}`);
    await client.query(`LISTEN ${TYPING_CHANNEL}`);
    this.listener = client;
  }

  private async reconnect(): Promise<void> {
    try {
      await this.connectListener();
      // Anything committed while we were not listening is still in the table.
      await this.pump();
    } catch (err) {
      this.log.error({ err }, "listener reconnect failed");
      if (!this.closed) setTimeout(() => void this.reconnect(), 2000);
    }
  }

  async stop(): Promise<void> {
    this.closed = true;
    for (const sub of this.subscribers) sub.socket.close(1001, "server shutting down");
    this.subscribers.clear();
    await this.listener?.end();
  }

  /** Read and deliver every event after lastSeenId. Coalesces bursts of NOTIFY. */
  async pump(): Promise<void> {
    if (this.fetching) {
      this.fetchAgain = true;
      return;
    }
    this.fetching = true;
    try {
      do {
        this.fetchAgain = false;
        for (;;) {
          const batch = await eventsAfter(this.pool, this.lastSeenId, 500);
          for (const e of batch) {
            this.lastSeenId = e.event.id;
            this.deliver(e);
          }
          if (batch.length < 500) break;
        }
      } while (this.fetchAgain);
    } catch (err) {
      this.log.error({ err }, "failed to read new events");
    } finally {
      this.fetching = false;
    }
  }

  private deliver(e: StoredEvent): void {
    for (const sub of this.subscribers) {
      if (!canSee(sub.identity, e)) continue;
      if (sub.live) this.sendEvent(sub, e.event);
      else sub.pending.push(e);
    }
  }

  private sendEvent(sub: Subscriber, event: InboxEvent): void {
    if (event.id <= sub.lastSentId) return; // already replayed
    sub.lastSentId = event.id;
    this.send(sub, { type: "event", event });
  }

  send(sub: Subscriber, msg: ServerMessage): void {
    if (sub.socket.readyState !== sub.socket.OPEN) return;
    if (sub.socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      this.log.warn({ identity: sub.identity }, "closing slow WebSocket consumer");
      sub.socket.close(1013, "too slow");
      return;
    }
    sub.socket.send(JSON.stringify(msg));
  }

  /** Register a socket. It receives nothing until hello() has run. */
  add(socket: WebSocket, identity: Identity): Subscriber {
    const sub: Subscriber = { socket, identity, live: false, pending: [], lastSentId: 0 };
    this.subscribers.add(sub);
    return sub;
  }

  remove(sub: Subscriber): void {
    this.subscribers.delete(sub);
  }

  get size(): number {
    return this.subscribers.size;
  }

  /**
   * Replay what the client missed, then switch it to live delivery.
   * lastEventId = null means "I have no state yet": the client gets the
   * current position and loads state over REST; events that arrive after
   * this point are delivered live, and applying one twice is harmless.
   */
  async hello(sub: Subscriber, lastEventId: number | null): Promise<void> {
    sub.live = false;
    sub.pending = [];
    const scope =
      sub.identity.kind === "customer" ? { conversationId: sub.identity.conversationId } : undefined;

    if (lastEventId === null) {
      sub.lastSentId = await latestEventId(this.pool);
    } else {
      sub.lastSentId = lastEventId;
      const missed = await eventsAfter(this.pool, lastEventId, this.replayLimit + 1, scope);
      if (missed.length > this.replayLimit) {
        sub.lastSentId = await latestEventId(this.pool);
        sub.pending = [];
        this.send(sub, { type: "resync", lastEventId: sub.lastSentId });
      } else {
        for (const e of missed) this.sendEvent(sub, e.event);
      }
    }
    for (const e of sub.pending) this.sendEvent(sub, e.event);
    sub.pending = [];
    sub.live = true;
    this.send(sub, { type: "ready", lastEventId: sub.lastSentId });
  }

  /** Typing indicators are not stored; they go through NOTIFY to every instance. */
  async typing(signal: TypingSignal): Promise<void> {
    await this.pool.query("SELECT pg_notify($1, $2)", [TYPING_CHANNEL, JSON.stringify(signal)]);
  }

  private onTyping(payload: string): void {
    let signal: TypingSignal;
    try {
      signal = JSON.parse(payload) as TypingSignal;
    } catch {
      return;
    }
    for (const sub of this.subscribers) {
      if (!sub.live) continue;
      const id = sub.identity;
      const interested =
        (id.kind === "agent" && id.agentId !== signal.agentId) ||
        (id.kind === "customer" && id.conversationId === signal.conversationId);
      if (interested) this.send(sub, { type: "typing", ...signal });
    }
  }
}

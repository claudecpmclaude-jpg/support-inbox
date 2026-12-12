import { CloseCode, type ClientMessage, type InboxEvent, type ServerMessage } from "@inbox/protocol";

export type ConnectionState = "connecting" | "live" | "offline";

export interface SocketHandlers {
  /** Called on each (re)connection before hello, e.g. to authenticate a customer. */
  onOpen?: (send: (msg: ClientMessage) => void) => void;
  /** No usable state for the gap: reload from REST. Called on the first connect too. */
  onResync: () => void;
  onEvent: (event: InboxEvent) => void;
  onTyping?: (signal: { conversationId: number; agentId: number; name: string }) => void;
  onState: (state: ConnectionState) => void;
  /** The server rejected our credentials: do not retry. */
  onUnauthorized: () => void;
}

/**
 * Keeps one WebSocket open, reconnecting with capped exponential backoff and
 * jitter. Remembers the last event id it processed and asks the server to
 * replay from there, so a dropped connection loses nothing.
 */
export class InboxSocket {
  private ws: WebSocket | null = null;
  private lastEventId: number | null = null;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly url: string,
    private readonly handlers: SocketHandlers,
  ) {}

  start(): void {
    this.stopped = false;
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.ws?.close(1000);
    this.ws = null;
  }

  send(msg: ClientMessage): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private connect(): void {
    this.handlers.onState("connecting");
    const ws = new WebSocket(this.url);
    this.ws = ws;

    ws.onopen = () => {
      this.handlers.onOpen?.((m) => this.send(m));
      this.send({ type: "hello", lastEventId: this.lastEventId });
    };

    ws.onmessage = (ev: MessageEvent<string>) => {
      const msg = JSON.parse(ev.data) as ServerMessage;
      switch (msg.type) {
        case "ready":
          if (this.lastEventId === null) this.handlers.onResync();
          this.lastEventId = msg.lastEventId;
          this.attempt = 0;
          this.handlers.onState("live");
          break;
        case "resync":
          this.lastEventId = msg.lastEventId;
          this.handlers.onResync();
          break;
        case "event":
          this.lastEventId = msg.event.id;
          this.handlers.onEvent(msg.event);
          break;
        case "typing":
          this.handlers.onTyping?.(msg);
          break;
        case "error":
          break;
      }
    };

    ws.onclose = (ev) => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.handlers.onState("offline");
      if (ev.code === CloseCode.unauthorized) {
        this.handlers.onUnauthorized();
        return;
      }
      if (this.stopped) return;
      const delay = backoff(this.attempt++);
      this.retryTimer = setTimeout(() => this.connect(), delay);
    };
  }
}

/** 0.5 s, 1 s, 2 s ... capped at 30 s, with full jitter so clients don't reconnect in lockstep. */
export function backoff(attempt: number, random: () => number = Math.random): number {
  const ceiling = Math.min(30_000, 500 * 2 ** attempt);
  return Math.round(ceiling / 2 + (random() * ceiling) / 2);
}

export function socketUrl(): string {
  const proto = location.protocol === "https:" ? "wss:" : "ws:";
  return `${proto}//${location.host}/ws`;
}

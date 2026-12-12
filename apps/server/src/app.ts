import { existsSync } from "node:fs";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import type { RawData } from "ws";
import { z } from "zod";
import {
  ClientMessage,
  CloseCode,
  CustomerMessageBody,
  ListQuery,
  LoginBody,
  ReplyBody,
  StartConversationBody,
  UpdateConversationBody,
} from "@inbox/protocol";
import { customerCanAccess, login, logout, sessionAgent, type SessionAgent } from "./auth.js";
import type { Config } from "./config.js";
import type { Pool } from "./db.js";
import { Hub, type Identity, type Subscriber } from "./hub.js";
import * as repo from "./repo.js";

const SESSION_COOKIE = "inbox_session";

function rawText(raw: RawData): string {
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  if (raw instanceof ArrayBuffer) return Buffer.from(raw).toString("utf8");
  return raw.toString("utf8");
}
const IdParam = z.object({ id: z.coerce.number().int().positive() });
const HEARTBEAT_MS = 30_000;

declare module "fastify" {
  interface FastifyRequest {
    agent: SessionAgent | null;
  }
}

export interface App {
  server: FastifyInstance;
  hub: Hub;
}

export async function buildApp(config: Config, pool: Pool): Promise<App> {
  const server = Fastify({
    logger: { level: config.LOG_LEVEL },
    // Request bodies are small JSON documents.
    bodyLimit: 64 * 1024,
  });
  const hub = new Hub(pool, config.DATABASE_URL, server.log, config.REPLAY_LIMIT);

  await server.register(cookie);
  await server.register(rateLimit, { global: false });
  await server.register(websocket, { options: { maxPayload: 16 * 1024 } });

  server.decorateRequest("agent", null);

  // ------------------------------------------------------------ errors
  server.setErrorHandler((err, req, reply) => {
    if (err instanceof z.ZodError) {
      return reply.code(400).send({ error: "invalid request", issues: err.issues });
    }
    if (err instanceof repo.NotFoundError) return reply.code(404).send({ error: err.message });
    if (err instanceof repo.BadReferenceError) return reply.code(400).send({ error: err.message });
    if (err instanceof repo.ConflictError) {
      return reply.code(409).send({ error: err.message, current: err.current });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status < 500) return reply.code(status).send({ error: (err as Error).message });
    req.log.error({ err }, "unhandled error");
    return reply.code(500).send({ error: "internal error" });
  });

  // ------------------------------------------------------------ guards
  const originAllowed = (origin: string | undefined): boolean =>
    origin === undefined || config.ALLOWED_ORIGINS.includes(origin);

  // Cookies ride along on cross-site requests, so state-changing calls must
  // come from one of our own origins (CSRF), on top of SameSite=Lax.
  server.addHook("onRequest", async (req, reply) => {
    if (req.method !== "GET" && req.method !== "HEAD" && !originAllowed(req.headers.origin)) {
      return reply.code(403).send({ error: "origin not allowed" });
    }
  });

  const requireAgent = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    req.agent = await sessionAgent(pool, req.cookies[SESSION_COOKIE]);
    if (!req.agent) return reply.code(401).send({ error: "not signed in" });
  };

  const requireCustomer = async (req: FastifyRequest, reply: FastifyReply): Promise<void> => {
    const { id } = IdParam.parse(req.params);
    const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
    if (!token || !(await customerCanAccess(pool, id, token))) {
      return reply.code(401).send({ error: "invalid conversation token" });
    }
  };

  // ------------------------------------------------------------ health
  server.get("/healthz", async () => {
    await pool.query("SELECT 1");
    return { ok: true, sockets: hub.size };
  });

  // ------------------------------------------------------------ auth
  server.post(
    "/api/auth/login",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const body = LoginBody.parse(req.body);
      const result = await login(pool, body.email, body.password, config.SESSION_TTL_HOURS);
      if (!result) return reply.code(401).send({ error: "wrong email or password" });
      reply.setCookie(SESSION_COOKIE, result.token, {
        httpOnly: true,
        sameSite: "lax",
        secure: config.COOKIE_SECURE,
        path: "/",
        maxAge: config.SESSION_TTL_HOURS * 3600,
      });
      return { agent: result.agent };
    },
  );

  server.post("/api/auth/logout", async (req, reply) => {
    const token = req.cookies[SESSION_COOKIE];
    if (token) await logout(pool, token);
    reply.clearCookie(SESSION_COOKIE, { path: "/" });
    return { ok: true };
  });

  server.get("/api/me", { preHandler: requireAgent }, (req, reply) => reply.send({ agent: req.agent }));

  // ------------------------------------------------------------ agent API
  server.get("/api/agents", { preHandler: requireAgent }, async () => ({
    agents: await repo.listAgents(pool),
  }));

  server.get("/api/conversations", { preHandler: requireAgent }, async (req) => {
    const q = ListQuery.parse(req.query);
    return repo.listConversations(pool, { ...q, agentId: req.agent!.id });
  });

  server.get("/api/conversations/:id", { preHandler: requireAgent }, async (req) => {
    const { id } = IdParam.parse(req.params);
    const conversation = await repo.getConversation(pool, id);
    const messages = await repo.listMessages(pool, id, { includeInternal: true });
    return { conversation, messages };
  });

  server.post("/api/conversations/:id/messages", { preHandler: requireAgent }, async (req, reply) => {
    const { id } = IdParam.parse(req.params);
    const body = ReplyBody.parse(req.body);
    const result = await repo.addMessage(pool, {
      conversationId: id,
      author: { agentId: req.agent!.id },
      body: body.body,
      internal: body.internal,
    });
    void hub.pump(); // deliver on this instance without waiting for NOTIFY
    return reply.code(201).send({ message: result.message, conversation: result.conversation });
  });

  server.patch("/api/conversations/:id", { preHandler: requireAgent }, async (req) => {
    const { id } = IdParam.parse(req.params);
    const body = UpdateConversationBody.parse(req.body);
    const result = await repo.updateConversation(pool, id, body);
    void hub.pump();
    return { conversation: result.conversation };
  });

  // ------------------------------------------------------------ customer API
  const publicLimit = { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } };

  server.post("/api/public/conversations", publicLimit, async (req, reply) => {
    const body = StartConversationBody.parse(req.body);
    const result = await repo.startConversation(pool, body);
    void hub.pump();
    return reply.code(201).send({
      conversationId: result.conversation.id,
      token: result.token,
      message: result.message,
    });
  });

  server.get(
    "/api/public/conversations/:id",
    { ...publicLimit, preHandler: requireCustomer },
    async (req) => {
      const { id } = IdParam.parse(req.params);
      const c = await repo.getConversation(pool, id);
      const messages = await repo.listMessages(pool, id, { includeInternal: false });
      return { conversation: { id: c.id, subject: c.subject, status: c.status }, messages };
    },
  );

  server.post(
    "/api/public/conversations/:id/messages",
    { ...publicLimit, preHandler: requireCustomer },
    async (req, reply) => {
      const { id } = IdParam.parse(req.params);
      const body = CustomerMessageBody.parse(req.body);
      const result = await repo.addMessage(pool, {
        conversationId: id,
        author: "customer",
        body: body.body,
        internal: false,
      });
      void hub.pump();
      return reply.code(201).send({ message: result.message });
    },
  );

  // ------------------------------------------------------------ WebSocket
  server.get("/ws", { websocket: true }, (socket, req) => {
    // Browsers attach cookies to cross-site WebSocket handshakes too, so the
    // origin check is what stops another site from using an agent's session.
    if (!originAllowed(req.headers.origin)) {
      socket.close(CloseCode.unauthorized, "origin not allowed");
      return;
    }

    // Listeners are attached synchronously so no early message is lost while
    // the session lookup runs; each message waits for it instead.
    let sub: Subscriber | null = null;
    let authTimeout: NodeJS.Timeout | null = null;
    const sessionReady = sessionAgent(pool, req.cookies[SESSION_COOKIE]).then((agent) => {
      if (socket.readyState !== socket.OPEN) return;
      if (agent) {
        sub = hub.add(socket, { kind: "agent", agentId: agent.id, name: agent.name });
      } else {
        // Customers have no cookie: they must send {type: "auth"} first.
        authTimeout = setTimeout(
          () => socket.close(CloseCode.unauthorized, "authentication required"),
          10_000,
        );
      }
    });

    let alive = true;
    socket.on("pong", () => {
      alive = true;
    });
    const heartbeat = setInterval(() => {
      if (!alive) {
        socket.terminate();
        return;
      }
      alive = false;
      socket.ping();
    }, HEARTBEAT_MS);

    socket.on("close", () => {
      clearInterval(heartbeat);
      if (authTimeout) clearTimeout(authTimeout);
      if (sub) hub.remove(sub);
    });

    // Messages are handled one at a time, in order.
    let queue: Promise<void> = Promise.resolve();
    socket.on("message", (raw) => {
      queue = queue
        .then(async () => {
          await sessionReady;
          await handleClientMessage(rawText(raw));
        })
        .catch((err: unknown) => {
          req.log.error({ err }, "websocket message failed");
          socket.close(1011, "internal error");
        });
    });

    const handleClientMessage = async (raw: string): Promise<void> => {
      let msg: ClientMessage;
      try {
        msg = ClientMessage.parse(JSON.parse(raw));
      } catch {
        socket.close(CloseCode.badMessage, "invalid message");
        return;
      }

      if (msg.type === "auth") {
        if (sub) return; // already authenticated
        if (!(await customerCanAccess(pool, msg.conversationId, msg.token))) {
          socket.close(CloseCode.unauthorized, "invalid conversation token");
          return;
        }
        if (authTimeout) clearTimeout(authTimeout);
        if (socket.readyState !== socket.OPEN) return;
        const identity: Identity = { kind: "customer", conversationId: msg.conversationId };
        sub = hub.add(socket, identity);
        return;
      }

      if (!sub) {
        socket.close(CloseCode.unauthorized, "authentication required");
        return;
      }

      if (msg.type === "hello") {
        await hub.hello(sub, msg.lastEventId);
      } else if (sub.identity.kind === "agent") {
        await hub.typing({
          conversationId: msg.conversationId,
          agentId: sub.identity.agentId,
          name: sub.identity.name,
        });
      }
    };
  });

  // ------------------------------------------------------------ web app
  if (config.WEB_DIST && existsSync(config.WEB_DIST)) {
    await server.register(fastifyStatic, { root: config.WEB_DIST, wildcard: false });
    // Client-side routes (/inbox/12, /widget) all load index.html.
    server.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !req.url.startsWith("/api/") && req.url !== "/ws") {
        return reply.sendFile("index.html");
      }
      return reply.code(404).send({ error: "not found" });
    });
  }

  server.addHook("onReady", async () => {
    await hub.start();
  });
  server.addHook("onClose", async () => {
    await hub.stop();
  });

  return { server, hub };
}

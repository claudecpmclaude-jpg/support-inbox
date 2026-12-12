import type { Agent, Conversation, Message } from "@inbox/protocol";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly body: unknown,
  ) {
    super(
      typeof body === "object" && body && "error" in body ? String(body.error) : `request failed (${status})`,
    );
  }
}

async function request<T>(method: string, url: string, body?: unknown, token?: string): Promise<T> {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers["content-type"] = "application/json";
  if (token) headers.authorization = `Bearer ${token}`;
  const res = await fetch(url, {
    method,
    headers,
    credentials: "same-origin",
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const data: unknown = res.headers.get("content-type")?.includes("json") ? await res.json() : null;
  if (!res.ok) throw new ApiError(res.status, data);
  return data as T;
}

export interface Page {
  items: Conversation[];
  nextCursor: string | null;
}

export const api = {
  me: () => request<{ agent: Agent }>("GET", "/api/me"),
  login: (email: string, password: string) =>
    request<{ agent: Agent }>("POST", "/api/auth/login", { email, password }),
  logout: () => request<{ ok: true }>("POST", "/api/auth/logout", {}),
  agents: () => request<{ agents: Agent[] }>("GET", "/api/agents"),
  conversations: (params: { status: string; assignee: string; cursor?: string | null }) => {
    const q = new URLSearchParams({ status: params.status, assignee: params.assignee, limit: "30" });
    if (params.cursor) q.set("cursor", params.cursor);
    return request<Page>("GET", `/api/conversations?${q.toString()}`);
  },
  conversation: (id: number) =>
    request<{ conversation: Conversation; messages: Message[] }>("GET", `/api/conversations/${id}`),
  reply: (id: number, body: string, internal: boolean) =>
    request<{ message: Message; conversation: Conversation }>("POST", `/api/conversations/${id}/messages`, {
      body,
      internal,
    }),
  update: (id: number, patch: { status?: string; assigneeId?: number | null; version: number }) =>
    request<{ conversation: Conversation }>("PATCH", `/api/conversations/${id}`, patch),
};

export interface CustomerThread {
  conversation: Pick<Conversation, "id" | "subject" | "status">;
  messages: Message[];
}

export const publicApi = {
  start: (body: { name: string; email: string; subject: string; body: string }) =>
    request<{ conversationId: number; token: string; message: Message }>(
      "POST",
      "/api/public/conversations",
      body,
    ),
  thread: (id: number, token: string) =>
    request<CustomerThread>("GET", `/api/public/conversations/${id}`, undefined, token),
  send: (id: number, token: string, body: string) =>
    request<{ message: Message }>("POST", `/api/public/conversations/${id}/messages`, { body }, token),
};

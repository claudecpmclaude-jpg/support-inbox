import { useCallback, useEffect, useMemo, useReducer, useRef, useState } from "react";
import type { Agent, Conversation, InboxEvent, Message } from "@inbox/protocol";
import { api, ApiError } from "../api";
import { InboxSocket, socketUrl, type ConnectionState } from "../socket";
import {
  applyEvent,
  emptyState,
  mergeMessages,
  upsertConversation,
  upsertConversations,
  visibleConversations,
  type InboxState,
  type ListFilter,
} from "../store";
import { Thread } from "./Thread";

type Action =
  | { type: "event"; event: InboxEvent }
  | { type: "conversations"; list: Conversation[] }
  | { type: "conversation"; conversation: Conversation }
  | { type: "messages"; conversationId: number; messages: Message[] }
  | { type: "reset" };

function reducer(state: InboxState, action: Action): InboxState {
  switch (action.type) {
    case "event":
      return applyEvent(state, action.event);
    case "conversations":
      return upsertConversations(state, action.list);
    case "conversation":
      return upsertConversation(state, action.conversation);
    case "messages":
      return mergeMessages(state, action.conversationId, action.messages);
    case "reset":
      return emptyState;
  }
}

const STATUSES: ListFilter["status"][] = ["open", "pending", "closed"];
const ASSIGNEES: { value: ListFilter["assignee"]; label: string }[] = [
  { value: "any", label: "All" },
  { value: "me", label: "Mine" },
  { value: "unassigned", label: "Unassigned" },
];

export function Inbox({ me, onSignedOut }: { me: Agent; onSignedOut: () => void }) {
  const [state, dispatch] = useReducer(reducer, emptyState);
  const [filter, setFilter] = useState<ListFilter>({ status: "open", assignee: "any" });
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [selected, setSelected] = useState<number | null>(null);
  const [agents, setAgents] = useState<Agent[]>([]);
  const [connection, setConnection] = useState<ConnectionState>("connecting");
  const [typing, setTyping] = useState<Record<number, { name: string; until: number }>>({});
  const socketRef = useRef<InboxSocket | null>(null);
  const filterRef = useRef(filter);
  const selectedRef = useRef(selected);
  useEffect(() => {
    filterRef.current = filter;
    selectedRef.current = selected;
  }, [filter, selected]);

  const loadList = useCallback(async (f: ListFilter) => {
    const page = await api.conversations(f);
    dispatch({ type: "conversations", list: page.items });
    if (filterRef.current === f) setNextCursor(page.nextCursor);
  }, []);

  const loadThread = useCallback(async (id: number) => {
    const { conversation, messages } = await api.conversation(id);
    dispatch({ type: "conversation", conversation });
    dispatch({ type: "messages", conversationId: id, messages });
  }, []);

  // One socket for the whole session.
  useEffect(() => {
    const socket = new InboxSocket(socketUrl(), {
      onResync: () => {
        // Snapshots and events can overlap; the store keeps the newest of each.
        void loadList(filterRef.current);
        if (selectedRef.current !== null) void loadThread(selectedRef.current);
      },
      onEvent: (event) => dispatch({ type: "event", event }),
      onTyping: (t) =>
        setTyping((prev) => ({ ...prev, [t.conversationId]: { name: t.name, until: Date.now() + 4000 } })),
      onState: setConnection,
      onUnauthorized: onSignedOut,
    });
    socketRef.current = socket;
    socket.start();
    void api.agents().then((r) => setAgents(r.agents));
    return () => socket.stop();
  }, [loadList, loadThread, onSignedOut]);

  useEffect(() => {
    void loadList(filter);
  }, [filter, loadList]);

  useEffect(() => {
    if (selected !== null) void loadThread(selected);
  }, [selected, loadThread]);

  // Expire typing indicators.
  useEffect(() => {
    const t = setInterval(() => {
      setTyping((prev) => {
        const now = Date.now();
        const next = Object.fromEntries(Object.entries(prev).filter(([, v]) => v.until > now));
        return Object.keys(next).length === Object.keys(prev).length ? prev : next;
      });
    }, 1000);
    return () => clearInterval(t);
  }, []);

  const list = useMemo(() => visibleConversations(state, filter, me.id), [state, filter, me.id]);
  const conversation = selected !== null ? state.conversations.get(selected) : undefined;
  const messages = selected !== null ? state.messages.get(selected) : undefined;

  const loadMore = async () => {
    if (!nextCursor) return;
    const page = await api.conversations({ ...filter, cursor: nextCursor });
    dispatch({ type: "conversations", list: page.items });
    setNextCursor(page.nextCursor);
  };

  const signOut = async () => {
    await api.logout();
    socketRef.current?.stop();
    onSignedOut();
  };

  return (
    <div className="inbox">
      <header className="topbar">
        <strong>Support Inbox</strong>
        <span className={`dot ${connection}`} title={connection} />
        <span className="muted small">
          {connection === "live" ? "Live" : connection === "connecting" ? "Connecting…" : "Offline, retrying"}
        </span>
        <span className="spacer" />
        <span className="muted">{me.name}</span>
        <button className="link" onClick={() => void signOut()}>
          Sign out
        </button>
      </header>

      <aside className="list">
        <div className="tabs">
          {STATUSES.map((s) => (
            <button
              key={s}
              className={filter.status === s ? "active" : ""}
              onClick={() => setFilter({ ...filter, status: s })}
            >
              {s}
            </button>
          ))}
        </div>
        <div className="tabs small">
          {ASSIGNEES.map((a) => (
            <button
              key={a.value}
              className={filter.assignee === a.value ? "active" : ""}
              onClick={() => setFilter({ ...filter, assignee: a.value })}
            >
              {a.label}
            </button>
          ))}
        </div>
        <ul>
          {list.map((c) => (
            <li key={c.id} className={c.id === selected ? "selected" : ""} onClick={() => setSelected(c.id)}>
              <div className="row">
                <strong>{c.customerName}</strong>
                <time className="muted small">{formatTime(c.lastMessageAt)}</time>
              </div>
              <div className="subject">{c.subject}</div>
              <div className="muted small preview">
                {typing[c.id] ? <em>{typing[c.id]!.name} is typing…</em> : c.lastMessagePreview}
              </div>
            </li>
          ))}
          {list.length === 0 && <li className="muted empty">No conversations here.</li>}
        </ul>
        {nextCursor && (
          <button className="more" onClick={() => void loadMore()}>
            Load more
          </button>
        )}
      </aside>

      {conversation && messages ? (
        <Thread
          key={conversation.id}
          me={me}
          agents={agents}
          conversation={conversation}
          messages={messages}
          typing={typing[conversation.id]?.name ?? null}
          onTyping={() => socketRef.current?.send({ type: "typing", conversationId: conversation.id })}
          onSend={async (body, internal) => {
            const r = await api.reply(conversation.id, body, internal);
            dispatch({ type: "conversation", conversation: r.conversation });
            dispatch({ type: "messages", conversationId: conversation.id, messages: [r.message] });
          }}
          onUpdate={async (patch) => {
            try {
              const r = await api.update(conversation.id, { ...patch, version: conversation.version });
              dispatch({ type: "conversation", conversation: r.conversation });
              return null;
            } catch (err) {
              if (err instanceof ApiError && err.status === 409) {
                const current = (err.body as { current: Conversation }).current;
                dispatch({ type: "conversation", conversation: current });
                return "Someone else changed this conversation. You are now seeing the latest version.";
              }
              throw err;
            }
          }}
        />
      ) : (
        <main className="thread center muted">Select a conversation</main>
      )}
    </div>
  );
}

export function formatTime(iso: string): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === new Date().toDateString();
  return sameDay
    ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : d.toLocaleDateString([], { month: "short", day: "numeric" });
}

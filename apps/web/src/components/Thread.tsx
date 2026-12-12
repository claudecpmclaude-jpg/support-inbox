import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Agent, Conversation, Message } from "@inbox/protocol";
import { formatTime } from "./Inbox";

interface Props {
  me: Agent;
  agents: Agent[];
  conversation: Conversation;
  messages: readonly Message[];
  typing: string | null;
  onTyping: () => void;
  onSend: (body: string, internal: boolean) => Promise<void>;
  /** Resolves to an error message to show, or null. */
  onUpdate: (patch: {
    status?: Conversation["status"];
    assigneeId?: number | null;
  }) => Promise<string | null>;
}

const TYPING_THROTTLE_MS = 2000;

export function Thread({ me, agents, conversation, messages, typing, onTyping, onSend, onUpdate }: Props) {
  const [draft, setDraft] = useState("");
  const [internal, setInternal] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const lastTyping = useRef(0);
  const bottom = useRef<HTMLDivElement>(null);
  const names = new Map(agents.map((a) => [a.id, a.name]));

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [messages.length]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    setSending(true);
    try {
      await onSend(draft, internal);
      setDraft("");
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "Could not send");
    } finally {
      setSending(false);
    }
  };

  const update = async (patch: Parameters<Props["onUpdate"]>[0]) => {
    setNotice(await onUpdate(patch));
  };

  return (
    <>
      <main className="thread">
        <header>
          <h2>{conversation.subject}</h2>
          <span className={`badge ${conversation.status}`}>{conversation.status}</span>
        </header>
        <div className="messages">
          {messages.map((m) => (
            <div key={m.id} className={`bubble ${m.authorType} ${m.internal ? "internal" : ""}`}>
              <div className="meta small">
                {m.authorType === "customer"
                  ? conversation.customerName
                  : (names.get(m.authorAgentId ?? -1) ?? "Agent")}
                {m.internal && " · internal note"} · {formatTime(m.createdAt)}
              </div>
              <div className="body">{m.body}</div>
            </div>
          ))}
          <div ref={bottom} />
        </div>
        {typing && <div className="muted small typing">{typing} is typing…</div>}
        <form className={`composer ${internal ? "internal" : ""}`} onSubmit={(e) => void submit(e)}>
          <textarea
            value={draft}
            placeholder={
              internal ? "Internal note, only agents see this" : `Reply to ${conversation.customerName}`
            }
            onChange={(e) => {
              setDraft(e.target.value);
              const now = Date.now();
              if (now - lastTyping.current > TYPING_THROTTLE_MS) {
                lastTyping.current = now;
                onTyping();
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) void submit(e);
            }}
          />
          <div className="row">
            <label className="small">
              <input type="checkbox" checked={internal} onChange={(e) => setInternal(e.target.checked)} />{" "}
              Internal note
            </label>
            <button disabled={sending || !draft.trim()}>{internal ? "Add note" : "Send"}</button>
          </div>
        </form>
      </main>

      <aside className="details">
        <h3>Customer</h3>
        <p>
          {conversation.customerName}
          <br />
          <span className="muted small">{conversation.customerEmail}</span>
        </p>
        <h3>Status</h3>
        <select
          value={conversation.status}
          onChange={(e) => void update({ status: e.target.value as Conversation["status"] })}
        >
          <option value="open">Open</option>
          <option value="pending">Pending</option>
          <option value="closed">Closed</option>
        </select>
        <h3>Assignee</h3>
        <select
          value={conversation.assigneeId ?? ""}
          onChange={(e) => void update({ assigneeId: e.target.value ? Number(e.target.value) : null })}
        >
          <option value="">Unassigned</option>
          {agents.map((a) => (
            <option key={a.id} value={a.id}>
              {a.id === me.id ? `${a.name} (me)` : a.name}
            </option>
          ))}
        </select>
        {conversation.assigneeId !== me.id && (
          <button className="link" onClick={() => void update({ assigneeId: me.id })}>
            Assign to me
          </button>
        )}
        {notice && <p className="notice small">{notice}</p>}
      </aside>
    </>
  );
}

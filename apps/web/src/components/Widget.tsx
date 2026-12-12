import { useEffect, useRef, useState, type FormEvent } from "react";
import type { Message } from "@inbox/protocol";
import { publicApi, type CustomerThread } from "../api";
import { InboxSocket, socketUrl } from "../socket";

const STORAGE_KEY = "support-inbox:conversation";

interface Saved {
  id: number;
  token: string;
}

function loadSaved(): Saved | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? (JSON.parse(raw) as Saved) : null;
  } catch {
    return null;
  }
}

/** The customer side: start a conversation, then chat live. */
export function Widget() {
  const [saved, setSaved] = useState<Saved | null>(loadSaved);
  return (
    <div className="widget">
      <header>
        <strong>Contact support</strong>
        {saved && (
          <button
            className="link small"
            onClick={() => {
              localStorage.removeItem(STORAGE_KEY);
              setSaved(null);
            }}
          >
            New conversation
          </button>
        )}
      </header>
      {saved ? (
        <CustomerChat saved={saved} />
      ) : (
        <StartForm
          onStarted={(s) => {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(s));
            setSaved(s);
          }}
        />
      )}
    </div>
  );
}

function StartForm({ onStarted }: { onStarted: (s: Saved) => void }) {
  const [form, setForm] = useState({ name: "", email: "", subject: "", body: "" });
  const [error, setError] = useState<string | null>(null);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    try {
      const r = await publicApi.start(form);
      onStarted({ id: r.conversationId, token: r.token });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not start the conversation");
    }
  };

  const field = (key: keyof typeof form) => ({
    value: form[key],
    onChange: (e: { target: { value: string } }) => setForm({ ...form, [key]: e.target.value }),
    required: true,
  });

  return (
    <form className="start" onSubmit={(e) => void submit(e)}>
      <input placeholder="Your name" {...field("name")} />
      <input placeholder="Email" type="email" {...field("email")} />
      <input placeholder="Subject" {...field("subject")} />
      <textarea placeholder="How can we help?" {...field("body")} />
      {error && <p className="error">{error}</p>}
      <button>Start conversation</button>
    </form>
  );
}

function CustomerChat({ saved }: { saved: Saved }) {
  const [thread, setThread] = useState<CustomerThread | null>(null);
  const [draft, setDraft] = useState("");
  const [typing, setTyping] = useState<string | null>(null);
  const bottom = useRef<HTMLDivElement>(null);

  const addMessages = (incoming: Message[]) =>
    setThread((t) => {
      if (!t) return t;
      const ids = new Set(t.messages.map((m) => m.id));
      const fresh = incoming.filter((m) => !ids.has(m.id));
      return fresh.length ? { ...t, messages: [...t.messages, ...fresh].sort((a, b) => a.id - b.id) } : t;
    });

  useEffect(() => {
    const socket = new InboxSocket(socketUrl(), {
      onOpen: (send) => send({ type: "auth", conversationId: saved.id, token: saved.token }),
      onResync: () => void publicApi.thread(saved.id, saved.token).then(setThread),
      onEvent: (event) => {
        if (event.type === "message.created") addMessages([event.message]);
        setThread((t) =>
          t ? { ...t, conversation: { ...t.conversation, status: event.conversation.status } } : t,
        );
      },
      onTyping: (t) => {
        setTyping(t.name);
        setTimeout(() => setTyping(null), 4000);
      },
      onState: () => undefined,
      onUnauthorized: () => {
        localStorage.removeItem(STORAGE_KEY);
        location.reload();
      },
    });
    socket.start();
    return () => socket.stop();
  }, [saved]);

  useEffect(() => {
    bottom.current?.scrollIntoView({ block: "end" });
  }, [thread?.messages.length]);

  const send = async (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim()) return;
    const r = await publicApi.send(saved.id, saved.token, draft);
    addMessages([r.message]);
    setDraft("");
  };

  if (!thread) return <p className="muted center">Loading…</p>;
  return (
    <>
      <div className="messages">
        <p className="muted small">{thread.conversation.subject}</p>
        {thread.messages.map((m) => (
          <div key={m.id} className={`bubble ${m.authorType === "customer" ? "mine" : "theirs"}`}>
            {m.body}
          </div>
        ))}
        {typing && <p className="muted small">{typing} is typing…</p>}
        <div ref={bottom} />
      </div>
      <form className="composer" onSubmit={(e) => void send(e)}>
        <textarea value={draft} onChange={(e) => setDraft(e.target.value)} placeholder="Write a message" />
        <button disabled={!draft.trim()}>Send</button>
      </form>
    </>
  );
}

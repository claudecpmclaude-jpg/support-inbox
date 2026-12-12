import { useState, type FormEvent } from "react";
import type { Agent } from "@inbox/protocol";
import { api } from "../api";

export function Login({ onLogin }: { onLogin: (agent: Agent) => void }) {
  const [email, setEmail] = useState("ana@example.com");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      onLogin((await api.login(email, password)).agent);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed");
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="center">
      <form className="card login" onSubmit={(e) => void submit(e)}>
        <h1>Support Inbox</h1>
        <label>
          Email
          <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required />
        </label>
        <label>
          Password
          <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required />
        </label>
        {error && <p className="error">{error}</p>}
        <button disabled={busy}>{busy ? "Signing in…" : "Sign in"}</button>
        <p className="muted small">Demo data: any seeded agent, password “demo-password”.</p>
      </form>
    </div>
  );
}

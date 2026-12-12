import { useEffect, useState } from "react";
import type { Agent } from "@inbox/protocol";
import { api, ApiError } from "./api";
import { Inbox } from "./components/Inbox";
import { Login } from "./components/Login";
import { Widget } from "./components/Widget";

export function App() {
  if (location.pathname.startsWith("/widget")) return <Widget />;
  return <AgentApp />;
}

function AgentApp() {
  const [agent, setAgent] = useState<Agent | null | undefined>(undefined);

  useEffect(() => {
    api
      .me()
      .then((r) => setAgent(r.agent))
      .catch((err: unknown) => {
        if (err instanceof ApiError && err.status === 401) setAgent(null);
        else throw err;
      });
  }, []);

  if (agent === undefined) return <div className="center muted">Loading…</div>;
  if (agent === null) return <Login onLogin={setAgent} />;
  return (
    <Inbox
      me={agent}
      onSignedOut={() => {
        setAgent(null);
      }}
    />
  );
}

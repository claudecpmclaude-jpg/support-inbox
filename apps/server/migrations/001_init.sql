-- Agents, sessions, conversations, messages, and the event log that drives
-- real-time updates.

CREATE TABLE agents (
    id            serial PRIMARY KEY,
    email         text NOT NULL UNIQUE CHECK (email = lower(email)),
    name          text NOT NULL,
    password_hash text NOT NULL,
    created_at    timestamptz NOT NULL DEFAULT now()
);

-- Only a SHA-256 of the session token is stored, so a database leak does not
-- leak usable sessions.
CREATE TABLE sessions (
    token_hash bytea PRIMARY KEY,
    agent_id   integer NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    expires_at timestamptz NOT NULL
);
CREATE INDEX sessions_agent_idx ON sessions (agent_id);

CREATE TABLE conversations (
    id                   bigserial PRIMARY KEY,
    subject              text NOT NULL,
    customer_name        text NOT NULL,
    customer_email       text NOT NULL,
    status               text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'pending', 'closed')),
    assignee_id          integer REFERENCES agents(id) ON DELETE SET NULL,
    -- version: bumped by status/assignee changes; PATCH must send the one it saw.
    -- revision: bumped by every change; clients keep the snapshot with the highest.
    version              integer NOT NULL DEFAULT 1,
    revision             bigint  NOT NULL DEFAULT 1,
    customer_token_hash  bytea NOT NULL,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now(),
    last_message_at      timestamptz NOT NULL DEFAULT now(),
    last_message_preview text NOT NULL DEFAULT ''
);
CREATE INDEX conversations_list_idx ON conversations (status, last_message_at DESC, id DESC);
CREATE INDEX conversations_assignee_idx ON conversations (assignee_id, status, last_message_at DESC, id DESC);

CREATE TABLE messages (
    id              bigserial PRIMARY KEY,
    conversation_id bigint NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    author_type     text NOT NULL CHECK (author_type IN ('agent', 'customer')),
    author_agent_id integer REFERENCES agents(id) ON DELETE SET NULL,
    body            text NOT NULL CHECK (length(body) BETWEEN 1 AND 10000),
    internal        boolean NOT NULL DEFAULT false,
    created_at      timestamptz NOT NULL DEFAULT now(),
    CHECK (author_type = 'agent' OR NOT internal)
);
CREATE INDEX messages_conversation_idx ON messages (conversation_id, id);

-- The event log. Events are written in the same transaction as the change
-- they describe, under an advisory lock, so ids are assigned in commit order:
-- a client that has seen event N has seen every event below N.
CREATE TABLE events (
    id              bigserial PRIMARY KEY,
    conversation_id bigint NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    type            text NOT NULL,
    audience        text NOT NULL CHECK (audience IN ('agents', 'all')),
    payload         jsonb NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX events_conversation_idx ON events (conversation_id, id);

-- Wake every server instance. Only the id travels through NOTIFY (payloads
-- are limited to 8000 bytes); instances read the rows themselves.
CREATE FUNCTION notify_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    PERFORM pg_notify('inbox_events', NEW.id::text);
    RETURN NEW;
END;
$$;

CREATE TRIGGER events_notify AFTER INSERT ON events
    FOR EACH ROW EXECUTE FUNCTION notify_event();

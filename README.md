# Support Inbox

A real-time customer support inbox: customers write from a chat widget, agents
answer from a shared inbox, and every open screen updates live. It runs as
several stateless server instances behind a load balancer, with Postgres as
the only shared component.

Built with TypeScript end to end: Fastify 5, `ws`, PostgreSQL 16, React 19 and
Vite, with a shared `zod` protocol package for every REST body and WebSocket
message.

## What it does

- **Agent inbox**: conversation list with status and assignee filters and
  cursor pagination, thread view, replies and internal notes, status and
  assignment changes, typing indicators, live connection state.
- **Customer widget** (`/widget`): start a conversation, then chat live. The
  customer gets a secret token for their conversation; no account needed.
- **Live updates across instances**: a message written through instance A
  appears on a screen connected to instance B within milliseconds.
- **Reconnect without losing anything**: a client that drops tells the server
  the last event it saw and gets exactly what it missed, or is told to reload
  if it missed too much.

## Architecture

```
 browser ──WS/HTTP──► nginx ──► app instance 1 ─┐
 browser ──WS/HTTP──►   │   ──► app instance 2 ─┤  LISTEN inbox_events
                                                ▼
                                   PostgreSQL: conversations, messages,
                                   events (the log), NOTIFY trigger
```

```
apps/server     Fastify API, WebSocket hub, migrations, seed script
apps/web        React app: agent inbox and customer widget
packages/protocol  zod schemas and types shared by both
```

### The event log

Every change writes a row to `events` **in the same transaction** as the
change itself (a transactional outbox), so an event exists if and only if the
change committed. A trigger sends `NOTIFY inbox_events`; each instance keeps
one `LISTEN` connection, and on a notification reads every event after the
last id it has seen and pushes them to its own sockets.

The subtle part is ordering. Postgres sequences hand out ids at insert time,
not at commit time: a slow transaction can take id 10, a fast one id 11 and
commit first. A reader that has seen 11 and asks for "everything after 11"
would never see 10. To rule that out, appending an event first takes a
transaction-scoped advisory lock, so ids are assigned in commit order and
"everything after N" is complete. `test/event-order.test.ts` checks this
directly, and fails if the lock is removed.

NOTIFY carries only the id; instances always read rows from the table. That
keeps payloads under the 8000-byte NOTIFY limit and means a missed
notification (for example during a reconnect of the listener) is repaired by
the next read.

### The WebSocket protocol

```
client                              server
  │── {auth, conversationId, token}  (customers only; agents use the cookie)
  │── {hello, lastEventId: 41 | null} ──►
  │◄── event 42, event 43 ...            replay of what was missed
  │◄── {ready, lastEventId: 43}          now live
  │◄── event 44 ...
```

- While a client is being replayed, live events for it are buffered and
  merged afterwards, deduplicated by id, so nothing arrives twice or out of
  order.
- If the gap is larger than `REPLAY_LIMIT` events, the server sends `resync`
  and the client reloads from REST instead.
- `hello` with `null` means "I have no state": the client loads over REST.
  REST snapshots and events can overlap, so the client store is idempotent:
  conversations keep the snapshot with the highest `revision`, messages are
  deduplicated by id.
- Sockets that fall behind (more than 1 MB buffered) are closed rather than
  buffered without bound; the client reconnects and replays.
- Ping/pong every 30 s drops dead connections. Clients reconnect with capped
  exponential backoff and jitter.

### Concurrency

Two agents changing the same conversation: `PATCH` must send the `version` it
last saw, and the update is `WHERE version = $n`. The loser gets `409` with
the current conversation, and the UI shows the newer state with a notice.

### Security

- Agent sessions: random 256-bit tokens in an `HttpOnly`, `SameSite=Lax`
  cookie. Only a SHA-256 of each token is stored. Passwords use scrypt, and a
  login for an unknown email still runs a hash so timing doesn't reveal which
  emails exist.
- Customers get a per-conversation token, also stored hashed and compared in
  constant time.
- Browsers send cookies with cross-site WebSocket handshakes, so the server
  checks `Origin` on the upgrade and on every state-changing request.
- Customers never receive internal notes, over REST or over the socket, and
  replay for a customer is scoped to their own conversation.
- Rate limits on login and on the public endpoints; 16 KB WebSocket frames.

## Running it

Requirements: Node 22 and PostgreSQL 16.

```bash
npm install
npm run build -w packages/protocol

export DATABASE_URL=postgres://localhost:5432/inbox
npm run seed -w apps/server        # 3 agents, password "demo-password"
npm run dev:server                 # API on :3000
npm run dev:web                    # app on :5173, proxies /api and /ws
```

Open <http://localhost:5173> as an agent (`ana@example.com`) and
<http://localhost:5173/widget> in another window as a customer.

With Docker, two instances behind nginx:

```bash
docker compose up --build -d
docker compose run --rm seed
open http://localhost:8080
```

### Configuration

| Variable            | Default                                       |                                                    |
| ------------------- | --------------------------------------------- | -------------------------------------------------- |
| `DATABASE_URL`      | required                                      |                                                    |
| `PORT`, `HOST`      | `3000`, `0.0.0.0`                             |                                                    |
| `ALLOWED_ORIGINS`   | `http://localhost:5173,http://localhost:3000` | browser origins allowed to use the API and sockets |
| `COOKIE_SECURE`     | `false`                                       | set to `true` behind HTTPS                         |
| `SESSION_TTL_HOURS` | `12`                                          |                                                    |
| `REPLAY_LIMIT`      | `500`                                         | missed events replayed before asking for a reload  |
| `WEB_DIST`          | unset                                         | built web app to serve at `/`                      |

## Deploy

The server image (`Dockerfile`) serves both the API and the built web app. It needs
PostgreSQL and creates its tables on start.

1. Provision PostgreSQL 16 and set the variables from `.env.example`. Behind HTTPS set
   `COOKIE_SECURE=true` and put your public URL in `ALLOWED_ORIGINS`.
2. Run one or more server containers. With more than one, the load balancer must support
   WebSockets; `deploy/` has the nginx configuration used by `docker-compose.yml`.
3. Create the first agents with the seed command (`node apps/server/dist/seed.js`) or
   insert them yourself.

## Tests

```bash
export TEST_DATABASE_URL=postgres://localhost:5432/inbox_test
npm test
```

32 tests. The server tests run against a real Postgres and start **two app
instances** on random ports sharing the database:

- authentication, cookie flags, hashed storage, logout, origin checks
- cursor pagination, assignee filters, `409` on a stale update, reopening a
  closed conversation when the customer writes again
- customers can't read other conversations or internal notes
- fan-out from one instance to sockets on the other, typing indicators
  across instances
- 60 concurrent writes split across both instances arrive at a socket in id
  order with no gaps
- replay after a disconnect, `resync` past the replay limit, replay scoped to
  a customer's conversation
- sockets from a foreign origin, with a wrong token, or sending bad messages
  are closed
- event ids follow commit order (fails if the advisory lock is removed)

The web tests cover the client store (idempotent, order-tolerant updates and
the list ordering) and the reconnect backoff.

## Limitations

- The React UI is covered by unit tests of its state logic, not by browser
  tests.
- The Docker image and compose file are written but were not built in the
  environment where this was developed; CI builds the image.
- Postgres LISTEN/NOTIFY works well for a few instances and moderate traffic.
  Past that, the same design maps onto Redis Streams or Kafka for fan-out
  while keeping the outbox table.
- No file attachments, email channel, or full-text search.

## License

MIT

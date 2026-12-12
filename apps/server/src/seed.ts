/** Demo data: three agents (password "demo-password") and a few conversations. */
import { hashPassword } from "./auth.js";
import { createPool, migrate } from "./db.js";
import { addMessage, startConversation, updateConversation } from "./repo.js";

const pool = createPool(process.env.DATABASE_URL ?? "");
await migrate(pool);

const password = await hashPassword("demo-password");
const agents = [
  ["ana@example.com", "Ana"],
  ["bruno@example.com", "Bruno"],
  ["carla@example.com", "Carla"],
] as const;
for (const [email, name] of agents) {
  await pool.query(
    "INSERT INTO agents (email, name, password_hash) VALUES ($1, $2, $3) ON CONFLICT (email) DO NOTHING",
    [email, name, password],
  );
}
const { rows } = await pool.query<{ id: number }>("SELECT id FROM agents ORDER BY id LIMIT 1");
const ana = rows[0]!.id;

const samples = [
  [
    "Marta Silva",
    "marta@example.org",
    "Order arrived damaged",
    "The glass on the lamp I ordered was broken.",
  ],
  [
    "Joe Park",
    "joe@example.org",
    "Change delivery address",
    "Can I still change the address for order 1042?",
  ],
  ["Lina Costa", "lina@example.org", "Invoice for my company", "I need an invoice with our tax number."],
] as const;
for (const [name, email, subject, body] of samples) {
  const { conversation } = await startConversation(pool, { name, email, subject, body });
  if (subject.startsWith("Change")) {
    const updated = await updateConversation(pool, conversation.id, {
      assigneeId: ana,
      version: conversation.version,
    });
    await addMessage(pool, {
      conversationId: conversation.id,
      author: { agentId: ana },
      body: "Yes, it has not shipped yet. What is the new address?",
      internal: false,
    });
    void updated;
  }
}
console.log("seeded 3 agents (password: demo-password) and 3 conversations");
await pool.end();

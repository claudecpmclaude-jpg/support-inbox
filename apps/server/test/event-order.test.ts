import { afterAll, beforeAll, expect, it } from "vitest";
import { withTransaction, type Pool } from "../src/db.js";
import { appendEvent, eventsAfter, getConversation, latestEventId } from "../src/repo.js";
import { setupDatabase, sleep, startConversation, startInstance } from "./helpers.js";

let pool: Pool;

beforeAll(async () => {
  pool = await setupDatabase();
});
afterAll(async () => {
  await pool.end();
});

/**
 * The property the real-time layer depends on: once a reader has seen event N,
 * no event with an id below N can appear later. Without the lock, a slow
 * transaction could take id 10, a fast one id 11 and commit first, and a
 * reader asking for "after 11" would never see 10.
 */
it("hands out event ids in commit order", async () => {
  const inst = await startInstance(pool);
  const { id } = await startConversation(inst);
  await inst.app.server.close();
  const conversation = await getConversation(pool, id);
  const start = await latestEventId(pool);

  const slow = await pool.connect();
  await slow.query("BEGIN");
  const first = await appendEvent(slow, id, "all", { type: "conversation.updated", conversation });

  let fastDone = false;
  const fast = withTransaction(pool, (c) =>
    appendEvent(c, id, "all", { type: "conversation.updated", conversation }),
  ).then((e) => {
    fastDone = true;
    return e;
  });

  await sleep(300);
  // The second writer waits for the first, so a reader sees nothing yet ...
  expect(fastDone).toBe(false);
  expect(await eventsAfter(pool, start, 10)).toEqual([]);

  await slow.query("COMMIT");
  slow.release();
  const second = await fast;

  // ... and afterwards sees both, in id order.
  expect(second.id).toBeGreaterThan(first.id);
  expect((await eventsAfter(pool, start, 10)).map((e) => e.event.id)).toEqual([first.id, second.id]);
});

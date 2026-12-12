import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";
import type { Queryable } from "./db.js";

const scryptAsync = promisify(scrypt) as (pw: string, salt: Buffer, len: number) => Promise<Buffer>;
const KEY_LEN = 32;

/** Password hash in the form scrypt$<salt hex>$<key hex>. */
export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await scryptAsync(password, salt, KEY_LEN);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [scheme, saltHex, keyHex] = stored.split("$");
  if (scheme !== "scrypt" || !saltHex || !keyHex) return false;
  const expected = Buffer.from(keyHex, "hex");
  const actual = await scryptAsync(password, Buffer.from(saltHex, "hex"), expected.length);
  return timingSafeEqual(actual, expected);
}

// Used when the email is unknown, so a login takes as long either way.
const DUMMY_HASH = await hashPassword(randomBytes(16).toString("hex"));

export function newToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

export interface SessionAgent {
  id: number;
  name: string;
  email: string;
}

export async function login(
  db: Queryable,
  email: string,
  password: string,
  ttlHours: number,
): Promise<{ token: string; agent: SessionAgent } | null> {
  const { rows } = await db.query<SessionAgent & { password_hash: string }>(
    "SELECT id, name, email, password_hash FROM agents WHERE email = $1",
    [email],
  );
  const row = rows[0];
  const ok = await verifyPassword(password, row?.password_hash ?? DUMMY_HASH);
  if (!row || !ok) return null;

  const token = newToken();
  await db.query(
    "INSERT INTO sessions (token_hash, agent_id, expires_at) VALUES ($1, $2, now() + make_interval(hours => $3))",
    [hashToken(token), row.id, ttlHours],
  );
  return { token, agent: { id: row.id, name: row.name, email: row.email } };
}

export async function sessionAgent(db: Queryable, token: string | undefined): Promise<SessionAgent | null> {
  if (!token) return null;
  const { rows } = await db.query<SessionAgent>(
    `SELECT a.id, a.name, a.email
       FROM sessions s JOIN agents a ON a.id = s.agent_id
      WHERE s.token_hash = $1 AND s.expires_at > now()`,
    [hashToken(token)],
  );
  return rows[0] ?? null;
}

export async function logout(db: Queryable, token: string): Promise<void> {
  await db.query("DELETE FROM sessions WHERE token_hash = $1", [hashToken(token)]);
}

/** Customers prove access to their conversation with the token issued when it was opened. */
export async function customerCanAccess(
  db: Queryable,
  conversationId: number,
  token: string,
): Promise<boolean> {
  const { rows } = await db.query<{ customer_token_hash: Buffer }>(
    "SELECT customer_token_hash FROM conversations WHERE id = $1",
    [conversationId],
  );
  const stored = rows[0]?.customer_token_hash;
  if (!stored) return false;
  return timingSafeEqual(stored, hashToken(token));
}

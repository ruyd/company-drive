import type { User } from './auth';
import type { Env } from './env';

// Easy setup for the Mac app.
//   1. Signed in on the web, the person asks for a setup code (POST /api/v1/setup-code). It works once,
//      for 15 minutes, and comes with a companydrive://setup link that hands it to the Mac app.
//   2. The Mac app trades the code for a device key of its own (POST /api/v1/setup/redeem, no sign-in).
//   3. The device key ("cxd_…") signs the Mac in from then on, in any AUTH_MODE. "Your Macs" lists the
//      keys and can remove one (a lost laptop), which stops it at once.
// Only SHA-256 hashes of codes and keys are kept.

const CODE_MINUTES = 15;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function random(len: number, alphabet = ALPHABET): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(len)), (b) => alphabet[b % alphabet.length]).join('');
}

const normalizeCode = (code: string) => code.toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function newSetupCode(env: Env, user: User, origin: string) {
  const raw = random(8);
  const code = `${raw.slice(0, 4)}-${raw.slice(4)}`;
  const expiresAt = new Date(Date.now() + CODE_MINUTES * 60_000).toISOString();
  await env.DB.prepare('INSERT INTO setup_codes (code_hash, email, expires_at) VALUES (?, ?, ?)')
    .bind(await sha256(raw), user.email, expiresAt)
    .run();
  const link = `companydrive://setup?api=${encodeURIComponent(origin)}&code=${code}`;
  return { code, expiresAt, link };
}

export async function redeemSetupCode(env: Env, code: unknown, name: unknown) {
  if (typeof code !== 'string') return null;
  const raw = normalizeCode(code);
  if (raw.length !== 8) return null;
  const row = await env.DB.prepare(
    `UPDATE setup_codes SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE code_hash = ? AND used_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     RETURNING email`,
  )
    .bind(await sha256(raw))
    .first<{ email: string }>();
  if (!row) return null;
  const token = `cxd_${random(40, 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789')}`;
  const id = crypto.randomUUID();
  const deviceName = (typeof name === 'string' && name.trim() ? name.trim() : 'Mac').slice(0, 80);
  await env.DB.prepare('INSERT INTO devices (id, token_hash, email, name) VALUES (?, ?, ?, ?)')
    .bind(id, await sha256(token), row.email, deviceName)
    .run();
  return { token, email: row.email, deviceId: id, drive: env.DRIVE_NAME };
}

// Whether a setup code still works (unused, not expired), without using it: the Mac app's download
// carries a code only when it does.
export async function setupCodeIsLive(env: Env, code: string) {
  const raw = normalizeCode(code);
  if (raw.length !== 8) return false;
  const row = await env.DB.prepare(
    `SELECT 1 AS ok FROM setup_codes
     WHERE code_hash = ? AND used_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  )
    .bind(await sha256(raw))
    .first();
  return !!row;
}

// The signed-in user for a device key, or null. Notes "last seen" at most once an hour.
export async function deviceUser(env: Env, token: string): Promise<User | null> {
  const hash = await sha256(token);
  const row = await env.DB.prepare('SELECT id, email, kind, name FROM devices WHERE token_hash = ? AND revoked_at IS NULL')
    .bind(hash)
    .first<{ id: string; email: string; kind: string; name: string }>();
  if (!row) return null;
  await env.DB.prepare(
    "UPDATE devices SET last_seen = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND last_seen < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 hour')",
  )
    .bind(row.id)
    .run();
  return { email: row.email, device: { id: row.id, kind: row.kind, name: row.name } };
}

export async function listDevices(env: Env, user: User) {
  const { results } = await env.DB.prepare(
    'SELECT id, name, kind, created_at, last_seen FROM devices WHERE email = ? AND revoked_at IS NULL ORDER BY created_at DESC',
  )
    .bind(user.email)
    .all();
  return results;
}

// Every connected Mac, for admins (Settings → Connected Macs).
export async function allDevices(env: Env) {
  const { results } = await env.DB.prepare(
    'SELECT id, email, name, kind, created_at, last_seen FROM devices WHERE revoked_at IS NULL ORDER BY email, created_at DESC',
  ).all();
  return results;
}

// An admin removes anyone's Mac (lost, stolen, or its owner left).
export async function revokeAnyDevice(env: Env, id: unknown) {
  if (typeof id !== 'string') return false;
  const row = await env.DB.prepare(
    "UPDATE devices SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND revoked_at IS NULL RETURNING id",
  )
    .bind(id)
    .first();
  if (row) await revokeBrowsersOf(env, id);
  return Boolean(row);
}

export async function revokeDevice(env: Env, user: User, id: unknown) {
  if (typeof id !== 'string') return false;
  const row = await env.DB.prepare(
    "UPDATE devices SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND email = ? AND revoked_at IS NULL RETURNING id",
  )
    .bind(id, user.email)
    .first();
  if (row) await revokeBrowsersOf(env, id);
  return Boolean(row);
}

// A removed Mac signs out the browsers it signed in.
async function revokeBrowsersOf(env: Env, deviceId: string) {
  await env.DB.prepare("UPDATE devices SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE parent_id = ? AND revoked_at IS NULL")
    .bind(deviceId)
    .run();
}

// "Open the web app" from the Mac app: a one-time code (60 s) the web page trades for a browser key.
// Only a Mac's own key can ask for one.
const SIGNIN_SECONDS = 60;
const LONG = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export async function newSigninCode(env: Env, user: User) {
  if (user.device?.kind !== 'mac') return null;
  const code = random(32, LONG);
  const expiresAt = new Date(Date.now() + SIGNIN_SECONDS * 1000).toISOString();
  await env.DB.prepare('INSERT INTO signin_codes (code_hash, device_id, email, expires_at) VALUES (?, ?, ?, ?)')
    .bind(await sha256(code), user.device.id, user.email, expiresAt)
    .run();
  return { code, expiresAt };
}

// Uses the code once. `current`: who the browser is signed in as already (same person: no new key).
export async function redeemSigninCode(env: Env, code: unknown, current: User | null) {
  if (typeof code !== 'string' || !/^[A-Za-z0-9]{32}$/.test(code)) return null;
  const row = await env.DB.prepare(
    `UPDATE signin_codes SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     WHERE code_hash = ? AND used_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     RETURNING device_id, email`,
  )
    .bind(await sha256(code))
    .first<{ device_id: string; email: string }>();
  if (!row) return null;
  const mac = await env.DB.prepare("SELECT name FROM devices WHERE id = ? AND kind = 'mac' AND revoked_at IS NULL")
    .bind(row.device_id)
    .first<{ name: string }>();
  if (!mac) return null; // the Mac was removed in the meantime
  if (current?.email === row.email) return { email: row.email, same: true };
  const token = `cxd_${random(40, LONG)}`;
  await env.DB.prepare("INSERT INTO devices (id, token_hash, email, name, kind, parent_id) VALUES (?, ?, ?, ?, 'browser', ?)")
    .bind(crypto.randomUUID(), await sha256(token), row.email, `Browser · from ${mac.name}`.slice(0, 80), row.device_id)
    .run();
  return { email: row.email, token };
}

// Signing out of the web page ends a browser key (people's access keys and Macs' keys stay).
export async function signOutBrowser(env: Env, user: User) {
  if (user.device?.kind !== 'browser') return;
  await env.DB.prepare("UPDATE devices SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?").bind(user.device.id).run();
}

import type { User } from './auth';
import type { Env } from './env';
import { fmtBytes } from './usage';
import { copyObject, presign } from './presign';

// "Share a copy": a link for people outside the company.
// - The file is copied when the link is made, so the link gives that day's file, never later edits.
// - Links expire (1 hour to 30 days). An R2 lifecycle rule on _system/shares/ deletes the copies
//   after 31 days, and revoking deletes the copy at once.
// - An optional password, made by the drive (not chosen), shown once to the person sharing it and
//   stored only as a salted PBKDF2 hash. It is never part of the link.
// - After 10 wrong passwords the link locks.

export const SHARE_HOURS = [1, 24, 24 * 7, 24 * 30];
const MAX_FAILED = 10;
const PBKDF2_ROUNDS = 100_000;

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function randomId(len: number): string {
  const alphabet = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(len));
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

// Easy to read out or type: three groups of four, no look-alike characters.
function newPassword(): string {
  return [randomId(4), randomId(4), randomId(4)].join('-');
}

async function hashPassword(password: string, salt: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: PBKDF2_ROUNDS }, key, 256);
  return b64url(new Uint8Array(bits));
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

type ShareRow = {
  id: string; path: string; key: string; name: string; size: number | null; created_by: string;
  created_at: string; expires_at: string; pw_salt: string | null; pw_hash: string | null;
  revoked_at: string | null; downloads: number; failed: number;
};

const publicFields = (s: ShareRow) => ({
  id: s.id, path: s.path, name: s.name, size: s.size, createdBy: s.created_by, createdAt: s.created_at,
  expiresAt: s.expires_at, hasPassword: Boolean(s.pw_hash), downloads: s.downloads,
  locked: s.failed >= MAX_FAILED,
});

export async function createShare(env: Env, user: User, path: string, hours: number, withPassword: boolean, origin: string) {
  const live = await env.DRIVE.head(path);
  if (!live) return null;
  const id = randomId(10);
  const key = `_system/shares/${id}`;
  await copyObject(env, path, key);
  let salt: string | null = null;
  let hash: string | null = null;
  let password: string | null = null;
  if (withPassword) {
    password = newPassword();
    const saltBytes = crypto.getRandomValues(new Uint8Array(16));
    salt = b64url(saltBytes);
    hash = await hashPassword(password, saltBytes);
  }
  const expires = new Date(Date.now() + hours * 3600_000).toISOString();
  const name = path.split('/').pop()!;
  const row = await env.DB.prepare(
    `INSERT INTO shares (id, path, key, name, size, created_by, expires_at, pw_salt, pw_hash)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`,
  )
    .bind(id, path, key, name, live.size, user.email, expires, salt, hash)
    .first<ShareRow>();
  return { ...publicFields(row!), url: `${origin}/s/${id}`, password };
}

// Active links, for one file or the whole drive.
export async function listShares(env: Env, path: string | null, origin: string) {
  const now = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";
  const stmt = path
    ? env.DB.prepare(`SELECT * FROM shares WHERE path = ? AND revoked_at IS NULL AND expires_at > ${now} ORDER BY created_at DESC`).bind(path)
    : env.DB.prepare(`SELECT * FROM shares WHERE revoked_at IS NULL AND expires_at > ${now} ORDER BY created_at DESC LIMIT 500`);
  const { results } = await stmt.all<ShareRow>();
  return results.map((s) => ({ ...publicFields(s), url: `${origin}/s/${s.id}` }));
}

export async function revokeShare(env: Env, id: string) {
  const row = await env.DB.prepare(
    "UPDATE shares SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ? AND revoked_at IS NULL RETURNING key",
  )
    .bind(id)
    .first<{ key: string }>();
  if (!row) return false;
  await env.DRIVE.delete(row.key);
  return true;
}

// ---- the public page at /s/<id> (no sign-in) ----

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function page(driveName: string, title: string, inner: string, status = 200) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><meta name="robots" content="noindex">
<title>${esc(title)}</title>
<style>
body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#F6F7F9;
font-family:Inter,system-ui,-apple-system,sans-serif;color:#1B1F27}
.card{width:min(440px,calc(100vw - 32px));box-sizing:border-box;background:#fff;border:1px solid #E4E7EC;border-radius:16px;
padding:28px;display:flex;flex-direction:column;gap:16px;box-shadow:0 12px 40px rgba(20,30,50,.08)}
.brand{font-size:13px;color:#5B6472}h1{margin:0;font-size:20px;word-break:break-word}.meta{font-size:14px;color:#3A4250}
label{font-size:14px;font-weight:600;display:flex;flex-direction:column;gap:6px}
input{height:44px;border:1px solid #DDE1E7;border-radius:10px;padding:0 12px;font:inherit;font-size:15px}
button{height:46px;border:none;border-radius:10px;background:#1F4FD1;color:#fff;font:inherit;font-size:15px;font-weight:600;cursor:pointer}
.err{color:#B42318;font-size:14px}.note{font-size:13px;color:#5B6472}
</style></head><body><main class="card"><span class="brand">${esc(driveName)}</span>${inner}</main></body></html>`;
  return new Response(html, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      'x-frame-options': 'DENY',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'",
    },
  });
}

const gone = (env: Env) =>
  page(env.DRIVE_NAME, 'Link not available', `<h1>This link isn't available</h1>
<p class="meta">It may have expired or been turned off. Ask the person who sent it for a new one.</p>`, 404);

export async function sharePage(request: Request, env: Env, id: string): Promise<Response> {
  if (!/^[A-Za-z0-9]{10}$/.test(id)) return gone(env);
  const s = await env.DB.prepare(
    "SELECT * FROM shares WHERE id = ? AND revoked_at IS NULL AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
  )
    .bind(id)
    .first<ShareRow>();
  if (!s) return gone(env);

  const expires = new Date(s.expires_at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'UTC' });
  const head = `<h1>${esc(s.name)}</h1><span class="meta">${s.size != null ? fmtBytes(s.size) + ' · ' : ''}link works until ${esc(expires)} UTC</span>`;
  if (s.failed >= MAX_FAILED) {
    return page(env.DRIVE_NAME, s.name, `${head}<p class="err">Too many wrong passwords. This link is locked; ask for a new one.</p>`, 403);
  }

  let error = '';
  if (request.method === 'POST') {
    let ok = !s.pw_hash;
    if (s.pw_hash && s.pw_salt) {
      const form = await request.formData().catch(() => null);
      const typed = String(form?.get('password') ?? '').trim();
      const salt = Uint8Array.from(atob(s.pw_salt.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
      ok = typed !== '' && sameText(await hashPassword(typed, salt), s.pw_hash);
    }
    if (ok) {
      await env.DB.prepare('UPDATE shares SET downloads = downloads + 1 WHERE id = ?').bind(id).run();
      const link = await presign(env, 'GET', s.key, s.name);
      return new Response(null, { status: 303, headers: { location: link.url, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
    }
    await env.DB.prepare('UPDATE shares SET failed = failed + 1 WHERE id = ?').bind(id).run();
    error = '<p class="err">That password is not right.</p>';
  }

  const form = s.pw_hash
    ? `<form method="post" style="display:flex;flex-direction:column;gap:12px">
<label>Password<input name="password" type="password" autocomplete="off" required autofocus></label>${error}
<button type="submit">Download</button></form>
<p class="note">The person who shared this sent the password separately.</p>`
    : `<form method="post"><button type="submit" style="width:100%">Download</button></form>`;
  return page(env.DRIVE_NAME, s.name, head + form);
}

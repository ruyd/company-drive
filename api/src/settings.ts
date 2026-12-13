import type { User } from './auth';
import type { Env } from './env';
import { allDevices } from './devices';
import { providerPrices } from './pricing';
import { APP_VERSION } from './version';
import { usesS3 } from './storage';

// The Settings page (admins only) and what everyone gets from it.
//
//   Branding: the drive's name, a company line, a colour scheme and a logo, for the web app, the
//   sign-in page and the Mac app. Public (GET /api/v1/branding), since the sign-in page needs it.
//   Storage: where the files live, read-only. Keys are changed only by the setup wizard on the
//   admin's Mac, so they never pass through a browser or this Worker's routes.
//   People: access keys for people, one each ("cxk_…", shown once, only a hash kept).
//
// Admins: the owner (the email in DEV_TOKENS, set by the setup wizard), anyone in ADMINS
// (comma-separated, for Cloudflare Access sign-in) and people added here as admins.

// Every scheme keeps white text on the accent at 4.5:1 or more, the accent on its soft tint too,
// and `panel` (the Mac menu bar panel, dark) on #1E2025.
export const SCHEMES = {
  blue: { name: 'Blue', accent: '#1F4FD1', hover: '#173C9E', soft: '#EAF0FD', avatar: '#DCE6FB', panel: '#7FA3FF' },
  teal: { name: 'Teal', accent: '#0F766E', hover: '#0B5953', soft: '#E6F4F2', avatar: '#CDEAE6', panel: '#2DD4BF' },
  violet: { name: 'Violet', accent: '#5B3FD1', hover: '#4630A8', soft: '#EFEBFD', avatar: '#E0D9FA', panel: '#A78BFA' },
  amber: { name: 'Amber', accent: '#A44A06', hover: '#7F3905', soft: '#FDF1E4', avatar: '#F9DFC4', panel: '#FBBF24' },
  rose: { name: 'Rose', accent: '#BE123C', hover: '#97102F', soft: '#FDECEF', avatar: '#FAD4DC', panel: '#FB7185' },
  graphite: { name: 'Graphite', accent: '#2F3640', hover: '#1B1F27', soft: '#ECEEF1', avatar: '#DDE1E7', panel: '#C7CCD4' },
} as const;
type SchemeId = keyof typeof SCHEMES;
const isScheme = (v: unknown): v is SchemeId => typeof v === 'string' && Object.hasOwn(SCHEMES, v);

export const LOGO_KEY = '_system/branding/logo';
const LOGO_MAX = 1024 * 1024;

type Logo = { type: string; size: number; v: string };
type Stored = { name?: string; company?: string; scheme?: string; logo?: Logo | null };

async function stored(env: Env): Promise<Stored> {
  const { results } = await env.DB.prepare('SELECT key, value FROM settings').all<{ key: string; value: string }>();
  const out: Record<string, unknown> = {};
  for (const r of results) {
    try { out[r.key] = JSON.parse(r.value); } catch { /* skip a broken row */ }
  }
  return out as Stored;
}

async function put(env: Env, user: User, key: string, value: unknown) {
  await env.DB.prepare(
    `INSERT INTO settings (key, value, updated_by) VALUES (?, ?, ?)
     ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_by = excluded.updated_by,
       updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
  )
    .bind(key, JSON.stringify(value), user.email)
    .run();
}

export async function branding(env: Env) {
  const s = await stored(env);
  const scheme = isScheme(s.scheme) ? s.scheme : 'blue';
  const { name: _n, ...colors } = SCHEMES[scheme];
  return {
    name: s.name || env.DRIVE_NAME,
    company: s.company ?? '',
    scheme,
    colors,
    logo: s.logo ? `/api/v1/branding/logo?v=${s.logo.v}` : null,
    // public, so the setup wizard can tell which version a drive runs
    version: APP_VERSION,
  };
}

// ---------- who is an admin ----------

function ownerEmails(env: Env): string[] {
  const out = new Set<string>();
  try {
    for (const email of Object.values(JSON.parse(env.DEV_TOKENS ?? '{}') as Record<string, string>)) out.add(email.toLowerCase());
  } catch { /* no dev tokens */ }
  for (const email of (env.ADMINS ?? '').split(',')) if (email.trim()) out.add(email.trim().toLowerCase());
  return [...out];
}

export async function isAdmin(env: Env, user: User): Promise<boolean> {
  if (ownerEmails(env).includes(user.email)) return true;
  const row = await env.DB.prepare("SELECT 1 FROM people WHERE email = ? AND role = 'admin' AND removed_at IS NULL")
    .bind(user.email)
    .first();
  return Boolean(row);
}

// ---------- access keys for people ----------

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const KEY_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const newKey = () =>
  `cxk_${Array.from(crypto.getRandomValues(new Uint8Array(40)), (b) => KEY_ALPHABET[b % KEY_ALPHABET.length]).join('')}`;

// The person for an access key, or null. Notes "last seen" at most once an hour.
export async function personUser(env: Env, key: string): Promise<User | null> {
  const row = await env.DB.prepare('SELECT email, last_seen FROM people WHERE key_hash = ? AND removed_at IS NULL')
    .bind(await sha256(key))
    .first<{ email: string; last_seen: string | null }>();
  if (!row) return null;
  if (!row.last_seen || Date.parse(row.last_seen) < Date.now() - 3600_000) {
    await env.DB.prepare("UPDATE people SET last_seen = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE email = ?").bind(row.email).run();
  }
  return { email: row.email };
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export async function addPerson(env: Env, user: User, data: Record<string, unknown>) {
  const email = typeof data.email === 'string' ? data.email.trim().toLowerCase() : '';
  const role = data.role === 'admin' ? 'admin' : 'member';
  if (!EMAIL.test(email) || email.length > 200) return { error: 'That email doesn’t look right.' };
  if (ownerEmails(env).includes(email)) return { error: 'That’s the drive’s owner: they already have a key.' };
  const live = await env.DB.prepare('SELECT 1 FROM people WHERE email = ? AND removed_at IS NULL').bind(email).first();
  if (live) return { error: 'They’re already on the drive. Remove them first to give them a new key.' };
  const key = newKey();
  await env.DB.prepare(
    `INSERT INTO people (email, role, key_hash, added_by) VALUES (?, ?, ?, ?)
     ON CONFLICT (email) DO UPDATE SET role = excluded.role, key_hash = excluded.key_hash, added_by = excluded.added_by,
       added_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), last_seen = NULL, removed_at = NULL`,
  )
    .bind(email, role, await sha256(key), user.email)
    .run();
  return { email, role, key };
}

// Stops their key, their Macs and any setup code they still hold. Their files stay.
export async function removePerson(env: Env, user: User, raw: unknown) {
  const email = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!email) return { error: 'Who?' };
  if (email === user.email) return { error: 'You can’t remove yourself.' };
  if (ownerEmails(env).includes(email)) return { error: 'The drive’s owner can’t be removed here.' };
  const row = await env.DB.prepare(
    "UPDATE people SET removed_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), key_hash = NULL WHERE email = ? AND removed_at IS NULL RETURNING email",
  )
    .bind(email)
    .first();
  if (!row) return { error: 'They’re not on the drive.' };
  await env.DB.batch([
    env.DB.prepare("UPDATE devices SET revoked_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE email = ? AND revoked_at IS NULL").bind(email),
    env.DB.prepare("UPDATE setup_codes SET used_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE email = ? AND used_at IS NULL").bind(email),
  ]);
  return { removed: email };
}

async function people(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT p.email, p.role, p.added_at, p.added_by, p.last_seen,
       (SELECT COUNT(*) FROM devices d WHERE d.email = p.email AND d.revoked_at IS NULL AND d.kind = 'mac') AS macs,
       (SELECT MAX(d.last_seen) FROM devices d WHERE d.email = p.email AND d.revoked_at IS NULL) AS mac_seen
     FROM people p WHERE p.removed_at IS NULL ORDER BY p.added_at`,
  ).all<{ email: string; role: string; added_at: string; added_by: string; last_seen: string | null; macs: number; mac_seen: string | null }>();
  const owners = await Promise.all(
    ownerEmails(env).map(async (email) => {
      const d = await env.DB.prepare("SELECT SUM(kind = 'mac') AS macs, MAX(last_seen) AS mac_seen FROM devices WHERE email = ? AND revoked_at IS NULL")
        .bind(email)
        .first<{ macs: number; mac_seen: string | null }>();
      return { email, role: 'owner', added_at: null, added_by: null, last_seen: null, macs: d?.macs ?? 0, mac_seen: d?.mac_seen ?? null };
    }),
  );
  const latest = (a: string | null, b: string | null) => (!a ? b : !b ? a : a > b ? a : b);
  return [...owners, ...results.filter((p) => !owners.some((o) => o.email === p.email))].map(({ mac_seen, ...p }) => ({
    ...p,
    last_seen: latest(p.last_seen, mac_seen),
  }));
}

// How many people use the drive, for the cost estimate.
export async function headcount(env: Env): Promise<number> {
  const row = await env.DB.prepare('SELECT COUNT(*) AS n FROM people WHERE removed_at IS NULL').first<{ n: number }>();
  return Math.max(1, ownerEmails(env).length + (row?.n ?? 0));
}

// ---------- storage, read-only ----------

// STORAGE_INFO is written by the setup wizard (a Worker secret, though nothing in it is secret):
// how far the drive's key reaches, its last 4 characters, when it was set and what the wizard checked.
type StorageInfo = { scope?: 'bucket' | 'broad'; keyEnd?: string; setAt?: string; rules?: boolean; cors?: boolean };

function storage(env: Env) {
  let info: StorageInfo = {};
  try { info = JSON.parse(env.STORAGE_INFO ?? '{}'); } catch { /* not set by the wizard */ }
  const p = providerPrices(env.PRICES);
  const s3 = usesS3(env);
  return {
    provider: p.name,
    region: s3 ? env.S3_REGION ?? null : null,
    bucket: s3 ? env.S3_BUCKET ?? env.BUCKET_NAME : env.BUCKET_NAME,
    connection: s3 ? 'key' : 'binding', // the R2 binding needs no key for files (signed links use one)
    price: {
      perTbMonth: Math.round(p.storage_per_gb_month * 1000 * 100) / 100,
      freeGb: p.free_storage_gb_month,
      freeDownloadsXStored: p.free_downloads_x_stored,
    },
    key: {
      end: info.keyEnd ?? null,
      scope: info.scope ?? null,
      setAt: info.setAt ?? null,
    },
    checked: info.setAt ? { rules: info.rules ?? null, cors: info.cors ?? null, at: info.setAt } : null,
    versionDays: Number(env.VERSION_DAYS ?? 30),
  };
}

// ---------- routes ----------

export async function settingsPage(env: Env, user: User) {
  return {
    branding: await branding(env),
    schemes: Object.entries(SCHEMES).map(([id, s]) => ({ id, ...s })),
    storage: storage(env),
    people: await people(env),
    macs: await allDevices(env),
    me: user.email,
    authMode: env.AUTH_MODE,
  };
}

export async function saveBranding(env: Env, user: User, data: Record<string, unknown>) {
  const name = typeof data.name === 'string' ? data.name.trim() : undefined;
  const company = typeof data.company === 'string' ? data.company.trim() : undefined;
  if (name !== undefined) {
    if (!name || name.length > 60) return { error: 'The drive name needs 1 to 60 characters.' };
    await put(env, user, 'name', name);
  }
  if (company !== undefined) {
    if (company.length > 80) return { error: 'The company line can be up to 80 characters.' };
    await put(env, user, 'company', company);
  }
  if (data.scheme !== undefined) {
    if (!isScheme(data.scheme)) return { error: 'Unknown colour scheme.' };
    await put(env, user, 'scheme', data.scheme);
  }
  return { branding: await branding(env) };
}

// What a file really is, from its first bytes (not from what the browser says).
function sniff(bytes: Uint8Array): string | null {
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png';
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg';
  const head = new TextDecoder().decode(bytes.slice(0, 512)).replace(/^﻿/, '').trimStart().toLowerCase();
  if (head.startsWith('<svg') || ((head.startsWith('<?xml') || head.startsWith('<!--')) && head.includes('<svg'))) return 'image/svg+xml';
  return null;
}

export async function saveLogo(env: Env, user: User, request: Request) {
  const declared = Number(request.headers.get('content-length') ?? 0);
  if (declared > LOGO_MAX) return { error: 'The logo can be up to 1 MB.' };
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (!bytes.length) return { error: 'No file.' };
  if (bytes.length > LOGO_MAX) return { error: 'The logo can be up to 1 MB.' };
  const type = sniff(bytes);
  if (!type) return { error: 'Use a PNG, JPEG or SVG file.' };
  await env.DRIVE.put(LOGO_KEY, bytes);
  const logo: Logo = { type, size: bytes.length, v: Date.now().toString(36) };
  await put(env, user, 'logo', logo);
  return { branding: await branding(env) };
}

export async function removeLogo(env: Env, user: User) {
  await env.DRIVE.delete(LOGO_KEY);
  await put(env, user, 'logo', null);
  return { branding: await branding(env) };
}

// The logo, for everyone (the sign-in page shows it). An SVG can hold scripts: served with a
// sandbox policy so opening it on its own runs nothing; in an <img> scripts never run anyway.
export async function logoResponse(env: Env): Promise<Response> {
  const s = await stored(env);
  const obj = s.logo ? await env.DRIVE.get(LOGO_KEY) : null;
  if (!s.logo || !obj) return new Response('no logo', { status: 404 });
  return new Response(obj.body, {
    headers: {
      'content-type': s.logo.type,
      'cache-control': 'public, max-age=86400',
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; sandbox",
      'x-content-type-options': 'nosniff',
    },
  });
}

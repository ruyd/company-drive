import type { User } from './auth';
import type { Env } from './env';
import { copyObject } from './presign';

// Keep every version: before a file is replaced, deleted or restored over, its current content is
// copied (on R2's side) to _versions/<path>/<id> and listed in the versions table. An R2 lifecycle
// rule deletes those copies after VERSION_DAYS; queries ignore expired rows.

export type VersionReason = 'replaced' | 'deleted' | 'restored-over';

export function versionDays(env: Env): number {
  const n = Number(env.VERSION_DAYS);
  return Number.isFinite(n) && n > 0 ? n : 30;
}

function newVersionId(): string {
  const t = new Date().toISOString().replace(/[-:.]/g, '').replace('T', '-').replace('Z', '');
  return `${t}-${crypto.randomUUID().slice(0, 8)}`;
}

// Who saved the current content, from the change log (null if it came in another way).
async function lastSave(env: Env, path: string): Promise<{ email: string; at: string } | null> {
  return env.DB.prepare(
    "SELECT email, at FROM changes WHERE path = ? AND action IN ('save', 'restore', 'move') ORDER BY id DESC LIMIT 1",
  )
    .bind(path)
    .first<{ email: string; at: string }>();
}

// Archives the live file at `path` (if it exists). Returns the version row, or null if nothing was there.
export async function archiveLive(env: Env, user: User, path: string, reason: VersionReason) {
  const live = await env.DRIVE.head(path);
  if (!live) return null;
  const id = newVersionId();
  const key = `_versions/${path}/${id}`;
  await copyObject(env, path, key);
  const saved = await lastSave(env, path);
  const expires = new Date(Date.now() + versionDays(env) * 86400_000).toISOString();
  return env.DB.prepare(
    `INSERT INTO versions (id, path, key, size, etag, reason, saved_by, saved_at, archived_by, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     RETURNING id, path, size, etag, reason, saved_by, saved_at, archived_by, at, expires_at`,
  )
    .bind(id, path, key, live.size, live.etag, reason, saved?.email ?? null, saved?.at ?? null, user.email, expires)
    .first();
}

export async function listVersions(env: Env, path: string) {
  const { results } = await env.DB.prepare(
    `SELECT id, path, size, etag, reason, saved_by, saved_at, archived_by, at, expires_at
     FROM versions WHERE path = ? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now') ORDER BY at DESC`,
  )
    .bind(path)
    .all();
  return results;
}

export async function getVersion(env: Env, path: string, id: string) {
  return env.DB.prepare(
    "SELECT * FROM versions WHERE path = ? AND id = ? AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')",
  )
    .bind(path, id)
    .first<{ id: string; key: string; size: number; etag: string }>();
}

// Trash: files whose latest change is a delete and that still have an unexpired copy.
export async function listTrash(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT c.path, c.email AS deleted_by, c.at AS deleted_at, v.id AS version_id, v.size
     FROM changes c
     JOIN (SELECT path, MAX(id) AS id FROM changes GROUP BY path) last ON last.id = c.id
     JOIN versions v ON v.path = c.path AND v.reason = 'deleted'
       AND v.at = (SELECT MAX(at) FROM versions WHERE path = c.path AND reason = 'deleted')
     WHERE c.action = 'delete' AND v.expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
     ORDER BY c.id DESC LIMIT 500`,
  ).all();
  return results;
}

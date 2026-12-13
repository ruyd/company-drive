import { authenticate, type User } from './auth';
import type { Env } from './env';
import { cleanFilePath, cleanPrefix, isHidden } from './paths';
import { copyObject, presign } from './presign';
import { prices, providerPrices } from './pricing';
import { bucketFor } from './storage';
import { flushOps, usageReport, withOpsCounter } from './usage';
import { listDevices, newSetupCode, newSigninCode, redeemSetupCode, redeemSigninCode, revokeAnyDevice, revokeDevice, setupCodeIsLive, signOutBrowser } from './devices';
import { personalizeDmg } from './dmgconfig';
import { personalizeExe } from './winconfig';
import { createShare, listShares, revokeShare, SHARE_HOURS, sharePage } from './shares';
import { APP_VERSION } from './version';
import { addPerson, branding, isAdmin, logoResponse, removeLogo, removePerson, saveBranding, saveLogo, settingsPage } from './settings';
import { archiveLive, getVersion, listTrash, listVersions, versionDays } from './versions';

// Company drive API, v1. Every route needs a signed-in user.
//
//   GET  /api/v1/me                                    who am I
//   GET  /api/v1/files?prefix=Sales/&cursor            folders and files in a folder
//   POST /api/v1/upload-url   {path}                   signed PUT link to a staging upload (15 min)
//   POST /api/v1/commit       {path, uploadId, baseEtag?}
//                                                      "save done": keeps the old file as a version, puts the
//                                                      upload in place, records who changed what; flags a
//                                                      conflict if the file changed since baseEtag
//   POST /api/v1/download-url {path, versionId?}       signed GET link (15 min), current file or a version
//   POST /api/v1/delete       {path}                   moves the file to the trash (kept as a version)
//   GET  /api/v1/versions?path=                        previous versions, newest first
//   POST /api/v1/restore      {path, versionId}        puts a version back (the current file is kept too)
//   GET  /api/v1/trash                                 deleted files that can still be restored
//   GET  /api/v1/changes?path=&limit=                  change log, newest first
//   GET  /api/v1/usage?fresh=1                         space used, free tier left, month estimate
//   GET  /api/v1/prices                                the R2 prices the estimate uses (prices.json)
//   POST /api/v1/folder       {path}                   new empty folder ("Sales/2027")
//   POST /api/v1/move         {from, to}               rename or move a file, or a folder ("a/" -> "b/a/")
//   POST /api/v1/delete-folder {path}                  a folder's files go to the trash, then the folder goes
//   GET  /api/v1/changes?after=N                       changes since #N, oldest first, plus the latest id
//   GET  /api/v1/search?q=                             files whose name contains q (whole drive)
//   POST /api/v1/shares       {path, hours, password}  "share a copy" link (hours: 1, 24, 168, 720)
//   GET  /api/v1/shares?path=                          active share links (one file, or all)
//   POST /api/v1/shares/revoke {id}                    turns a link off and deletes its copy
//
//   POST /api/v1/setup-code                            one-time code (15 min) + companydrive://setup link for the Mac app
//   GET  /api/v1/devices                               your Macs (device keys)
//   POST /api/v1/devices/revoke {id}                   remove a Mac (and the browsers it signed in): its key stops working
//   POST /api/v1/web-signin                            (a Mac's key only) one-time code, 60 s, for "Open the web app"
//   POST /api/v1/signout                               ends this browser's key (a browser signed in from the Mac)
//
// Admins only (the Settings page, see settings.ts):
//   GET  /api/v1/settings                              branding, colour schemes, storage (read-only), people
//   POST /api/v1/settings     {name?, company?, scheme?}
//   POST /api/v1/settings/logo  (the image as the body) PNG, JPEG or SVG, up to 1 MB
//   POST /api/v1/settings/logo/remove
//   POST /api/v1/people       {email, role}            adds a person: their access key, shown once
//   POST /api/v1/people/remove {email}                 their key and Macs stop at once; files stay
//   POST /api/v1/people/macs/remove {id}               anyone's Mac (Settings → Connected Macs); its key stops
//
// Without sign-in:
//   GET|POST /s/<id>                                   the page a shared link opens
//   POST /api/v1/setup/redeem {code, name}             the Mac app trades a setup code for its own key
//   POST /api/v1/web-signin/redeem {code}              the web page trades a Mac's sign-in code for a browser key
//   GET  /download/mac[?code=…]                        the Mac app (DMG); with a live setup code it carries the drive + code
//   GET  /download/windows[?arch=x64|arm64&code=…]     the Windows app (exe), likewise
//   GET  /api/v1/branding                              name, company line, colours, logo link (sign-in page, Mac app)
//   GET  /api/v1/branding/logo                         the logo
// Everything else is the web app (../web, served as static assets).

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
const fail = (status: number, error: string) => json({ error }, status);

async function body(request: Request): Promise<Record<string, unknown>> {
  try {
    const data = await request.json();
    return data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const UPLOAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const VERSION_ID = /^[0-9]{8}-[0-9]{9}-[0-9a-f]{8}$/;
const uploadKey = (id: string) => `_system/uploads/${id}`;
const str = (v: unknown) => (typeof v === 'string' ? v : null);

async function recordChange(
  env: Env, user: User, path: string, action: 'save' | 'delete' | 'restore' | 'move' | 'folder',
  size: number | null, etag: string | null, conflict = false, fromPath: string | null = null,
) {
  return env.DB.prepare(
    `INSERT INTO changes (path, action, email, size, etag, conflict, from_path) VALUES (?, ?, ?, ?, ?, ?, ?)
     RETURNING id, path, action, email, size, etag, conflict, from_path, at`,
  )
    .bind(path, action, user.email, size, etag, conflict ? 1 : 0, fromPath)
    .first();
}

// Every key under a folder prefix (marker included), up to `max`; null if there are more.
async function keysUnder(env: Env, prefix: string, max = 1000) {
  const keys: { key: string; size: number }[] = [];
  let cursor: string | undefined;
  do {
    const page = await env.DRIVE.list({ prefix, cursor, limit: 1000 });
    keys.push(...page.objects.map((o) => ({ key: o.key, size: o.size })));
    if (keys.length > max) return null;
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return keys;
}

// Rename or move a file ("a/x.docx" -> "b/y.docx") or a folder ("a/" -> "b/c/"). The target must
// not exist. History (versions, change log) stays with the old path; one "move" row links them.
async function move(env: Env, user: User, data: Record<string, unknown>) {
  const fromRaw = str(data.from), toRaw = str(data.to);
  if (!fromRaw || !toRaw) return fail(400, 'from and to are needed');
  const isFolder = fromRaw.endsWith('/');
  if (isFolder !== toRaw.endsWith('/')) return fail(400, 'a folder moves to a folder path (ending in /), a file to a file path');
  if (!isFolder) {
    const from = cleanFilePath(fromRaw), to = cleanFilePath(toRaw);
    if (!from || !to) return fail(400, 'bad path');
    if (from === to) return fail(400, 'same path');
    const src = await env.DRIVE.head(from);
    if (!src) return fail(404, 'not found');
    if ((await env.DRIVE.head(to)) || (await env.DRIVE.list({ prefix: `${to}/`, limit: 1 })).objects.length) {
      return fail(409, 'something with that name is already there');
    }
    await copyObject(env, from, to);
    await env.DRIVE.delete(from);
    const now = await env.DRIVE.head(to);
    const change = await recordChange(env, user, to, 'move', now?.size ?? null, now?.etag ?? null, false, from);
    return json({ change });
  }
  const from = cleanPrefix(fromRaw), to = cleanPrefix(toRaw);
  if (!from || !to) return fail(400, 'bad folder path');
  if (to.startsWith(from)) return fail(400, 'a folder can\'t move inside itself');
  const keys = await keysUnder(env, from);
  if (keys === null) return fail(413, 'folder too big to move in one go (over 1,000 items)');
  if (!keys.length) return fail(404, 'not found');
  if ((await env.DRIVE.list({ prefix: to, limit: 1 })).objects.length || (await env.DRIVE.head(to.slice(0, -1)))) {
    return fail(409, 'something with that name is already there');
  }
  for (const k of keys) await copyObject(env, k.key, to + k.key.slice(from.length));
  await env.DRIVE.delete(keys.map((k) => k.key));
  if (!keys.some((k) => k.key === from)) await env.DRIVE.put(to, new Uint8Array(0));
  const change = await recordChange(env, user, to, 'move', null, null, false, from);
  return json({ change, moved: keys.length });
}

// Deletes a folder: every file in it goes to the trash (kept as a version), then the folder itself.
async function deleteFolder(env: Env, user: User, raw: unknown) {
  const prefix = typeof raw === 'string' && raw ? cleanPrefix(raw) : null;
  if (!prefix) return fail(400, 'bad folder path');
  const keys = await keysUnder(env, prefix);
  if (keys === null) return fail(413, 'folder too big to delete in one go (over 1,000 items)');
  if (!keys.length) return fail(404, 'not found');
  let files = 0;
  for (const k of keys) {
    if (k.key.endsWith('/') || isHidden(k.key)) continue;
    const version = await archiveLive(env, user, k.key, 'deleted');
    if (version) await recordChange(env, user, k.key, 'delete', k.size, (version.etag as string) ?? null);
    files++;
  }
  await env.DRIVE.delete(keys.map((k) => k.key));
  const change = await recordChange(env, user, prefix, 'delete', null, null);
  return json({ change, files });
}

async function listFiles(env: Env, url: URL) {
  const prefix = cleanPrefix(url.searchParams.get('prefix'));
  if (prefix === null) return fail(400, 'bad prefix');
  const listed = await env.DRIVE.list({
    prefix,
    delimiter: '/',
    cursor: url.searchParams.get('cursor') ?? undefined,
    limit: 1000,
  });
  const folders = listed.delimitedPrefixes
    .filter((p) => !isHidden(p))
    .map((p) => ({ path: p, name: p.slice(prefix.length, -1) }));
  const files = listed.objects
    .filter((o) => !isHidden(o.key) && !o.key.endsWith('/'))
    .map((o) => ({
      path: o.key,
      name: o.key.slice(prefix.length),
      size: o.size,
      modified: o.uploaded.toISOString(),
      etag: o.etag,
    }));
  return json({ prefix, folders, files: await withHistory(env, files), cursor: listed.truncated ? listed.cursor : null });
}

// Adds, per file: who changed it last (from the change log), how many old versions are kept, and
// whether the last save overwrote someone else's change ("conflict", with whose change it was).
async function withHistory<T extends { path: string }>(env: Env, files: T[]) {
  if (!files.length) return files;
  const paths = JSON.stringify(files.map((f) => f.path));
  const [last, counts] = await env.DB.batch([
    env.DB.prepare(
      `SELECT c.path, c.action, c.email, c.conflict, c.at, c.id,
         (SELECT v.saved_by FROM versions v WHERE v.path = c.path AND v.reason = 'replaced' ORDER BY v.at DESC LIMIT 1) AS over
       FROM changes c
       WHERE c.id IN (SELECT MAX(id) FROM changes WHERE path IN (SELECT value FROM json_each(?)) GROUP BY path)`,
    ).bind(paths),
    env.DB.prepare(
      `SELECT path, COUNT(*) AS n FROM versions
       WHERE path IN (SELECT value FROM json_each(?)) AND expires_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       GROUP BY path`,
    ).bind(paths),
  ]);
  type Last = { path: string; action: string; email: string; conflict: number; at: string; id: number; over: string | null };
  const byPath = new Map((last.results as Last[]).map((r) => [r.path, r]));
  const n = new Map((counts.results as { path: string; n: number }[]).map((r) => [r.path, r.n]));
  return files.map((f) => {
    const c = byPath.get(f.path);
    return {
      ...f,
      changedBy: c?.email ?? null,
      changedAt: c?.at ?? null,
      versions: n.get(f.path) ?? 0,
      conflict: c && c.conflict ? { changeId: c.id, by: c.email, over: c.over, at: c.at } : null,
    };
  });
}

// Finds files by name across the whole drive. Lists the bucket (up to 10,000 objects), so it is
// meant for small company drives; a name index in D1 would replace it for big ones.
async function search(env: Env, q: string) {
  const needle = q.trim().toLowerCase();
  if (needle.length < 2) return fail(400, 'type at least 2 letters');
  const found: { path: string; name: string; size: number; modified: string; etag: string }[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const page = await env.DRIVE.list({ cursor, limit: 1000 });
    for (const o of page.objects) {
      if (isHidden(o.key) || o.key.endsWith('/')) continue;
      const name = o.key.split('/').pop()!;
      if (name.toLowerCase().includes(needle)) {
        found.push({ path: o.key, name, size: o.size, modified: o.uploaded.toISOString(), etag: o.etag });
      }
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor && ++pages < 10 && found.length < 200);
  return json({ q, files: await withHistory(env, found.slice(0, 200)), complete: !cursor });
}

async function commit(env: Env, user: User, data: Record<string, unknown>) {
  const path = cleanFilePath(data.path);
  const uploadId = str(data.uploadId);
  const baseEtag = str(data.baseEtag);
  if (!path) return fail(400, 'bad path');
  if (!uploadId || !UPLOAD_ID.test(uploadId)) return fail(400, 'bad uploadId');
  const staged = await env.DRIVE.head(uploadKey(uploadId));
  if (!staged) return fail(404, 'upload not found: PUT the file to the upload link first');

  const live = await env.DRIVE.head(path);
  // Someone else saved since this client last downloaded the file. Both versions are kept, so
  // nothing is lost; the flag lets the apps say "Ana changed this while you were editing".
  const conflict = Boolean(baseEtag && live && live.etag !== baseEtag);
  const version = live ? await archiveLive(env, user, path, 'replaced') : null;

  await copyObject(env, uploadKey(uploadId), path);
  await env.DRIVE.delete(uploadKey(uploadId));
  const now = await env.DRIVE.head(path);
  const change = await recordChange(env, user, path, 'save', now?.size ?? null, now?.etag ?? null, conflict);
  return json({ change, conflict, previousVersion: version });
}

async function route(request: Request, env: Env, user: User): Promise<Response> {
  const url = new URL(request.url);
  const key = `${request.method} ${url.pathname.replace(/\/+$/, '')}`;

  if (/^(GET|POST) \/api\/v1\/(settings|people)(\/|$)/.test(key)) {
    if (!(await isAdmin(env, user))) return fail(403, 'only the drive’s admins can change settings');
    const done = (r: object) => ('error' in r ? fail(400, String(r.error)) : json(r));
    switch (key) {
      case 'GET /api/v1/settings': return json(await settingsPage(env, user));
      case 'POST /api/v1/settings': return done(await saveBranding(env, user, await body(request)));
      case 'POST /api/v1/settings/logo': return done(await saveLogo(env, user, request));
      case 'POST /api/v1/settings/logo/remove': return done(await removeLogo(env, user));
      case 'POST /api/v1/people': return done(await addPerson(env, user, await body(request)));
      case 'POST /api/v1/people/remove': return done(await removePerson(env, user, (await body(request)).email));
      case 'POST /api/v1/people/macs/remove':
        return (await revokeAnyDevice(env, (await body(request)).id)) ? json({ revoked: true }) : fail(404, 'not found');
    }
    return fail(404, 'no such route');
  }

  switch (key) {
    case 'GET /api/v1/me':
      return json({ email: user.email, drive: (await branding(env)).name, versionDays: versionDays(env), admin: await isAdmin(env, user) });


    case 'GET /api/v1/files':
      return listFiles(env, url);

    case 'POST /api/v1/upload-url': {
      const path = cleanFilePath((await body(request)).path);
      if (!path) return fail(400, 'bad path');
      const uploadId = crypto.randomUUID();
      return json({ path, uploadId, method: 'PUT', ...(await presign(env, 'PUT', uploadKey(uploadId))) });
    }

    case 'POST /api/v1/commit':
      return commit(env, user, await body(request));

    case 'POST /api/v1/download-url': {
      const data = await body(request);
      const path = cleanFilePath(data.path);
      if (!path) return fail(400, 'bad path');
      const versionId = str(data.versionId);
      if (versionId) {
        if (!VERSION_ID.test(versionId)) return fail(400, 'bad versionId');
        const version = await getVersion(env, path, versionId);
        if (!version) return fail(404, 'version not found');
        return json({ path, versionId, method: 'GET', ...(await presign(env, 'GET', version.key, path.split('/').pop())) });
      }
      if (!(await env.DRIVE.head(path))) return fail(404, 'not found');
      const name = data.download ? path.split('/').pop() : undefined;
      return json({ path, method: 'GET', ...(await presign(env, 'GET', path, name)) });
    }

    case 'POST /api/v1/delete': {
      const path = cleanFilePath((await body(request)).path);
      if (!path) return fail(400, 'bad path');
      const version = await archiveLive(env, user, path, 'deleted');
      if (!version) return fail(404, 'not found');
      await env.DRIVE.delete(path);
      const change = await recordChange(env, user, path, 'delete', (version.size as number) ?? null, (version.etag as string) ?? null);
      return json({ change, trashVersion: version });
    }

    case 'GET /api/v1/versions': {
      const path = cleanFilePath(url.searchParams.get('path'));
      if (!path) return fail(400, 'bad path');
      return json({ path, versions: await listVersions(env, path) });
    }

    case 'POST /api/v1/restore': {
      const data = await body(request);
      const path = cleanFilePath(data.path);
      const versionId = str(data.versionId);
      if (!path) return fail(400, 'bad path');
      if (!versionId || !VERSION_ID.test(versionId)) return fail(400, 'bad versionId');
      const version = await getVersion(env, path, versionId);
      if (!version) return fail(404, 'version not found');
      const previous = await archiveLive(env, user, path, 'restored-over');
      await copyObject(env, version.key, path);
      const now = await env.DRIVE.head(path);
      const change = await recordChange(env, user, path, 'restore', now?.size ?? null, now?.etag ?? null);
      return json({ change, restoredFrom: versionId, previousVersion: previous });
    }

    case 'GET /api/v1/usage':
      return json(await usageReport(env, url.searchParams.get('fresh') === '1'));

    case 'GET /api/v1/prices':
      // the prices this drive is billed at, as `storage`, plus every provider for comparison
      return json({ ...prices, storage: providerPrices(env.PRICES) });

    case 'POST /api/v1/folder': {
      const raw = str((await body(request)).path);
      const path = raw ? cleanFilePath(raw.replace(/\/+$/, '')) : null;
      if (!path) return fail(400, 'bad folder name');
      const key = `${path}/`;
      if ((await env.DRIVE.head(path)) || (await env.DRIVE.list({ prefix: key, limit: 1 })).objects.length) {
        return fail(409, 'something with that name is already there');
      }
      await env.DRIVE.put(key, new Uint8Array(0));
      const change = await recordChange(env, user, key, 'folder', 0, null);
      return json({ path: key, change });
    }

    case 'POST /api/v1/move':
      return move(env, user, await body(request));

    case 'POST /api/v1/delete-folder':
      return deleteFolder(env, user, (await body(request)).path);

    case 'POST /api/v1/setup-code':
      return json(await newSetupCode(env, user, url.origin));

    case 'GET /api/v1/devices':
      return json({ devices: await listDevices(env, user) });

    case 'POST /api/v1/web-signin': {
      const made = await newSigninCode(env, user);
      return made ? json(made) : fail(403, 'only the Mac app can sign a browser in');
    }

    case 'POST /api/v1/signout':
      await signOutBrowser(env, user);
      return json({ signedOut: true });

    case 'POST /api/v1/devices/revoke':
      return (await revokeDevice(env, user, (await body(request)).id)) ? json({ revoked: true }) : fail(404, 'not found');

    case 'GET /api/v1/search':
      return search(env, url.searchParams.get('q') ?? '');

    case 'POST /api/v1/shares': {
      const data = await body(request);
      const path = cleanFilePath(data.path);
      const hours = Number(data.hours);
      if (!path) return fail(400, 'bad path');
      if (!SHARE_HOURS.includes(hours)) return fail(400, `hours must be one of ${SHARE_HOURS.join(', ')}`);
      const share = await createShare(env, user, path, hours, data.password === true, url.origin);
      return share ? json(share) : fail(404, 'not found');
    }

    case 'GET /api/v1/shares': {
      const pathParam = url.searchParams.get('path');
      const path = pathParam ? cleanFilePath(pathParam) : null;
      if (pathParam && !path) return fail(400, 'bad path');
      return json({ shares: await listShares(env, path, url.origin) });
    }

    case 'POST /api/v1/shares/revoke': {
      const id = str((await body(request)).id);
      if (!id || !(await revokeShare(env, id))) return fail(404, 'link not found');
      return json({ revoked: id });
    }

    case 'GET /api/v1/trash':
      return json({ trash: await listTrash(env) });

    case 'GET /api/v1/changes': {
      const limit = Math.min(Math.max(Number(url.searchParams.get('limit')) || 50, 1), 500);
      // ?after=<id>: changes since that one, oldest first (the Mac app's sync); "latest" is the newest id.
      const after = url.searchParams.get('after');
      if (after !== null) {
        const n = Number(after);
        if (!Number.isInteger(n) || n < 0) return fail(400, 'bad after');
        const [rows, top] = await env.DB.batch([
          env.DB.prepare('SELECT * FROM changes WHERE id > ? ORDER BY id ASC LIMIT ?').bind(n, limit),
          env.DB.prepare('SELECT COALESCE(MAX(id), 0) AS latest FROM changes'),
        ]);
        return json({ changes: rows.results, latest: (top.results[0] as { latest: number }).latest });
      }
      const pathParam = url.searchParams.get('path');
      const path = pathParam ? cleanFilePath(pathParam) : null;
      if (pathParam && !path) return fail(400, 'bad path');
      const stmt = path
        ? env.DB.prepare('SELECT * FROM changes WHERE path = ? ORDER BY id DESC LIMIT ?').bind(path, limit)
        : env.DB.prepare('SELECT * FROM changes ORDER BY id DESC LIMIT ?').bind(limit);
      const { results } = await stmt.all();
      return json({ changes: results });
    }
  }
  return fail(404, 'no such route');
}

export default {
  async fetch(request: Request, workerEnv: Env, ctx: ExecutionContext): Promise<Response> {
    const baseEnv = bucketFor(workerEnv);
    const url = new URL(request.url);
    const share = url.pathname.match(/^\/s\/([^/]+)\/?$/);
    if (share && (request.method === 'GET' || request.method === 'POST')) {
      const env = withOpsCounter(baseEnv);
      try {
        return await sharePage(request, env, share[1]);
      } finally {
        ctx.waitUntil(flushOps(env).catch((e) => console.error('ops tally', e)));
      }
    }
    if (url.pathname === '/api/v1/web-signin/redeem' && request.method === 'POST') {
      const data = await body(request);
      const got = await redeemSigninCode(baseEnv, data.code, await authenticate(request, baseEnv));
      return got ? json(got) : fail(404, 'that sign-in link expired or was used');
    }
    if (url.pathname === '/api/v1/setup/redeem' && request.method === 'POST') {
      const data = await body(request);
      const got = await redeemSetupCode(baseEnv, data.code, data.name);
      return got ? json({ ...got, apiBase: url.origin }) : fail(404, 'that setup code is wrong, used or expired');
    }
    if (url.pathname === '/download/mac' && (request.method === 'GET' || request.method === 'HEAD')) {
      // The Mac app of this drive's version, deployed with the web app by Company Drive Admin.
      // (A missing asset answers with the web app's page, given the single-page fallback.)
      const asset = baseEnv.ASSETS ? await baseEnv.ASSETS.fetch(new Request(new URL('/downloads/install-drive.dmg', url))) : null;
      if (asset?.ok && !(asset.headers.get('content-type') ?? '').includes('text/html')) {
        const file = await asset.arrayBuffer(); // whole (about 1.2 MB), so the length reaches the browser
        // ?code=ABCD-EFGH (a live setup code from "Get the Mac app"): the download carries this drive's
        // address and the code, and the app offers to connect on first launch (see dmgconfig.ts)
        const code = url.searchParams.get('code');
        let body: ArrayBuffer | Uint8Array = file;
        let personal = false;
        if (code && request.method === 'GET' && (await setupCodeIsLive(baseEnv, code))) {
          const name = (await branding(baseEnv)).name || url.host;
          const made = personalizeDmg(file, { v: '1', drive: url.origin, name, code: code.toUpperCase() });
          if (made) { body = made; personal = true; }
        }
        return new Response(request.method === 'HEAD' ? null : body, {
          headers: {
            'content-type': 'application/x-apple-diskimage',
            'content-length': String(body.byteLength),
            'content-disposition': 'attachment; filename="install-drive.dmg"',
            'cache-control': personal ? 'no-store, private' : 'no-cache',
            'x-app-version': APP_VERSION,
          },
        });
      }
      // Otherwise one put in the bucket by hand; Company-Drive.dmg and CompanyX-Drive.dmg are its older names
      const dmg = (await baseEnv.DRIVE.get('_system/downloads/install-drive.dmg'))
        ?? (await baseEnv.DRIVE.get('_system/downloads/Company-Drive.dmg'))
        ?? (await baseEnv.DRIVE.get('_system/downloads/CompanyX-Drive.dmg'));
      if (!dmg) return fail(404, 'the Mac app has not been published yet');
      return new Response(request.method === 'HEAD' ? null : dmg.body, {
        headers: {
          'content-type': 'application/x-apple-diskimage',
          'content-length': String(dmg.size),
          'content-disposition': 'attachment; filename="install-drive.dmg"',
          'cache-control': 'no-cache',
          etag: dmg.httpEtag,
        },
      });
    }
    if (url.pathname === '/download/windows' && (request.method === 'GET' || request.method === 'HEAD')) {
      // The Windows app of this drive's version (?arch=x64, the default, or arm64), deployed by Company
      // Drive Admin. With a live ?code=, the exe carries this drive's address and the code (see winconfig.ts).
      const arch = url.searchParams.get('arch') === 'arm64' ? 'arm64' : 'x64';
      const asset = baseEnv.ASSETS ? await baseEnv.ASSETS.fetch(new Request(new URL(`/downloads/company-drive-${arch}.exe`, url))) : null;
      if (!asset?.ok || (asset.headers.get('content-type') ?? '').includes('text/html')) {
        return fail(404, 'the Windows app has not been published on this drive yet');
      }
      const file = await asset.arrayBuffer();
      const code = url.searchParams.get('code');
      let body: ArrayBuffer | Uint8Array = file;
      let personal = false;
      if (code && request.method === 'GET' && (await setupCodeIsLive(baseEnv, code))) {
        const name = (await branding(baseEnv)).name || url.host;
        const made = personalizeExe(file, { v: '1', drive: url.origin, name, code: code.toUpperCase() });
        if (made) { body = made; personal = true; }
      }
      return new Response(request.method === 'HEAD' ? null : body, {
        headers: {
          'content-type': 'application/vnd.microsoft.portable-executable',
          'content-length': String(body.byteLength),
          'content-disposition': 'attachment; filename="Connect Drive.exe"',
          'cache-control': personal ? 'no-store, private' : 'no-cache',
          'x-app-version': APP_VERSION,
        },
      });
    }
    if (url.pathname === '/api/v1/branding' && request.method === 'GET') return json(await branding(baseEnv));
    if (url.pathname === '/api/v1/branding/logo' && request.method === 'GET') return logoResponse(baseEnv);
    if (!url.pathname.startsWith('/api/')) {
      return baseEnv.ASSETS ? baseEnv.ASSETS.fetch(request) : fail(404, 'no such route');
    }
    const user = await authenticate(request, baseEnv);
    if (!user) return fail(401, 'sign in required');
    const env = withOpsCounter(baseEnv);
    try {
      return await route(request, env, user);
    } catch (err) {
      console.error(err);
      return fail(500, 'server error');
    } finally {
      ctx.waitUntil(flushOps(env).catch((e) => console.error('ops tally', e)));
    }
  },
} satisfies ExportedHandler<Env>;

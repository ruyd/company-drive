// End-to-end smoke test against a deployed API, as two dev users.
//   API=https://companyx-drive-api.<you>.workers.dev TOKENS=/path/tokens.json npm run smoke
// tokens.json: {"ruy": "<dev token>", "ana": "<dev token>"}. Works in smoke-test/; its versions expire
// with the bucket's _versions/ lifecycle rule.
import { readFileSync } from 'node:fs';

const API = process.env.API;
const tokens = JSON.parse(readFileSync(process.env.TOKENS, 'utf8'));
if (!API) throw new Error('set API');

let failed = 0;
const check = (name, ok, extra = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`);
  if (!ok) failed++;
};

async function call(user, method, path, body) {
  const headers = { 'content-type': 'application/json' };
  if (user) headers.authorization = `Bearer ${tokens[user]}`;
  const res = await fetch(API + path, { method, headers, body: body ? JSON.stringify(body) : undefined });
  let data = null;
  try { data = await res.json(); } catch {}
  return { status: res.status, data };
}

// The client save flow: get a staging link, PUT the bytes straight to R2, then commit.
async function save(user, path, text, baseEtag) {
  const up = await call(user, 'POST', '/api/v1/upload-url', { path });
  const put = await fetch(up.data.url, { method: 'PUT', body: text });
  const commit = await call(user, 'POST', '/api/v1/commit', { path, uploadId: up.data.uploadId, baseEtag });
  return { up, put, commit };
}

async function read(user, path, versionId) {
  const dl = await call(user, 'POST', '/api/v1/download-url', { path, versionId });
  if (dl.status !== 200) return null;
  return (await fetch(dl.data.url)).text();
}

const etagOf = async (path) => {
  const prefix = path.includes('/') ? path.slice(0, path.lastIndexOf('/') + 1) : '';
  const r = await call('ruy', 'GET', `/api/v1/files?prefix=${encodeURIComponent(prefix)}`);
  return r.data.files.find((f) => f.path === path)?.etag;
};

// --- sign-in and listing
check('no sign-in is refused', (await call(null, 'GET', '/api/v1/me')).status === 401);
check('wrong token is refused', (await (await fetch(API + '/api/v1/me', { headers: { authorization: 'Bearer nope' } })).status) === 401);
const me = await call('ruy', 'GET', '/api/v1/me');
check('me', me.status === 200 && me.data.email === 'ruy@companyx.example', me.data?.email);
// a new drive has no sample files yet: add the two the listing checks look for
{
  const first = await call('ruy', 'GET', '/api/v1/files');
  if (!first.data.files.some((f) => f.name === 'q1-plan.docx')) await save('ruy', 'q1-plan.docx', 'sample plan');
  if (!first.data.folders.some((f) => f.name === 'media')) await save('ruy', 'media/readme.txt', 'sample');
}
const root = await call('ruy', 'GET', '/api/v1/files');
const names = root.data.files.map((f) => f.name);
check('root lists q1-plan.docx', names.includes('q1-plan.docx'));
check('root hides .DS_Store', !names.includes('.DS_Store'));
check('root shows the media folder, hides _versions and _system', root.data.folders.some((f) => f.name === 'media') && !root.data.folders.some((f) => f.name.startsWith('_')));

for (const bad of ['../x.txt', '_versions/x.txt', '_system/uploads/x', 'a/.DS_Store', 'folder/', '']) {
  check(`refuses bad path "${bad}"`, (await call('ruy', 'POST', '/api/v1/upload-url', { path: bad })).status === 400);
}
check('commit with a made-up uploadId is refused', (await call('ruy', 'POST', '/api/v1/commit', { path: 'smoke-test/x.txt', uploadId: crypto.randomUUID() })).status === 404);

// --- the lost-edit scenario from the spike, now with versions
const file = `smoke-test/plan-${Date.now()}.txt`;
const s1 = await save('ruy', file, 'v1 from ruy');
check('signed upload link works (staging)', s1.put.status === 200, `PUT ${s1.put.status}`);
check('first save: no previous version, no conflict', s1.commit.status === 200 && !s1.commit.data.previousVersion && !s1.commit.data.conflict);
check('file reads back', (await read('ana', file)) === 'v1 from ruy');
const base = await etagOf(file); // both ruy and ana open v1

const s2 = await save('ana', file, 'v2 from ana: budget approved', base);
check('ana saves from v1: no conflict, v1 kept', s2.commit.data.conflict === false && s2.commit.data.previousVersion?.saved_by === 'ruy@companyx.example');

const s3 = await save('ruy', file, 'v3 from ruy (still editing v1)', base);
check('ruy saves from stale v1: conflict flagged', s3.commit.data.conflict === true);
check('ana\'s v2 kept as a version, credited to ana', s3.commit.data.previousVersion?.saved_by === 'ana@companyx.example');

const versions = (await call('ruy', 'GET', `/api/v1/versions?path=${encodeURIComponent(file)}`)).data.versions;
check('two previous versions listed, newest first', versions.length === 2 && versions[0].saved_by === 'ana@companyx.example', versions.map((v) => v.saved_by).join(','));
check('ana\'s lost edit can be read back', (await read('ruy', file, versions[0].id)) === 'v2 from ana: budget approved');

const restore = await call('ana', 'POST', '/api/v1/restore', { path: file, versionId: versions[0].id });
check('restore puts ana\'s v2 back', restore.status === 200 && (await read('ruy', file)) === 'v2 from ana: budget approved');
check('restore keeps ruy\'s v3 too', restore.data.previousVersion?.reason === 'restored-over' && restore.data.previousVersion?.saved_by === 'ruy@companyx.example');

// --- trash
const del = await call('ana', 'POST', '/api/v1/delete', { path: file });
check('delete moves to trash', del.status === 200 && del.data.trashVersion?.reason === 'deleted');
check('deleted file is gone from the drive', (await read('ruy', file)) === null);
const trash = (await call('ruy', 'GET', '/api/v1/trash')).data.trash;
const inTrash = trash.find((t) => t.path === file);
check('trash lists it, deleted by ana', inTrash?.deleted_by === 'ana@companyx.example');
const back = await call('ruy', 'POST', '/api/v1/restore', { path: file, versionId: inTrash.version_id });
check('restore from trash', back.status === 200 && (await read('ana', file)) === 'v2 from ana: budget approved');
check('restored file left the trash', !(await call('ruy', 'GET', '/api/v1/trash')).data.trash.some((t) => t.path === file));

const log = (await call('ruy', 'GET', `/api/v1/changes?path=${encodeURIComponent(file)}`)).data.changes;
check('change log tells the story', log.map((c) => `${c.action}:${c.email.split('@')[0]}${c.conflict ? '!' : ''}`).join(' ') === 'restore:ruy delete:ana restore:ana save:ruy! save:ana save:ruy', log.map((c) => `${c.action}:${c.email.split('@')[0]}${c.conflict ? '!' : ''}`).join(' '));

// clean up the live file (its versions expire with the lifecycle rule)
await call('ruy', 'POST', '/api/v1/delete', { path: file });

const tampered = await fetch(s1.up.data.url.replace(/X-Amz-Signature=[0-9a-f]+/, 'X-Amz-Signature=' + '0'.repeat(64)), { method: 'PUT', body: 'x' });
check('tampered signed link is refused', tampered.status === 403, `PUT ${tampered.status}`);

// --- usage and cost
const u1 = (await call('ruy', 'GET', '/api/v1/usage?fresh=1')).data;
check('usage: one-line summary', /of 10 GB free used/.test(u1.summary), u1.summary);
check('usage: storage split adds up', u1.storage.files.bytes + u1.storage.versions.bytes + u1.storage.uploadsInProgress.bytes + u1.storage.other.bytes === u1.storage.totalBytes);
check('usage: versions from this run are counted', u1.storage.versions.count >= 4, `${u1.storage.versions.count} versions`);
check('usage: no suite comparison in the app', !('comparison' in u1) && u1.people >= 1);
check('usage: this run\'s operations were counted', u1.cost.classA > 0 && u1.cost.classB > 0, `A ${u1.cost.classA}, B ${u1.cost.classB}`);
const u2 = (await call('ruy', 'GET', '/api/v1/usage')).data;
check('usage: cached scan reused', u2.storage.scannedAt === u1.storage.scannedAt);
const p = (await call('ruy', 'GET', '/api/v1/prices')).data;
check('prices: R2 storage price served', p.r2.storage_per_gb_month === 0.015 && p.checked);

// --- web app, folders, search, listing history, share links
const home = await fetch(API + '/');
check('web app served at /', home.ok && /<div id="app"/.test(await home.text()));
const folder = `smoke-test/folder-${Date.now()}`;
check('new folder', (await call('ruy', 'POST', '/api/v1/folder', { path: folder })).status === 200);
check('new folder: same name twice is refused', (await call('ruy', 'POST', '/api/v1/folder', { path: folder })).status === 409);
check('new folder: shows in its parent', (await call('ruy', 'GET', '/api/v1/files?prefix=smoke-test/')).data.folders.some((f) => f.path === `${folder}/`));
const shared = `${folder}/Price list ${Date.now()}.txt`;
await save('ana', shared, 'prices v1');
await save('ruy', shared, 'prices v2');
const row = (await call('ruy', 'GET', `/api/v1/files?prefix=${encodeURIComponent(folder + '/')}`)).data.files.find((f) => f.path === shared);
check('listing: who changed it last and versions kept', row?.changedBy?.startsWith('ruy') && row.versions === 1 && row.conflict === null, JSON.stringify(row && { by: row.changedBy, v: row.versions }));
const found = (await call('ruy', 'GET', '/api/v1/search?q=price list')).data;
check('search finds the file by part of its name', found.files.some((f) => f.path === shared));
const dl = (await call('ruy', 'POST', '/api/v1/download-url', { path: shared, download: true })).data;
const disp = (await fetch(dl.url)).headers.get('content-disposition') ?? '';
check('download link names the file', disp.includes('attachment; filename="Price list ') && disp.includes("filename*=UTF-8''Price%20list"), disp);

const sh = (await call('ruy', 'POST', '/api/v1/shares', { path: shared, hours: 24, password: true })).data;
check('share: link and a password, password not in the link', /\/s\/[A-Za-z0-9]{10}$/.test(sh.url) && /^\w{4}-\w{4}-\w{4}$/.test(sh.password) && !sh.url.includes(sh.password));
check('share: odd expiry refused', (await call('ruy', 'POST', '/api/v1/shares', { path: shared, hours: 5 })).status === 400);
await save('ruy', shared, 'prices v3 (after sharing)');
const pageGet = await fetch(sh.url);
const pageHtml = await pageGet.text();
check('share page asks for the password', pageGet.ok && pageHtml.includes('type="password"') && !pageHtml.includes(sh.password));
const wrong = await fetch(sh.url, { method: 'POST', body: new URLSearchParams({ password: 'nope' }), redirect: 'manual' });
check('share page: wrong password refused', wrong.status === 200 && (await wrong.text()).includes('not right'));
const right = await fetch(sh.url, { method: 'POST', body: new URLSearchParams({ password: sh.password }), redirect: 'manual' });
const got = right.status === 303 ? await (await fetch(right.headers.get('location'))).text() : null;
check('share page: right password gives the copy made when sharing', got === 'prices v2', `${right.status} ${got}`);
const listed = (await call('ruy', 'GET', `/api/v1/shares?path=${encodeURIComponent(shared)}`)).data.shares;
check('share: listed with one download', listed.length === 1 && listed[0].downloads === 1 && listed[0].hasPassword);
check('share: turn off', (await call('ruy', 'POST', '/api/v1/shares/revoke', { id: sh.id })).status === 200);
check('share: turned-off link is gone', (await fetch(sh.url)).status === 404);
const open = (await call('ana', 'POST', '/api/v1/shares', { path: shared, hours: 1, password: false })).data;
const openPost = await fetch(open.url, { method: 'POST', redirect: 'manual' });
check('share without password downloads', openPost.status === 303);
await call('ana', 'POST', '/api/v1/shares/revoke', { id: open.id });
check('share page needs no sign-in but the API does', (await fetch(API + '/api/v1/shares')).status === 401);
await call('ruy', 'POST', '/api/v1/delete', { path: shared });

// --- moves, folder delete, changes since (the Mac app's sync)
const top0 = (await call('ruy', 'GET', '/api/v1/changes?after=0&limit=1')).data.latest;
const mv = `smoke-test/move-${Date.now()}`;
await save('ruy', `${mv}/a.txt`, 'move me');
const r1 = await call('ruy', 'POST', '/api/v1/move', { from: `${mv}/a.txt`, to: `${mv}/b.txt` });
check('rename a file', r1.status === 200 && r1.data.change.from_path === `${mv}/a.txt`);
check('renamed: old name gone, new one there', !(await call('ruy', 'GET', `/api/v1/files?prefix=${mv}/`)).data.files.some((f) => f.name === 'a.txt'));
await save('ruy', `${mv}/c.txt`, 'other');
check('rename onto an existing file is refused', (await call('ruy', 'POST', '/api/v1/move', { from: `${mv}/c.txt`, to: `${mv}/b.txt` })).status === 409);
const r2 = await call('ruy', 'POST', '/api/v1/move', { from: `${mv}/`, to: `${mv}-renamed/` });
check('rename a folder moves what is in it', r2.status === 200 && r2.data.moved >= 2 && (await call('ruy', 'GET', `/api/v1/files?prefix=${mv}-renamed/`)).data.files.length === 2);
check('folder into itself is refused', (await call('ruy', 'POST', '/api/v1/move', { from: `${mv}-renamed/`, to: `${mv}-renamed/x/` })).status === 400);
const since = (await call('ruy', 'GET', `/api/v1/changes?after=${top0}`)).data;
check('changes since: oldest first, moves included', since.changes.length >= 4 && since.changes[0].id > top0 && since.changes.some((c) => c.action === 'move' && c.path === `${mv}-renamed/`) && since.latest >= since.changes.at(-1).id,
  since.changes.map((c) => c.action).join(' '));
const df = await call('ruy', 'POST', '/api/v1/delete-folder', { path: `${mv}-renamed/` });
check('delete a folder: its files go to the trash', df.status === 200 && df.data.files === 2 && (await call('ruy', 'GET', '/api/v1/trash')).data.trash.some((t) => t.path === `${mv}-renamed/b.txt`));
check('deleted folder is gone', (await call('ruy', 'GET', `/api/v1/files?prefix=${mv}-renamed/`)).data.files.length === 0);

// --- Mac setup: one-time code -> device key -> revoke
const sc = (await call('ruy', 'POST', '/api/v1/setup-code', {})).data;
check('setup code and link', /^[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(sc.code) && sc.link.startsWith('companydrive://setup?api='));
const redeem = (code) => fetch(API + '/api/v1/setup/redeem', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name: 'Smoke test Mac' }) });
const red = await redeem(sc.code.toLowerCase());
const dev = await red.json();
check('setup code gives a device key', red.status === 200 && dev.token.startsWith('cxd_') && dev.email.startsWith('ruy') && dev.apiBase === API);
check('setup code works only once', (await redeem(sc.code)).status === 404);
check('made-up setup code refused', (await redeem('ABCD-EFGH')).status === 404);
const asDevice = await fetch(API + '/api/v1/me', { headers: { authorization: `Bearer ${dev.token}` } });
check('device key signs in', asDevice.ok && (await asDevice.json()).email.startsWith('ruy'));
const mine = (await call('ruy', 'GET', '/api/v1/devices')).data.devices;
check('device listed under your Macs', mine.some((d) => d.id === dev.deviceId && d.name === 'Smoke test Mac'));
check('someone else can\'t remove your Mac', (await call('ana', 'POST', '/api/v1/devices/revoke', { id: dev.deviceId })).status === 404);
await call('ruy', 'POST', '/api/v1/devices/revoke', { id: dev.deviceId });
check('removed Mac is signed out', (await fetch(API + '/api/v1/me', { headers: { authorization: `Bearer ${dev.token}` } })).status === 401);

// --- Settings page: branding (public), admins only, people's access keys
const pub = await fetch(API + '/api/v1/branding');
const brand0 = await pub.json();
check('branding is public', pub.ok && typeof brand0.name === 'string' && /^#[0-9A-F]{6}$/i.test(brand0.colors?.accent));
check('the owner is an admin', (await call('ruy', 'GET', '/api/v1/me')).data.admin === true);
const st = await call('ruy', 'GET', '/api/v1/settings');
check('settings: schemes, storage, people', st.status === 200 && st.data.schemes.length >= 4 && st.data.storage.provider && st.data.people.some((p) => p.role === 'owner'));
check('storage page shows no secrets', !JSON.stringify(st.data.storage).match(/secret|S3_SECRET|R2_SECRET/i));
const other = brand0.scheme === 'teal' ? 'violet' : 'teal';
const sv = await call('ruy', 'POST', '/api/v1/settings', { scheme: other, name: `${brand0.name} (smoke)` });
check('save scheme and name', sv.status === 200 && sv.data.branding.scheme === other && (await (await fetch(API + '/api/v1/branding')).json()).name === `${brand0.name} (smoke)`);
check('unknown scheme refused', (await call('ruy', 'POST', '/api/v1/settings', { scheme: 'neon' })).status === 400);
check('empty name refused', (await call('ruy', 'POST', '/api/v1/settings', { name: ' ' })).status === 400);
await call('ruy', 'POST', '/api/v1/settings', { scheme: brand0.scheme, name: brand0.name, company: brand0.company });
check('branding put back', (await (await fetch(API + '/api/v1/branding')).json()).scheme === brand0.scheme);
if (!brand0.logo) {
  const png = Uint8Array.from(atob('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYPj/HwADAgH/eL9GtQAAAABJRU5ErkJggg=='), (c) => c.charCodeAt(0));
  const up = await fetch(API + '/api/v1/settings/logo', { method: 'POST', headers: { authorization: `Bearer ${tokens.ruy}`, 'content-type': 'image/png' }, body: png });
  const logoUrl = (await up.json()).branding?.logo;
  const got = logoUrl ? await fetch(API + logoUrl) : null;
  check('logo upload and public fetch', up.ok && got?.ok && got.headers.get('content-type') === 'image/png' && /sandbox/.test(got.headers.get('content-security-policy') ?? ''));
  const bad = await fetch(API + '/api/v1/settings/logo', { method: 'POST', headers: { authorization: `Bearer ${tokens.ruy}` }, body: '<html><script>1</script></html>' });
  check('non-image logo refused', bad.status === 400);
  await call('ruy', 'POST', '/api/v1/settings/logo/remove', {});
  check('logo removed', (await (await fetch(API + '/api/v1/branding')).json()).logo === null && (await fetch(API + logoUrl)).status === 404);
}
const smokeEmail = `smoke-${Date.now()}@companyx.example`;
const added = await call('ruy', 'POST', '/api/v1/people', { email: smokeEmail, role: 'member' });
check('add a person: access key shown once', added.status === 200 && added.data.key?.startsWith('cxk_'));
const asPerson = (path) => fetch(API + path, { headers: { authorization: `Bearer ${added.data.key}` } });
const pMe = await asPerson('/api/v1/me');
check('their key signs in, not as admin', pMe.ok && (await pMe.json()).admin === false);
check('a member can\'t open settings', (await asPerson('/api/v1/settings')).status === 403);
check('a member can\'t add people', (await fetch(API + '/api/v1/people', { method: 'POST', headers: { authorization: `Bearer ${added.data.key}`, 'content-type': 'application/json' }, body: JSON.stringify({ email: 'x@companyx.example' }) })).status === 403);
check('same person twice refused', (await call('ruy', 'POST', '/api/v1/people', { email: smokeEmail })).status === 400);
check('the owner can\'t be removed', (await call('ruy', 'POST', '/api/v1/people/remove', { email: 'ana@companyx.example' })).status === 400);
check('listed under people', (await call('ruy', 'GET', '/api/v1/settings')).data.people.some((p) => p.email === smokeEmail && p.role === 'member'));
check('remove a person', (await call('ruy', 'POST', '/api/v1/people/remove', { email: smokeEmail })).status === 200);
check('removed person is signed out', (await asPerson('/api/v1/me')).status === 401);

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);

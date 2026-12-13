// Company Drive web app: plain JavaScript, no build step. Talks to the API in ../api on the same
// origin. Pages (hash routes): #/files/<folder>/, #/search?q=, #/changes, #/trash, #/usage, #/settings (admins).

const $ = (sel, root = document) => root.querySelector(sel);
const app = $('#app');
const dialog = $('#dialog');
const isMac = /mac/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? '');
const MAC_SCHEME = 'companydrive';

// ---------- small helpers ----------

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

function fmtBytes(n) {
  if (n == null) return '';
  if (n < 1000) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n, i = -1;
  do { v /= 1000; i++; } while (v >= 1000 && i < units.length - 1);
  return `${v < 10 ? v.toFixed(v < 1 ? 2 : 1).replace(/\.0$/, '') : Math.round(v)} ${units[i]}`;
}

function personName(email) {
  if (!email) return 'Someone';
  const first = email.split('@')[0].split(/[._-]/)[0];
  return first.charAt(0).toUpperCase() + first.slice(1);
}
const initial = (email) => personName(email).charAt(0);

function when(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  const secs = (Date.now() - d.getTime()) / 1000;
  if (secs < 60) return 'just now';
  if (secs < 3600) return `${Math.floor(secs / 60)} min ago`;
  const time = d.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const today = new Date();
  if (d.toDateString() === today.toDateString()) return `Today ${time}`;
  const y = new Date(today); y.setDate(today.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  const sameYear = d.getFullYear() === today.getFullYear();
  return d.toLocaleDateString([], sameYear ? { month: 'short', day: 'numeric' } : { year: 'numeric', month: 'short', day: 'numeric' });
}

const folderOf = (path) => { const p = path.replace(/\/$/, ''); return p.slice(0, p.lastIndexOf('/') + 1); };
const folderLabel = (path) => folderOf(path).replace(/\/$/, '') || 'Files';
const baseName = (path) => path.replace(/\/$/, '').split('/').pop();
const filesHref = (prefix) => `#/files/${prefix.split('/').map(encodeURIComponent).join('/')}`;

const ICON = {
  cloud: '<path d="M17.5 19a4.5 4.5 0 0 0 .5-8.97A6 6 0 0 0 6.34 9.5 4 4 0 0 0 6.5 19z"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
  trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  laptop: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M8 20h8M12 16v4"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M20 20l-4-4"/>',
  newfolder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2zM12 11v5M9.5 13.5h5"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>',
  download: '<path d="M12 4v12M7 11l5 5 5-5M4 20h16"/>',
  share: '<path d="M4 12h12M12 6l6 6-6 6M20 4v16"/>',
  warn: '<path d="M12 9v4M12 17h.01M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/>',
  gear: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1 7 17M17 7l2.1-2.1"/>',
  doc: '<path d="M6 2h8l4 4v16H6z"/><path d="M14 2v4h4M9 12h6M9 16h6"/>',
};
// `extra` goes first: HTML keeps the first of two same-named attributes, so extra's stroke or style wins
const icon = (name, size = 18, extra = '') =>
  `<svg ${extra} width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[name]}</svg>`;
const dots = '<svg width="18" height="18" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>';
const folderIcon = '<svg width="22" height="22" viewBox="0 0 24 24" style="fill:var(--avatar);stroke:var(--accent)" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>';
const fileIcon = (hot) => `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" style="stroke:${hot ? 'var(--accent)' : '#5B6472'}" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true">${ICON.doc}</svg>`;

// ---------- API ----------

const TOKEN_KEY = 'cxd.token';
let me = null;

class ApiError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function api(path, body) {
  const headers = {};
  const token = localStorage.getItem(TOKEN_KEY);
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`/api/v1/${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) { showSignIn(); throw new ApiError(401, 'sign in required'); }
  if (!res.ok) throw new ApiError(res.status, data.error || `error ${res.status}`);
  return data;
}

// ---------- toasts ----------

function toast(message, { action, onAction, error = false, ms = 6000 } = {}) {
  const el = document.createElement('div');
  el.className = `toast${error ? ' error' : ''}`;
  el.innerHTML = `<span>${esc(message)}</span>${action ? `<button type="button">${esc(action)}</button>` : ''}<button type="button" aria-label="Close">×</button>`;
  const close = () => el.remove();
  const [act, x] = el.querySelectorAll('button').length === 2 ? el.querySelectorAll('button') : [null, el.querySelector('button')];
  act?.addEventListener('click', () => { close(); onAction?.(); });
  x.addEventListener('click', close);
  $('#toasts').append(el);
  setTimeout(close, ms);
}
const oops = (err) => { if (err.status !== 401) toast(`Something went wrong: ${err.message}`, { error: true }); };

// ---------- shell ----------

let usage = null;
let trashCount = null;

function shell(active, inner) {
  const link = (href, name, label, extra = '') =>
    `<a href="${href}" ${active === name ? 'aria-current="page"' : ''}>${icon(ICON_FOR[name])}${label}${extra}</a>`;
  const u = usage;
  const pct = u ? Math.max(1, u.cost.usedOfFreePct) : 0;
  return `<div class="shell">
<nav class="side" aria-label="Drive">
  <div class="brand">${brandMark()}<div><b>${esc(me.drive)}</b><small>${esc(brand?.company || (me.email.split('@')[1] ?? ''))}</small></div></div>
  <div class="navlinks">
    ${link('#/files/', 'files', 'Files')}
    ${link('#/changes', 'changes', 'Recent changes')}
    ${link('#/trash', 'trash', 'Trash', trashCount ? `<span class="count">${trashCount}</span>` : '')}
    ${link('#/usage', 'usage', 'Usage &amp; cost')}
    ${me.admin ? link('#/settings', 'settings', 'Settings') : ''}
  </div>
  <div class="storage">
    ${u ? `<div class="row"><b style="font-size:13px">Storage</b><span class="hint">${pctText(u.cost, u.storage.totalBytes)} of free</span></div>
    <div class="bar" role="img" aria-label="${u.cost.usedOfFreePct}% of the free space used"><div style="width:${pct}%"></div></div>
    <span style="font-size:13px;color:var(--ink2)">${fmtBytes(u.storage.totalBytes)} of ${u.cost.freeGb} GB free used</span>
    <div class="row month"><span style="font-size:13px;color:var(--ink2)">This month</span><b style="font-size:15px">$${u.cost.totalUsd.toFixed(2)}</b></div>
    <a href="#/usage" style="font-size:13px;font-weight:600;text-decoration:none">See usage and cost</a>` : '<span class="hint">Measuring space…</span>'}
  </div>
  <button type="button" class="getmac" data-act="getmac">${icon('laptop')}${onWindows ? 'Get the Windows app' : 'Get the Mac app'}</button>
</nav>
<main>
  <header class="top">
    <form class="search" role="search" data-act="search">
      ${icon('search', 18, 'stroke="#5B6472"')}
      <label class="sr" for="q">Search the drive</label>
      <input id="q" type="search" placeholder="Search the drive" value="${esc(currentQuery())}" autocomplete="off">
    </form>
    <button type="button" class="me" data-act="menu" data-kind="account" aria-haspopup="menu" aria-expanded="false"><span>${esc(me.email)}</span><div class="avatar" aria-hidden="true">${esc(initial(me.email))}</div></button>
  </header>
  ${inner}
</main></div>`;
}
// "0%" reads as empty when a little is used: say "under 0.1%" instead.
const pctText = (c, bytes) => (bytes > 0 && c.usedOfFreePct < 0.1 ? 'under 0.1%' : `${c.usedOfFreePct}%`);
const ICON_FOR = { files: 'folder', changes: 'clock', trash: 'trash', usage: 'chart', settings: 'gear' };

function currentQuery() {
  const m = location.hash.match(/^#\/search\?q=(.*)$/);
  return m ? decodeURIComponent(m[1]) : '';
}

async function refreshSide({ fresh = false } = {}) {
  try {
    const [u, t] = await Promise.all([api(`usage${fresh ? '?fresh=1' : ''}`), api('trash')]);
    usage = u;
    trashCount = t.trash.length;
  } catch (e) { /* the side card just stays empty */ }
}

// ---------- files page ----------

let listing = null; // { prefix, folders, files }
const dismissed = new Set(JSON.parse(localStorage.getItem('cxd.dismissed') || '[]'));

function fileRow(f, { showFolder = false } = {}) {
  const sub = [];
  if (showFolder) sub.push(`<span class="sub">in <a href="${filesHref(folderOf(f.path))}">${esc(folderLabel(f.path))}</a></span>`);
  else if (f.conflict) sub.push(`<span class="sub warn">${f.versions} ${f.versions === 1 ? 'version' : 'versions'} · changed by two people at once</span>`);
  else if (f.versions) sub.push(`<span class="sub">${f.versions} older ${f.versions === 1 ? 'version' : 'versions'}</span>`);
  const primary = isMac
    ? `<button type="button" class="btn primary sm" data-act="open" data-path="${esc(f.path)}">Open on my Mac</button>`
    : `<button type="button" class="btn primary sm" data-act="download" data-path="${esc(f.path)}">Download</button>`;
  return `<tr>
<th scope="row"><div class="name">${fileIcon(Boolean(f.conflict))}<div><b>${esc(f.name)}</b>${sub.join('')}</div></div></th>
<td>${f.changedBy ? `${esc(personName(f.changedBy))} · ${esc(when(f.changedAt))}` : esc(when(f.modified))}</td>
<td class="num">${fmtBytes(f.size)}</td>
<td class="act"><div class="rowacts">${primary}
<button type="button" class="btn icon sm" data-act="menu" data-path="${esc(f.path)}" aria-label="More actions for ${esc(f.name)}" aria-haspopup="menu" aria-expanded="false">${dots}</button></div></td>
</tr>`;
}

function filesTable(rows, emptyText) {
  return `<div class="card tw"><table class="t">
<thead><tr><th scope="col" style="width:44%">Name</th><th scope="col" style="width:20%">Last changed</th><th scope="col" class="num" style="width:10%">Size</th><th scope="col" style="width:26%"><span class="sr">Actions</span></th></tr></thead>
<tbody>${rows || `<tr><td colspan="4" class="empty">${emptyText}</td></tr>`}</tbody></table></div>`;
}

async function filesPage(prefix) {
  try {
    listing = await api(`files?prefix=${encodeURIComponent(prefix)}`);
  } catch (e) {
    if (e.status === 401) return;
    app.innerHTML = shell('files', `<p class="err">Couldn't open this folder: ${esc(e.message)}</p>`);
    return;
  }
  const parts = prefix ? prefix.slice(0, -1).split('/') : [];
  const crumbs = [`<a href="#/files/">${esc(me.drive)}</a>`]
    .concat(parts.slice(0, -1).map((p, i) => `<a href="${filesHref(parts.slice(0, i + 1).join('/') + '/')}">${esc(p)}</a>`))
    .join('<span aria-hidden="true">/</span>');
  const title = parts.length ? parts[parts.length - 1] : 'Files';

  const conflicts = listing.files.filter((f) => f.conflict && !dismissed.has(f.conflict.changeId));
  const banners = conflicts.map((f) => {
    const by = personName(f.conflict.by);
    const over = f.conflict.over ? personName(f.conflict.over) : 'someone else';
    const mine = f.conflict.by === me.email;
    return `<div class="banner" role="status">${icon('warn', 20, 'stroke="#9A5B00"')}
<span><b>${mine ? `${esc(over)} changed ${esc(f.name)} while you were editing it.` : `${esc(by)} saved ${esc(f.name)} over ${esc(over)}'s change.`}</b>
Both versions are kept: ${mine ? 'yours' : `${esc(by)}'s`} is the current one, ${mine ? `${esc(over)}'s` : 'the other'} is one step back.</span>
<button type="button" class="btn sm" data-act="versions" data-path="${esc(f.path)}">Compare versions</button>
<button type="button" class="x" data-act="dismiss" data-id="${f.conflict.changeId}" aria-label="Dismiss">×</button></div>`;
  }).join('');

  const folderRows = listing.folders.map((d) => `<tr>
<th scope="row"><div class="name">${folderIcon}<a href="${filesHref(d.path)}">${esc(d.name)}</a></div></th>
<td>Folder</td><td class="num"></td><td></td></tr>`).join('');
  const rows = folderRows + listing.files.map((f) => fileRow(f)).join('');

  app.innerHTML = shell('files', `
<div class="titlebar">
  <div><nav class="crumbs" aria-label="Folder path">${parts.length ? crumbs : esc(me.drive)}</nav><h1>${esc(title)}</h1></div>
  <div class="actions">
    <button type="button" class="btn" data-act="newfolder">${icon('newfolder', 16)}New folder</button>
    <button type="button" class="btn primary" data-act="upload">${icon('upload', 16)}Upload</button>
  </div>
</div>
${banners}
${filesTable(rows, 'This folder is empty. Drop files here or use Upload.')}
${listing.cursor ? '<p class="hint">This folder has more than 1,000 items; only the first 1,000 are shown.</p>' : ''}
<div class="drop">${icon('upload', 20)}<span>Drop files here to upload. Every save keeps the old version for ${me.versionDays} days, and deleted files wait in Trash.</span></div>`);
}

async function searchPage(q) {
  app.innerHTML = shell('files', `<div class="titlebar"><div><span class="crumbs">Search</span><h1>“${esc(q)}”</h1></div></div><p class="hint">Searching…</p>`);
  try {
    const r = await api(`search?q=${encodeURIComponent(q)}`);
    listing = { prefix: null, folders: [], files: r.files };
    const rows = r.files.map((f) => fileRow(f, { showFolder: true })).join('');
    app.innerHTML = shell('files', `<div class="titlebar"><div><span class="crumbs">Search</span><h1>“${esc(q)}”</h1></div></div>
${filesTable(rows, 'No file names match.')}
${r.complete ? '' : '<p class="hint">The drive is big, so only part of it was searched.</p>'}`);
  } catch (e) {
    if (e.status !== 401) app.innerHTML = shell('files', `<p class="err">${esc(e.message)}</p>`);
  }
}

// ---------- recent changes and trash ----------

const ACTION = { save: 'Saved', delete: 'Deleted', restore: 'Restored', move: 'Moved', folder: 'New folder' };

async function changesPage() {
  const { changes } = await api('changes?limit=100');
  const rows = changes.map((c) => `<tr>
<th scope="row"><div class="name">${c.path.endsWith('/') ? folderIcon : fileIcon(false)}<div><b>${esc(baseName(c.path))}</b><span class="sub">in <a href="${filesHref(folderOf(c.path))}">${esc(folderLabel(c.path))}</a></span></div></div></th>
<td><span class="badge${c.action === 'delete' ? ' del' : ''}">${ACTION[c.action]}</span>${c.conflict ? ' <span class="badge warn">over someone else\'s change</span>' : ''}${c.from_path ? ` <span class="hint">from ${esc(c.from_path)}</span>` : ''}</td>
<td>${esc(personName(c.email))}</td>
<td class="num">${esc(when(c.at))}</td></tr>`).join('');
  app.innerHTML = shell('changes', `<div class="titlebar"><div><span class="crumbs">${esc(me.drive)}</span><h1>Recent changes</h1></div></div>
<div class="card tw"><table class="t"><thead><tr><th scope="col" style="width:46%">File</th><th scope="col">What</th><th scope="col">Who</th><th scope="col" class="num">When</th></tr></thead>
<tbody>${rows || '<tr><td colspan="4" class="empty">No changes yet.</td></tr>'}</tbody></table></div>`);
}

async function trashPage() {
  const { trash } = await api('trash');
  trashCount = trash.length;
  const daysLeft = (iso) => Math.max(0, Math.ceil((Date.parse(iso) + me.versionDays * 86400_000 - Date.now()) / 86400_000));
  const rows = trash.map((t) => `<tr>
<th scope="row"><div class="name">${fileIcon(false)}<div><b>${esc(baseName(t.path))}</b><span class="sub">was in ${esc(folderLabel(t.path))}</span></div></div></th>
<td>${esc(personName(t.deleted_by))} · ${esc(when(t.deleted_at))}</td>
<td class="num">${fmtBytes(t.size)}</td>
<td class="num">${daysLeft(t.deleted_at)} days left</td>
<td class="act"><div class="rowacts"><button type="button" class="btn sm" data-act="restore-trash" data-path="${esc(t.path)}" data-version="${esc(t.version_id)}">Put back</button></div></td></tr>`).join('');
  app.innerHTML = shell('trash', `<div class="titlebar"><div><span class="crumbs">${esc(me.drive)}</span><h1>Trash</h1></div></div>
<div class="card tw"><table class="t"><thead><tr><th scope="col" style="width:40%">Name</th><th scope="col">Deleted</th><th scope="col" class="num">Size</th><th scope="col" class="num">Kept</th><th scope="col"><span class="sr">Actions</span></th></tr></thead>
<tbody>${rows || '<tr><td colspan="5" class="empty">Trash is empty.</td></tr>'}</tbody></table></div>
<p class="hint">Deleted files stay here for ${me.versionDays} days, then they are gone for good.</p>`);
}

// ---------- usage page ----------

async function usagePage(fresh = false) {
  const [u, p] = await Promise.all([api(`usage${fresh ? '?fresh=1' : ''}`), api('prices')]);
  usage = u;
  const s = u.storage, c = u.cost, r2 = p.storage;
  const monthName = new Date(`${u.month}-01T12:00:00Z`).toLocaleDateString([], { month: 'long', year: 'numeric' });
  const total = s.totalBytes || 1;
  const w = (b) => `${(b / total) * 100}%`;
  const millions = (n) => (n >= 1e6 ? `${n / 1e6} million` : n.toLocaleString());
  app.innerHTML = shell('usage', `<div class="page">
<div class="titlebar"><div><span class="crumbs">${esc(me.drive)}</span><h1>Usage and cost</h1>
<span class="hint" style="font-size:14px">${esc(monthName)} · ${u.people} ${u.people === 1 ? 'person' : 'people'}</span></div></div>
<div class="grid2">
  <div class="card pad"><span class="label">Space used</span><span class="big">${fmtBytes(s.totalBytes)}</span>
    <div class="bar"><div style="width:${Math.max(0.5, c.usedOfFreePct)}%"></div></div>
    <span style="font-size:13px;color:var(--ink2)">${pctText(c, s.totalBytes)} of the ${c.freeGb} GB free · ${Math.floor(c.freeLeftGb * 100) / 100} GB left</span></div>
  <div class="card pad"><span class="label">This month (estimate)</span><span class="big">$${c.totalUsd.toFixed(2)}</span>
    <span style="font-size:13px;color:var(--ink2)">${c.totalUsd === 0
      ? `Inside the free tier. Past it, each extra 100 GB adds $${c.per100GbUsd.toFixed(2)} a month.`
      : `Storage $${c.storageUsd.toFixed(2)} and requests $${c.operationsUsd.toFixed(2)}.`}</span></div>
</div>
<div class="card pad">
  <div style="display:flex;flex-wrap:wrap;justify-content:space-between;align-items:center;gap:8px"><h2>What takes the space</h2>
  <span class="hint" style="font-size:13px">Measured ${esc(when(s.scannedAt))} <button type="button" class="linkbtn" data-act="remeasure">Measure now</button></span></div>
  <div class="split" role="img" aria-label="Files ${fmtBytes(s.files.bytes)}, old versions ${fmtBytes(s.versions.bytes)}, other ${fmtBytes(s.other.bytes + s.uploadsInProgress.bytes)}">
    <div style="width:${w(s.files.bytes)};background:var(--accent)"></div><div style="width:${w(s.versions.bytes)};background:#E8913A"></div><div style="width:${w(s.other.bytes + s.uploadsInProgress.bytes)};background:#8A93A3"></div></div>
  <div class="legend">
    <div><b><i style="background:var(--accent)"></i>Files</b><span>${fmtBytes(s.files.bytes)} · ${s.files.count} ${s.files.count === 1 ? 'file' : 'files'}</span></div>
    <div><b><i style="background:#E8913A"></i>Old versions</b><span>${fmtBytes(s.versions.bytes)} · ${s.versions.count} ${s.versions.count === 1 ? 'version' : 'versions'} · kept ${me.versionDays} days</span></div>
    <div><b><i style="background:#8A93A3"></i>Other</b><span>${fmtBytes(s.other.bytes)} · shared copies, folders, system files</span></div>
    <div><b>Uploads in progress</b><span>${s.uploadsInProgress.count ? `${fmtBytes(s.uploadsInProgress.bytes)} · ${s.uploadsInProgress.count}` : 'none'}</span></div>
  </div>
</div>
<div class="card pad"><h2>How the bill works</h2><span class="hint" style="font-size:13px">Files are stored on ${esc(r2.name)}.</span>
  <div class="bill">
    <div><b>Storage</b><span>First ${r2.free_storage_gb_month} GB free each month, then $${(r2.storage_per_gb_month * 1000).toFixed(2)} per TB a month.</span></div>
    <div><b>Downloads</b><span>${r2.free_downloads_x_stored == null
      ? 'Always free, however much the team downloads.'
      : `Free up to ${r2.free_downloads_x_stored}× what you store each month, then $${r2.download_per_gb} per GB.`}</span></div>
    <div><b>Requests</b><span>${r2.class_a_per_million === 0 && r2.class_b_per_million === 0
      ? 'Free.'
      : `${millions(c.freeClassA)} writes and ${millions(c.freeClassB)} reads free each month.`} This month: ${c.classA.toLocaleString()} writes, ${c.classB.toLocaleString()} reads.</span></div>
  </div>
  <span class="fine">Space is measured. Requests count only what went through the drive, and storage is billed over the whole month, so the month is an estimate. Prices checked ${esc(p.checked ?? '')}.</span>
</div></div>`);
}

// ---------- branding (name, company line, colours, logo: set on the Settings page) ----------

let brand = null;
const DEFAULT_COLORS = { accent: '#1F4FD1', hover: '#173C9E', soft: '#EAF0FD', avatar: '#DCE6FB' };

function applyColors(colors) {
  const c = { ...DEFAULT_COLORS, ...colors }; // a scheme missing a colour keeps the default one, never none
  const r = document.documentElement.style;
  r.setProperty('--accent', c.accent);
  r.setProperty('--accent-hover', c.hover);
  r.setProperty('--accent-soft', c.soft);
  r.setProperty('--avatar', c.avatar);
}

function applyBrand(b) {
  brand = b;
  applyColors(b.colors ?? DEFAULT_COLORS);
  const fav = document.querySelector('link[rel="icon"]');
  if (fav) {
    fav.href = b.logo ?? `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="${(b.colors ?? DEFAULT_COLORS).accent}"/><path d="M22.5 24a5 5 0 0 0 .6-10A7.5 7.5 0 0 0 8.8 13.2 4.5 4.5 0 0 0 9.5 24z" fill="none" stroke="white" stroke-width="2.4" stroke-linejoin="round"/></svg>`)}`;
  }
}

async function loadBrand() {
  try {
    const res = await fetch('/api/v1/branding');
    if (res.ok) applyBrand(await res.json());
  } catch { /* keep the default look */ }
}

const brandMark = (logo = brand?.logo) =>
  logo ? `<img class="logo img" src="${esc(logo)}" alt="">` : `<div class="logo">${icon('cloud', 18, 'stroke="#fff"')}</div>`;

// ---------- settings page (admins) ----------

let settings = null; // what the server has
let draft = null; // name, company, scheme being edited
let adding = false;
let newKey = null; // { email, key }: shown once after "Create access key"

const draftChanged = () =>
  settings && (draft.name !== settings.branding.name || draft.company !== settings.branding.company || draft.scheme !== settings.branding.scheme);

async function settingsPage() {
  settings = await api('settings');
  draft = { name: settings.branding.name, company: settings.branding.company, scheme: settings.branding.scheme };
  adding = false;
  newKey = null;
  drawSettings();
}

function drawSettings() {
  const st = settings.storage, b = settings.branding;
  const scheme = settings.schemes.find((s) => s.id === draft.scheme) ?? settings.schemes[0];
  const tick = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#067647" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  const cross = icon('warn', 16, 'style="color:var(--warn-text)"');
  const check = (ok, good, bad) => ok == null ? '' : `<div class="checkrow">${ok ? tick : cross}<span>${ok ? good : bad}</span></div>`;
  const preview = (logo) => logo ? `<img src="${esc(logo)}" alt="" style="width:100%;height:100%;object-fit:contain">` : '<span class="hint">No logo yet</span>';
  const price = st.price;
  const scopeBadge = st.key.scope === 'broad'
    ? '<span class="badge warn">Reaches every bucket</span>'
    : st.key.scope === 'bucket' ? `<span class="badge ok">${tick}Limited to this bucket</span>` : '';
  app.innerHTML = shell('settings', `<div class="page narrow">
<div class="titlebar"><div><span class="crumbs">${esc(me.drive)}</span><h1>Settings</h1>
<span class="hint" style="font-size:14px">How the drive looks for everyone, where its files live and who can use it. Only admins see this page.</span></div>
<div class="actions"><button type="button" class="btn primary" data-act="settings-save" ${draftChanged() ? '' : 'disabled'}>Save changes</button></div></div>

<section class="card pad"><h2>Drive</h2>
<div class="grid2">
  <label class="field">Drive name<input id="s-name" maxlength="60" value="${esc(draft.name)}"><span class="hint" style="font-weight:400">Shown in the side menu, the sign-in page and the Mac app.</span></label>
  <label class="field">Company line<input id="s-company" maxlength="80" value="${esc(draft.company)}" placeholder="${esc(me.email.split('@')[1] ?? '')}"><span class="hint" style="font-weight:400">The small line under the name. Empty: your email’s domain.</span></label>
</div></section>

<section class="card pad"><h2>Company logo</h2>
<div class="logorow">
  <div class="logobox">${preview(b.logo)}</div>
  <div style="flex:1 1 280px;display:flex;flex-direction:column;gap:10px">
    <span style="color:var(--ink2);line-height:1.5">PNG, JPEG or SVG, up to 1 MB. A square logo works best: it shows small in the side menu and the Mac app, larger on the sign-in page. It changes for everyone as soon as you upload it.</span>
    <div style="display:flex;flex-wrap:wrap;gap:10px">
      <button type="button" class="btn sm" data-act="logo-pick">${b.logo ? 'Replace logo' : 'Upload logo'}</button>
      ${b.logo ? '<button type="button" class="btn sm danger" data-act="logo-remove">Remove</button>' : ''}
    </div>
  </div>
</div>
<input type="file" id="logo-file" accept="image/png,image/jpeg,image/svg+xml,.svg" hidden></section>

<section class="card pad"><div><h2>Colour scheme</h2><span class="hint" style="font-size:13px">Buttons, links and the selected menu item. Every scheme keeps text readable. Click one to try it, then save.</span></div>
<div class="schemes" role="radiogroup" aria-label="Colour scheme">
${settings.schemes.map((s) => `<button type="button" class="scheme" role="radio" aria-checked="${s.id === draft.scheme}" data-act="scheme" data-id="${s.id}" style="--sa:${s.accent}">
  <span class="mini" aria-hidden="true"><span class="mnav"><i></i><i></i><i></i></span><span class="mmain"><i></i><i></i></span></span>
  <span class="sname">${esc(s.name)}<span class="dot"></span></span></button>`).join('')}
</div></section>

<section class="card pad"><h2>Where it shows</h2>
<div class="grid2">
  <div style="display:flex;flex-direction:column;gap:8px"><span class="label">Sign-in page</span>
    <div class="pv light"><div class="pvcard"><div class="brand" style="padding:0">${brandMark(b.logo)}<b style="font-size:13px">${esc(draft.name)}</b></div>
    <b style="font-size:16px">Sign in</b><div class="pvfield"></div><div class="pvbtn" style="background:${scheme.accent}">Sign in</div></div></div></div>
  <div style="display:flex;flex-direction:column;gap:8px"><span class="label">Mac app (menu bar)</span>
    <div class="pv dark"><div class="pvcard"><div class="brand" style="padding:0">${b.logo ? `<img class="logo img" src="${esc(b.logo)}" alt="">` : `<div class="logo" style="background:${scheme.accent}">${icon('cloud', 18, 'stroke="#fff"')}</div>`}<div><b style="font-size:13px">${esc(draft.name)}</b><small style="color:#B4B9C2">Up to date</small></div></div>
    <div class="pvbar"><div style="background:${scheme.panel}"></div></div><div class="pvbtn" style="background:${scheme.accent}">Show in Finder</div></div></div></div>
</div></section>

<section class="card pad">
<div class="sechead"><div><h2>Storage</h2><span class="hint" style="font-size:13px">Where the files live. Shown here, changed only from the setup wizard on your Mac.</span></div><span class="badge">Read-only</span></div>
<div class="facts">
  <div><span class="label">Provider</span><b>${esc(st.provider)}</b><span>${st.region ? `Region ${esc(st.region)}` : 'Cloudflare'}</span></div>
  <div><span class="label">Bucket</span><b style="overflow-wrap:anywhere">${esc(st.bucket)}</b><span>Private</span></div>
  <div><span class="label">Price</span><b>$${price.perTbMonth.toFixed(2)} per TB a month</b><span>${price.freeDownloadsXStored == null ? 'Downloads always free' : `Downloads free up to ${price.freeDownloadsXStored}× what you store`}</span></div>
</div>
<div class="keyrow">
  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true" style="color:var(--ink2)"><circle cx="8" cy="15" r="4"/><path d="M10.8 12.2L20 3M16 7l3 3M14 9l2 2"/></svg>
  <div style="flex:1 1 260px;display:flex;flex-direction:column;gap:2px">
    ${st.connection === 'binding' && !st.key.end
      ? '<b>Connected to Cloudflare R2 directly</b><span class="hint">The drive reaches its bucket through Cloudflare itself. A separate R2 key is used only for upload and download links.</span>'
      : `<b>The drive’s storage key ${st.key.end ? `<span class="mono">•••• ${esc(st.key.end)}</span>` : ''}</b>
         <span class="hint">${st.key.setAt ? `Set ${esc(new Date(st.key.setAt).toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }))} by the setup wizard. ` : ''}The secret part is never shown, not even to admins.</span>`}
  </div>
  ${scopeBadge}
</div>
${st.key.scope === 'broad' ? '<div class="banner"><span>This key can read and delete files in every bucket of the storage account, not just the drive’s. Run the setup wizard again with the same address and it makes a key limited to this bucket.</span></div>' : ''}
${st.checked ? `<div style="display:flex;flex-direction:column;gap:8px">
  ${check(st.checked.rules, `<b>Cleanup rules in place.</b> Old versions go after ${st.versionDays} days, unfinished uploads after 1 day, shared copies after 31 days.`, '<b>Cleanup rules missing.</b> Deleted and replaced files are kept and billed until they are added. The setup wizard showed them; run it again to check.')}
  ${check(st.checked.cors, '<b>Uploads allowed from this drive only.</b> Browsers can upload straight to the bucket from this drive’s address, nowhere else.', '<b>Browser uploads not allowed yet.</b> The Mac app works; uploads from the web page need the rule the setup wizard showed.')}
  <span class="hint">Checked by the setup wizard when it set the drive up.</span></div>`
  : '<span class="hint">This drive was set up before the wizard recorded its checks. Run the wizard again to see them here.</span>'}
<div class="info replace"><span style="flex:1 1 300px;line-height:1.5"><b style="color:var(--ink)">Replace the key or switch storage:</b> on your Mac, in the drive’s folder, run <code class="mono chip">npm run setup</code> and give it this drive’s name. Keys go from your Mac to the provider, never through this page.</span></div>
</section>

<section class="card pad">
<div class="sechead"><div><h2>People</h2><span class="hint" style="font-size:13px">Who can use the drive. Each person gets their own access key, shown once.</span></div>
<button type="button" class="btn primary sm" data-act="person-toggle" aria-expanded="${adding}">Add person</button></div>
${newKey ? `<div class="newkey" role="status"><b>Access key for ${esc(newKey.email)}</b>
  <span class="hint">Copy it now and send it to them: it won’t be shown again. They sign in at ${esc(location.origin)} with it.</span>
  <div class="copyrow"><input id="newkey" readonly value="${esc(newKey.key)}" aria-label="Access key"><button type="button" class="btn sm" data-act="copy-key">Copy</button><button type="button" class="btn sm" data-act="key-done">Done</button></div></div>` : ''}
${adding ? `<form class="addform" id="addperson">
  <label class="field" style="flex:2 1 240px">Email<input id="p-email" type="email" required placeholder="name@${esc(me.email.split('@')[1] ?? 'company.com')}"></label>
  <label class="field" style="flex:1 1 140px">Role<select id="p-role"><option value="member">Member</option><option value="admin">Admin</option></select></label>
  <button type="submit" class="btn primary">Create access key</button>
  <span class="hint" style="flex-basis:100%">Admins also see this Settings page.</span></form>` : ''}
<div class="tw"><table class="t people">
<thead><tr><th scope="col" style="width:38%">Person</th><th scope="col" style="width:14%">Role</th><th scope="col" style="width:12%">Macs</th><th scope="col" style="width:20%">Last seen</th><th scope="col" style="width:16%"><span class="sr">Actions</span></th></tr></thead>
<tbody>${settings.people.map((p) => `<tr>
<th scope="row"><div class="name"><div class="avatar sm" aria-hidden="true">${esc(initial(p.email))}</div><div><b>${esc(personName(p.email))}${p.email === settings.me ? ' (you)' : ''}</b><span class="sub">${esc(p.email)}</span></div></div></th>
<td><span class="badge">${p.role === 'owner' ? 'Owner' : p.role === 'admin' ? 'Admin' : 'Member'}</span></td>
<td>${p.macs}</td>
<td>${p.last_seen ? esc(when(p.last_seen)) : '<span class="hint">—</span>'}</td>
<td class="act"><div class="rowacts">${p.role === 'owner' || p.email === settings.me ? '' : `<button type="button" class="btn sm danger" data-act="person-remove" data-email="${esc(p.email)}">Remove</button>`}</div></td>
</tr>`).join('')}</tbody></table></div>
<span class="hint">Removing someone stops their key and their Macs at once. Their files stay in the drive.${settings.authMode === 'access' ? ' With sign-in by work email, who can sign in is set in Cloudflare Access.' : ''}</span>
</section>

<section class="card pad">
<div><h2>Connected Macs</h2><span class="hint" style="font-size:13px">Every Mac connected to the drive. Remove a lost or stolen one, or one whose owner left, and it can’t reach the drive any more.</span></div>
${settings.macs.length ? `<div class="tw"><table class="t people">
<thead><tr><th scope="col" style="width:30%">Mac</th><th scope="col" style="width:30%">Person</th><th scope="col" style="width:12%">Connected</th><th scope="col" style="width:12%">Last seen</th><th scope="col" style="width:16%"><span class="sr">Actions</span></th></tr></thead>
<tbody>${settings.macs.map((d) => `<tr>
<th scope="row"><b>${esc(d.name)}</b></th>
<td>${esc(d.email)}${d.email === settings.me ? ' (you)' : ''}</td>
<td>${esc(when(d.created_at))}</td>
<td>${esc(when(d.last_seen))}</td>
<td class="act"><div class="rowacts"><button type="button" class="btn sm danger" data-act="admin-mac-remove" data-id="${esc(d.id)}">Remove</button></div></td>
</tr>`).join('')}</tbody></table></div>` : '<span class="hint">No Mac is connected yet.</span>'}
</section></div>`);
  $('#s-name').addEventListener('input', (e) => { draft.name = e.target.value; syncSave(); });
  $('#s-company').addEventListener('input', (e) => { draft.company = e.target.value; syncSave(); });
  $('#logo-file').addEventListener('change', (e) => uploadLogo(e.target.files[0]));
  $('#addperson')?.addEventListener('submit', addPersonSubmit);
  if (adding) $('#p-email')?.focus();
}

const syncSave = () => { const b = $('[data-act="settings-save"]'); if (b) b.disabled = !draftChanged(); };

// Leaving the page without saving puts the saved colours back.
function leaveSettings() {
  if (brand) applyColors(brand.colors);
}

async function settingsAction(act, t) {
  switch (act) {
    case 'scheme': {
      draft.scheme = t.dataset.id;
      applyColors(settings.schemes.find((s) => s.id === draft.scheme));
      drawSettings();
      break;
    }
    case 'settings-save': {
      if (!draft.name.trim()) { toast('The drive needs a name.', { error: true }); return; }
      t.disabled = true;
      try {
        const r = await api('settings', { name: draft.name, company: draft.company, scheme: draft.scheme });
        settings.branding = r.branding;
        draft = { name: r.branding.name, company: r.branding.company, scheme: r.branding.scheme };
        applyBrand(r.branding);
        me.drive = r.branding.name;
        drawSettings();
        toast('Saved. Everyone sees the new look on their next page load.');
      } catch (err) { oops(err); t.disabled = false; }
      break;
    }
    case 'logo-pick': $('#logo-file').click(); break;
    case 'logo-remove':
      try { const r = await api('settings/logo/remove', {}); settings.branding.logo = null; applyBrand({ ...brand, logo: null }); drawSettings(); toast('Logo removed.'); } catch (err) { oops(err); }
      break;
    case 'person-toggle': adding = !adding; drawSettings(); break;
    case 'person-remove': {
      const email = t.dataset.email;
      t.disabled = true;
      try {
        await api('people/remove', { email });
        settings.people = settings.people.filter((p) => p.email !== email);
        drawSettings();
        toast(`${email} can’t reach the drive any more. Their files stay.`);
      } catch (err) { oops(err); t.disabled = false; }
      break;
    }
    case 'copy-key':
      try { await navigator.clipboard.writeText(newKey.key); toast('Copied.'); } catch { $('#newkey').select(); }
      break;
    case 'key-done': newKey = null; drawSettings(); break;
    case 'admin-mac-remove': {
      const id = t.dataset.id;
      t.disabled = true;
      try {
        await api('people/macs/remove', { id });
        const gone = settings.macs.find((d) => d.id === id);
        settings.macs = settings.macs.filter((d) => d.id !== id);
        const p = settings.people.find((x) => x.email === gone?.email);
        if (p) p.macs = Math.max(0, p.macs - 1);
        drawSettings();
        toast(`${gone ? gone.name : 'The Mac'} can’t reach the drive any more.`);
      } catch (err) { oops(err); t.disabled = false; }
      break;
    }
  }
}

async function uploadLogo(file) {
  if (!file) return;
  if (file.size > 1024 * 1024) { toast('The logo can be up to 1 MB.', { error: true }); return; }
  try {
    const res = await fetch('/api/v1/settings/logo', {
      method: 'POST',
      headers: { authorization: `Bearer ${localStorage.getItem(TOKEN_KEY)}`, 'content-type': file.type || 'application/octet-stream' },
      body: file,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error || `error ${res.status}`);
    settings.branding.logo = data.branding.logo;
    applyBrand({ ...brand, logo: data.branding.logo });
    drawSettings();
    toast('Logo updated for everyone.');
  } catch (err) { toast(err.message, { error: true }); }
}

async function addPersonSubmit(e) {
  e.preventDefault();
  const btn = e.target.querySelector('button[type="submit"]');
  btn.disabled = true;
  try {
    const r = await api('people', { email: $('#p-email').value, role: $('#p-role').value });
    newKey = { email: r.email, key: r.key };
    adding = false;
    settings = await api('settings');
    drawSettings();
    $('#newkey')?.select();
  } catch (err) { toast(err.message, { error: true }); btn.disabled = false; }
}

// ---------- the ⋯ menu ----------

let menuEl = null;
function closeMenu() {
  if (!menuEl) return;
  menuEl.opener?.setAttribute('aria-expanded', 'false');
  menuEl.remove();
  menuEl = null;
}
function openMenu(button) {
  const path = button.dataset.path;
  const account = button.dataset.kind === 'account';
  closeMenu();
  const m = document.createElement('div');
  m.className = 'menu';
  m.setAttribute('role', 'menu');
  m.setAttribute('aria-label', account ? 'Your account' : `Actions for ${baseName(path)}`);
  m.innerHTML = account ? `
<button type="button" role="menuitem" data-act="your-macs">${icon('laptop', 16)}Your Macs</button>
<button type="button" role="menuitem" data-act="signout">Sign out</button>` : `
<button type="button" role="menuitem" data-act="share" data-path="${esc(path)}">${icon('share', 16)}Share a copy</button>
<button type="button" role="menuitem" data-act="versions" data-path="${esc(path)}">${icon('clock', 16)}Versions</button>
${isMac ? `<button type="button" role="menuitem" data-act="download" data-path="${esc(path)}">${icon('download', 16)}Download</button>` : ''}
<button type="button" role="menuitem" class="danger" data-act="delete" data-path="${esc(path)}">${icon('trash', 16)}Move to Trash</button>`;
  document.body.append(m);
  const r = button.getBoundingClientRect();
  const h = m.offsetHeight;
  const below = r.bottom + 6 + h < window.innerHeight;
  m.style.top = `${below ? r.bottom + 6 : r.top - 6 - h}px`;
  m.style.left = `${Math.max(8, r.right - m.offsetWidth)}px`;
  m.opener = button;
  button.setAttribute('aria-expanded', 'true');
  menuEl = m;
  m.querySelector('button').focus();
  m.addEventListener('keydown', (e) => {
    const items = [...m.querySelectorAll('button')];
    const i = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') { e.preventDefault(); items[(i + 1) % items.length].focus(); }
    if (e.key === 'ArrowUp') { e.preventDefault(); items[(i - 1 + items.length) % items.length].focus(); }
    if (e.key === 'Escape' || e.key === 'Tab') { closeMenu(); button.focus(); }
  });
}

// ---------- actions ----------

const fileByPath = (path) => listing?.files.find((f) => f.path === path);

async function download(path, versionId) {
  try {
    const link = await api('download-url', { path, versionId, download: true });
    const a = document.createElement('a');
    a.href = link.url;
    a.rel = 'noopener';
    document.body.append(a);
    a.click();
    a.remove();
  } catch (e) { oops(e); }
}

function openOnMac(path) {
  let left = false;
  const onBlur = () => { left = true; };
  window.addEventListener('blur', onBlur, { once: true });
  location.href = `${MAC_SCHEME}://open?path=${encodeURIComponent(path)}`;
  setTimeout(() => {
    window.removeEventListener('blur', onBlur);
    if (!left) toast('Nothing opened? The Mac app may not be installed yet.', { action: 'Get the Mac app', onAction: getMacDialog, ms: 9000 });
  }, 1500);
}

async function moveToTrash(path) {
  try {
    const r = await api('delete', { path });
    toast(`${baseName(path)} moved to Trash.`, {
      action: 'Undo',
      onAction: async () => {
        try { await api('restore', { path, versionId: r.trashVersion.id }); toast('Put back.'); route(); } catch (e) { oops(e); }
      },
    });
    trashCount = (trashCount ?? 0) + 1;
    route();
  } catch (e) { oops(e); }
}

function showDialog(html, onReady) {
  dialog.innerHTML = html;
  if (!dialog.open) dialog.showModal();
  onReady?.(dialog);
}
dialog.addEventListener('click', (e) => {
  if (e.target === dialog || e.target.closest('[data-close]')) dialog.close();
});
dialog.addEventListener('close', () => { dialog.innerHTML = ''; });

async function versionsDialog(path) {
  const name = baseName(path);
  showDialog(`<div class="dlg-head"><div><h2>Versions</h2><span class="sub">${esc(name)} · kept for ${me.versionDays} days</span></div>
<button type="button" class="close" data-close aria-label="Close">×</button></div><div class="dlg-body"><span class="hint">Loading…</span></div>`);
  try {
    const [{ versions }, { changes }] = await Promise.all([
      api(`versions?path=${encodeURIComponent(path)}`),
      api(`changes?limit=200&path=${encodeURIComponent(path)}`),
    ]);
    const live = fileByPath(path);
    const lastChange = changes[0];
    // The save that replaced a version is the first save after it was archived.
    const replacedBy = (v) => [...changes].reverse().find((c) => c.at >= v.at && (c.action === 'save' || c.action === 'restore'));
    const cur = live || lastChange?.action !== 'delete'
      ? `<div class="ver current"><div class="avatar sm" aria-hidden="true">${esc(initial(lastChange?.email))}</div>
<div class="what"><b>Current · ${lastChange ? `saved by ${esc(personName(lastChange.email))}` : 'current file'}</b>
<span>${esc(when(lastChange?.at ?? live?.modified))}${live ? ` · ${fmtBytes(live.size)}` : ''}${lastChange?.conflict ? ` · saved over ${esc(personName(live?.conflict?.over))}'s change` : ''}</span></div>
<span class="pill-cur">Current</span></div>` : '';
    const rows = versions.map((v, i) => {
      const by = replacedBy(v);
      const conflict = v.reason === 'replaced' && by?.conflict;
      const why = v.reason === 'deleted' ? `deleted by ${personName(v.archived_by)}`
        : v.reason === 'restored-over' ? 'replaced by a restore'
        : conflict ? `replaced while ${personName(v.archived_by)} was editing` : `replaced by ${personName(v.archived_by)}`;
      return `<div class="ver${conflict ? ' conflict' : ''}"><div class="avatar sm${conflict ? ' warn' : ''}" aria-hidden="true">${esc(initial(v.saved_by))}</div>
<div class="what"><b>${v.saved_by ? `Saved by ${esc(personName(v.saved_by))}` : 'Earlier file'}</b>
<span>${esc(when(v.saved_at ?? v.at))} · ${fmtBytes(v.size)} · ${esc(why)}</span></div>
<div style="display:flex;gap:6px"><button type="button" class="btn sm" data-act="download-version" data-path="${esc(path)}" data-version="${esc(v.id)}">Download</button>
<button type="button" class="btn sm${i === 0 || conflict ? ' primary' : ''}" data-act="restore" data-path="${esc(path)}" data-version="${esc(v.id)}">Restore</button></div></div>`;
    }).join('');
    showDialog(`<div class="dlg-head"><div><h2>Versions</h2><span class="sub">${esc(name)} · kept for ${me.versionDays} days</span></div>
<button type="button" class="close" data-close aria-label="Close">×</button></div>
<div class="vlist">${cur}${rows || '<p class="hint" style="padding:8px 12px">No older versions yet. Each save keeps the one before it.</p>'}</div>
<div class="dlg-foot">Restoring never deletes anything: the current file becomes a version too.</div>`);
  } catch (e) { oops(e); dialog.close(); }
}

const EXPIRY = [[1, '1 hour'], [24, '1 day'], [168, '7 days'], [720, '30 days']];

async function shareDialog(path) {
  const name = baseName(path);
  let hours = 168;
  let created = null;
  let shares = [];
  let manage = false;
  const load = async () => { shares = (await api(`shares?path=${encodeURIComponent(path)}`)).shares; };
  const draw = () => {
    const expires = (iso) => new Date(iso).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
    showDialog(`<div class="dlg-head"><div><h2>Share a copy</h2><span class="sub">${esc(name)} · for people outside the company</span></div>
<button type="button" class="close" data-close aria-label="Close">×</button></div>
<div class="dlg-body">
${created ? `
  <div style="display:flex;flex-direction:column;gap:6px"><b>Link</b><div class="copyrow"><input readonly value="${esc(created.url)}" aria-label="Share link"><button type="button" class="btn primary" data-copy="${esc(created.url)}">Copy link</button></div>
  <span class="hint">Works until ${esc(expires(created.expiresAt))}.</span></div>
  ${created.password ? `<div style="display:flex;flex-direction:column;gap:6px"><b>Password</b><div class="copyrow"><input readonly value="${esc(created.password)}" aria-label="Password"><button type="button" class="btn" data-copy="${esc(created.password)}">Copy password</button></div>
  <span class="hint">Shown only now. Send it another way than the link, like a text message.</span></div>` : ''}
  <button type="button" class="linkbtn" style="align-self:flex-start" data-act="share-again">Make another link</button>
` : `
  <div style="display:flex;flex-direction:column;gap:8px"><b style="font-size:13px">Link works for</b>
  <div class="pills" role="radiogroup" aria-label="Link works for">${EXPIRY.map(([h, label]) =>
    `<button type="button" class="pill" role="radio" aria-checked="${h === hours}" data-hours="${h}">${label}</button>`).join('')}</div></div>
  <div><label class="check"><input type="checkbox" id="sharepw" checked>Ask for a password</label>
  <p class="hint" style="margin:6px 0 0 28px">The drive makes the password. It is never part of the link: send it another way, like a text message.</p></div>
  <button type="button" class="btn primary" data-act="share-create" style="align-self:flex-start">Create link</button>
`}
  <div class="info">They get a <b>download of today's file</b>, not the live document. People at the company open it from the drive instead.</div>
  <div style="display:flex;justify-content:space-between;align-items:center;font-size:13px">
    <span class="hint" style="font-size:13px">${shares.length} ${shares.length === 1 ? 'link' : 'links'} active for this file</span>
    ${shares.length ? `<button type="button" class="linkbtn" style="color:var(--accent);text-decoration:none;font-weight:600" data-act="share-manage">${manage ? 'Hide links' : 'Manage links'}</button>` : ''}
  </div>
  ${manage && shares.length ? `<div class="links">${shares.map((s) => `<div class="l"><span>Made by ${esc(personName(s.createdBy))} ${esc(when(s.createdAt))} · until ${esc(expires(s.expiresAt))}${s.hasPassword ? ' · password' : ''} · ${s.downloads} ${s.downloads === 1 ? 'download' : 'downloads'}${s.locked ? ' · locked' : ''}</span>
  <button type="button" class="btn sm" data-act="share-revoke" data-id="${esc(s.id)}">Turn off</button></div>`).join('')}</div>` : ''}
</div>`);
  };
  dialog.onclick = async (e) => {
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.hours) { hours = Number(t.dataset.hours); draw(); }
    else if (t.dataset.copy) {
      await navigator.clipboard.writeText(t.dataset.copy).then(() => { t.textContent = 'Copied'; }, () => toast('Copy failed: select the text and copy it.', { error: true }));
    } else if (t.dataset.act === 'share-create') {
      t.disabled = true;
      try {
        created = await api('shares', { path, hours, password: $('#sharepw', dialog).checked });
        await load();
        draw();
      } catch (err) { oops(err); t.disabled = false; }
    } else if (t.dataset.act === 'share-again') { created = null; draw(); }
    else if (t.dataset.act === 'share-manage') { manage = !manage; draw(); }
    else if (t.dataset.act === 'share-revoke') {
      try { await api('shares/revoke', { id: t.dataset.id }); await load(); toast('Link turned off.'); draw(); } catch (err) { oops(err); }
    }
  };
  dialog.addEventListener('close', () => { dialog.onclick = null; }, { once: true });
  try { await load(); } catch (e) { oops(e); return; }
  draw();
}

function newFolderDialog() {
  const prefix = listing?.prefix ?? '';
  showDialog(`<div class="dlg-head"><div><h2>New folder</h2><span class="sub">in ${esc(prefix || me.drive)}</span></div>
<button type="button" class="close" data-close aria-label="Close">×</button></div>
<form class="dlg-body" id="nf"><label class="field">Name<input id="nfname" required maxlength="200" autocomplete="off"></label>
<p class="err" id="nferr" hidden></p>
<div class="row-end"><button type="button" class="btn" data-close>Cancel</button><button type="submit" class="btn primary">Create</button></div></form>`, (d) => {
    const input = $('#nfname', d);
    input.focus();
    $('#nf', d).addEventListener('submit', async (e) => {
      e.preventDefault();
      const name = input.value.trim();
      const err = $('#nferr', d);
      if (!name || /[/\\]/.test(name) || name === '.' || name === '..' || name.startsWith('_')) {
        err.textContent = 'Use a name without slashes, and not starting with “_”.';
        err.hidden = false;
        return;
      }
      try {
        await api('folder', { path: prefix + name });
        dialog.close();
        location.hash = filesHref(`${prefix}${name}/`);
      } catch (ex) { err.textContent = ex.message; err.hidden = false; }
    });
  });
}

// Which app to offer: this computer's (Windows or Mac), switchable in the dialog.
const onWindows = /Windows/i.test(navigator.userAgentData?.platform || navigator.userAgent);
let pcArch = 'x64';
navigator.userAgentData?.getHighEntropyValues?.(['architecture']).then((v) => { if (v.architecture === 'arm') pcArch = 'arm64'; }).catch(() => {});

const APPS = {
  mac: {
    title: 'Get the Mac app', where: 'in Finder, next to iCloud Drive', download: () => '/download/mac', button: 'Download for Mac',
    file: 'install-drive.dmg', needs: 'macOS 14 or later', missing: 'The Mac app hasn’t been published on this drive yet. Ask your admin.',
    steps: (drive) => [
      ['Download the installer', null],
      ['Install the app', 'Open the installer from Downloads and drag <b>Connect Drive.app</b> onto <b>Applications</b>.'],
      ['Open the app', `Open <b>Connect Drive.app</b> from Applications and click <b>Connect</b> when it asks to connect to ${drive}. Once connected, it becomes <b>${drive}.app</b>.`],
    ],
    done: (drive) => `Find ${drive} in Finder, under <b>Locations</b>. Click <b>Enable</b> if macOS asks.`,
    already: 'Quit it (menu bar icon → Quit), then install and open <b>Connect Drive.app</b> as above. It takes the old one’s place.',
    noAsk: 'Keep the install window open while you open the app, or click:', connect: 'Connect this Mac', other: 'windows', otherLabel: 'Windows PC',
  },
  windows: {
    title: 'Get the Windows app', where: 'in File Explorer, next to OneDrive', download: (arch) => `/download/windows?arch=${arch}`, button: 'Download for Windows',
    file: 'Connect Drive.exe', needs: 'Windows 10 or 11', missing: 'The Windows app hasn’t been published on this drive yet. Ask your admin.',
    steps: (drive) => [
      ['Download the app', null],
      ['Open it', 'Open <b>Connect Drive.exe</b> from Downloads. If Windows says it protected your PC, choose <b>More info</b> → <b>Run anyway</b> (the app isn’t signed yet).'],
      ['Click Connect', `Click <b>Connect</b> when it asks to connect to ${drive}. It installs itself and ${drive} appears in File Explorer, with its icon in the taskbar’s corner.`],
    ],
    done: (drive) => `Find ${drive} in File Explorer’s side pane.`,
    already: 'Open the new <b>Connect Drive.exe</b>: it replaces the installed one.',
    noAsk: 'Open the download again, or click:', connect: 'Connect this PC', other: 'mac', otherLabel: 'Mac',
  },
};

async function getMacDialog(which = onWindows ? 'windows' : 'mac') {
  const A = APPS[which];
  let setup = null;      // one-time code for step 3, made when the dialog opens
  let devices = [];
  let known = null;      // device ids when the dialog opened: a new one means this Mac just connected
  let connected = null;  // that new device
  let dmg = null;        // {version, size} of the download, or false when there is none
  let watch = null;
  const load = async () => {
    devices = (await api('devices')).devices;
    known ??= new Set(devices.map((d) => d.id));
    connected = devices.find((d) => !known.has(d.id) && d.kind !== 'browser') ?? connected;
    if (dmg === null) {
      const r = await fetch(A.download(pcArch), { method: 'HEAD' });
      dmg = r.ok ? { version: r.headers.get('x-app-version'), size: Number(r.headers.get('content-length')) || 0 } : false;
    }
    if (dmg && !setup) setup = await api('setup-code', {});
  };
  const draw = () => {
    const step = (n, title, body, done) => `<div style="display:flex;gap:14px"><div class="avatar sm" aria-hidden="true"${done ? ' style="background:#1E8E4E;color:#fff"' : ''}>${done ? '✓' : n}</div><div style="flex:1;display:flex;flex-direction:column;gap:8px"><b>${title}</b>${body}</div></div>`;
    const about = dmg ? [dmg.version && `version ${esc(dmg.version)}`, dmg.size && fmtBytes(dmg.size), A.needs].filter(Boolean).join(' · ') : '';
    const drive = esc(me.drive);
    const [s1, s2, s3] = A.steps(drive);
    const href = A.download(pcArch) + (setup ? `${A.download(pcArch).includes('?') ? '&' : '?'}code=${encodeURIComponent(setup.code)}` : '');
    const altArch = which === 'windows' && dmg
      ? `<span class="hint">For a PC with ${pcArch === 'arm64' ? 'an Intel or AMD' : 'an ARM'} chip: <a href="${A.download(pcArch === 'arm64' ? 'x64' : 'arm64')}${setup ? `&code=${encodeURIComponent(setup.code)}` : ''}" download>download that version</a>.</span>` : '';
    showDialog(`<div class="dlg-head"><div><h2>${A.title}</h2><span class="sub">${drive} ${A.where}</span></div>
<button type="button" class="close" data-close aria-label="Close">×</button></div>
<div class="dlg-body">
${step(1, s1[0], dmg
  ? `<a class="btn primary" style="align-self:flex-start" href="${href}" download>${A.button}</a><span class="hint">${A.file} · ${about}</span>${altArch}`
  : `<span class="hint">${A.missing}</span>`)}
${step(2, s2[0], `<span class="hint">${s2[1]}</span>`)}
${connected
  ? step(3, 'Connected', `<span class="hint">${A.done(drive)}</span>`, true)
  : step(3, s3[0], `<span class="hint">${s3[1]}</span>
  ${dmg && setup ? `<details style="margin-top:4px"><summary class="hint" style="cursor:pointer">Trouble connecting?</summary>
    <div style="display:flex;flex-direction:column;gap:8px;margin-top:8px;padding:10px 12px;border-radius:10px;background:var(--ground)">
      <span class="hint"><b>Already had the app?</b> ${A.already}</span>
      <span class="hint"><b>It didn’t ask?</b> ${A.noAsk}</span>
      <button type="button" class="btn sm" style="align-self:flex-start" data-act="mac-connect">${A.connect}</button>
      <span class="hint"><b>Still nothing?</b> Connect by hand with the drive address <b style="color:var(--ink);user-select:all">${esc(location.origin)}</b> and the code <b style="color:var(--ink);letter-spacing:.08em;user-select:all">${esc(setup.code)}</b> (works once, for 15 minutes).</span>
    </div></details>` : ''}`)}
<span class="hint">Need it for a ${A.otherLabel}? <a href="#" data-act="app-other">Get the ${A.otherLabel} app</a></span>
</div>`);
  };
  dialog.onclick = async (e) => {
    if (e.target.closest('[data-act="app-other"]')) { e.preventDefault(); dialog.close(); getMacDialog(A.other); return; }
    const t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.act === 'mac-connect') {
      if (setup?.link) location.href = setup.link;
    }
  };

  dialog.addEventListener('close', () => { dialog.onclick = null; clearInterval(watch); }, { once: true });
  try { await load(); } catch (e) { oops(e); return; }
  draw();
  // notice the Mac connecting (for up to 15 minutes, the code's life)
  let ticks = 0;
  watch = setInterval(async () => {
    if (connected || ++ticks > 300) return clearInterval(watch);
    try { await load(); if (connected) draw(); } catch { /* try again next tick */ }
  }, 3000);
}

// Your Macs (account menu): the Macs connected with your account; remove a lost one.
async function yourMacsDialog() {
  let devices;
  try { devices = (await api('devices')).devices; } catch (e) { oops(e); return; }
  const draw = () => showDialog(`<div class="dlg-head"><div><h2>Your Macs</h2><span class="sub">Macs connected to ${esc(me.drive)} with your account</span></div>
<button type="button" class="close" data-close aria-label="Close">×</button></div>
<div class="dlg-body">
${devices.length
  ? `<div class="links">${devices.map((d) => `<div class="l"><span><b>${esc(d.name)}</b><br><span class="hint">Connected ${esc(when(d.created_at))} · last seen ${esc(when(d.last_seen))}</span></span>
  <button type="button" class="btn sm danger" data-act="mac-remove" data-id="${esc(d.id)}">Remove</button></div>`).join('')}</div>
  <span class="hint">Lost a Mac or gave it away? Remove it and it can’t reach the drive any more.</span>`
  : '<span class="hint">No Mac is connected yet. Use <b>Get the Mac app</b> in the side menu.</span>'}
</div>`);
  dialog.onclick = async (e) => {
    const t = e.target.closest('button[data-act="mac-remove"]');
    if (!t) return;
    t.disabled = true;
    try {
      await api('devices/revoke', { id: t.dataset.id });
      devices = devices.filter((d) => d.id !== t.dataset.id);
      toast('Mac removed. It can’t reach the drive any more.');
      draw();
    } catch (err) { oops(err); t.disabled = false; }
  };
  dialog.addEventListener('close', () => { dialog.onclick = null; }, { once: true });
  draw();
}

// ---------- uploads ----------

const SKIP = (name) => name === '.DS_Store' || name.startsWith('._') || name === 'Thumbs.db' || name === 'desktop.ini';
let uploadsBox = null;

function putWithProgress(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', url);
    if (file.type) xhr.setRequestHeader('content-type', file.type);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onload = () => (xhr.status < 300 ? resolve() : reject(new Error(`upload failed (${xhr.status})`)));
    xhr.onerror = () => reject(new Error('upload failed: network or storage settings'));
    xhr.send(file);
  });
}

async function uploadFiles(fileList) {
  const prefix = listing?.prefix;
  if (prefix == null) { toast('Open a folder first, then upload.', { error: true }); return; }
  const files = [...fileList].filter((f) => !SKIP(f.name));
  if (!files.length) return;
  if (!uploadsBox) {
    uploadsBox = document.createElement('div');
    uploadsBox.className = 'card uploads';
    uploadsBox.setAttribute('role', 'status');
    document.body.append(uploadsBox);
  }
  let done = 0;
  for (const file of files) {
    const row = document.createElement('div');
    row.className = 'u';
    row.innerHTML = `<div class="row"><span class="n">${esc(file.name)}</span><span class="p">waiting</span></div><div class="bar"><div style="width:0%"></div></div>`;
    uploadsBox.append(row);
    const pct = row.querySelector('.p');
    const fill = row.querySelector('.bar > div');
    try {
      const path = prefix + file.name;
      const link = await api('upload-url', { path });
      await putWithProgress(link.url, file, (f) => { pct.textContent = `${Math.round(f * 100)}%`; fill.style.width = `${f * 100}%`; });
      pct.textContent = 'saving';
      await api('commit', { path, uploadId: link.uploadId });
      pct.textContent = 'done';
      fill.style.width = '100%';
      done++;
    } catch (e) {
      pct.textContent = 'failed';
      fill.style.background = 'var(--danger)';
      oops(e);
    }
  }
  setTimeout(() => { uploadsBox?.remove(); uploadsBox = null; }, 2500);
  if (done) {
    toast(`${done} ${done === 1 ? 'file' : 'files'} uploaded.`);
    if (listing?.prefix === prefix && location.hash.startsWith('#/files/')) route();
    refreshSide();
  }
}

$('#picker').addEventListener('change', (e) => { uploadFiles(e.target.files); e.target.value = ''; });

let dragDepth = 0;
const hasFiles = (e) => [...(e.dataTransfer?.types ?? [])].includes('Files');
window.addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; document.body.classList.add('dragging'); } });
window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dragging'); } });
window.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
window.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  document.body.classList.remove('dragging');
  const items = [...(e.dataTransfer.items ?? [])];
  if (items.some((i) => i.webkitGetAsEntry?.()?.isDirectory)) toast('Folders can’t be dropped yet: open the folder and drop the files inside.', { error: true });
  uploadFiles([...e.dataTransfer.files].filter((f, i) => !items[i]?.webkitGetAsEntry?.()?.isDirectory));
});

// ---------- clicks ----------

document.addEventListener('click', async (e) => {
  const t = e.target.closest('[data-act]');
  if (menuEl && !e.target.closest('.menu') && t?.dataset.act !== 'menu') closeMenu();
  if (!t) return;
  const { act, path } = t.dataset;
  if (act === 'menu') { menuEl?.opener === t ? closeMenu() : openMenu(t); return; }
  if (t.closest('.menu')) closeMenu();
  switch (act) {
    case 'open': openOnMac(path); break;
    case 'download': download(path); break;
    case 'download-version': download(path, t.dataset.version); break;
    case 'versions': versionsDialog(path); break;
    case 'share': shareDialog(path); break;
    case 'delete': moveToTrash(path); break;
    case 'upload': $('#picker').click(); break;
    case 'newfolder': newFolderDialog(); break;
    case 'getmac': getMacDialog(); break;
    case 'your-macs': yourMacsDialog(); break;
    case 'dismiss': dismissed.add(Number(t.dataset.id)); localStorage.setItem('cxd.dismissed', JSON.stringify([...dismissed])); t.closest('.banner').remove(); break;
    case 'remeasure': t.disabled = true; usagePage(true).catch(oops); break;
    case 'signout': api('signout', {}).catch(() => {}); localStorage.removeItem(TOKEN_KEY); me = null; showSignIn(); break;
    case 'scheme': case 'settings-save': case 'logo-pick': case 'logo-remove': case 'person-toggle':
    case 'person-remove': case 'copy-key': case 'key-done': case 'admin-mac-remove':
      settingsAction(act, t); break;
    case 'restore':
    case 'restore-trash':
      t.disabled = true;
      try {
        await api('restore', { path, versionId: t.dataset.version });
        toast(act === 'restore' ? 'Version restored. The file it replaced is kept as a version.' : `${baseName(path)} is back in ${folderLabel(path)}.`);
        if (dialog.open) dialog.close();
        route();
        refreshSide();
      } catch (err) { oops(err); t.disabled = false; }
      break;
  }
});
document.addEventListener('submit', (e) => {
  if (!e.target.matches('[data-act="search"]')) return;
  e.preventDefault();
  const q = $('#q').value.trim();
  location.hash = q ? `#/search?q=${encodeURIComponent(q)}` : '#/files/';
});
window.addEventListener('scroll', closeMenu, true);
window.addEventListener('resize', closeMenu);
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeMenu(); });

// ---------- sign-in and routing ----------

// "Open the web app" from the Mac app: #/signin?code=… (after the #, so it never reaches the server's
// logs) is traded once for a browser key of this person's own. Runs before start().
let signinNote = '';
async function signInFromMac() {
  const m = location.hash.match(/^#\/signin\?code=([A-Za-z0-9]{32})$/);
  if (!m) return;
  history.replaceState(null, '', '#/files/');
  const current = localStorage.getItem(TOKEN_KEY);
  try {
    const r = await fetch('/api/v1/web-signin/redeem', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(current ? { authorization: `Bearer ${current}` } : {}) },
      body: JSON.stringify({ code: m[1] }),
    });
    if (!r.ok) { signinNote = 'That link from the Mac app has expired. In the Mac app, choose Open the web app again.'; return; }
    const got = await r.json();
    if (got.token) localStorage.setItem(TOKEN_KEY, got.token);
  } catch { signinNote = 'Couldn’t sign in from the Mac app. Try Open the web app again.'; }
}

function showSignIn(message = signinNote) {
  closeMenu();
  if (dialog.open) dialog.close();
  document.title = 'Sign in';
  app.innerHTML = `<div class="signin"><form class="card" id="signin">
<div class="brand" style="padding:0">${brandMark()}<b>${esc(brand?.name ?? 'Company drive')}</b></div>
<h1 style="font-size:22px;margin:0">Sign in</h1>
<label class="field">Access key<input id="token" type="password" autocomplete="current-password" required></label>
${message ? `<p class="err">${esc(message)}</p>` : ''}
<button type="submit" class="btn primary">Sign in</button>
<p class="hint" style="margin:0">Your admin gives you an access key until sign-in with your work email is set up.</p></form></div>`;
  $('#token').focus();
  $('#signin').addEventListener('submit', async (e) => {
    e.preventDefault();
    localStorage.setItem(TOKEN_KEY, $('#token').value.trim());
    try { await start(); } catch { showSignIn('That key didn’t work.'); }
  });
}

async function route() {
  closeMenu();
  if (!me) return;
  const h = location.hash || '#/files/';
  if (h !== '#/settings') leaveSettings();
  try {
    if (h.startsWith('#/files/')) {
      const prefix = h.slice('#/files/'.length).split('/').map(decodeURIComponent).join('/');
      document.title = `${prefix ? baseName(prefix) : 'Files'} · ${me.drive}`;
      await filesPage(prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix);
    } else if (h.startsWith('#/search?q=')) {
      document.title = `Search · ${me.drive}`;
      await searchPage(currentQuery());
    } else if (h === '#/changes') { document.title = `Recent changes · ${me.drive}`; await changesPage(); }
    else if (h === '#/trash') { document.title = `Trash · ${me.drive}`; await trashPage(); }
    else if (h === '#/usage') { document.title = `Usage and cost · ${me.drive}`; await usagePage(); }
    else if (h === '#/settings' && me.admin) { document.title = `Settings · ${me.drive}`; await settingsPage(); }
    else if (h === '#/mac') { history.replaceState(null, '', '#/files/'); await route(); getMacDialog(); } // from the Mac app's "Get It"
    else location.hash = '#/files/';
  } catch (e) { oops(e); }
}

async function start() {
  const res = await fetch('/api/v1/me', { headers: localStorage.getItem(TOKEN_KEY) ? { authorization: `Bearer ${localStorage.getItem(TOKEN_KEY)}` } : {} });
  if (res.status === 401) {
    const hadKey = Boolean(localStorage.getItem(TOKEN_KEY));
    localStorage.removeItem(TOKEN_KEY);
    if (hadKey) throw new Error('bad key');
    showSignIn();
    return;
  }
  me = await res.json();
  await refreshSide();
  await route();
}

window.addEventListener('hashchange', route);
await loadBrand();
await signInFromMac();
start().catch(() => showSignIn('That key didn’t work. Try again.'));

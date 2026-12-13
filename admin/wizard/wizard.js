// The setup wizard's page. Talks only to the local setup server (server.mjs), which does the work.
const app = document.getElementById('app');
const TOKEN = location.hash.slice(1);

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function api(path, body) {
  const res = await fetch(`/api/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'x-setup-token': TOKEN, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? `Something went wrong (${res.status}).`);
  return data;
}

const state = {
  screen: 'signin', // signin → storage → key → drive → run
  provider: 'r2',
  r2Way: 'token', // token: the wizard makes the key; r2key: a key made in the R2 dashboard
  cloudflare: null,
  keyFromFile: false,
  inspection: null,
  error: '',
  busy: false,
  driveName: 'Company Drive',
  email: '',
  bucket: '',
  worker: '',
  progress: null,
  drives: null, // drives already on the Cloudflare account (null: not looked yet)
  version: null, // the version this wizard brings
};

const ALL_SCREENS = [['signin', 'Sign in'], ['storage', 'Storage'], ['key', 'Key'], ['drive', 'Your drive'], ['run', 'Set up']];
// R2 with a token sign-in that makes keys: the sign-in makes the drive's key, so there is no Key screen.
const autoR2Key = () => state.provider === 'r2' && state.cloudflare?.method === 'token' && Boolean(state.cloudflare.canMakeR2Keys);
const screenList = () => ALL_SCREENS.filter(([id]) => id !== 'key' || !autoR2Key());
const slug = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'drive';

function stepper() {
  const SCREENS = screenList();
  const i = SCREENS.findIndex(([id]) => id === state.screen);
  return `<ol class="stepper" aria-label="Setup steps">${SCREENS.map(([id, label], n) =>
    `<li class="${n < i ? 'done' : n === i ? 'now' : ''}"${n === i ? ' aria-current="step"' : ''}>${n + 1}. ${label}</li>`).join('')}</ol>`;
}

const errorLine = () => (state.error ? `<p class="err" id="formError" role="alert">${esc(state.error)}</p>` : '');

function cloudflareLine() {
  const c = state.cloudflare;
  if (!c) return '<p class="hint">Checking your Cloudflare sign-in…</p>';
  if (c.loggedIn) {
    // the account the drive will be made on: impossible to miss
    return `<div class="account"><span class="hint">Signed in to</span><b>${esc(c.accountName || c.email || 'your Cloudflare account')}</b>
    <span class="hint">Drives run on this account, on Cloudflare’s free tier.</span></div>`;
  }
  return tokenSignIn(c);
}

// Sign-in with an API token the person makes on their own Cloudflare account (the setup app). The link opens
// Cloudflare's token page with the drive's permissions filled in.
function tokenSignIn(c) {
  if (c.accounts?.length) {
    return `<div class="result warn"><div><b>This token reaches ${c.accounts.length} Cloudflare accounts.</b> Which one should the drive run on?
      <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:10px">${c.accounts.map((a) =>
        `<button type="button" class="btn sm" data-account="${esc(a.id)}"${state.busy ? ' disabled' : ''}>${esc(a.name)}</button>`).join('')}</div></div></div>`;
  }
  const r2 = Boolean(c.tokenUrlR2);
  return `<div style="display:flex;flex-direction:column;gap:12px">
    <ol class="steps-done">
      <li><a href="${esc(r2 ? c.tokenUrlR2 : c.tokenUrl)}" target="_blank" rel="noopener">Open Cloudflare’s token page</a>. The permissions the drive needs are already filled in${r2 ? ', including <b>API Tokens: Edit</b>: if the files go on Cloudflare R2, setup makes the drive’s own key for its bucket' : ''}.</li>
      <li>Under <b>Token expiration</b>, choose <b>7 days</b>: setup needs it for a few minutes. Then choose <b>Continue to summary</b> and <b>Create Token</b>.</li>
      <li>Copy the token and paste it here.</li>
    </ol>
    <label class="field">Cloudflare API token<input id="cfToken" type="password" autocomplete="off" spellcheck="false" class="secret"></label>
    <p class="hint" style="margin:0">The token stays on this computer, in memory, and goes only to Cloudflare. It is never saved. You can delete it in Cloudflare when setup is done.</p>
  </div>`;
}

// 1 when a is newer than b, -1 when older, 0 when the same
const cmpVersion = (a, b) => {
  const pa = String(a).split('.').map(Number), pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) > (pb[i] || 0) ? 1 : -1;
  return 0;
};

// After sign-in, when the account already has drives: manage them (update, new access key) or set up another.
// Not part of the setup stepper: setting up a new drive starts it.
function homeScreen() {
  const c = state.cloudflare;
  const drives = state.drives ?? [];
  const row = (d) => {
    const older = d.version === 'older' || (d.version && cmpVersion(d.version, state.version) < 0);
    const newer = d.version && d.version !== 'older' && cmpVersion(d.version, state.version) > 0;
    const status = !d.version
      ? '<span class="pill">Couldn’t reach it</span>'
      : older
        ? `<span class="pill warn">Update available${d.version !== 'older' ? `: ${esc(d.version)} → ${esc(state.version)}` : ` to ${esc(state.version)}`}</span>`
        : newer ? `<span class="pill">Version ${esc(d.version)}, newer than this tool</span>` : `<span class="pill ok">✓ Up to date · ${esc(d.version)}</span>`;
    const update = older
      ? `<button type="button" class="btn sm primary" data-update="${esc(d.worker)}"${state.busy ? ' disabled' : ''}>Update</button>` : '';
    const newKey = c?.method === 'token' && d.version
      ? `<button type="button" class="btn sm" data-newkey="${esc(d.worker)}" data-name="${esc(d.name)}"${state.busy ? ' disabled' : ''}>New access key</button>` : '';
    const where = d.url ? `<a href="${esc(d.url)}" target="_blank" rel="noopener">${esc(d.url.replace('https://', ''))}</a>` : esc(d.worker);
    return `<li style="display:flex;flex-wrap:wrap;align-items:center;gap:10px 12px;padding:14px 0;border-top:1px solid var(--line, #e5e7eb)">
      <div style="flex:1 1 260px;min-width:0;display:flex;flex-direction:column;gap:4px"><b style="font-size:16px">${esc(d.name)}</b>
        <span class="hint" style="margin:0">${where} · ${esc(d.storage)}</span><span>${status}</span></div>
      <div style="display:flex;gap:8px">${newKey}${update}</div></li>`;
  };
  return `<div class="card pad" style="margin-bottom:16px">
  <h2>Your drives</h2>
  ${cloudflareLine()}
  <ul style="list-style:none;margin:0;padding:0">${drives.map(row).join('')}</ul>
  <p class="hint" style="margin:10px 0 0">An update puts this tool’s version (${esc(state.version || '')}) online and keeps the files, the people and their keys. Members don’t need to do anything.${c?.method === 'token' ? ' Lost the owner’s access key? Make a new one.' : ''}</p>
  ${errorLine()}
  <div class="row-end"><button type="button" class="btn" data-act="cf-signout"${state.busy ? ' disabled' : ''}>Use another account</button></div>
</div>
<div class="card pad">
  <h2>Set up another drive</h2>
  <p>A new drive with its own name, storage and people, on the same Cloudflare account.</p>
  <div class="row-end"><button type="button" class="btn primary" data-act="new-drive"${state.busy ? ' disabled' : ''}>Set up a new drive</button></div>
</div>`;
}

async function loadDrives() {
  if (!state.cloudflare?.loggedIn) return;
  try {
    const d = await api('drives');
    state.drives = d.drives;
    state.version = d.version;
  } catch (e) {
    state.drives = [];
    state.error = e.message;
  }
  render();
}

function storageScreen() {
  const choice = (id, title, body, disabled) => `<button type="button" class="choice" role="radio" aria-checked="${state.provider === id}" data-provider="${id}"${disabled ? ' disabled' : ''}>
    <span class="radio" aria-hidden="true"></span><span class="txt"><b>${title}</b><span>${body}</span></span></button>`;
  return `<div class="card pad">
  <h2>Where should the files live?</h2>
  <p>Everything else (the drive, its web page, its database) runs on Cloudflare’s free tier. You pay only for the files you store.</p>
  <div role="radiogroup" aria-label="Storage" style="display:flex;flex-direction:column;gap:10px">
    ${choice('r2', 'Cloudflare R2', '$15 per TB a month, first 10 GB free. Downloads always free. Good when the team downloads the same big files over and over.')}
    ${choice('b2', 'Backblaze B2', '$6.95 per TB a month, first 10 GB free. Downloads free up to 3× what you store each month. Good for lots of data, like video. Needs a Backblaze account: you can make one, free, on the next steps.')}
  </div>
  ${errorLine()}
  <div class="row-end"><button type="button" class="btn" data-act="back-signin">Back</button><button type="button" class="btn primary" data-act="storage-continue"${state.busy ? ' disabled' : ''}>Continue</button></div>
</div>`;
}

// A token sign-in for R2 must be able to make the drive's R2 key (the token link includes that permission).
const r2NoKeys = () => state.provider === 'r2' && state.cloudflare?.method === 'token' && !state.cloudflare.canMakeR2Keys;
const R2_NO_KEYS = 'Your Cloudflare token can’t make the drive’s R2 key. Go back, choose “Use another account” and make a new token with the link: it adds API Tokens: Edit. Or choose Backblaze B2.';

// First screen: sign in to the Cloudflare account the drive runs on.

function signinScreen() {
  const c = state.cloudflare;
  const byToken = c?.method === 'token';
  const ready = c?.loggedIn;
  const canContinue = ready || (byToken && !c.accounts?.length);
  return `<div class="card pad">
  <h2>${ready ? 'Your Cloudflare account' : 'Sign in to your Cloudflare account'}</h2>
  ${ready ? '' : '<p>The drive runs on your own Cloudflare account, on its free tier. No account yet? <a href="https://dash.cloudflare.com/sign-up" target="_blank" rel="noopener">Create one for free</a>.</p>'}
  ${ready || !byToken ? cloudflareLine() : tokenSignIn(c)}
  ${errorLine()}
  <div class="row-end">${ready ? `<button type="button" class="btn" data-act="cf-signout"${state.busy ? ' disabled' : ''}>Use another account</button>` : ''}<button type="button" class="btn primary" data-act="signin-continue"${canContinue && !state.busy ? '' : ' disabled'}>${state.busy ? 'Checking…' : 'Continue'}</button></div>
</div>`;
}

function inspectionResult(i) {
  if (!i) return '';
  const where = i.provider === 'r2' ? 'Cloudflare' : 'Backblaze';
  if (i.kind === 'full' && i.viaSignIn) {
    return `<div class="result ok"><div><b>Ready.</b> I’ll create the private bucket for the drive and a key that can reach only that bucket. The key belongs to your Cloudflare account.</div></div>`;
  }
  if (i.kind === 'full') {
    return `<div class="result ok"><div><b>${i.provider === 'r2' ? 'This token can make keys.' : 'Full-access key.'}</b> I’ll create a private bucket for the drive and a new key that can reach only that bucket.
      The drive never keeps ${i.provider === 'r2' ? 'this token' : 'this key'}: when setup is done, you delete it in ${where}.${i.region ? `<br><span class="hint" style="color:inherit">Region ${esc(i.region)}.</span>` : ''}</div></div>`;
  }
  if (i.kind === 'broad') {
    return `<div class="result warn"><div><b>This key reaches every bucket on the account.</b> It works, and I’ll set the drive’s bucket up with it.
      A key limited to the drive’s bucket would be safer: if the drive’s key ever leaked, your other buckets would stay out of reach.</div></div>`;
  }
  if (i.provider === 'r2' && i.kind === 'bucket') {
    return `<div class="result ok"><div><b>Key limited to the bucket “${esc(i.bucket.name)}”.</b> It can read, save and delete files there. The drive will use it as it is, and I’ll set the bucket’s cleanup rules and upload permission with your Cloudflare sign-in.</div></div>`;
  }
  if (i.kind === 'bucket') {
    const st = i.bucketState;
    const problems = [];
    if (!st.private) problems.push('The bucket is public: anyone could read its files.');
    if (st.missingRules.length) problems.push('The bucket has no cleanup rules, so deleted and replaced files would be kept and billed forever.');
    return `<div class="result ${problems.length ? 'warn' : 'ok'}"><div><b>Key limited to the bucket “${esc(i.bucket.name)}”.</b> The drive will use it as it is.
      ${problems.length ? `<ul>${problems.map((p) => `<li>${esc(p)}</li>`).join('')}</ul>${i.canFixBucket ? 'This key may change the bucket, so setup will fix this.' : 'Setup will show you how to fix this in the Backblaze console, or paste a full-access key and I’ll do it.'}` : ''}</div></div>`;
  }
  return `<div class="result bad"><div><b>This key can’t be used for the drive.</b><ul>${i.missing.map((m) => `<li>${esc(m)}</li>`).join('')}</ul></div></div>`;
}

function r2KeyScreen() {
  const i = state.inspection;
  const way = (id, title, body) => `<button type="button" class="choice" role="radio" aria-checked="${state.r2Way === id}" data-r2way="${id}">
    <span class="radio" aria-hidden="true"></span><span class="txt"><b>${title}</b><span>${body}</span></span></button>`;
  const c = state.cloudflare;
  const viaSignIn = c?.method === 'token';
  const fields = state.r2Way === 'token' && viaSignIn
    ? `<p class="hint">${c.canMakeR2Keys ? 'Nothing to paste: your Cloudflare sign-in makes the key.' : 'Your Cloudflare sign-in can’t make keys. Go back and sign in with the token link for R2, or use an R2 key you made.'}</p>`
    : state.r2Way === 'token'
    ? `<ol class="steps-done"><li>Open <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener">API Tokens</a> in Cloudflare and choose <b>Create Token</b>.</li>
        <li>Next to <b>Create Additional Tokens</b>, choose <b>Use template</b>, then <b>Continue to summary</b> and <b>Create Token</b>.</li><li>Copy the token and paste it here.</li></ol>
       <label class="field">API token<input id="apiToken" type="password" autocomplete="off" spellcheck="false" class="secret"></label>`
    : `<ol class="steps-done"><li>In Cloudflare, open <b>R2</b> and create a bucket for the drive.</li>
        <li>Open <b>Manage API tokens</b>, create a token with <b>Object Read &amp; Write</b>, and apply it to that bucket only.</li><li>Paste its Access Key ID and Secret Access Key here.</li></ol>
       ${state.r2KeyFromFile ? '<div class="info">An R2 key was loaded from the file given to the setup command. It isn’t shown here.</div>' : `
       <label class="field">Access Key ID<input id="keyId" autocomplete="off" spellcheck="false" class="secret"></label>
       <label class="field">Secret Access Key<input id="appKey" type="password" autocomplete="off" spellcheck="false" class="secret"></label>`}
       <label class="field">Bucket name<input id="r2bucket" autocomplete="off" spellcheck="false"><span class="hint">The bucket the key is for.</span></label>`;
  return `<div class="card pad">
  <h2>${viaSignIn ? 'The key for the drive’s bucket' : 'Give the wizard a Cloudflare key'}</h2>
  <p>The drive needs a key for its bucket. Choose how to make it:</p>
  ${i ? '' : `<div role="radiogroup" aria-label="Kind of key" style="display:flex;flex-direction:column;gap:10px">
    ${way('token', 'Easiest: let the wizard make it', viaSignIn ? 'I’ll make the bucket and a key that can reach only that bucket, with your Cloudflare sign-in.' : 'Paste a token that can create keys. I’ll make the bucket and a key limited to it, and you delete the token afterwards.')}
    ${way('r2key', 'Most careful: use an R2 key you made', 'A key limited to one bucket, made in the R2 dashboard. The drive uses it as it is.')}
  </div>${fields}${state.r2Way === 'token' && viaSignIn ? '' : '<p class="hint">The key stays on this computer and goes only to Cloudflare. It is never saved.</p>'}`}
  ${inspectionResult(i)}
  ${errorLine()}
  <div class="row-end">
    <button type="button" class="btn" data-act="back-storage">Back</button>
    ${i && i.kind !== 'unusable'
      ? `<button type="button" class="btn" data-act="other-key">${i.viaSignIn ? 'Choose again' : 'Use a different key'}</button><button type="button" class="btn primary" data-act="to-drive">Continue</button>`
      : `${i ? '<button type="button" class="btn" data-act="other-key">Use a different key</button>' : ''}${i ? '' : `<button type="button" class="btn primary" data-act="check-key"${state.busy || (state.r2Way === 'token' && viaSignIn && !c.canMakeR2Keys) ? ' disabled' : ''}>${state.busy ? 'Checking…' : state.r2Way === 'token' && viaSignIn ? 'Continue' : 'Check the key'}</button>`}`}
  </div>
</div>`;
}

function keyScreen() {
  if (state.provider === 'r2') return r2KeyScreen();
  const i = state.inspection;
  return `<div class="card pad">
  <h2>Paste a Backblaze key</h2>
  <p>No Backblaze account yet? <a href="https://www.backblaze.com/sign-up/cloud-storage" target="_blank" rel="noopener">Create one for free</a> (B2 Cloud Storage), then come back here.</p>
  <p>In Backblaze, open <b>Application Keys</b> and choose <b>Add a New Application Key</b>. Either kind works:</p>
  <ul class="steps-done">
    <li><b>Easiest:</b> a key for all buckets. I’ll make the bucket and a limited key, and you delete this one afterwards.</li>
    <li><b>Most careful:</b> a key limited to one private bucket, with read and write access. The drive uses it as it is.</li>
  </ul>
  ${state.keyFromFile ? `<div class="info">A key was loaded from the file given to the setup command. It isn’t shown here.</div>` : `
  <label class="field">keyID<input id="keyId" autocomplete="off" spellcheck="false" class="secret"></label>
  <label class="field">applicationKey<input id="appKey" type="password" autocomplete="off" spellcheck="false" class="secret"></label>
  <p class="hint">The key stays on this computer and goes only to Backblaze. It is never saved.</p>`}
  ${inspectionResult(i)}
  ${errorLine()}
  <div class="row-end">
    <button type="button" class="btn" data-act="back-storage">Back</button>
    ${i && i.kind !== 'unusable'
      ? `<button type="button" class="btn" data-act="other-key">Use a different key</button><button type="button" class="btn primary" data-act="to-drive">Continue</button>`
      : `${i ? '<button type="button" class="btn" data-act="other-key">Use a different key</button>' : ''}<button type="button" class="btn primary" data-act="check-key"${state.busy ? ' disabled' : ''}>${state.busy ? 'Checking…' : 'Check the key'}</button>`}
  </div>
</div>`;
}

function driveScreen() {
  const i = state.inspection;
  const full = i.kind === 'full' || (i.kind === 'broad' && !i.bucket && !i.bucketMissing);
  const r2 = i.provider === 'r2';
  return `<div class="card pad">
  <h2>Your drive</h2>
  <label class="field">Drive name<input id="driveName" value="${esc(state.driveName)}" maxlength="60"><span class="hint">What people see in Finder and on the web page.</span></label>
  <label class="field">Your work email<input id="email" type="email" value="${esc(state.email)}" autocomplete="email"><span class="hint">You’ll be the drive’s first person. You get an access key at the end.</span></label>
  <label class="field">Web address<span class="suffix"><input id="worker" value="${esc(state.workerTouched ? state.worker : slug(state.driveName))}" maxlength="40" spellcheck="false"><span>.workers.dev</span></span></label>
  ${full ? `<label class="field">Bucket name<input id="bucket" value="${esc(state.bucketTouched ? state.bucket : bucketFor(state.driveName))}" maxlength="63" spellcheck="false"><span class="hint">${r2 ? 'Only needs to be unique in your Cloudflare account.' : 'Bucket names are shared by everyone on Backblaze, so it ends with a few random letters.'}</span></label>` : ''}
  <div class="info">Setup creates ${full ? `a private bucket${i.kind === 'full' ? ', a key limited to it' : ''}, ` : ''}a database and the drive itself, then saves a test file to check everything works. It takes about a minute.</div>
  ${errorLine()}
  <div class="row-end"><button type="button" class="btn" data-act="back-key">Back</button><button type="button" class="btn primary" data-act="run"${state.busy ? ' disabled' : ''}>Set it up</button></div>
</div>`;
}

function fixBlock(fix) {
  if (!fix) return '';
  const text = JSON.stringify(fix.rules, null, 2);
  return `<pre class="fix">${esc(text)}</pre><div><button type="button" class="btn sm" data-copy="${esc(text)}">Copy</button></div>`;
}

function runScreen() {
  const p = state.progress ?? { steps: [] };
  const icon = { done: '✓', failed: '!', action: '!' };
  const list = `<ol class="progress">${p.steps.map((s) => `<li class="${s.status}"><span class="ic" aria-hidden="true">${icon[s.status] ?? ''}</span>
    <div class="what"><b>${esc(s.label)}</b><span class="sr">${s.status === 'done' ? 'done' : s.status === 'running' ? 'in progress' : s.status === 'failed' ? 'failed' : s.status === 'action' ? 'needs you' : 'waiting'}</span>${s.detail ? `<span>${esc(s.detail)}</span>` : ''}${fixBlock(s.fix)}</div></li>`).join('')}</ol>`;
  if (p.update) {
    if (!p.done) return `<div class="card pad"><h2>Updating…</h2><p>Keep this window open. It takes about a minute, and the drive stays online.</p>${list}</div>`;
    if (p.failed) return `<div class="card pad"><h2>Update stopped</h2><p>The drive keeps running the version it had, or the new one if it got that far. Running the update again is safe.</p>${list}
      <div class="row-end"><button type="button" class="btn primary" data-act="back-drives">Back</button></div></div>`;
    return `<div class="card pad"><h2>${esc(p.result.name)} is updated</h2>
      <p>It runs version ${esc(p.result.version)} now. Files, people and keys are as they were, and the Mac apps carry on by themselves.</p>
      <ol class="steps-done"><li><a href="${esc(p.result.url)}" target="_blank" rel="noopener">Open ${esc(p.result.url.replace('https://', ''))}</a></li>${p.result.tokenSignIn ? tokenDone() : ''}</ol>
      <details><summary class="hint">What was done</summary>${list}</details>
      <div class="row-end"><button type="button" class="btn" data-act="back-drives">Done</button></div></div>`;
  }
  if (!p.done) return `<div class="card pad"><h2>Setting up…</h2><p>Keep this page open. It takes about a minute.</p>${list}</div>`;
  if (p.failed) {
    return `<div class="card pad"><h2>Setup stopped</h2><p>Nothing is lost: what was made is kept, and running setup again carries on from there. For safety the key was forgotten, so paste it again.</p>${list}
      <div class="row-end"><button type="button" class="btn primary" data-act="again">Try again</button></div></div>`;
  }
  const r = p.result;
  const needs = p.steps.filter((s) => s.status === 'action');
  return `<div class="card pad">
  <h2>${esc(state.driveName)} is ready</h2>
  ${needs.length ? `<div class="result warn"><div><b>${needs.length === 1 ? 'One thing needs' : 'Some things need'} you in the Backblaze console:</b> see the orange step${needs.length === 1 ? '' : 's'} below.</div></div>` : ''}
  <label class="field">Your access key<span class="copyrow"><input readonly value="${esc(r.adminKey)}" class="secret" aria-label="Your access key"><button type="button" class="btn" data-copy="${esc(r.adminKey)}">Copy</button><button type="button" class="btn" data-act="download-key">Download</button></span>
    <span class="hint">Save it in your password manager now: it’s shown only once. Sign in to the drive with it.</span></label>
  <ol class="steps-done">
    <li><a href="${esc(r.url)}" target="_blank" rel="noopener">Open ${esc(r.url.replace('https://', ''))}</a> and sign in with your access key.</li>
    ${r.full && r.provider === 'r2' && !r.tokenSignIn ? `<li><b>Delete the token you pasted:</b> in Cloudflare, <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener">API Tokens</a>. The drive has its own limited key now.</li>` : ''}
    ${r.full && r.provider !== 'r2' ? `<li><b>Delete the key you pasted:</b> in Backblaze, <a href="https://secure.backblaze.com/app_keys.htm" target="_blank" rel="noopener">Application Keys</a>. The drive has its own limited key now.${r.fromFile ? ' Delete the file you loaded it from too.' : ''}</li>` : ''}
    <li>On each Mac: on the drive’s page, choose <b>Get the Mac app</b>.</li>
    ${r.tokenSignIn ? tokenDone() : ''}
  </ol>
  <details><summary class="hint">What was done</summary>${list}</details>
</div>`;
}

// The finished page shows the access key once: leaving it asks first.
const shownKey = () => (state.screen === 'newkey' ? (state.newKey?.result && { ...state.newKey.result, name: state.newKey.name })
  : state.screen === 'run' && state.progress?.done && !state.progress.failed && !state.progress.update && state.progress.result?.adminKey
    ? { ...state.progress.result, name: state.driveName } : null);
const keyOnScreen = () => Boolean(shownKey()?.adminKey);
window.addEventListener('beforeunload', (e) => {
  if (!keyOnScreen()) return;
  e.preventDefault();
  e.returnValue = ''; // the browser shows its own "Leave site?" message
});

// The access key as a text file named after the drive.
function downloadKey() {
  const r = shownKey();
  const name = r.name || 'Company Drive';
  const text = [
    `${name}: access key`,
    '',
    `Drive:      ${r.url}`,
    `Access key: ${r.adminKey}`,
    `Made:       ${new Date().toLocaleString()}`,
    '',
    'Sign in to the drive with this key. Keep it secret: anyone with it can open the drive as you.',
    'Put it in your password manager, then delete this file.',
    '',
  ].join('\n');
  const file = `${name.replace(/[\\/:*?"<>|]+/g, ' ').replace(/\s+/g, ' ').trim() || 'Company Drive'} access key.txt`;
  const a = Object.assign(document.createElement('a'), { href: URL.createObjectURL(new Blob([text], { type: 'text/plain' })), download: file });
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// A new owner key for an existing drive whose key was lost (the old key can't be shown again).
function newKeyScreen() {
  const k = state.newKey;
  if (k.result) {
    const r = k.result;
    return `<div class="card pad">
  <h2>${esc(k.name)} has a new access key</h2>
  <label class="field">Your access key<span class="copyrow"><input readonly value="${esc(r.adminKey)}" class="secret" aria-label="Your access key"><button type="button" class="btn" data-copy="${esc(r.adminKey)}">Copy</button><button type="button" class="btn" data-act="download-key">Download</button></span>
    <span class="hint">Save it in your password manager now: it’s shown only once. The old key no longer works.</span></label>
  <ol class="steps-done">
    <li><a href="${esc(r.url)}" target="_blank" rel="noopener">Open ${esc(r.url.replace('https://', ''))}</a> and sign in with the new key.</li>
    <li>Your Macs and the people you added keep working: their keys didn’t change.</li>
    ${tokenDone()}
  </ol>
  <div class="row-end"><button type="button" class="btn primary" data-act="newkey-done">Done</button></div>
</div>`;
  }
  return `<div class="card pad">
  <h2>A new access key for ${esc(k.name)}</h2>
  <p>A key can’t be shown again, so setup makes a new one. The old key stops working. Your Macs and the people you added keep working: their keys don’t change.</p>
  <label class="field">Owner’s work email<input id="ownerEmail" type="email" autocomplete="email" value="${esc(k.email ?? '')}"${k.loading ? ' disabled placeholder="Looking it up…"' : ''}>
    <span class="hint">The key belongs to this person, the drive’s owner.${k.guessed ? ' Found in the drive’s history: check it’s right.' : ''}</span></label>
  ${errorLine()}
  <div class="row-end"><button type="button" class="btn" data-act="back-drives">Back</button><button type="button" class="btn primary" data-act="newkey-make"${state.busy || k.loading ? ' disabled' : ''}>${state.busy ? 'Making the key…' : 'Make a new key'}</button></div>
</div>`;
}

const tokenDone = () => `<li>You can delete the Cloudflare token you pasted: <a href="https://dash.cloudflare.com/profile/api-tokens" target="_blank" rel="noopener">API Tokens</a>. For the next update, make a new one with the same link.</li>`;

function render() {
  const screens = { home: homeScreen, storage: storageScreen, signin: signinScreen, key: keyScreen, drive: driveScreen, run: runScreen, newkey: newKeyScreen };
  const newer = state.newerAdmin
    ? `<div class="account" style="margin:0 0 16px;border-left-color:#B45309"><b>Company Drive Admin ${esc(state.newerAdmin.version)} is available</b>
      <span class="hint">This one puts version ${esc(state.version || '')} online. <a href="${esc(state.newerAdmin.url)}" target="_blank" rel="noopener">Download the new one</a>, close this window and open that one.</span></div>` : '';
  app.innerHTML = `<div style="display:flex;align-items:center;gap:12px"><div class="logo" aria-hidden="true">
    <svg width="18" height="18" viewBox="0 0 32 32"><path d="M22.5 24a5 5 0 0 0 .6-10A7.5 7.5 0 0 0 8.8 13.2 4.5 4.5 0 0 0 9.5 24z" fill="none" stroke="white" stroke-width="2.6" stroke-linejoin="round"/></svg></div>
    <h1>${state.screen === 'home' ? 'Company Drive Admin' : state.screen === 'newkey' ? 'New access key' : state.progress?.update ? 'Update your drive' : 'Set up your drive'}</h1></div>${state.progress?.update || state.screen === 'newkey' || state.screen === 'home' ? '' : stepper()}${newer}${screens[state.screen]()}`;
  const token = document.getElementById('cfToken');
  if (token && state.tokenDraft) token.value = state.tokenDraft; // keep what was pasted; it never leaves this page
  // the fields an error is about get a red border, and the first one the focus
  const bad = state.error ? badFields().map((id) => document.getElementById(id)).filter(Boolean) : [];
  for (const el of bad) {
    el.setAttribute('aria-invalid', 'true');
    el.setAttribute('aria-describedby', 'formError');
  }
  if (bad.length && !state.busy) bad[0].focus();
}

// Which visible fields the current error is about.
function badFields() {
  const e = state.error;
  const visible = (...ids) => ids.filter((id) => document.getElementById(id));
  if (state.screen === 'signin') return visible('cfToken');
  if (state.screen === 'key') return visible('apiToken', 'keyId', 'appKey', 'r2bucket');
  if (state.screen === 'newkey') return visible('ownerEmail');
  if (state.screen === 'drive') {
    if (/email/i.test(e)) return visible('email');
    if (/bucket/i.test(e)) return visible('bucket');
    if (/web address|workers\.dev|isn’t a drive/i.test(e)) return visible('worker');
    if (/name/i.test(e)) return visible('driveName');
  }
  return [];
}

function readDriveFields() {
  for (const id of ['driveName', 'email', 'worker', 'bucket']) {
    const el = document.getElementById(id);
    if (el) state[id] = el.value.trim();
  }
}

async function poll() {
  try {
    state.progress = await api('progress');
  } catch (e) {
    state.error = e.message;
  }
  render();
  if (state.progress && !state.progress.done) setTimeout(poll, 800);
}

app.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && e.target.id === 'cfToken') { e.preventDefault(); document.querySelector('[data-act="signin-continue"]')?.click(); }
  if (e.key === 'Enter' && e.target.id === 'ownerEmail') { e.preventDefault(); document.querySelector('[data-act="newkey-make"]')?.click(); }
});

// The web address and the bucket name follow the drive's name until the person types their own.
// A Backblaze bucket name keeps the random ending the wizard suggested (names are shared by all of Backblaze).
const bucketFor = (name) => {
  const ending = (state.inspection?.suggestedBucket ?? '').match(/-files(-[0-9a-f]{6})?$/)?.[1] ?? '';
  return `${slug(name)}-files${ending}`;
};

app.addEventListener('input', (e) => {
  if (e.target.getAttribute('aria-invalid')) e.target.removeAttribute('aria-invalid');
  if (e.target.id === 'cfToken') state.tokenDraft = e.target.value;
  if (e.target.id === 'driveName') {
    const worker = document.getElementById('worker'), bucket = document.getElementById('bucket');
    if (worker && !state.workerTouched) worker.value = slug(e.target.value);
    if (bucket && !state.bucketTouched) bucket.value = bucketFor(e.target.value);
  }
  if (e.target.id === 'worker') state.workerTouched = true;
  if (e.target.id === 'bucket') state.bucketTouched = true;
});

app.addEventListener('click', async (e) => {
  const copy = e.target.closest('[data-copy]');
  if (copy) {
    await navigator.clipboard.writeText(copy.dataset.copy);
    copy.textContent = 'Copied';
    state.keySaved = true;
    return;
  }
  const nk = e.target.closest('[data-newkey]');
  if (nk && !nk.disabled) {
    state.error = '';
    state.keySaved = false;
    state.newKey = { worker: nk.dataset.newkey, name: nk.dataset.name, email: '', loading: true };
    state.screen = 'newkey';
    render();
    try {
      const o = await api('owner', { worker: state.newKey.worker });
      state.newKey.email = o.email ?? '';
      state.newKey.guessed = Boolean(o.email);
    } catch (err) { state.error = err.message; }
    state.newKey.loading = false;
    return render();
  }
  const way = e.target.closest('[data-r2way]');
  if (way) {
    state.r2Way = way.dataset.r2way;
    return render();
  }
  const choice = e.target.closest('[data-provider]');
  if (choice && !choice.disabled) {
    if (state.provider !== choice.dataset.provider) state.inspection = null;
    state.provider = choice.dataset.provider;
    return render();
  }
  const pick = e.target.closest('[data-account]');
  if (pick && !pick.disabled) {
    state.error = '';
    state.busy = true;
    render();
    try { state.cloudflare = await api('cloudflare/token', { accountId: pick.dataset.account }); } catch (err) { state.error = err.message; }
    state.busy = false;
    if (state.cloudflare?.loggedIn && !state.error) {
      state.drives = null;
      await loadDrives();
      state.screen = state.drives?.length ? 'home' : 'storage';
    }
    return render();
  }
  const upd = e.target.closest('[data-update]');
  if (upd && !upd.disabled) {
    state.error = '';
    state.busy = true;
    render();
    try {
      await api('update', { worker: upd.dataset.update });
      state.screen = 'run';
      state.progress = null;
      poll();
    } catch (err) { state.error = err.message; }
    state.busy = false;
    return render();
  }
  const act = e.target.closest('[data-act]')?.dataset.act;
  if (!act) return;
  state.error = '';
  if (act === 'signin-continue') {
    const field = document.getElementById('cfToken');
    if (field) {
      const token = field.value.trim();
      if (!token) state.error = 'Paste the token Cloudflare showed you.';
      else {
        state.busy = true;
        render();
        try { state.cloudflare = await api('cloudflare/token', { token }); } catch (err) { state.error = err.message; }
        if (state.cloudflare?.loggedIn) state.tokenDraft = '';
        state.busy = false;
        if (state.cloudflare?.loggedIn && !state.error) {
          // drives already on the account show here first; with none, straight on
          state.drives = null;
          await loadDrives();
          state.screen = state.drives?.length ? 'home' : 'storage';
        }
      }
    } else if (state.cloudflare?.loggedIn) {
      // already signed in: the drives on the account first, if any
      if (state.drives == null) await loadDrives();
      state.screen = state.drives?.length ? 'home' : 'storage';
    }
  } else if (act === 'new-drive') {
    state.screen = 'storage';
  } else if (act === 'storage-continue') {
    if (r2NoKeys()) state.error = R2_NO_KEYS;
    else if (autoR2Key()) {
      // nothing to ask: the sign-in makes the bucket's key, straight on to the drive's details
      state.busy = true;
      render();
      try {
        state.inspection = await api('key', { provider: 'r2', useSignIn: true, driveName: state.driveName });
        state.screen = 'drive';
      } catch (err) { state.error = err.message; }
      state.busy = false;
    } else state.screen = 'key';
  } else if (act === 'cf-signout') {
    try { state.cloudflare = await api('cloudflare/signout', {}); } catch (err) { state.error = err.message; }
    state.drives = null;
    state.inspection = null;
  } else if (act === 'to-key') state.screen = 'key';
  else if (act === 'back-storage') state.screen = 'storage';
  else if (act === 'back-signin') state.screen = state.drives?.length ? 'home' : 'signin';
  else if (act === 'back-key') { readDriveFields(); state.screen = autoR2Key() ? 'storage' : 'key'; }
  else if (act === 'other-key') { state.inspection = null; if (state.provider === 'r2') state.r2KeyFromFile = false; else state.keyFromFile = false; }
  else if (act === 'check-key' && state.provider === 'r2') {
    const body = state.r2Way === 'token' && state.cloudflare?.method === 'token'
      ? { provider: 'r2', useSignIn: true, driveName: state.driveName }
      : state.r2Way === 'token'
      ? { provider: 'r2', apiToken: document.getElementById('apiToken').value, driveName: state.driveName }
      : state.r2KeyFromFile
        ? { provider: 'r2', useFile: true, bucket: document.getElementById('r2bucket').value, driveName: state.driveName }
        : { provider: 'r2', keyId: document.getElementById('keyId').value, key: document.getElementById('appKey').value, bucket: document.getElementById('r2bucket').value, driveName: state.driveName };
    state.busy = true;
    render();
    try {
      state.inspection = await api('key', body);
      state.bucket = state.inspection.suggestedBucket ?? '';
    } catch (err) { state.error = err.message; }
    state.busy = false;
  }
  else if (act === 'check-key') {
    const keyId = document.getElementById('keyId')?.value, key = document.getElementById('appKey')?.value;
    state.busy = true;
    render();
    try {
      state.inspection = await api('key', state.keyFromFile && keyId == null ? { useFile: true, driveName: state.driveName } : { keyId, key, driveName: state.driveName });
      state.bucket = state.inspection.suggestedBucket ?? '';
    } catch (err) { state.error = err.message; }
    state.busy = false;
  } else if (act === 'download-key') { state.keySaved = true; return downloadKey(); }
  else if (act === 'newkey-make') {
    const email = document.getElementById('ownerEmail')?.value.trim() ?? '';
    state.newKey.email = email;
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) state.error = 'Type the owner’s work email.';
    else {
      state.busy = true;
      render();
      try { state.newKey.result = await api('newkey', { worker: state.newKey.worker, email }); } catch (err) { state.error = err.message; }
      state.busy = false;
    }
  } else if (act === 'newkey-done') {
    if (!state.keySaved && !confirm('Did you save the new access key? It won’t be shown again.')) return;
    state.newKey = null;
    state.drives = null;
    state.screen = 'signin';
    loadDrives();
  }
  else if (act === 'to-drive') state.screen = 'drive';
  else if (act === 'run') {
    readDriveFields();
    state.busy = true;
    render();
    try {
      await api('run', { driveName: state.driveName, email: state.email, worker: state.worker || slug(state.driveName), bucket: state.bucket });
      state.screen = 'run';
      state.progress = null;
      poll();
    } catch (err) { state.error = err.message; }
    state.busy = false;
  } else if (act === 'back-drives') {
    state.progress = null;
    state.drives = null;
    state.screen = 'home';
    render();
    await loadDrives();
    if (!state.drives?.length) state.screen = 'signin';
  } else if (act === 'again') {
    state.inspection = null;
    state.keyFromFile = false;
    state.progress = null;
    state.screen = autoR2Key() ? 'storage' : 'key';
  }
  render();
});

render();
api('state')
  .then((s) => {
    state.cloudflare = s.cloudflare;
    state.keyFromFile = s.keyFromFile;
    state.r2KeyFromFile = s.r2KeyFromFile;
    state.newerAdmin = s.newerAdmin;
    state.version ??= s.version;
    // GitHub answers a moment after start: ask again once
    if (!s.newerAdmin) setTimeout(() => api('state').then((t) => { if (t.newerAdmin) { state.newerAdmin = t.newerAdmin; render(); } }).catch(() => {}), 4000);
    if (s.inspection) { state.provider = s.inspection.provider ?? 'b2'; state.inspection = s.inspection; state.bucket = s.inspection.suggestedBucket ?? ''; }
    if (s.running) { state.screen = 'run'; poll(); }
    render();
    // already signed in (a token file): the drives on the account first, if any
    loadDrives().then(() => {
      if (state.screen === 'signin' && state.cloudflare?.loggedIn && state.drives?.length) { state.screen = 'home'; render(); }
    });
  })
  .catch((e) => {
    state.error = e.message;
    app.innerHTML += `<p class="err">${esc(e.message === 'forbidden' ? 'Open the wizard from the link the setup command printed.' : e.message)}</p>`;
  });

import type { Env } from './env';
import { headcount } from './settings';
import { isHelperFile } from './paths';
import { providerPrices, storageMonth } from './pricing';

// Usage and cost: what the drive stores, how much of the free tier is left and what this month
// should cost.

const SCAN_MAX_AGE_MS = 10 * 60 * 1000;
const month = () => new Date().toISOString().slice(0, 7);

// Wraps the bucket so every call is tallied: list/put = Class A, head/get = Class B. Deletes are free.
// (Backblaze B2 charges for none of these; its prices say so.)
export function withOpsCounter(env: Env): Env {
  const tally = { A: 0, B: 0 };
  const bucket = env.DRIVE;
  const DRIVE = new Proxy(bucket, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        if (prop === 'list' || prop === 'put' || prop === 'createMultipartUpload') tally.A++;
        else if (prop === 'head' || prop === 'get') tally.B++;
        return value.apply(target, args);
      };
    },
  });
  return { ...env, DRIVE, OPS: tally };
}

export async function flushOps(env: Env) {
  if (!env.OPS) return;
  const m = month();
  const writes = (['A', 'B'] as const)
    .filter((c) => env.OPS![c] > 0)
    .map((c) =>
      env.DB.prepare(
        'INSERT INTO ops (month, class, count) VALUES (?, ?, ?) ON CONFLICT (month, class) DO UPDATE SET count = count + excluded.count',
      ).bind(m, c, env.OPS![c]),
    );
  if (writes.length) await env.DB.batch(writes);
}

type Scan = {
  files: { bytes: number; count: number };
  versions: { bytes: number; count: number };
  uploads: { bytes: number; count: number };
  other: { bytes: number; count: number };
  totalBytes: number;
  scannedAt: string;
};

// Lists the whole bucket once and sorts every object into a bucket of its own.
async function scanBucket(env: Env): Promise<Scan> {
  const s: Scan = {
    files: { bytes: 0, count: 0 },
    versions: { bytes: 0, count: 0 },
    uploads: { bytes: 0, count: 0 },
    other: { bytes: 0, count: 0 },
    totalBytes: 0,
    scannedAt: new Date().toISOString(),
  };
  let cursor: string | undefined;
  do {
    const page = await env.DRIVE.list({ cursor, limit: 1000 });
    for (const o of page.objects) {
      const k = o.key;
      const slot = k.startsWith('_versions/')
        ? s.versions
        : k.startsWith('_system/uploads/')
          ? s.uploads
          : k.startsWith('_system/') || k.startsWith('.r2-explorer/') || k.split('/').some(isHelperFile) || k.endsWith('/')
            ? s.other
            : s.files;
      slot.bytes += o.size;
      slot.count++;
      s.totalBytes += o.size;
    }
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor);
  return s;
}

async function cachedScan(env: Env, fresh: boolean): Promise<Scan> {
  if (!fresh) {
    const row = await env.DB.prepare('SELECT data, at FROM usage_cache WHERE id = 1').first<{ data: string; at: string }>();
    if (row && Date.now() - Date.parse(row.at) < SCAN_MAX_AGE_MS) return JSON.parse(row.data);
  }
  const scan = await scanBucket(env);
  await env.DB.prepare('INSERT INTO usage_cache (id, data, at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET data = excluded.data, at = excluded.at')
    .bind(JSON.stringify(scan), scan.scannedAt)
    .run();
  return scan;
}

export async function seats(env: Env): Promise<number> {
  const n = Number(env.SEATS);
  if (Number.isFinite(n) && n > 0) return Math.round(n);
  return headcount(env);
}

export async function usageReport(env: Env, fresh: boolean) {
  const scan = await cachedScan(env, fresh);
  const { results } = await env.DB.prepare('SELECT class, count FROM ops WHERE month = ?').bind(month()).all<{ class: 'A' | 'B'; count: number }>();
  const ops = { A: 0, B: 0 };
  for (const r of results) ops[r.class] = r.count;
  const p = providerPrices(env.PRICES);
  const cost = storageMonth(p, { storedBytes: scan.totalBytes, classA: ops.A, classB: ops.B });
  const team = await seats(env);
  const people = team === 1 ? 'person' : 'people';
  return {
    drive: env.DRIVE_NAME,
    month: month(),
    // One line for the menu bar and the web app header.
    summary:
      `${fmtBytes(scan.totalBytes)} of ${p.free_storage_gb_month} GB free used` +
      ` · this month ${cost.totalUsd === 0 ? '$0.00 (free tier)' : `$${cost.totalUsd.toFixed(2)}`}` +
      ` · ${team} ${people}`,
    storage: {
      totalBytes: scan.totalBytes,
      files: scan.files,
      versions: scan.versions,
      uploadsInProgress: scan.uploads,
      other: scan.other,
      scannedAt: scan.scannedAt,
    },
    cost,
    costNote:
      'Storage is measured; operations count only what went through this API this month (other tools that talk to the storage directly are not included). Storage is billed over the whole month, so this is an estimate.',
    people: team,
    storageName: p.name,
  };
}

export function fmtBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n;
  let i = -1;
  do {
    v /= 1000;
    i++;
  } while (v >= 1000 && i < units.length - 1);
  return `${v < 10 ? v.toFixed(2) : v < 100 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

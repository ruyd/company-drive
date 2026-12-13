import { AwsClient } from 'aws4fetch';
import type { Env } from './env';
import { encodeKey } from './paths';

// The storage's S3 API (R2's S3 endpoint, or S3_ENDPOINT for Backblaze B2 and others), for two
// things the Worker binding can't do:
// - short-lived signed links, so big files go straight between the client and R2 (a Worker can't
//   take request bodies over ~100 MB);
// - server-side copies (CopyObject), so archiving a version never streams the bytes through the Worker.
// With STORAGE = "s3" every other storage call goes through it too (storage.ts).
export const LINK_SECONDS = 15 * 60;

export function s3Client(env: Env) {
  return new AwsClient({
    accessKeyId: env.S3_ACCESS_KEY_ID ?? env.R2_ACCESS_KEY_ID ?? '',
    secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? env.R2_SECRET_ACCESS_KEY ?? '',
    service: 's3',
    region: env.S3_REGION ?? 'auto',
  });
}

const bucketName = (env: Env) => env.S3_BUCKET ?? env.BUCKET_NAME;

// Path-style URL of an object (key '' = the bucket itself).
export function s3ObjectUrl(env: Env, key: string) {
  const endpoint = (env.S3_ENDPOINT ?? `https://${env.ACCOUNT_ID}.r2.cloudflarestorage.com`).replace(/\/+$/, '');
  return new URL(`${endpoint}/${bucketName(env)}/${encodeKey(key)}`);
}
const objectUrl = s3ObjectUrl;
const client = s3Client;

// downloadName: for a GET, makes the browser save the file under that name (versions and shared
// copies live under internal keys, so their own name would be an id).
export async function presign(
  env: Env, method: 'GET' | 'PUT', key: string, downloadName?: string,
): Promise<{ url: string; expiresAt: string }> {
  // the client will use the link: a PUT is a Class A operation, a GET Class B
  if (env.OPS) env.OPS[method === 'PUT' ? 'A' : 'B']++;
  const url = objectUrl(env, key);
  url.searchParams.set('X-Amz-Expires', String(LINK_SECONDS));
  if (method === 'GET' && downloadName) {
    const ascii = downloadName.replace(/[^\x20-\x7e]|["\\]/g, '_');
    url.searchParams.set(
      'response-content-disposition',
      `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(downloadName).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())}`,
    );
  }
  const signed = await client(env).sign(new Request(url, { method }), { aws: { signQuery: true } });
  return { url: signed.url, expiresAt: new Date(Date.now() + LINK_SECONDS * 1000).toISOString() };
}

// Copies one object to another key inside the bucket, on the storage's side (up to 5 GB per object).
export async function copyObject(env: Env, fromKey: string, toKey: string): Promise<void> {
  if (env.OPS) env.OPS.A++;
  const res = await client(env).fetch(objectUrl(env, toKey).toString(), {
    method: 'PUT',
    headers: { 'x-amz-copy-source': `/${bucketName(env)}/${encodeKey(fromKey)}` },
  });
  if (!res.ok) throw new Error(`copy ${fromKey} -> ${toKey} failed: ${res.status} ${await res.text()}`);
}

import type { Env } from './env';
import { s3Client, s3ObjectUrl } from './presign';

// Where the files live. The drive needs only a few storage calls, listed in `Bucket`. Two ways to
// provide them:
//   - Cloudflare R2 through the Worker binding (`[[r2_buckets]] binding = "DRIVE"` in wrangler.toml);
//   - any S3-compatible service (Backblaze B2, R2's own S3 endpoint, MinIO…) through its S3 API:
//     STORAGE = "s3", with S3_ENDPOINT, S3_REGION, S3_BUCKET and the S3_* keys. Used too when there
//     is no R2 binding.
// Etags are always plain (no quotes); httpEtag is the quoted form for an HTTP header.

export interface StoredObject {
  key: string;
  size: number;
  etag: string;
  uploaded: Date;
}

export interface Listing {
  objects: StoredObject[];
  delimitedPrefixes: string[];
  truncated: boolean;
  cursor?: string;
}

export interface Bucket {
  list(options: { prefix?: string; delimiter?: string; cursor?: string; limit?: number }): Promise<Listing>;
  head(key: string): Promise<StoredObject | null>;
  get(key: string): Promise<(StoredObject & { body: ReadableStream; httpEtag: string }) | null>;
  put(key: string, value: Uint8Array): Promise<unknown>;
  delete(keys: string | string[]): Promise<void>;
}

export const usesS3 = (env: Env) => env.STORAGE === 's3' || !env.DRIVE;

// The bucket for this request: the R2 binding, or an S3 client built from the settings.
export function bucketFor(env: Env): Env {
  return usesS3(env) ? { ...env, DRIVE: new S3Bucket(env) } : env;
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
const unxml = (s: string) =>
  s.replace(/&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/gi, (_, e: string) =>
    e[0] === '#' ? String.fromCodePoint(e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : Number(e.slice(1))) : XML_ENTITIES[e.toLowerCase()],
  );
const tag = (xml: string, name: string) => {
  const m = xml.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`));
  return m ? unxml(m[1]) : undefined;
};
const blocks = (xml: string, name: string) => xml.match(new RegExp(`<${name}>[\\s\\S]*?</${name}>`, 'g')) ?? [];
const plainEtag = (e: string | null | undefined) => (e ?? '').replace(/^W\//, '').replace(/"/g, '');
const xmlEscape = (s: string) => s.replace(/[&<>"']/g, (c) => `&${({ '&': 'amp', '<': 'lt', '>': 'gt', '"': 'quot', "'": 'apos' })[c]};`);

class S3Bucket implements Bucket {
  constructor(private env: Env) {}

  private async call(method: string, url: URL | string, init: RequestInit = {}) {
    return s3Client(this.env).fetch(url.toString(), { method, ...init });
  }

  private fromHeaders(key: string, res: Response): StoredObject {
    return {
      key,
      size: Number(res.headers.get('content-length') ?? 0),
      etag: plainEtag(res.headers.get('etag')),
      uploaded: new Date(res.headers.get('last-modified') ?? 0),
    };
  }

  async list({ prefix, delimiter, cursor, limit }: Parameters<Bucket['list']>[0]): Promise<Listing> {
    const url = s3ObjectUrl(this.env, '');
    url.searchParams.set('list-type', '2');
    if (prefix) url.searchParams.set('prefix', prefix);
    if (delimiter) url.searchParams.set('delimiter', delimiter);
    if (cursor) url.searchParams.set('continuation-token', cursor);
    url.searchParams.set('max-keys', String(Math.min(limit ?? 1000, 1000)));
    const res = await this.call('GET', url);
    const xml = await res.text();
    if (!res.ok) throw new Error(`list failed: ${res.status} ${xml.slice(0, 300)}`);
    const truncated = tag(xml, 'IsTruncated') === 'true';
    return {
      objects: blocks(xml, 'Contents').map((c) => ({
        key: tag(c, 'Key') ?? '',
        size: Number(tag(c, 'Size') ?? 0),
        etag: plainEtag(tag(c, 'ETag')),
        uploaded: new Date(tag(c, 'LastModified') ?? 0),
      })),
      delimitedPrefixes: blocks(xml, 'CommonPrefixes').map((c) => tag(c, 'Prefix') ?? ''),
      truncated,
      cursor: truncated ? tag(xml, 'NextContinuationToken') : undefined,
    };
  }

  async head(key: string) {
    const res = await this.call('HEAD', s3ObjectUrl(this.env, key));
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(`head ${key} failed: ${res.status}`);
    return this.fromHeaders(key, res);
  }

  async get(key: string) {
    const res = await this.call('GET', s3ObjectUrl(this.env, key));
    if (res.status === 404) {
      await res.body?.cancel();
      return null;
    }
    if (!res.ok || !res.body) throw new Error(`get ${key} failed: ${res.status}`);
    return { ...this.fromHeaders(key, res), body: res.body, httpEtag: res.headers.get('etag') ?? '' };
  }

  async put(key: string, value: Uint8Array) {
    const res = await this.call('PUT', s3ObjectUrl(this.env, key), { body: value });
    if (!res.ok) throw new Error(`put ${key} failed: ${res.status} ${await res.text()}`);
  }

  // DeleteObjects, 1000 keys per call. Content-MD5 is required by S3 and Backblaze B2.
  async delete(keys: string | string[]) {
    const all = typeof keys === 'string' ? [keys] : keys;
    for (let i = 0; i < all.length; i += 1000) {
      const body = `<?xml version="1.0" encoding="UTF-8"?><Delete><Quiet>true</Quiet>${all
        .slice(i, i + 1000)
        .map((k) => `<Object><Key>${xmlEscape(k)}</Key></Object>`)
        .join('')}</Delete>`;
      const bytes = new TextEncoder().encode(body);
      const md5 = btoa(String.fromCharCode(...new Uint8Array(await crypto.subtle.digest('MD5', bytes))));
      const url = s3ObjectUrl(this.env, '');
      url.search = 'delete';
      const res = await this.call('POST', url, { body: bytes, headers: { 'content-md5': md5, 'content-type': 'application/xml' } });
      const text = await res.text();
      if (!res.ok || text.includes('<Error>')) throw new Error(`delete failed: ${res.status} ${text.slice(0, 300)}`);
    }
  }
}

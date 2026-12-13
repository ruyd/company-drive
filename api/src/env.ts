import type { Bucket } from './storage';

export interface Env {
  DRIVE: Bucket; // the R2 binding, or an S3 client (see storage.ts)
  DB: D1Database;
  ASSETS?: Fetcher; // the web app (../web)

  DRIVE_NAME: string;
  BUCKET_NAME: string;
  ACCOUNT_ID: string;
  AUTH_MODE: 'access' | 'dev';
  ACCESS_TEAM_DOMAIN?: string;
  ACCESS_AUD?: string;
  VERSION_DAYS?: string;
  SEATS?: string;
  ADMINS?: string; // comma-separated emails who see Settings, besides the owner (DEV_TOKENS)

  // Storage other than the R2 binding (see storage.ts and prices.json)
  STORAGE?: 'r2' | 's3';
  S3_ENDPOINT?: string; // e.g. https://s3.us-west-004.backblazeb2.com
  S3_REGION?: string; // e.g. us-west-004
  S3_BUCKET?: string;
  PRICES?: string; // which prices.json provider the usage page uses: r2 (default) or b2

  // Per-request tally of R2 operations (set by the router, see usage.ts)
  OPS?: { A: number; B: number };

  // Secrets (wrangler secret put)
  R2_ACCESS_KEY_ID?: string;
  R2_SECRET_ACCESS_KEY?: string;
  S3_ACCESS_KEY_ID?: string; // for STORAGE = "s3"; the R2 keys are used when these are missing
  S3_SECRET_ACCESS_KEY?: string;
  DEV_TOKENS?: string;
  STORAGE_INFO?: string; // set by the setup wizard: the key's reach, last 4 characters, date, checks (nothing secret)
}

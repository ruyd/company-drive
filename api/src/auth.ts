import { createRemoteJWKSet, jwtVerify } from 'jose';
import { deviceUser } from './devices';
import { personUser } from './settings';
import type { Env } from './env';

// device: set when signed in with a device key (a Mac's, or a browser's from "Open the web app")
export type User = { email: string; device?: { id: string; kind: string; name: string } };

// Device keys ("cxd_…", made by the Mac app's setup code, see devices.ts) and people's access keys
// ("cxk_…", made on the Settings page, see settings.ts) work in every mode.
// Besides those, two ways to sign in:
// - "access": Cloudflare Access puts a signed JWT in the Cf-Access-Jwt-Assertion header after the
//   person signs in with their work email (one-time code). We verify it against the team's keys.
// - "dev": a bearer token per test user (DEV_TOKENS secret, JSON {"token": "email"}), until Access
//   is set up. Never use dev mode for real company data.
export async function authenticate(request: Request, env: Env): Promise<User | null> {
  const bearer = (request.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
  if (bearer.startsWith('cxd_')) return deviceUser(env, bearer);
  if (bearer.startsWith('cxk_')) return personUser(env, bearer); // added on the Settings page
  if (env.AUTH_MODE === 'access') return accessUser(request, env);
  if (env.AUTH_MODE === 'dev') return devUser(request, env);
  return null;
}

function devUser(request: Request, env: Env): User | null {
  const header = request.headers.get('authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || !env.DEV_TOKENS) return null;
  let tokens: Record<string, string>;
  try {
    tokens = JSON.parse(env.DEV_TOKENS);
  } catch {
    return null;
  }
  const email = tokens[token];
  return email ? { email: email.toLowerCase() } : null;
}

let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;

async function accessUser(request: Request, env: Env): Promise<User | null> {
  const jwt = request.headers.get('cf-access-jwt-assertion');
  if (!jwt || !env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD) return null;
  const issuer = `https://${env.ACCESS_TEAM_DOMAIN}`;
  jwks ??= createRemoteJWKSet(new URL(`${issuer}/cdn-cgi/access/certs`));
  try {
    const { payload } = await jwtVerify(jwt, jwks, { issuer, audience: env.ACCESS_AUD });
    const email = typeof payload.email === 'string' ? payload.email : null;
    return email ? { email: email.toLowerCase() } : null;
  } catch {
    return null;
  }
}

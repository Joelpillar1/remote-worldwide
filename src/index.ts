/**
 * Remote Worldwide Worker.
 *
 * Serves three read-only JSON endpoints. Every other request is handled by
 * the static assets in ./public (see wrangler.jsonc).
 *
 * On a fresh database the Worker creates the tables and writes the roles that
 * were crawled locally (see src/snapshot.ts). A crawl on the host itself is
 * not possible, so `npm run crawl:local` then `npm run snapshot` then a new
 * deploy is how the live board gets new roles.
 */
import { schemaSql } from './schema';
import { companies as snapshotCompanies, jobs as snapshotJobs, updatedAt } from './snapshot';

export interface Env {
  DB: D1Database;
  ASSETS: Fetcher;
  /** Full Whop checkout link, e.g. https://whop.com/checkout/plan_xxx/ */
  WHOP_CHECKOUT_URL?: string;
  /** Whop plan ID, used when no full link is set. */
  WHOP_PLAN_ID?: string;
  /** Whop API key, read-only. Stored as a Worker secret, never in the repo. */
  WHOP_API_KEY?: string;
  /** Older name for the same key. */
  WHOP_API_TOKEN?: string;
  /** Extra secret for the access cookie. Falls back to the Whop key. */
  SESSION_SECRET?: string;
  /** Signing secret of the Whop webhook endpoint (`ws_...`). */
  WHOP_WEBHOOK_SECRET?: string;
  /** Password for the private sign-up list at /admin. Set it yourself. */
  ADMIN_KEY?: string;
  /** Comma list of owner emails that skip the paywall and may read /admin. */
  OWNER_EMAILS?: string;
  /** Google OAuth client ID, used to check the owner's ID token. */
  GOOGLE_CLIENT_ID?: string;
  /** Only for tests and the Whop sandbox. Defaults to the live API. */
  WHOP_API_BASE?: string;
  /** Systeme.io public API key. When set, every sign-up becomes a contact. */
  SYSTEME_API_KEY?: string;
  /** Numeric Systeme.io tag id. The rule on this tag sends the welcome mail. */
  SYSTEME_TAG_ID?: string;
  /** Only for tests. Defaults to the live Systeme.io API. */
  SYSTEME_API_BASE?: string;
}

/* ---- Paid access -------------------------------------------------------
 * Flow: Whop sends the buyer to /success with a payment id. The page posts
 * that id to /api/unlock. This Worker asks Whop if the payment is paid and
 * if the membership is active, then sets a signed HttpOnly cookie. Only a
 * request with that cookie may read /api/jobs.
 */

const WHOP_API = 'https://api.whop.com/api/v1';
const WEEKLY_PLAN = 'plan_HrGEnUtQV0AtQ';
const COOKIE_NAME = 'rw_access';
const COOKIE_TTL = 60 * 60 * 24 * 7;
const SESSION_CACHE_MS = 5 * 60 * 1000;
const ACTIVE_MEMBERSHIP = new Set(['active', 'trialing', 'past_due', 'completed']);

/* The owner signs in with Google and skips the paywall and the questions. */
const OWNER_MEMBERSHIP = 'mem_owner';
const DEFAULT_OWNER_EMAILS = 'cvarchitectapp@gmail.com';
const PUBLIC_GOOGLE_CLIENT_ID =
  '478205313738-3sh0g69nd0oc86cc0qqqubt02lk5kull.apps.googleusercontent.com';

const encoder = new TextEncoder();

class LockedError extends Error {
  constructor(readonly status: number, readonly code: string) {
    super(code);
  }
}

function planId(env: Env): string {
  return (env.WHOP_PLAN_ID ?? '').trim() || WEEKLY_PLAN;
}

function whopBase(env: Env): string {
  return ((env.WHOP_API_BASE ?? '').trim() || WHOP_API).replace(/\/$/, '');
}

function whopKey(env: Env): string {
  return ((env.WHOP_API_KEY ?? env.WHOP_API_TOKEN) ?? '').trim();
}

async function whopGet<T>(env: Env, path: string): Promise<T> {
  const key = whopKey(env);
  if (!key) throw new LockedError(503, 'no_key');

  let response: Response;
  try {
    response = await fetch(`${whopBase(env)}${path}`, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: AbortSignal.timeout(8000),
    });
  } catch {
    throw new LockedError(502, 'whop_unreachable');
  }

  if (response.status === 404) throw new LockedError(404, 'not_found');
  if (!response.ok) throw new LockedError(502, `whop_${response.status}`);
  return (await response.json()) as T;
}

function signingKey(env: Env): string {
  return (env.SESSION_SECRET ?? '').trim() || whopKey(env);
}

function base64url(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let binary = '';
  for (const byte of view) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function sign(env: Env, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(signingKey(env)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return base64url(await crypto.subtle.sign('HMAC', key, encoder.encode(data)));
}

function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a.charCodeAt(index) ^ b.charCodeAt(index);
  return diff === 0;
}

function cookieFrom(request: Request, name: string): string | null {
  const raw = request.headers.get('cookie');
  if (!raw) return null;
  for (const part of raw.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function accessCookie(value: string, maxAge: number): string {
  return `${COOKIE_NAME}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}

async function issueAccess(env: Env, membershipId: string): Promise<{ cookie: string; expiresAt: number }> {
  const expiresAt = Math.floor(Date.now() / 1000) + COOKIE_TTL;
  const signature = await sign(env, `${expiresAt}.${membershipId}`);
  return { cookie: accessCookie(`${expiresAt}.${membershipId}.${signature}`, COOKIE_TTL), expiresAt };
}

/** Checks only the signature and the date, so /api/jobs stays fast. */
async function readAccess(request: Request, env: Env): Promise<{ ok: boolean; membershipId?: string }> {
  if (!signingKey(env)) return { ok: false };
  const raw = cookieFrom(request, COOKIE_NAME);
  if (!raw) return { ok: false };

  const parts = raw.split('.');
  if (parts.length !== 3) return { ok: false };
  const [expiresAt, membershipId, signature] = parts;
  if (!/^\d{1,12}$/.test(expiresAt)) return { ok: false };
  if (!/^mem_[A-Za-z0-9_-]{4,64}$/.test(membershipId)) return { ok: false };

  const expected = await sign(env, `${expiresAt}.${membershipId}`);
  if (!sameText(signature, expected)) return { ok: false };
  if (Number(expiresAt) < Math.floor(Date.now() / 1000)) return { ok: false };
  return { ok: true, membershipId };
}

type WhopPayment = {
  id?: string;
  status?: string | null;
  substatus?: string | null;
  membership_id?: string | null;
  variant_id?: string | null;
  customer_email?: string | null;
  user?: { email?: string | null } | null;
};

type WhopMembership = {
  id?: string;
  status?: string | null;
  variant_id?: string | null;
  current_period_end?: string | null;
  email?: string | null;
  user?: { email?: string | null } | null;
};

/* A short memory limit, so one address cannot use /api/unlock as a probe. */
const tries = new Map<string, { count: number; reset: number }>();

function tooManyTries(ip: string): boolean {
  const now = Date.now();
  const entry = tries.get(ip);
  if (!entry || entry.reset < now) {
    tries.set(ip, { count: 1, reset: now + 10 * 60 * 1000 });
    return false;
  }
  entry.count += 1;
  return entry.count > 12;
}

const privateJson = (body: unknown, status = 200): Response => json(body, status, true);

/* Whop calls this when the buyer lands on /success. */
async function unlock(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return privateJson({ error: 'Use POST.' }, 405);
  if (!whopKey(env)) return privateJson({ error: 'Unlock is not connected yet.' }, 503);

  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  if (tooManyTries(ip)) return privateJson({ error: 'Too many tries. Wait a few minutes.' }, 429);

  let body: { paymentId?: unknown; payment_id?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    // An empty body is answered below.
  }

  const raw = String(body?.paymentId ?? body?.payment_id ?? '').trim();
  const paymentId = raw.split('_secret_')[0] ?? '';
  if (!/^pay_[A-Za-z0-9]{6,80}$/.test(paymentId)) {
    return privateJson({ error: 'A payment id is required.' }, 400);
  }

  try {
    const payment = await whopGet<WhopPayment>(env, `/payments/${encodeURIComponent(paymentId)}`);
    const paid = String(payment.status ?? '').toLowerCase() === 'paid';
    const refunded = String(payment.substatus ?? '').toLowerCase().includes('refund');
    if (!paid || refunded) return privateJson({ error: 'That payment is not complete.', code: 'unpaid' }, 402);

    if (payment.variant_id && payment.variant_id !== planId(env)) {
      return privateJson({ error: 'That payment is not for the weekly pass.' }, 403);
    }

    if (!payment.membership_id) return privateJson({ error: 'That payment has no membership.' }, 409);

    const membership = await whopGet<WhopMembership>(
      env,
      `/memberships/${encodeURIComponent(payment.membership_id)}`,
    );
    const active = ACTIVE_MEMBERSHIP.has(String(membership.status ?? '').toLowerCase());
    if (!active) return privateJson({ error: 'The weekly pass is not active.', code: 'inactive' }, 402);

    if (membership.variant_id && membership.variant_id !== planId(env)) {
      return privateJson({ error: 'That membership is not the weekly pass.' }, 403);
    }

    const membershipId = membership.id ?? payment.membership_id;
    if (!/^mem_[A-Za-z0-9_-]{4,64}$/.test(membershipId)) {
      return privateJson({ error: 'Whop did not return a membership id.' }, 502);
    }

    const email = (
      payment.customer_email ?? membership.email ?? membership.user?.email ?? payment.user?.email ?? ''
    )
      .trim()
      .toLowerCase()
      .slice(0, 160);

    const { cookie } = await issueAccess(env, membershipId);
    return new Response(
      JSON.stringify({ active: true, email, renewsAt: membership.current_period_end ?? null }),
      {
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          'set-cookie': cookie,
        },
      },
    );
  } catch (error) {
    if (error instanceof LockedError && error.status === 404) {
      return privateJson({ error: 'That payment was not found.' }, 404);
    }
    console.error('unlock error', error);
    return privateJson({ error: 'Whop did not answer. Try again.' }, 502);
  }
}

const memberCache = new Map<string, { at: number; data: WhopMembership | null; offline: boolean }>();

/* Used by the board to decide between the paywall and the roles. */
async function sessionInfo(request: Request, env: Env): Promise<Response> {
  const access = await readAccess(request, env);
  if (!access.ok || !access.membershipId) return privateJson({ active: false });

  // The owner cookie is not a Whop membership, so skip the Whop check.
  if (access.membershipId === OWNER_MEMBERSHIP) {
    return privateJson({ active: true, owner: true, plan: 'owner' });
  }

  // Whop may have ended the membership after the cookie was issued.
  if (await isRevoked(env, access.membershipId)) {
    return new Response(JSON.stringify({ active: false }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'set-cookie': accessCookie('', 0),
      },
    });
  }

  const cached = memberCache.get(access.membershipId);
  const fresh = cached ? Date.now() - cached.at < SESSION_CACHE_MS : false;
  let membership = fresh ? cached!.data : null;
  let offline = false;

  if (!fresh) {
    try {
      membership = await whopGet<WhopMembership>(
        env,
        `/memberships/${encodeURIComponent(access.membershipId)}`,
      );
    } catch (error) {
      // A 404 means the membership is gone. Any other error is an outage:
      // the signed cookie still counts until it expires.
      offline = !(error instanceof LockedError) || error.status !== 404;
      membership = offline ? (cached?.data ?? null) : null;
    }
    memberCache.set(access.membershipId, { at: Date.now(), data: membership, offline });
  }

  const valid = membership ? ACTIVE_MEMBERSHIP.has(String(membership.status ?? '').toLowerCase()) : offline;

  if (!valid || (membership?.variant_id && membership.variant_id !== planId(env))) {
    return new Response(JSON.stringify({ active: false }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'set-cookie': accessCookie('', 0),
      },
    });
  }

  return privateJson({
    active: true,
    renewsAt: membership?.current_period_end ?? null,
    plan: membership?.variant_id ?? planId(env),
  });
}

function signOut(): Response {
  return new Response(JSON.stringify({ ok: true }), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': accessCookie('', 0),
    },
  });
}

/* ---- Owner access ------------------------------------------------------
 * The owner email skips the paywall. The browser sends the Google ID token
 * from the sign-in button, and Google confirms the address before the Worker
 * sets the same signed cookie a paid member gets.
 */

function ownerEmails(env: Env): Set<string> {
  const list = (env.OWNER_EMAILS ?? '').trim() || DEFAULT_OWNER_EMAILS;
  return new Set(
    list
      .split(',')
      .map((item) => item.trim().toLowerCase())
      .filter((item) => item.length > 0),
  );
}

function googleClientId(env: Env): string {
  return (env.GOOGLE_CLIENT_ID ?? '').trim() || PUBLIC_GOOGLE_CLIENT_ID;
}

/** Asks Google about the ID token and returns the address, or an empty text. */
async function confirmedGoogleEmail(env: Env, credential: string): Promise<string> {
  const response = await fetch(
    `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`,
    { headers: { accept: 'application/json' } },
  );
  if (!response.ok) return '';
  const data = (await response.json()) as {
    aud?: string;
    email?: string;
    email_verified?: string | boolean;
  };
  const verified = data.email_verified === true || data.email_verified === 'true';
  if (!verified) return '';
  if ((data.aud ?? '') !== googleClientId(env)) return '';
  return String(data.email ?? '').trim().toLowerCase();
}

async function ownerSignin(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return privateJson({ error: 'Use POST.' }, 405);
  if (!signingKey(env)) return privateJson({ error: 'The access cookie needs a secret first.' }, 503);

  let credential = '';
  try {
    credential = String(((await request.json()) as { credential?: unknown }).credential ?? '');
  } catch {
    return privateJson({ error: 'Bad JSON.' }, 400);
  }
  if (!credential || credential.length > 4096) {
    return privateJson({ error: 'No Google sign-in was sent.' }, 400);
  }

  let email = '';
  try {
    email = await confirmedGoogleEmail(env, credential);
  } catch (error) {
    console.error('owner signin google error', error);
    return privateJson({ error: 'Google did not answer. Try again.' }, 502);
  }
  if (!email) return privateJson({ error: 'Google could not confirm that account.' }, 401);

  // Everyone else keeps the normal path: questions, then the paywall.
  if (!ownerEmails(env).has(email)) return privateJson({ owner: false });

  const { cookie } = await issueAccess(env, OWNER_MEMBERSHIP);
  return new Response(JSON.stringify({ owner: true, email }), {
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'set-cookie': cookie,
    },
  });
}

/* ---- Sign-ups ----------------------------------------------------------
 * The five onboarding answers are sent here when a visitor finishes them.
 * One row per email. The list is private: /admin needs the ADMIN_KEY secret.
 */

const SIGNUP_FIELDS = new Set(['work', 'level', 'size', 'region', 'priorities']);
const signupTries = new Map<string, { count: number; reset: number }>();

function tooManySignups(ip: string): boolean {
  const now = Date.now();
  const entry = signupTries.get(ip);
  if (!entry || entry.reset < now) {
    signupTries.set(ip, { count: 1, reset: now + 60 * 60 * 1000 });
    return false;
  }
  entry.count += 1;
  return entry.count > 30;
}

/** Keeps only the known questions and plain text answers. */
function cleanAnswers(raw: unknown): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!SIGNUP_FIELDS.has(key)) continue;
    if (typeof value === 'string') {
      const text = value.trim().slice(0, 40);
      if (text) out[key] = text;
    } else if (Array.isArray(value)) {
      const list = value
        .filter((item): item is string => typeof item === 'string')
        .map((item) => item.trim().slice(0, 40))
        .filter((item) => item.length > 0)
        .slice(0, 6);
      if (list.length > 0) out[key] = list;
    }
  }
  return out;
}

async function saveSignup(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method !== 'POST') return privateJson({ error: 'Use POST.' }, 405);
  if (!env.DB) return privateJson({ error: 'Sign-ups are not connected yet.' }, 503);

  const ip = request.headers.get('cf-connecting-ip') ?? 'unknown';
  if (tooManySignups(ip)) return privateJson({ error: 'Too many tries. Wait a while.' }, 429);

  let body: { email?: unknown; name?: unknown; picture?: unknown; answers?: unknown } = {};
  try {
    body = (await request.json()) as typeof body;
  } catch {
    return privateJson({ error: 'Bad JSON.' }, 400);
  }

  const email = String(body.email ?? '').trim().toLowerCase().slice(0, 160);
  if (!/^[^\s@]+@[^\s@.]+\.[^\s@]{2,}$/.test(email)) {
    return privateJson({ error: 'A valid email is required.' }, 400);
  }

  const name = String(body.name ?? '').trim().slice(0, 80);
  const picture = /^https:\/\//.test(String(body.picture ?? '').trim())
    ? String(body.picture).trim().slice(0, 400)
    : '';
  const answers = cleanAnswers(body.answers);

  try {
    await ensureSchema(env);
    await env.DB.prepare(
      `INSERT INTO signups (email, name, picture, answers)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(email) DO UPDATE SET
         name = excluded.name,
         picture = excluded.picture,
         answers = excluded.answers,
         updated_at = datetime('now')`,
    )
      .bind(email, name, picture, JSON.stringify(answers))
      .run();

    // The reply does not wait for Systeme.io.
    ctx.waitUntil(syncMailingList(env, { email, name }));

    return privateJson({ ok: true });
  } catch (error) {
    console.error('signup error', error);
    return privateJson({ error: 'Could not save.' }, 502);
  }
}

/* ---- Mailing -----------------------------------------------------------
 * Every saved sign-up is copied to Systeme.io as a contact. A tag on that
 * contact starts the welcome mail in the Systeme.io dashboard, so the mail
 * text lives there and not in this repo. A failure here never blocks a
 * sign-up: the row in D1 is already written.
 */

const SYSTEME_API = 'https://api.systeme.io';

type MailingPerson = { email: string; name: string };

type SystemeField = { slug: string; value: string | null };

function systemeBase(env: Env): string {
  return ((env.SYSTEME_API_BASE ?? '').trim() || SYSTEME_API).replace(/\/+$/, '');
}

function systemeTag(env: Env): number | null {
  const id = Number.parseInt((env.SYSTEME_TAG_ID ?? '').trim(), 10);
  return Number.isFinite(id) && id > 0 ? id : null;
}

/** Cuts "Ada King" into the two name fields Systeme.io has by default. */
function nameFields(name: string): SystemeField[] {
  const parts = name.trim().split(/\s+/).filter((part) => part.length > 0);
  if (parts.length === 0) return [];
  const fields: SystemeField[] = [{ slug: 'first_name', value: parts[0].slice(0, 60) }];
  const surname = parts.slice(1).join(' ').slice(0, 60);
  if (surname) fields.push({ slug: 'surname', value: surname });
  return fields;
}

async function systemeSend(env: Env, path: string, body: unknown): Promise<Response> {
  return fetch(`${systemeBase(env)}${path}`, {
    method: 'POST',
    headers: {
      'x-api-key': (env.SYSTEME_API_KEY ?? '').trim(),
      'content-type': 'application/json',
      accept: 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
}

/** Adds the contact, or finds the old one, then puts the tag on it. */
async function syncMailingList(env: Env, person: MailingPerson): Promise<void> {
  if (!(env.SYSTEME_API_KEY ?? '').trim()) return;

  const fields = nameFields(person.name);
  let contactId: number | null = null;

  try {
    const created = await systemeSend(env, '/api/contacts', {
      email: person.email,
      locale: 'en',
      ...(fields.length > 0 ? { fields } : {}),
    });

    if (created.ok) {
      const data = (await created.json()) as { id?: unknown };
      contactId = Number(data?.id) > 0 ? Number(data.id) : null;
    } else if (created.status === 422) {
      // The email is already a contact. Look it up, so the tag still lands.
      const query = new URLSearchParams({ email: person.email, limit: '10' });
      const found = await fetch(`${systemeBase(env)}/api/contacts?${query.toString()}`, {
        headers: {
          'x-api-key': (env.SYSTEME_API_KEY ?? '').trim(),
          accept: 'application/json',
        },
        signal: AbortSignal.timeout(8000),
      });
      if (found.ok) {
        const list = (await found.json()) as { items?: { id?: unknown; email?: unknown }[] };
        const match = (list.items ?? []).find(
          (item) => String(item.email ?? '').trim().toLowerCase() === person.email,
        );
        contactId = Number(match?.id) > 0 ? Number(match?.id) : null;
      }
    } else {
      console.error('systeme contact', created.status, (await created.text()).slice(0, 200));
      return;
    }
  } catch (error) {
    console.error('systeme contact error', error);
    return;
  }

  const tagId = systemeTag(env);
  if (!contactId || !tagId) return;

  try {
    const tagged = await systemeSend(env, `/api/contacts/${contactId}/tags`, { tagId });
    if (!tagged.ok && tagged.status !== 409) {
      console.error('systeme tag', tagged.status, (await tagged.text()).slice(0, 200));
    }
  } catch (error) {
    console.error('systeme tag error', error);
  }
}

async function adminSignups(request: Request, env: Env): Promise<Response> {
  const method = request.method;
  if (method !== 'GET' && method !== 'DELETE') {
    return privateJson({ error: 'Use GET or DELETE.' }, 405);
  }

  // The owner gets in with the signed cookie from the Google sign-in.
  const byOwner = (await readAccess(request, env)).membershipId === OWNER_MEMBERSHIP;
  if (!byOwner) {
    const key = (env.ADMIN_KEY ?? '').trim();
    if (!key) return privateJson({ error: 'Set ADMIN_KEY in Cloudflare first.' }, 503);
    if (!sameText((request.headers.get('x-admin-key') ?? '').trim(), key)) {
      return privateJson({ error: 'Wrong key.' }, 401);
    }
  }

  if (!env.DB) return privateJson({ error: 'No database.' }, 503);

  // DELETE removes one row. The email comes in the body or in the query.
  if (method === 'DELETE') {
    let raw = '';
    try {
      raw = String(((await request.json()) as { email?: unknown }).email ?? '');
    } catch {
      // No JSON body. Try the query string instead.
    }
    if (!raw) raw = new URL(request.url).searchParams.get('email') ?? '';
    const email = raw.trim().toLowerCase().slice(0, 160);
    if (!email) return privateJson({ error: 'An email is required.' }, 400);

    try {
      await ensureSchema(env);
      const result = await env.DB.prepare('DELETE FROM signups WHERE email = ?').bind(email).run();
      return privateJson({ ok: true, removed: result.meta?.changes ?? 0 });
    } catch (error) {
      console.error('admin delete error', error);
      return privateJson({ error: 'Could not remove the sign-up.' }, 502);
    }
  }

  try {
    await ensureSchema(env);
    const rows = await env.DB.prepare(
      `SELECT email, name, answers, created_at, updated_at
       FROM signups ORDER BY created_at DESC LIMIT 1000`,
    ).all<{ email: string; name: string | null; answers: string | null; created_at: string; updated_at: string }>();

    const signups = (rows.results ?? []).map((row) => {
      let answers: Record<string, string | string[]> = {};
      try {
        answers = JSON.parse(row.answers ?? '{}') as Record<string, string | string[]>;
      } catch {
        // An old row may hold text that is not JSON.
      }
      return {
        email: row.email,
        name: row.name ?? '',
        answers,
        joinedAt: row.created_at,
        updatedAt: row.updated_at,
      };
    });

    return new Response(JSON.stringify({ signups, count: signups.length }), {
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'x-robots-tag': 'noindex',
      },
    });
  } catch (error) {
    console.error('admin signups error', error);
    return privateJson({ error: 'Could not read the list.' }, 502);
  }
}

/* ---- Whop webhook ------------------------------------------------------
 * Whop signs each delivery with the Standard Webhooks scheme: HMAC-SHA256
 * over "{webhook-id}.{webhook-timestamp}.{raw body}", keyed with the literal
 * secret bytes, `ws_` prefix included.
 */

const WEBHOOK_TOLERANCE_SEC = 5 * 60;
const MAX_WEBHOOK_BYTES = 256 * 1024;

type WhopEvent = {
  type?: string;
  data?: { id?: string | null; membership_id?: string | null } | null;
};

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let index = 0; index < a.length; index += 1) diff |= a[index] ^ b[index];
  return diff === 0;
}

function base64Bytes(text: string): Uint8Array {
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) out[index] = binary.charCodeAt(index);
  return out;
}

async function webhookIsReal(request: Request, env: Env, raw: string): Promise<boolean> {
  const secret = (env.WHOP_WEBHOOK_SECRET ?? '').trim();
  if (!secret) return false;

  const id = request.headers.get('webhook-id');
  const stamp = request.headers.get('webhook-timestamp');
  const signatures = request.headers.get('webhook-signature');
  if (!id || !stamp || !signatures) return false;

  const seconds = Number(stamp);
  if (!Number.isFinite(seconds)) return false;
  if (Math.abs(Math.floor(Date.now() / 1000) - seconds) > WEBHOOK_TOLERANCE_SEC) return false;

  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const expected = new Uint8Array(
    await crypto.subtle.sign('HMAC', key, encoder.encode(`${id}.${stamp}.${raw}`)),
  );

  for (const entry of signatures.split(' ')) {
    const comma = entry.indexOf(',');
    if (comma < 0) continue;
    if (entry.slice(0, comma).trim() !== 'v1') continue;
    try {
      if (bytesEqual(base64Bytes(entry.slice(comma + 1).trim()), expected)) return true;
    } catch {
      // A signature that is not base64 is not a match.
    }
  }
  return false;
}

async function isRevoked(env: Env, membershipId: string): Promise<boolean> {
  if (!env.DB) return false;
  try {
    await ensureSchema(env);
    const row = await env.DB.prepare(
      'SELECT membership_id FROM revoked_memberships WHERE membership_id = ?',
    )
      .bind(membershipId)
      .first<{ membership_id: string }>();
    return row !== null && row !== undefined;
  } catch {
    // A database outage must not close the door on a paid member.
    return false;
  }
}

async function setRevoked(env: Env, membershipId: string, revoked: boolean): Promise<void> {
  memberCache.delete(membershipId);
  if (!env.DB) return;
  await ensureSchema(env);
  if (revoked) {
    await env.DB.prepare(
      `INSERT INTO revoked_memberships (membership_id, revoked_at) VALUES (?, ?)
       ON CONFLICT(membership_id) DO UPDATE SET revoked_at = excluded.revoked_at`,
    )
      .bind(membershipId, new Date().toISOString())
      .run();
  } else {
    await env.DB.prepare('DELETE FROM revoked_memberships WHERE membership_id = ?')
      .bind(membershipId)
      .run();
  }
}

/* Whop calls this when a membership starts or ends. */
async function whopWebhook(request: Request, env: Env): Promise<Response> {
  if (request.method !== 'POST') return privateJson({ error: 'Use POST.' }, 405);
  if (!(env.WHOP_WEBHOOK_SECRET ?? '').trim()) {
    return privateJson({ error: 'The webhook is not connected yet.' }, 503);
  }

  const raw = await request.text();
  if (raw.length > MAX_WEBHOOK_BYTES) return privateJson({ error: 'Too big.' }, 413);
  if (!(await webhookIsReal(request, env, raw))) {
    return privateJson({ error: 'Bad signature.' }, 401);
  }

  let event: WhopEvent = {};
  try {
    event = JSON.parse(raw) as WhopEvent;
  } catch {
    return privateJson({ error: 'Bad JSON.' }, 400);
  }

  const type = String(event.type ?? '');
  const membershipId = String(event.data?.id ?? event.data?.membership_id ?? '').trim();

  // Payment events need no action here: /api/unlock already checks them.
  if (!/^mem_[A-Za-z0-9_-]{4,64}$/.test(membershipId)) {
    return privateJson({ ok: true, ignored: true });
  }

  if (type === 'membership.went_invalid') {
    await setRevoked(env, membershipId, true);
  } else if (type === 'membership.went_valid') {
    await setRevoked(env, membershipId, false);
  }

  return privateJson({ ok: true, type });
}

const SECURITY_HEADERS: Record<string, string> = {
  'content-security-policy':
    "default-src 'self'; img-src 'self' data: https:; font-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'",
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'permissions-policy': 'geolocation=(), microphone=(), camera=()',
};

function hardened(response: Response): Response {
  const empty = response.body === null || response.status === 204 || response.status === 304;
  const out = empty ? new Response(null, response) : new Response(response.body, response);
  for (const [name, value] of Object.entries(SECURITY_HEADERS)) out.headers.set(name, value);
  return out;
}

/* The paywall asks for this, then sends the visitor to Whop. */
function checkoutLink(env: Env): Response {
  const link = (env.WHOP_CHECKOUT_URL ?? '').trim();
  const plan = (env.WHOP_PLAN_ID ?? '').trim();
  const target = link || (plan ? `https://whop.com/checkout/${plan}/` : '');

  if (!target) {
    return new Response(JSON.stringify({ url: null, error: 'Whop is not connected yet.' }), {
      status: 503,
      headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
    });
  }

  return new Response(JSON.stringify({ url: target }), {
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

const MAX_LIMIT = 50;
const DEFAULT_LIMIT = 24;

const CACHE = {
  'content-type': 'application/json; charset=utf-8',
  'cache-control': 'public, max-age=60',
};

function json(body: unknown, status = 200, noStore = false): Response {
  const headers = noStore ? { ...CACHE, 'cache-control': 'no-store' } : CACHE;
  return new Response(JSON.stringify(body), { status, headers });
}

function readText(url: URL, key: string, maxLength = 80): string {
  const value = (url.searchParams.get(key) ?? '').trim().toLowerCase();
  return value.slice(0, maxLength);
}

function readNumber(url: URL, key: string, fallback: number, max: number): number {
  const value = Number.parseInt(url.searchParams.get(key) ?? '', 10);
  if (!Number.isFinite(value) || value < 0) return fallback;
  return Math.min(value, max);
}

const SCHEMA = schemaSql
  .replace(/^\s*--.*$/gm, '')
  .split(';')
  .map((statement) => statement.trim())
  .filter((statement) => statement.length > 0);

const INSERT_COMPANY = `INSERT INTO companies (id, name, source, slug, domain, logo, accent, active)
VALUES (?, ?, ?, ?, ?, ?, ?, 1)
ON CONFLICT(id) DO UPDATE SET
  name = excluded.name,
  source = excluded.source,
  slug = excluded.slug,
  domain = excluded.domain,
  logo = excluded.logo,
  accent = excluded.accent,
  active = 1`;

const INSERT_JOB = `INSERT INTO jobs
  (id, company_id, title, location, url, department, employment_type, salary, posted_at, first_seen_at, last_seen_at, is_active)
VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)
ON CONFLICT(id) DO UPDATE SET
  company_id = excluded.company_id,
  title = excluded.title,
  location = excluded.location,
  url = excluded.url,
  department = excluded.department,
  employment_type = excluded.employment_type,
  salary = coalesce(excluded.salary, jobs.salary),
  posted_at = excluded.posted_at,
  last_seen_at = excluded.last_seen_at,
  is_active = 1`;

function chunks<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < list.length; index += size) out.push(list.slice(index, index + size));
  return out;
}

/** Names this exact bundled snapshot, so a warm database is not written again. */
const SNAPSHOT_MARK = `snapshot:${snapshotCompanies.length}:${snapshotJobs.length}:${
  snapshotJobs[0]?.id ?? '-'
}:${snapshotJobs[snapshotJobs.length - 1]?.id ?? '-'}`;

/** Columns an older copy of the companies table may not have. */
const COMPANY_COLUMNS: [string, string][] = [
  ['source', "TEXT NOT NULL DEFAULT ''"],
  ['slug', "TEXT NOT NULL DEFAULT ''"],
  ['domain', 'TEXT'],
  ['logo', 'TEXT'],
  ['accent', 'TEXT'],
  ['active', 'INTEGER NOT NULL DEFAULT 1'],
  ['job_count', 'INTEGER NOT NULL DEFAULT 0'],
  ['last_checked_at', 'TEXT'],
  ['last_error', 'TEXT'],
  ['created_at', "TEXT NOT NULL DEFAULT ''"],
];

/** Columns an older copy of the jobs table may not have. */
const JOB_COLUMNS: [string, string][] = [['salary', 'TEXT']];

/** Adds a missing jobs column, so an old table still takes pay. */
async function repairJobs(env: Env): Promise<void> {
  const info = await env.DB.prepare('PRAGMA table_info(jobs)').all<{ name: string }>();
  const have = new Set((info.results ?? []).map((row) => row.name));
  if (have.size === 0) return;
  for (const [name, type] of JOB_COLUMNS) {
    if (have.has(name)) continue;
    await env.DB.prepare(`ALTER TABLE jobs ADD COLUMN ${name} ${type}`).run();
  }
}

/** Adds a missing column, so an old table does not block the rest. */
async function repairCompanies(env: Env): Promise<void> {
  const info = await env.DB.prepare('PRAGMA table_info(companies)').all<{ name: string }>();
  const have = new Set((info.results ?? []).map((row) => row.name));
  if (have.size === 0) return;
  for (const [name, type] of COMPANY_COLUMNS) {
    if (have.has(name)) continue;
    await env.DB.prepare(`ALTER TABLE companies ADD COLUMN ${name} ${type}`).run();
  }
}

/** Creates the tables. One call, so it fits the free plan's call limit. */
let schemaReady: Promise<void> | null = null;

function ensureSchema(env: Env): Promise<void> {
  if (!schemaReady) {
    schemaReady = (async () => {
      await repairCompanies(env);
      await repairJobs(env);
      try {
        await env.DB.batch(SCHEMA.map((statement) => env.DB.prepare(statement)));
      } catch {
        // One statement may still fail on an old table. Run them one by one
        // so the later tables, such as signups, are still created.
        for (const statement of SCHEMA) {
          try {
            await env.DB.prepare(statement).run();
          } catch (error) {
            console.error('schema statement failed', error);
          }
        }
      }
    })().catch((error) => {
      schemaReady = null;
      throw error;
    });
  }
  return schemaReady;
}

/** Runs once per Worker instance: create the tables and fill an empty database. */
async function prepare(env: Env): Promise<void> {
  await ensureSchema(env);

  // A cold start must not rewrite the whole snapshot. The free plan limits
  // database writes per day, so leave a warm database alone.
  const [lastRun, jobCount, companyCount] = await Promise.all([
    env.DB.prepare('SELECT note FROM runs ORDER BY id DESC LIMIT 1').first<{ note: string | null }>(),
    env.DB.prepare('SELECT count(*) AS n FROM jobs WHERE is_active = 1').first<{ n: number }>(),
    env.DB.prepare('SELECT count(*) AS n FROM companies').first<{ n: number }>(),
  ]);

  // The rows are already in place. Only record the run, so a cold start on
  // the free plan stays under its limited number of calls.
  if (jobCount?.n === snapshotJobs.length && companyCount?.n === snapshotCompanies.length) {
    if (lastRun?.note !== SNAPSHOT_MARK) {
      await env.DB.prepare(
        `INSERT INTO runs (finished_at, companies_read, companies_ok, jobs_seen, jobs_kept, jobs_added, jobs_closed, note)
         VALUES (?, ?, ?, ?, ?, 0, 0, ?)`,
      )
        .bind(updatedAt, snapshotCompanies.length, snapshotCompanies.length, snapshotJobs.length, snapshotJobs.length, SNAPSHOT_MARK)
        .run();
    }
    return;
  }

  // Sync the hosted database with the bundled snapshot: deactivate every
  // role, then upsert the fresh ones.
  await env.DB.prepare('UPDATE jobs SET is_active = 0 WHERE is_active = 1').run();

  for (const group of chunks(snapshotCompanies, 25)) {
    await env.DB.batch(
      group.map((company) =>
        env.DB.prepare(INSERT_COMPANY).bind(
          company.id,
          company.name,
          company.source,
          company.slug,
          company.domain,
          company.logo,
          company.accent,
        ),
      ),
    );
  }

  for (const group of chunks(snapshotJobs, 25)) {
    await env.DB.batch(
      group.map((job) =>
        env.DB.prepare(INSERT_JOB).bind(
          job.id,
          job.company_id,
          job.title,
          job.location,
          job.url,
          job.department,
          job.employment_type,
          job.salary,
          job.posted_at,
          job.first_seen_at,
          job.last_seen_at,
        ),
      ),
    );
  }

  await env.DB.prepare(
    `UPDATE companies SET job_count =
       (SELECT count(*) FROM jobs j WHERE j.company_id = companies.id AND j.is_active = 1)`,
  ).run();

  await env.DB.prepare(
    `INSERT INTO runs (finished_at, companies_read, companies_ok, jobs_seen, jobs_kept, jobs_added, jobs_closed, note)
     VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
  )
    .bind(
      updatedAt,
      snapshotCompanies.length,
      snapshotCompanies.length,
      snapshotJobs.length,
      snapshotJobs.length,
      snapshotJobs.length,
      SNAPSHOT_MARK,
    )
    .run();
}

let prepared: Promise<void> | null = null;

function ensureData(env: Env): Promise<void> {
  if (!prepared) {
    prepared = prepare(env).catch((error) => {
      prepared = null;
      throw error;
    });
  }
  return prepared;
}

type JobRow = {
  id: string;
  title: string;
  location: string | null;
  url: string;
  department: string | null;
  employment_type: string | null;
  salary: string | null;
  posted_at: string | null;
  first_seen_at: string;
  company_id: string;
  company_name: string;
  logo: string | null;
  accent: string | null;
  source: string;
};

/**
 * Roles posted once per city often repeat the city in the title, e.g.
 * "Advisor (Porto)" and "Advisor (Athens)". The board keeps one card for that
 * role, so the key ignores a trailing bracket at the end of the title.
 */
const TITLE_KEY_SQL = `lower(CASE WHEN instr(trim(j.title), ' (') > 1 AND trim(j.title) LIKE '%)'
  THEN trim(substr(trim(j.title), 1, instr(trim(j.title), ' (') - 1))
  ELSE trim(j.title) END)`;

/** Older SmartRecruiters rows point at the API; send people to the job page. */
function publicUrl(url: string): string {
  const api = /^https?:\/\/api\.smartrecruiters\.com\/v1\/companies\/([^/]+)\/postings\/([^/?#]+)\/?$/.exec(url);
  if (!api) return url;
  return `https://jobs.smartrecruiters.com/${api[1]}/${api[2]}`;
}

function titleKey(title: string): string {
  let text = title.trim();
  if (text.endsWith(')')) {
    const at = text.indexOf(' (');
    if (at > 0) text = text.slice(0, at).trim();
  }
  return text.toLowerCase();
}

async function listJobs(url: URL, env: Env): Promise<Response> {
  const q = readText(url, 'q');
  const company = readText(url, 'company');
  const department = readText(url, 'department');
  const source = readText(url, 'source');
  const ids = (url.searchParams.get('ids') ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => /^[a-z0-9:._-]{1,80}$/i.test(id))
    .slice(0, 40);
  const limit = readNumber(url, 'limit', DEFAULT_LIMIT, MAX_LIMIT) || DEFAULT_LIMIT;
  const offset = readNumber(url, 'offset', 0, 1_000_000);

  // Rule 3: a card needs a posted date, a remote place and a pay range.
  const where: string[] = [
    'j.is_active = 1',
    "trim(coalesce(j.salary, '')) <> ''",
    "trim(coalesce(j.location, '')) <> ''",
    "trim(coalesce(j.posted_at, j.first_seen_at, '')) <> ''",
  ];
  const binds: unknown[] = [];

  if (q) {
    where.push(
      '(instr(lower(j.title), ?) > 0 OR instr(lower(c.name), ?) > 0 OR instr(lower(coalesce(j.department, \'\')), ?) > 0)',
    );
    binds.push(q, q, q);
  }
  if (company) {
    where.push('c.id = ?');
    binds.push(company);
  }
  if (department) {
    where.push("lower(trim(coalesce(j.department, ''))) = ?");
    binds.push(department);
  }
  if (ids.length > 0) {
    where.push(`j.id IN (${ids.map(() => '?').join(', ')})`);
    binds.push(...ids);
  }
  if (source) {
    where.push('c.source = ?');
    binds.push(source);
  }

  const whereSql = where.join(' AND ');
  const from = 'FROM jobs j JOIN companies c ON c.id = j.company_id';

  // One card per role: the same role is posted once per location, so keep the
  // newest copy of each title and hide the rest.
  const [rows, total] = await Promise.all([
    env.DB.prepare(
      `WITH keyed AS (
         SELECT j.id, j.title, j.location, j.url, j.department, j.employment_type,
                j.salary, j.posted_at, j.first_seen_at,
                c.id AS company_id, c.name AS company_name, c.logo, c.accent, c.source,
                ${TITLE_KEY_SQL} AS title_key
         ${from}
         WHERE ${whereSql}
       ),
       ranked AS (
         SELECT *, row_number() OVER (
           PARTITION BY title_key, company_id
           ORDER BY coalesce(posted_at, first_seen_at) DESC, id
         ) AS rn
         FROM keyed
       )
       SELECT id, title, location, url, department, employment_type, salary,
              posted_at, first_seen_at, company_id, company_name, logo, accent, source
       FROM ranked
       WHERE rn = 1
       ORDER BY coalesce(posted_at, first_seen_at) DESC, id
       LIMIT ? OFFSET ?`,
    )
      .bind(...binds, limit, offset)
      .all<JobRow>(),
    env.DB.prepare(
      `WITH keyed AS (
         SELECT ${TITLE_KEY_SQL} AS title_key, j.company_id
         ${from}
         WHERE ${whereSql}
       )
       SELECT count(*) AS n FROM (SELECT 1 FROM keyed GROUP BY title_key, company_id)`,
    )
      .bind(...binds)
      .first<{ n: number }>(),
  ]);

  const jobs = (rows.results ?? []).map((row) => ({
    id: row.id,
    title: row.title,
    location: row.location,
    url: publicUrl(row.url),
    department: row.department,
    employmentType: row.employment_type,
    salary: row.salary,
    postedAt: row.posted_at ?? row.first_seen_at,
    company: {
      id: row.company_id,
      name: row.company_name,
      logo: row.logo,
      accent: row.accent,
      source: row.source,
    },
  }));

  return json(
    {
      jobs,
      total: total?.n ?? 0,
      next: offset + jobs.length < (total?.n ?? 0) ? offset + jobs.length : null,
    },
    200,
    true,
  );
}

async function listCompanies(url: URL, env: Env): Promise<Response> {
  const limit = readNumber(url, 'limit', 15, MAX_LIMIT) || 15;
  const offset = readNumber(url, 'offset', 0, 1_000_000);

  const rows = await env.DB.prepare(
    `SELECT c.id, c.name, c.logo, c.accent, c.source,
            (SELECT count(*) FROM (
               SELECT 1 FROM jobs j
               WHERE j.company_id = c.id AND j.is_active = 1
                 AND trim(coalesce(j.salary, '')) <> ''
                 AND trim(coalesce(j.location, '')) <> ''
               GROUP BY ${TITLE_KEY_SQL}
             )) AS job_count
     FROM companies c
     WHERE c.active = 1
       AND EXISTS (SELECT 1 FROM jobs j
         WHERE j.company_id = c.id AND j.is_active = 1
           AND trim(coalesce(j.salary, '')) <> ''
           AND trim(coalesce(j.location, '')) <> '')
     ORDER BY job_count DESC, c.name
     LIMIT ? OFFSET ?`,
  )
    .bind(limit, offset)
    .all<{
      id: string;
      name: string;
      logo: string | null;
      accent: string | null;
      source: string;
      job_count: number;
    }>();

  const companies = (rows.results ?? []).map((row) => ({
    id: row.id,
    name: row.name,
    logo: row.logo,
    accent: row.accent,
    source: row.source,
    jobCount: row.job_count,
  }));

  return json({
    companies,
    next: companies.length === limit ? offset + companies.length : null,
  });
}

async function listTeams(env: Env): Promise<Response> {
  const rows = await env.DB.prepare(
    `SELECT min(department) AS name, count(*) AS jobs
     FROM (
       SELECT min(trim(j.department)) AS department
       FROM jobs j
       WHERE j.is_active = 1 AND trim(coalesce(j.department, '')) <> ''
         AND trim(coalesce(j.salary, '')) <> ''
         AND trim(coalesce(j.location, '')) <> ''
       GROUP BY j.company_id, ${TITLE_KEY_SQL}
     )
     GROUP BY lower(department)
     ORDER BY jobs DESC, name`,
  ).all<{ name: string; jobs: number }>();

  return json({
    teams: (rows.results ?? []).map((row) => ({ name: row.name, jobs: row.jobs })),
  });
}

async function getStats(env: Env): Promise<Response> {
  const [jobs, companies, sources, lastRun] = await Promise.all([
    env.DB.prepare(
      `SELECT count(*) AS n FROM (
         SELECT 1 FROM jobs j
         WHERE j.is_active = 1
           AND trim(coalesce(j.salary, '')) <> ''
           AND trim(coalesce(j.location, '')) <> ''
         GROUP BY ${TITLE_KEY_SQL}, j.company_id
       )`,
    ).first<{ n: number }>(),
    env.DB.prepare(
      `SELECT count(*) AS n FROM companies c
       WHERE c.active = 1
         AND EXISTS (SELECT 1 FROM jobs j
           WHERE j.company_id = c.id AND j.is_active = 1
             AND trim(coalesce(j.salary, '')) <> ''
             AND trim(coalesce(j.location, '')) <> '')`,
    ).first<{ n: number }>(),
    env.DB.prepare(
      `SELECT source, count(*) AS jobs, count(DISTINCT company_id) AS companies
       FROM (
         SELECT c.source, j.company_id
         FROM companies c
         JOIN jobs j ON j.company_id = c.id AND j.is_active = 1
           AND trim(coalesce(j.salary, '')) <> ''
           AND trim(coalesce(j.location, '')) <> ''
         GROUP BY c.source, j.company_id, ${TITLE_KEY_SQL}
       )
       GROUP BY source
       ORDER BY jobs DESC`,
    ).all<{ source: string; jobs: number; companies: number }>(),
    env.DB.prepare(
      `SELECT finished_at FROM runs ORDER BY id DESC LIMIT 1`,
    ).first<{ finished_at: string | null }>(),
  ]);

  return json({
    jobs: jobs?.n ?? 0,
    companies: companies?.n ?? 0,
    updatedAt: lastRun?.finished_at ?? null,
    sources: (sources.results ?? []).map((row) => ({
      source: row.source,
      jobs: row.jobs,
      companies: row.companies,
    })),
  });
}

/** The snapshot holds one copy of a role per location; serve one card per role. */
const snapshotUniqueJobs = (() => {
  const seen = new Set<string>();
  return snapshotJobs.filter((job) => {
    // Rule 3: no pay, no date or no place means no card.
    if (!String(job.salary ?? '').trim()) return false;
    if (!String(job.location ?? '').trim()) return false;
    if (!String(job.posted_at ?? job.first_seen_at ?? '').trim()) return false;
    const key = `${job.company_id}|${titleKey(job.title)}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
})();

/** Serves the bundled snapshot when the D1 database is missing or busy. */
function snapshotResponse(url: URL): Response {
  const path = url.pathname;

  if (path === '/api/checkout') {
    return json({ url: null, error: 'Whop is not connected yet.' }, 503);
  }

  if (path === '/api/stats') {
    const companyIds = new Set(snapshotUniqueJobs.map((job) => job.company_id));
    const sources = new Map<string, { jobs: number; companies: Set<string> }>();
    for (const job of snapshotUniqueJobs) {
      const company = snapshotCompanies.find((item) => item.id === job.company_id);
      const source = company?.source ?? 'unknown';
      if (!sources.has(source)) sources.set(source, { jobs: 0, companies: new Set() });
      const entry = sources.get(source)!;
      entry.jobs += 1;
      entry.companies.add(job.company_id);
    }
    return json({
      jobs: snapshotUniqueJobs.length,
      companies: companyIds.size,
      updatedAt,
      sources: [...sources.entries()].map(([source, value]) => ({
        source,
        jobs: value.jobs,
        companies: value.companies.size,
      })),
    });
  }

  if (path === '/api/teams') {
    const counts = new Map<string, number>();
    for (const job of snapshotUniqueJobs) {
      const name = (job.department ?? '').trim();
      if (!name) continue;
      counts.set(name, (counts.get(name) ?? 0) + 1);
    }
    const teams = [...counts.entries()]
      .map(([name, jobs]) => ({ name, jobs }))
      .sort((a, b) => b.jobs - a.jobs || a.name.localeCompare(b.name));
    return json({ teams });
  }

  if (path === '/api/companies') {
    const limit = readNumber(url, 'limit', 15, MAX_LIMIT) || 15;
    const offset = readNumber(url, 'offset', 0, 1_000_000);
    const counts = new Map<string, number>();
    for (const job of snapshotUniqueJobs) counts.set(job.company_id, (counts.get(job.company_id) ?? 0) + 1);
    const list = snapshotCompanies
      .filter((company) => (counts.get(company.id) ?? 0) > 0)
      .map((company) => ({
        id: company.id,
        name: company.name,
        logo: company.logo,
        accent: company.accent,
        source: company.source,
        jobCount: counts.get(company.id) ?? 0,
      }))
      .sort((a, b) => b.jobCount - a.jobCount || a.name.localeCompare(b.name))
      .slice(offset, offset + limit);
    return json({
      companies: list,
      next: list.length === limit ? offset + list.length : null,
    });
  }

  if (path === '/api/jobs') {
    const q = readText(url, 'q');
    const company = readText(url, 'company');
    const department = readText(url, 'department');
    const source = readText(url, 'source');
    const ids = (url.searchParams.get('ids') ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => /^[a-z0-9:._-]{1,80}$/i.test(id))
      .slice(0, 40);
    const limit = readNumber(url, 'limit', DEFAULT_LIMIT, MAX_LIMIT) || DEFAULT_LIMIT;
    const offset = readNumber(url, 'offset', 0, 1_000_000);

    const companyById = new Map(snapshotCompanies.map((item) => [item.id, item]));

    let filtered = snapshotUniqueJobs.filter((job) => {
      const foundCompany = companyById.get(job.company_id);
      if (!foundCompany) return false;
      if (q) {
        const haystack = `${job.title} ${foundCompany.name} ${job.department ?? ''}`.toLowerCase();
        if (!haystack.includes(q)) return false;
      }
      if (company && job.company_id !== company) return false;
      if (department && (job.department ?? '').trim().toLowerCase() !== department) return false;
      if (ids.length > 0 && !ids.includes(job.id)) return false;
      if (source && foundCompany.source !== source) return false;
      return true;
    });

    filtered.sort((a, b) => {
      const aTime = new Date(a.posted_at ?? a.first_seen_at).getTime();
      const bTime = new Date(b.posted_at ?? b.first_seen_at).getTime();
      if (bTime !== aTime) return bTime - aTime;
      return a.id.localeCompare(b.id);
    });

    const page = filtered.slice(offset, offset + limit);
    const jobs = page.map((job) => {
      const foundCompany = companyById.get(job.company_id)!;
      return {
        id: job.id,
        title: job.title,
        location: job.location,
        url: publicUrl(job.url),
        department: job.department,
        employmentType: job.employment_type,
        salary: job.salary,
        postedAt: job.posted_at ?? job.first_seen_at,
        company: {
          id: foundCompany.id,
          name: foundCompany.name,
          logo: foundCompany.logo,
          accent: foundCompany.accent,
          source: foundCompany.source,
        },
      };
    });

    return json(
      {
        jobs,
        total: filtered.length,
        next: offset + jobs.length < filtered.length ? offset + jobs.length : null,
      },
      200,
      true,
    );
  }

  return json({ error: 'Not found' }, 404);
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname.startsWith('/api/')) {
      return hardened(await handleApi(request, url, env, ctx));
    }

    return hardened(await env.ASSETS.fetch(request));
  },
};

async function handleApi(request: Request, url: URL, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (url.pathname === '/api/checkout') return checkoutLink(env);
  if (url.pathname === '/api/unlock') return unlock(request, env);
  if (url.pathname === '/api/whop-webhook') return whopWebhook(request, env);
  if (url.pathname === '/api/session') return sessionInfo(request, env);
  if (url.pathname === '/api/signout') {
    if (request.method !== 'POST') return json({ error: 'Use POST.' }, 405, true);
    return signOut();
  }
  if (url.pathname === '/api/signup') return saveSignup(request, env, ctx);
  if (url.pathname === '/api/owner/signin') return ownerSignin(request, env);
  if (url.pathname === '/api/admin/signups') return adminSignups(request, env);

  // The roles themselves need the paid cookie. Stats, teams and company
  // names stay public for the landing page.
  if (url.pathname === '/api/jobs') {
    const access = await readAccess(request, env);
    if (!access.ok || !access.membershipId) {
      return json({ error: 'Payment required.', code: 'locked' }, 401, true);
    }
    // A cancelled or refunded membership loses access before the cookie ends.
    if (await isRevoked(env, access.membershipId)) {
      return json({ error: 'Payment required.', code: 'locked' }, 401, true);
    }
  }

  if (!env.DB) return snapshotResponse(url);
  try {
    await ensureData(env);
    if (url.pathname === '/api/jobs') return await listJobs(url, env);
    if (url.pathname === '/api/companies') return await listCompanies(url, env);
    if (url.pathname === '/api/teams') return await listTeams(env);
    if (url.pathname === '/api/stats') return await getStats(env);
    return json({ error: 'Not found' }, 404);
  } catch (error) {
    console.error('api error', url.pathname, error);
    return snapshotResponse(url);
  }
}

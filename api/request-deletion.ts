// /api/request-deletion — POST: request account deletion by username (for users who forgot
// their password). Rate limit: 2/username/hour + 3/IP/hour. Uniform response always.
//
// Body: { username: string }
// Generates a deletion token, stores SHA-256 hash, sends confirmation email.
// The actual deletion only happens via /api/confirm-deletion with the token.

import {
  type VercelRequest, type VercelResponse, type RateLimitState,
  resolveSupabaseUrl, readAnonKey, readServiceRoleKey,
  clientIp, parseBody, isValidUsername, normalizeAuthEmail,
  setCommonHeaders, generateToken, hashToken,
  callSupabase, supabaseRestHeaders, supabaseAdminHeaders,
  globalRateLimit, ipBucketLimited, type IpBucket,
  TOKEN_EXPIRY_SECONDS, UNIFORM_DELETION_RESPONSE,
} from './lib/supabase-helpers.js';
import { sendMail } from './lib/mailer.js';
import { deletionEmail } from './lib/email-templates.js';

const SUPABASE_URL = resolveSupabaseUrl();
const ANON_KEY = readAnonKey();
const SERVICE_ROLE_KEY = readServiceRoleKey();

const DELETION_RATE_MAX = 2;
const DELETION_WINDOW_SECONDS = 3600;
const DELETION_IP_MAX = 3;
const DELETION_IP_WINDOW_MS = 3_600_000;
const deletionIpHits: IpBucket = new Map();

const APP_URL = (process.env.APP_URL || '').trim().replace(/\/+$/, '');

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setCommonHeaders(res);
  const method = (req.method || '').toUpperCase();
  if (method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'خدمة حذف الحساب غير مهيأة على الخادم.' });
  }

  if (!APP_URL) {
    return res.status(503).json({ error: 'خدمة حذف الحساب غير مهيأة على الخادم.' });
  }

  const ip = clientIp(req.headers, req.ip || req.socket?.remoteAddress);
  if (ipBucketLimited(deletionIpHits, ip, DELETION_IP_MAX, DELETION_IP_WINDOW_MS)) {
    return res.status(200).json({ ok: true, message: UNIFORM_DELETION_RESPONSE });
  }

  const body = parseBody(req.body);
  const username = typeof body.username === 'string' ? body.username.trim() : '';

  if (!isValidUsername(username)) {
    return res.status(200).json({ ok: true, message: UNIFORM_DELETION_RESPONSE });
  }

  // Per-username rate limit
  const rateState = await globalRateLimit(
    SUPABASE_URL, SERVICE_ROLE_KEY,
    `deletion:${username.toLowerCase()}`,
    DELETION_RATE_MAX,
    DELETION_WINDOW_SECONDS,
  );
  if (rateState !== 'allowed') {
    return res.status(200).json({ ok: true, message: UNIFORM_DELETION_RESPONSE });
  }

  // Look up user
  const email = normalizeAuthEmail(username);
  const userLookup = await callSupabase(
    `${SUPABASE_URL}/auth/v1/admin/users?email=${encodeURIComponent(email)}`,
    {
      method: 'GET',
      headers: supabaseAdminHeaders(SERVICE_ROLE_KEY),
    },
  );

  if (!userLookup?.ok || !Array.isArray(userLookup.data) || userLookup.data.length === 0) {
    return res.status(200).json({ ok: true, message: UNIFORM_DELETION_RESPONSE });
  }

  const userId = userLookup.data[0].id;
  if (typeof userId !== 'string') {
    return res.status(200).json({ ok: true, message: UNIFORM_DELETION_RESPONSE });
  }

  // Check if user has a linked external email — send to that if available, else @veloxai.app
  const profileResult = await callSupabase(
    `${SUPABASE_URL}/rest/v1/user_profiles?user_id=eq.${encodeURIComponent(userId)}&select=external_email`,
    {
      method: 'GET',
      headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, Accept: 'application/json' },
    },
  );
  const externalEmail = profileResult?.ok && Array.isArray(profileResult.data) && profileResult.data.length > 0
    ? profileResult.data[0]?.external_email
    : null;
  const mailTo = typeof externalEmail === 'string' ? externalEmail : email;

  // Invalidate previous deletion tokens
  await callSupabase(
    `${SUPABASE_URL}/rest/v1/account_tokens?user_id=eq.${encodeURIComponent(userId)}&token_type=eq.deletion&consumed_at=is.null`,
    { method: 'DELETE', headers: supabaseRestHeaders(SERVICE_ROLE_KEY) },
  ).catch(() => {});

  // Generate and store token
  const rawToken = generateToken();
  const tokenHash = hashToken(rawToken);

  const storeResult = await callSupabase(
    `${SUPABASE_URL}/rest/v1/account_tokens`,
    {
      method: 'POST',
      headers: { ...supabaseRestHeaders(SERVICE_ROLE_KEY), Prefer: 'return=minimal' },
      body: JSON.stringify({
        user_id: userId,
        token_hash: tokenHash,
        token_type: 'deletion',
        expires_at: new Date(Date.now() + TOKEN_EXPIRY_SECONDS * 1000).toISOString(),
      }),
    },
  );

  if (!storeResult?.ok) {
    console.error('[api/request-deletion] token store failed:', storeResult?.status);
    return res.status(200).json({ ok: true, message: UNIFORM_DELETION_RESPONSE });
  }

  // Send deletion confirmation email
  const confirmUrl = `${APP_URL}/confirm-deletion?token=${rawToken}`;
  const html = deletionEmail({ confirmUrl, expiresInMinutes: TOKEN_EXPIRY_SECONDS / 60 });
  const mailResult = await sendMail({ to: mailTo, subject: 'تأكيد حذف الحساب — Velox AI', html });

  if (!mailResult.ok) {
    console.error('[api/request-deletion] mail failed:', mailResult.error);
    await callSupabase(
      `${SUPABASE_URL}/rest/v1/account_tokens?token_hash=eq.${encodeURIComponent(tokenHash)}`,
      { method: 'DELETE', headers: supabaseRestHeaders(SERVICE_ROLE_KEY) },
    ).catch(() => {});
  }

  return res.status(200).json({ ok: true, message: UNIFORM_DELETION_RESPONSE });
}

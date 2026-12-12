// /api/request-recovery — POST: request password reset by username.
//
// Body: { username: string }
// Rate limit: 3/username/15min + 5/IP/15min. Uniform response always (prevents enumeration).
// Generates a recovery token, stores SHA-256 hash, sends reset email to the user's
// @veloxai.app address. Never reveals whether the username exists.

import {
  type VercelRequest, type VercelResponse, type RateLimitState,
  resolveSupabaseUrl, readAnonKey, readServiceRoleKey,
  clientIp, parseBody, isValidUsername, normalizeAuthEmail,
  setCommonHeaders, generateToken, hashToken,
  callSupabase, supabaseRestHeaders, supabaseAdminHeaders,
  globalRateLimit, ipBucketLimited, type IpBucket,
  TOKEN_EXPIRY_SECONDS, UNIFORM_RESPONSE,
} from './lib/supabase-helpers.js';
import { sendMail } from './lib/mailer.js';
import { recoveryEmail } from './lib/email-templates.js';

const SUPABASE_URL = resolveSupabaseUrl();
const ANON_KEY = readAnonKey();
const SERVICE_ROLE_KEY = readServiceRoleKey();

const RECOVERY_RATE_MAX = 3;
const RECOVERY_WINDOW_SECONDS = 900;
const RECOVERY_IP_MAX = 5;
const RECOVERY_IP_WINDOW_MS = 900_000;
const recoveryIpHits: IpBucket = new Map();

const APP_URL = (process.env.APP_URL || '').trim().replace(/\/+$/, '');

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setCommonHeaders(res);
  const method = (req.method || '').toUpperCase();
  if (method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'خدمة الاستعادة غير مهيأة على الخادم.' });
  }

  if (!APP_URL) {
    return res.status(503).json({ error: 'خدمة الاستعادة غير مهيأة على الخادم.' });
  }

  const ip = clientIp(req.headers, req.ip || req.socket?.remoteAddress);
  if (ipBucketLimited(recoveryIpHits, ip, RECOVERY_IP_MAX, RECOVERY_IP_WINDOW_MS)) {
    // Uniform response even for rate limiting to prevent enumeration
    return res.status(200).json({ ok: true, message: UNIFORM_RESPONSE });
  }

  const body = parseBody(req.body);
  const username = typeof body.username === 'string' ? body.username.trim() : '';

  if (!isValidUsername(username)) {
    // Uniform response
    return res.status(200).json({ ok: true, message: UNIFORM_RESPONSE });
  }

  // Per-username rate limit
  const rateState = await globalRateLimit(
    SUPABASE_URL, SERVICE_ROLE_KEY,
    `recovery:${username.toLowerCase()}`,
    RECOVERY_RATE_MAX,
    RECOVERY_WINDOW_SECONDS,
  );
  if (rateState !== 'allowed') {
    return res.status(200).json({ ok: true, message: UNIFORM_RESPONSE });
  }

  // Look up user by email
  const email = normalizeAuthEmail(username);
  const userLookup = await callSupabase(
    `${SUPABASE_URL}/auth/v1/admin/users?email=${encodeURIComponent(email)}`,
    {
      method: 'GET',
      headers: supabaseAdminHeaders(SERVICE_ROLE_KEY),
    },
  );

  if (!userLookup?.ok || !Array.isArray(userLookup.data) || userLookup.data.length === 0) {
    // User not found — uniform response
    return res.status(200).json({ ok: true, message: UNIFORM_RESPONSE });
  }

  const userId = userLookup.data[0].id;
  if (typeof userId !== 'string') {
    return res.status(200).json({ ok: true, message: UNIFORM_RESPONSE });
  }

  // Invalidate previous recovery tokens
  await callSupabase(
    `${SUPABASE_URL}/rest/v1/account_tokens?user_id=eq.${encodeURIComponent(userId)}&token_type=eq.recovery&consumed_at=is.null`,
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
        token_type: 'recovery',
        expires_at: new Date(Date.now() + TOKEN_EXPIRY_SECONDS * 1000).toISOString(),
      }),
    },
  );

  if (!storeResult?.ok) {
    console.error('[api/request-recovery] token store failed:', storeResult?.status);
    return res.status(200).json({ ok: true, message: UNIFORM_RESPONSE });
  }

  // Send recovery email
  const resetUrl = `${APP_URL}/reset-password?token=${rawToken}`;
  const html = recoveryEmail({ resetUrl, expiresInMinutes: TOKEN_EXPIRY_SECONDS / 60 });
  const mailResult = await sendMail({ to: email, subject: 'استعادة كلمة المرور — Velox AI', html });

  if (!mailResult.ok) {
    console.error('[api/request-recovery] mail failed:', mailResult.error);
    // Rollback token
    await callSupabase(
      `${SUPABASE_URL}/rest/v1/account_tokens?token_hash=eq.${encodeURIComponent(tokenHash)}`,
      { method: 'DELETE', headers: supabaseRestHeaders(SERVICE_ROLE_KEY) },
    ).catch(() => {});
    // Still uniform response — don't reveal mail failure
  }

  return res.status(200).json({ ok: true, message: UNIFORM_RESPONSE });
}

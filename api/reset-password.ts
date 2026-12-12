// /api/reset-password — POST: set a new password using a recovery token.
//
// Body: { token: string, password: string }
// Rate limit: 5/IP/15min. Atomically consumes the token, updates the password via
// Supabase Admin API, invalidates all previous recovery tokens, and attempts to
// terminate existing sessions.

import {
  type VercelRequest, type VercelResponse,
  resolveSupabaseUrl, readServiceRoleKey,
  clientIp, parseBody, hasControlChars,
  setCommonHeaders, hashToken,
  callSupabase, supabaseRestHeaders, supabaseAdminHeaders,
  ipBucketLimited, type IpBucket,
} from './lib/supabase-helpers.js';

const SUPABASE_URL = resolveSupabaseUrl();
const SERVICE_ROLE_KEY = readServiceRoleKey();

const RESET_RATE_IP_MAX = 5;
const RESET_RATE_IP_WINDOW_MS = 900_000;
const resetIpHits: IpBucket = new Map();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setCommonHeaders(res);
  const method = (req.method || '').toUpperCase();
  if (method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'خدمة إعادة التعيين غير مهيأة على الخادم.' });
  }

  const ip = clientIp(req.headers, req.ip || req.socket?.remoteAddress);
  if (ipBucketLimited(resetIpHits, ip, RESET_RATE_IP_MAX, RESET_RATE_IP_WINDOW_MS)) {
    return res.status(429).json({ error: 'محاولات كثيرة جداً الآن. انتظر قليلاً ثم أعد المحاولة.' });
  }

  const body = parseBody(req.body);
  const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
  const newPassword = typeof body.password === 'string' ? body.password : '';

  if (!rawToken || rawToken.length !== 64 || !/^[a-f0-9]{64}$/.test(rawToken)) {
    return res.status(400).json({ error: 'رمز الاستعادة غير صالح.' });
  }
  if (newPassword.length < 6 || newPassword.length > 200 || hasControlChars(newPassword)) {
    return res.status(400).json({ error: 'كلمة المرور يجب أن تكون بين 6 و200 حرف بدون رموز تحكم.' });
  }

  const tokenHash = hashToken(rawToken);

  // Look up the token
  const tokenLookup = await callSupabase(
    `${SUPABASE_URL}/rest/v1/account_tokens?token_hash=eq.${encodeURIComponent(tokenHash)}&token_type=eq.recovery&consumed_at=is.null&select=id,user_id`,
    {
      method: 'GET',
      headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, Accept: 'application/json' },
    },
  );

  if (!tokenLookup?.ok || !Array.isArray(tokenLookup.data) || tokenLookup.data.length === 0) {
    return res.status(400).json({ error: 'رمز الاستعادة غير صالح أو منتهي الصلاحية.' });
  }

  const { user_id: userId } = tokenLookup.data[0];

  // Atomic consume
  const consumeResult = await callSupabase(
    `${SUPABASE_URL}/rest/v1/rpc/consume_account_token`,
    {
      method: 'POST',
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_hash: tokenHash, p_type: 'recovery', p_user_id: userId }),
    },
  );

  if (!consumeResult?.ok || !consumeResult.data) {
    return res.status(400).json({ error: 'رمز الاستعادة غير صالح أو مستخدم مسبقاً.' });
  }

  // Update password via Admin API
  const passwordUpdate = await callSupabase(
    `${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
    {
      method: 'PUT',
      headers: supabaseAdminHeaders(SERVICE_ROLE_KEY),
      body: JSON.stringify({ password: newPassword }),
    },
  );

  if (!passwordUpdate?.ok) {
    console.error('[api/reset-password] admin password update failed:', passwordUpdate?.status);
    return res.status(502).json({ error: 'تعذّر تحديث كلمة المرور. أعد المحاولة.' });
  }

  // Invalidate all recovery tokens for this user (including any that were created concurrently)
  await callSupabase(
    `${SUPABASE_URL}/rest/v1/account_tokens?user_id=eq.${encodeURIComponent(userId)}&token_type=eq.recovery&consumed_at=is.null`,
    { method: 'DELETE', headers: supabaseRestHeaders(SERVICE_ROLE_KEY) },
  ).catch(() => {});

  // Attempt to terminate existing sessions (best-effort)
  await callSupabase(
    `${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}/logout`,
    { method: 'POST', headers: supabaseAdminHeaders(SERVICE_ROLE_KEY) },
  ).catch(() => {});

  return res.status(200).json({ ok: true, message: 'تم تحديث كلمة المرور بنجاح. يمكنك تسجيل الدخول الآن.' });
}

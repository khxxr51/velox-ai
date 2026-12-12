// /api/verify-email — POST: confirm email verification token and activate the pending email.
//
// Body: { token: string }
// Atomically consumes the token (advisory lock + consumed_at IS NULL guard). On success,
// moves pending_email → external_email, sets email_verified_at = now(), clears pending_email.
// The old verified email (if any) is preserved until this succeeds.

import {
  type VercelRequest, type VercelResponse,
  resolveSupabaseUrl, readServiceRoleKey,
  parseBody, hashToken, setCommonHeaders,
  callSupabase, supabaseRestHeaders,
} from './lib/supabase-helpers.js';

const SUPABASE_URL = resolveSupabaseUrl();
const SERVICE_ROLE_KEY = readServiceRoleKey();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setCommonHeaders(res);
  const method = (req.method || '').toUpperCase();
  if (method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'خدمة التحقق غير مهيأة على الخادم.' });
  }

  const body = parseBody(req.body);
  const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
  if (!rawToken || rawToken.length !== 64 || !/^[a-f0-9]{64}$/.test(rawToken)) {
    return res.status(400).json({ error: 'رمز التحقق غير صالح.' });
  }

  const tokenHash = hashToken(rawToken);

  // Look up the token to get user_id (service_role only)
  const tokenLookup = await callSupabase(
    `${SUPABASE_URL}/rest/v1/account_tokens?token_hash=eq.${encodeURIComponent(tokenHash)}&token_type=eq.email_verification&consumed_at=is.null&select=id,user_id`,
    {
      method: 'GET',
      headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, Accept: 'application/json' },
    },
  );

  if (!tokenLookup?.ok || !Array.isArray(tokenLookup.data) || tokenLookup.data.length === 0) {
    return res.status(400).json({ error: 'رمز التحقق غير صالح أو منتهي الصلاحية.' });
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
      body: JSON.stringify({ p_hash: tokenHash, p_type: 'email_verification', p_user_id: userId }),
    },
  );

  if (!consumeResult?.ok || !consumeResult.data) {
    return res.status(400).json({ error: 'رمز التحقق غير صالح أو مستخدم مسبقاً.' });
  }

  // Get the profile to read pending_email
  const profileResult = await callSupabase(
    `${SUPABASE_URL}/rest/v1/user_profiles?user_id=eq.${encodeURIComponent(userId)}&select=pending_email`,
    {
      method: 'GET',
      headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, Accept: 'application/json' },
    },
  );

  const pendingEmail = profileResult?.ok && Array.isArray(profileResult.data) && profileResult.data.length > 0
    ? profileResult.data[0]?.pending_email
    : null;

  if (!pendingEmail || typeof pendingEmail !== 'string') {
    return res.status(400).json({ error: 'لا يوجد بريد قيد التحقق.' });
  }

  // Activate: set external_email = pending_email, email_verified_at = now(), clear pending_email
  const updateResult = await callSupabase(
    `${SUPABASE_URL}/rest/v1/user_profiles?user_id=eq.${encodeURIComponent(userId)}`,
    {
      method: 'PATCH',
      headers: supabaseRestHeaders(SERVICE_ROLE_KEY),
      body: JSON.stringify({
        external_email: pendingEmail,
        email_verified_at: new Date().toISOString(),
        pending_email: null,
        updated_at: new Date().toISOString(),
      }),
    },
  );

  if (!updateResult?.ok) {
    console.error('[api/verify-email] profile update failed:', updateResult?.status);
    return res.status(500).json({ error: 'تعذّر تفعيل البريد. أعد المحاولة.' });
  }

  return res.status(200).json({ ok: true, message: 'تم تأكيد البريد الإلكتروني وتفعيله بنجاح.' });
}

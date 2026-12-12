// /api/verify-email — POST: confirm email verification token and activate the pending email.
//
// Body: { token: string }
// Atomically consumes the token and activates pending_email inside a single
// PostgreSQL transaction (consume_and_verify_email RPC: advisory lock + profile
// row lock FOR UPDATE + consumed_at IS NULL guard). Any failure after the token
// update rolls the whole transaction back, so the token is never burned without
// activating the email. The old verified email (if any) is untouched until the
// RPC succeeds.

import {
  type VercelRequest, type VercelResponse,
  resolveSupabaseUrl, readServiceRoleKey,
  parseBody, hashToken, setCommonHeaders,
  callSupabase,
} from '../supabase-helpers.js';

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

  // Atomic consume + activate (single transaction; see
  // supabase/migrations/20261212180000_atomic_verify_email.sql). Token problems
  // surface as P0001 exceptions whose DETAIL distinguishes the two 400 cases;
  // any other failure rolls back instead of burning the token.
  const rpcResult = await callSupabase(
    `${SUPABASE_URL}/rest/v1/rpc/consume_and_verify_email`,
    {
      method: 'POST',
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_hash: tokenHash, p_user_id: userId }),
    },
  );

  if (!rpcResult?.ok) {
    const detail = typeof rpcResult?.data?.details === 'string' ? rpcResult.data.details : '';
    const message = typeof rpcResult?.data?.message === 'string' ? rpcResult.data.message : '';
    if (detail.includes('NO_PENDING_EMAIL') || message.includes('no pending email')) {
      return res.status(400).json({ error: 'لا يوجد بريد قيد التحقق.' });
    }
    if (detail.includes('TOKEN_INVALID') || message.includes('invalid, expired, or already consumed')) {
      return res.status(400).json({ error: 'رمز التحقق غير صالح أو مستخدم مسبقاً.' });
    }
    console.error('[api/verify-email] atomic activation failed:', rpcResult?.status);
    return res.status(500).json({ error: 'تعذّر تفعيل البريد. أعد المحاولة.' });
  }

  return res.status(200).json({ ok: true, message: 'تم تأكيد البريد الإلكتروني وتفعيله بنجاح.' });
}

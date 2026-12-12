// /api/confirm-deletion — POST: confirm account deletion with a deletion token.
//
// Body: { token: string, confirm: "DELETE" }
// Atomically consumes the deletion token (advisory lock + consumed_at IS NULL).
// Then deletes the auth.users row via Supabase Admin API (ON DELETE CASCADE removes
// user_profiles, account_tokens, user_chats, user_tasks, push_subscriptions, ai_content_reports).
// Does NOT claim success until Supabase confirms the deletion.
// GET requests are rejected (405) — visiting the link does NOT delete anything.

import {
  type VercelRequest, type VercelResponse,
  resolveSupabaseUrl, readServiceRoleKey,
  parseBody,
  setCommonHeaders, hashToken,
  callSupabase, supabaseRestHeaders, supabaseAdminHeaders,
} from './lib/supabase-helpers.js';

const SUPABASE_URL = resolveSupabaseUrl();
const SERVICE_ROLE_KEY = readServiceRoleKey();

const CONFIRM_TEXT = 'DELETE';

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setCommonHeaders(res);
  const method = (req.method || '').toUpperCase();
  if (method !== 'POST') {
    res.setHeader?.('Allow', 'POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة. يجب تأكيد الحذف عبر زر صريح.' });
  }

  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'خدمة حذف الحساب غير مهيأة على الخادم.' });
  }

  const body = parseBody(req.body);
  const rawToken = typeof body.token === 'string' ? body.token.trim() : '';
  const confirm = typeof body.confirm === 'string' ? body.confirm.trim() : '';

  if (!rawToken || rawToken.length !== 64 || !/^[a-f0-9]{64}$/.test(rawToken)) {
    return res.status(400).json({ error: 'رمز الحذف غير صالح.' });
  }
  if (confirm !== CONFIRM_TEXT) {
    return res.status(400).json({ error: 'يجب كتابة DELETE للتأكيد الصريح على الحذف.' });
  }

  const tokenHash = hashToken(rawToken);

  // Look up the token
  const tokenLookup = await callSupabase(
    `${SUPABASE_URL}/rest/v1/account_tokens?token_hash=eq.${encodeURIComponent(tokenHash)}&token_type=eq.deletion&consumed_at=is.null&select=id,user_id`,
    {
      method: 'GET',
      headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, Accept: 'application/json' },
    },
  );

  if (!tokenLookup?.ok || !Array.isArray(tokenLookup.data) || tokenLookup.data.length === 0) {
    return res.status(400).json({ error: 'رمز الحذف غير صالح أو منتهي الصلاحية.' });
  }

  const { user_id: userId } = tokenLookup.data[0];

  // Atomic consume — prevents concurrent deletions
  const consumeResult = await callSupabase(
    `${SUPABASE_URL}/rest/v1/rpc/consume_account_token`,
    {
      method: 'POST',
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ p_hash: tokenHash, p_type: 'deletion', p_user_id: userId }),
    },
  );

  if (!consumeResult?.ok || !consumeResult.data) {
    return res.status(400).json({ error: 'رمز الحذف غير صالح أو مستخدم مسبقاً.' });
  }

  // Delete the user via Admin API — ON DELETE CASCADE removes all related data
  const deleted = await callSupabase(
    `${SUPABASE_URL}/auth/v1/admin/users/${encodeURIComponent(userId)}`,
    {
      method: 'DELETE',
      headers: supabaseAdminHeaders(SERVICE_ROLE_KEY),
    },
  );

  if (!deleted) {
    return res.status(502).json({ error: 'تعذّر حذف الحساب الآن. أعد المحاولة.' });
  }
  if (!deleted.ok) {
    console.error('[api/confirm-deletion] admin delete failed:', deleted.status);
    return res.status(502).json({ error: 'تعذّر حذف الحساب الآن. أعد المحاولة أو تواصل مع الدعم.' });
  }

  return res.status(200).json({ ok: true, message: 'تم حذف حسابك وجميع بياناتك نهائياً.' });
}

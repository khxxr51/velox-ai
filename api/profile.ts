// /api/profile — GET: read profile; POST: link or change external email.
//
// GET requires Bearer token. Returns external_email, email_verified_at, pending_email.
// POST requires Bearer token + current password. Action is "link_email" (no existing email)
// or "change_email" (replacing a verified email). Both validate the password server-side,
// invalidate previous email_verification tokens, store pending_email, generate a token,
// hash it (SHA-256), and send a verification email. The verified email is never replaced
// until the new one is confirmed.

import {
  type VercelRequest, type VercelResponse, type RateLimitState,
  resolveSupabaseUrl, readAnonKey, readServiceRoleKey,
  bearerToken, verifyTokenUser, clientIp, parseBody,
  isValidEmail, hasControlChars, setCommonHeaders,
  generateToken, hashToken, callSupabase, supabaseRestHeaders, supabaseAdminHeaders,
  globalRateLimit, ipBucketLimited, type IpBucket,
  TOKEN_EXPIRY_SECONDS,
} from './_lib/supabase-helpers.js';
import { sendMail } from './_lib/mailer.js';
import { verificationEmail } from './_lib/email-templates.js';

const SUPABASE_URL = resolveSupabaseUrl();
const ANON_KEY = readAnonKey();
const SERVICE_ROLE_KEY = readServiceRoleKey();

const EMAIL_VERIFY_RATE_MAX = 5;
const EMAIL_VERIFY_WINDOW_SECONDS = 600;
const EMAIL_VERIFY_IP_MAX = 10;
const EMAIL_VERIFY_IP_WINDOW_MS = 600_000;
const emailVerifyIpHits: IpBucket = new Map();

const APP_URL = (process.env.APP_URL || '').trim().replace(/\/+$/, '');

async function verifyPassword(email: string, password: string): Promise<boolean> {
  const result = await callSupabase(
    `${SUPABASE_URL}/auth/v1/token?grant_type=password`,
    {
      method: 'POST',
      headers: {
        apikey: ANON_KEY,
        Authorization: `Bearer ${ANON_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email, password }),
    },
    10_000,
  );
  return !!result?.ok;
}

async function invalidateTokens(userId: string, tokenType: string) {
  await callSupabase(
    `${SUPABASE_URL}/rest/v1/account_tokens`,
    {
      method: 'DELETE',
      headers: supabaseRestHeaders(SERVICE_ROLE_KEY),
    },
  ).catch(() => {});
  // Use RPC or direct SQL via REST: delete where user_id matches and token_type matches
  // Since PostgREST doesn't support complex DELETE with body, use filter params
  await callSupabase(
    `${SUPABASE_URL}/rest/v1/account_tokens?user_id=eq.${encodeURIComponent(userId)}&token_type=eq.${encodeURIComponent(tokenType)}&consumed_at=is.null`,
    {
      method: 'DELETE',
      headers: supabaseRestHeaders(SERVICE_ROLE_KEY),
    },
  ).catch(() => {});
}

async function storeToken(userId: string, tokenType: string, tokenHash: string, pendingEmail: string | null) {
  const body: Record<string, unknown> = {
    user_id: userId,
    token_hash: tokenHash,
    token_type: tokenType,
    expires_at: new Date(Date.now() + TOKEN_EXPIRY_SECONDS * 1000).toISOString(),
  };
  if (pendingEmail) body.pending_email = pendingEmail;

  // Insert token
  const tokenResult = await callSupabase(
    `${SUPABASE_URL}/rest/v1/account_tokens`,
    {
      method: 'POST',
      headers: {
        ...supabaseRestHeaders(SERVICE_ROLE_KEY),
        Prefer: 'return=minimal',
      },
      body: JSON.stringify(body),
    },
  );
  if (!tokenResult?.ok) return false;

  // Update pending_email on user_profiles if needed
  if (pendingEmail) {
    await callSupabase(
      `${SUPABASE_URL}/rest/v1/user_profiles?user_id=eq.${encodeURIComponent(userId)}`,
      {
        method: 'PATCH',
        headers: supabaseRestHeaders(SERVICE_ROLE_KEY),
        body: JSON.stringify({ pending_email: pendingEmail, updated_at: new Date().toISOString() }),
      },
    );
  }
  return true;
}

async function getProfile(userId: string) {
  const result = await callSupabase(
    `${SUPABASE_URL}/rest/v1/user_profiles?user_id=eq.${encodeURIComponent(userId)}&select=external_email,email_verified_at,pending_email`,
    {
      method: 'GET',
      headers: {
        apikey: SERVICE_ROLE_KEY,
        Authorization: `Bearer ${SERVICE_ROLE_KEY}`,
        Accept: 'application/json',
      },
    },
  );
  if (!result?.ok || !Array.isArray(result.data) || result.data.length === 0) {
    return { external_email: null, email_verified_at: null, pending_email: null };
  }
  const row = result.data[0];
  return {
    external_email: typeof row.external_email === 'string' ? row.external_email : null,
    email_verified_at: typeof row.email_verified_at === 'string' ? row.email_verified_at : null,
    pending_email: typeof row.pending_email === 'string' ? row.pending_email : null,
  };
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setCommonHeaders(res);
  res.setHeader?.('Access-Control-Allow-Origin', '*');
  res.setHeader?.('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader?.('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  const method = (req.method || '').toUpperCase();
  if (method === 'OPTIONS') return res.status(204).end?.();
  if (method !== 'GET' && method !== 'POST') {
    res.setHeader?.('Allow', 'GET, POST');
    return res.status(405).json({ error: 'طريقة الطلب غير مدعومة.' });
  }

  if (!SUPABASE_URL || !ANON_KEY || !SERVICE_ROLE_KEY) {
    return res.status(503).json({ error: 'خدمة الملف الشخصي غير مهيأة على الخادم.' });
  }

  const token = bearerToken(req.headers);
  const user = token ? await verifyTokenUser(SUPABASE_URL, ANON_KEY, token) : null;
  if (!user || !token) return res.status(401).json({ error: 'انتهت الجلسة. سجّل الدخول من جديد.' });

  if (method === 'GET') {
    const profile = await getProfile(user.id);
    return res.status(200).json(profile);
  }

  // POST — link or change external email
  const ip = clientIp(req.headers, req.ip || req.socket?.remoteAddress);
  if (ipBucketLimited(emailVerifyIpHits, ip, EMAIL_VERIFY_IP_MAX, EMAIL_VERIFY_IP_WINDOW_MS)) {
    return res.status(429).json({ error: 'محاولات كثيرة جداً الآن. انتظر قليلاً ثم أعد المحاولة.' });
  }

  const rateState = await globalRateLimit(
    SUPABASE_URL, SERVICE_ROLE_KEY,
    `email_verify:${user.id}`,
    EMAIL_VERIFY_RATE_MAX,
    EMAIL_VERIFY_WINDOW_SECONDS,
  );
  if (rateState === 'unavailable') return res.status(503).json({ error: 'خدمة البريد غير متاحة الآن. أعد المحاولة بعد لحظات.' });
  if (rateState === 'limited') return res.status(429).json({ error: 'محاولات كثيرة جداً الآن. انتظر قليلاً ثم أعد المحاولة.' });

  const body = parseBody(req.body);
  const action = typeof body.action === 'string' ? body.action : '';
  const newEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';

  if (action !== 'link_email' && action !== 'change_email') {
    return res.status(400).json({ error: 'العملية المطلوبة غير مدعومة.' });
  }
  if (!isValidEmail(newEmail)) return res.status(400).json({ error: 'البريد الإلكتروني غير صالح.' });
  if (newEmail.endsWith('@veloxai.app')) return res.status(400).json({ error: 'لا يمكن استخدام بريد داخلي.' });
  if (password.length < 6 || password.length > 200 || hasControlChars(password)) {
    return res.status(400).json({ error: 'كلمة المرور غير صالحة.' });
  }
  if (!user.email) return res.status(400).json({ error: 'تعذّر التحقق من بيانات الحساب.' });

  const profile = await getProfile(user.id);

  if (action === 'link_email' && profile.external_email) {
    return res.status(409).json({ error: 'الحساب مرتبط ببريد خارجي بالفعل. استخدم تغيير البريد.' });
  }
  if (action === 'change_email' && !profile.external_email) {
    return res.status(400).json({ error: 'لا يوجد بريد مرتبط. استخدم ربط البريد.' });
  }
  if (newEmail === profile.external_email) {
    return res.status(400).json({ error: 'البريد الجديد مطابق للبريد الحالي.' });
  }

  // Check if email is already used by another account
  const existingCheck = await callSupabase(
    `${SUPABASE_URL}/rest/v1/user_profiles?external_email=eq.${encodeURIComponent(newEmail)}&select=user_id`,
    {
      method: 'GET',
      headers: { apikey: SERVICE_ROLE_KEY, Authorization: `Bearer ${SERVICE_ROLE_KEY}`, Accept: 'application/json' },
    },
  );
  if (existingCheck?.ok && Array.isArray(existingCheck.data) && existingCheck.data.length > 0) {
    return res.status(409).json({ error: 'هذا البريد مرتبط بحساب آخر.' });
  }

  // Verify password server-side
  const passwordOk = await verifyPassword(user.email, password);
  if (!passwordOk) return res.status(401).json({ error: 'كلمة المرور غير صحيحة.' });

  // Invalidate previous email_verification tokens
  await invalidateTokens(user.id, 'email_verification');

  // Ensure user_profiles row exists
  await callSupabase(
    `${SUPABASE_URL}/rest/v1/user_profiles`,
    {
      method: 'POST',
      headers: { ...supabaseRestHeaders(SERVICE_ROLE_KEY), Prefer: 'resolution=merge-duplicates,return=minimal' },
      body: JSON.stringify({ user_id: user.id, updated_at: new Date().toISOString() }),
    },
  );

  // Generate token
  const rawToken = generateToken();
  const tokenHash = hashToken(rawToken);

  if (!await storeToken(user.id, 'email_verification', tokenHash, newEmail)) {
    return res.status(500).json({ error: 'تعذّر إنشاء رمز التحقق. أعد المحاولة.' });
  }

  // Send verification email
  const verifyUrl = `${APP_URL}/verify-email?token=${rawToken}`;
  const html = verificationEmail({ verifyUrl, expiresInMinutes: TOKEN_EXPIRY_SECONDS / 60 });
  const mailResult = await sendMail({ to: newEmail, subject: 'تأكيد البريد الإلكتروني — Velox AI', html });

  if (!mailResult.ok) {
    // Rollback: remove the token we just stored
    await invalidateTokens(user.id, 'email_verification');
    if (mailResult.error === 'not_configured') {
      return res.status(503).json({ error: 'خدمة البريد غير مهيأة على الخادم. تواصل مع الدعم.' });
    }
    return res.status(502).json({ error: 'تعذّر إرسال رسالة التحقق. أعد المحاولة لاحقاً.' });
  }

  return res.status(200).json({ ok: true, message: 'تم إرسال رمز التحقق إلى البريد الجديد. تحقق من صندوق الوارد.' });
}

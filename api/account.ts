// Unified account-management router. The five former entry points
// (confirm-deletion, verify-email, reset-password, request-recovery,
// request-deletion) now live under api/lib/account/ and are dispatched
// by the action query param set by the rewrites in vercel.json.
// Each operation keeps its own method guard, rate limits and uniform responses.

import { type VercelRequest, type VercelResponse, setCommonHeaders } from './_lib/supabase-helpers.js';
import confirmDeletion from './_lib/account/confirm-deletion.js';
import verifyEmail from './_lib/account/verify-email.js';
import resetPassword from './_lib/account/reset-password.js';
import requestRecovery from './_lib/account/request-recovery.js';
import requestDeletion from './_lib/account/request-deletion.js';

type AccountHandler = (req: VercelRequest, res: VercelResponse) => Promise<unknown>;
const ROUTES: Record<string, AccountHandler> = {
  'confirm-deletion': confirmDeletion,
  'verify-email': verifyEmail,
  'reset-password': resetPassword,
  'request-recovery': requestRecovery,
  'request-deletion': requestDeletion,
};

function resolveAction(req: VercelRequest): string {
  const q = (req as { query?: Record<string, unknown> }).query?.action;
  if (typeof q === 'string' && q) return q;
  try {
    const raw = (req as { url?: string }).url || '';
    const qm = raw.indexOf('?');
    if (qm < 0) return '';
    return new URLSearchParams(raw.slice(qm + 1)).get('action') || '';
  } catch { return ''; }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  setCommonHeaders(res);
  res.setHeader?.('Access-Control-Allow-Origin', '*');
  res.setHeader?.('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader?.('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  const method = (req.method || '').toUpperCase();
  if (method === 'OPTIONS') return res.status(204).end?.();
  const action = resolveAction(req);
  const fn = ROUTES[action];
  if (!fn) return res.status(404).json({ error: 'المسار غير موجود.' });
  return fn(req, res);
}

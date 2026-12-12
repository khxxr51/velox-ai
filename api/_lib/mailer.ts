// Resend REST API mailer (fail-closed).
// Sends email via POST https://api.resend.com/emails using the RESEND_API_KEY env var.
// When the key or MAIL_FROM is missing, sendMail returns { ok: false, error: 'not_configured' }
// and the caller answers 503 — no silent fallback, no partial delivery.

import { cleanEnvValue } from './supabase-helpers.js';

const RESEND_API_URL = 'https://api.resend.com/emails';
const SEND_TIMEOUT_MS = 10_000;

export type SendMailResult =
  | { ok: true; id: string }
  | { ok: false; error: 'not_configured' | 'invalid_from' | 'send_failed'; detail?: string };

export function getMailerConfig(): { apiKey: string; from: string } | null {
  const apiKey = cleanEnvValue(process.env.RESEND_API_KEY);
  const from = cleanEnvValue(process.env.MAIL_FROM);
  if (!apiKey || apiKey.length < 10 || apiKey.startsWith('YOUR_')) return null;
  if (!from || !from.includes('@')) return null;
  return { apiKey, from };
}

export async function sendMail(params: {
  to: string;
  subject: string;
  html: string;
}): Promise<SendMailResult> {
  const config = getMailerConfig();
  if (!config) return { ok: false, error: 'not_configured' };

  if (!config.from.includes('@') || config.from.length > 254) {
    return { ok: false, error: 'invalid_from' };
  }

  try {
    const response = await fetch(RESEND_API_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        from: config.from,
        to: [params.to],
        subject: params.subject,
        html: params.html,
      }),
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });

    if (!response.ok) {
      const text = await response.text().catch(() => '');
      console.error('[mailer] Resend API error:', response.status, text.slice(0, 200));
      return { ok: false, error: 'send_failed', detail: `status_${response.status}` };
    }

    const data = await response.json().catch(() => null);
    const id = typeof data?.id === 'string' ? data.id : 'unknown';
    return { ok: true, id };
  } catch (err) {
    console.error('[mailer] Resend send failed:', err instanceof Error ? err.message : err);
    return { ok: false, error: 'send_failed', detail: 'network_error' };
  }
}

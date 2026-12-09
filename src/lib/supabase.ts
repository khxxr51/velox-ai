import { createClient, type SupabaseClient } from '@supabase/supabase-js';

// The client is optional on purpose: a deployment (or a local dev run) without the two
// VITE_SUPABASE_* variables must never crash the UI. Every caller checks
// isSupabaseConfigured before using the client.
function readEnv(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' || url.protocol === 'http:';
  } catch {
    return false;
  }
}

const supabaseUrl = readEnv(import.meta.env.VITE_SUPABASE_URL);
const supabaseAnonKey = readEnv(import.meta.env.VITE_SUPABASE_ANON_KEY);

export const isSupabaseConfigured = Boolean(supabaseUrl && supabaseAnonKey && isHttpUrl(supabaseUrl));

let client: SupabaseClient | null = null;

if (isSupabaseConfigured) {
  try {
    client = createClient(supabaseUrl, supabaseAnonKey, {
      auth: {
        persistSession: true,
        autoRefreshToken: true,
        detectSessionInUrl: true,
        storageKey: 'velox_ai_supabase_auth',
      },
    });
  } catch (error) {
    // A malformed URL/key must degrade to offline mode instead of a blank page.
    console.warn('[supabase] client init failed', error);
    client = null;
  }
}

export const supabase = client;
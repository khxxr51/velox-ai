import { Component, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App.tsx';
import './index.css';

const root = createRoot(document.getElementById('root')!);

// Global safety net: any unexpected render error shows a themed Arabic screen with a safe
// reload instead of a white page. Reload never touches localStorage, so chats stay intact.
class ErrorBoundary extends Component<{ children: ReactNode }, { hasError: boolean; error: string | null }> {
  state = { hasError: false, error: null };

  static getDerivedStateFromError() {
    return { hasError: true };
  }

  componentDidCatch(error: unknown) {
    const message = error instanceof Error ? error.message : String(error ?? 'Unknown error');
    console.error('[velox] uncaught UI error', error);
    this.setState({ error: message });
  }

  render() {
    if (!this.state.hasError) return this.props.children;
    return (
      <div
        dir="rtl"
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: '24px',
          background: 'radial-gradient(circle at 30% 20%, #0b1220 0%, #0b0f14 55%, #05070a 100%)',
          color: '#e5e7eb',
          fontFamily: "'Segoe UI', Tahoma, Arial, sans-serif",
        }}
      >
        <div
          style={{
            width: '100%',
            maxWidth: '420px',
            textAlign: 'center',
            background: 'rgba(17, 24, 32, 0.92)',
            border: '1px solid rgba(56, 189, 248, 0.35)',
            borderRadius: '20px',
            padding: '32px 24px',
            boxShadow: '0 24px 60px rgba(0, 0, 0, 0.45)',
          }}
        >
          <img
            src="icons/icon-192.png?v=95"
            alt=""
            width={56}
            height={56}
            style={{
              width: '56px',
              height: '56px',
              margin: '0 auto 16px',
              borderRadius: '16px',
              display: 'block',
              objectFit: 'cover',
            }}
          />
          <h1 style={{ margin: '0 0 10px', fontSize: '19px', fontWeight: 700, color: '#f9fafb' }}>
            حدث خطأ غير متوقع
          </h1>
          <p style={{ margin: '0 0 22px', fontSize: '13.5px', lineHeight: 1.9, color: '#9ca3af' }}>
            لا تقلق — محادثاتك وإعداداتك محفوظة بأمان على جهازك ولم تُمسح. اضغط الزر أدناه للمتابعة من
            حيث توقفت.
          </p>
          <button
            type="button"
            onClick={safeReload}
            style={{
              width: '100%',
              border: 'none',
              borderRadius: '12px',
              padding: '12px 18px',
              background: 'linear-gradient(135deg, #059669, #4F46E5)',
              color: '#ffffff',
              fontSize: '14px',
              fontWeight: 700,
              cursor: 'pointer',
            }}
          >
            إعادة تحميل آمنة
          </button>
          {this.state.error && (
            <p style={{ margin: '14px 0 0', fontSize: '11px', lineHeight: 1.5, color: '#9ca3af', wordBreak: 'break-word' }}>
              {this.state.error}
            </p>
          )}
        </div>
      </div>
    );
  }
}

// Safe reload: drop every cached asset and unregister stale service workers so the
// device picks up the new build (old sw.js would otherwise keep serving the v104 bundle).
const safeReload = async () => {
  try {
    if ('caches' in window) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
    if ('serviceWorker' in navigator) {
      const regs = await navigator.serviceWorker.getRegistrations();
      await Promise.all(regs.map((r) => r.unregister()));
    }
  } catch {
    // ignore cleanup failures — still force a reload below
  }
  window.location.reload();
};

root.render(
  <ErrorBoundary>
    <App />
  </ErrorBoundary>,
);

if ('serviceWorker' in navigator && import.meta.env.PROD) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {});
  });
}
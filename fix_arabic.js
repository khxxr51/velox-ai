const fs = require('fs');
const path = 'C:\\Users\\copar\\Desktop\\1e5e8945\\src\\App.tsx';

let content = fs.readFileSync(path, 'utf8');
const lines = content.split('\n');
const oldBlock = lines.slice(5224, 5415).join('\n');

const newBlock = `  if (!vaultReady) {
    return (
      <div dir="rtl" className="crystal-bg flex min-h-screen flex-col items-center justify-center gap-3 p-4 text-[var(--text-main)]">
        <div className="flex h-12 w-12 items-center justify-center">
          <VeloxLogo size={44} />
        </div>
        <p className="text-xs text-[var(--text-muted)]">جارٍ فك تشفير البيانات LOCAL...</p>
      </div>
    );
  }

  if (vaultLocked) {
    return (
      <div dir="rtl" className="crystal-bg relative flex min-h-screen items-center justify-center p-4 text-[var(--text-main)]">
        <div className="auth-card w-full max-w-sm p-6 text-center">
          <div className="flex justify-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl border border-[#34d399]/40 bg-[#34d399]/15">
              <VeloxLogo size={40} />
            </div>
          </div>
          <h2 className="mt-4 inline-flex items-center justify-center gap-1.5 text-lg font-bold text-[var(--text-strong)]">
            <Icon icon={Lock} className="h-4 w-4" /> القflarebbe محلي
          </h2>
          <p className="mt-1 text-[11px] text-[var(--text-muted)]">
            مhydrاتك ورموز جلستك مشفّرة بـ AES-GCM 256. أ entered رمز PIN لفك القفل.
          </p>
          <input
            type="password"
            maxLength={6}
            inputMode="numeric"
            value={pinInput}
            onChange={(e) => setPinInput(e.target.value)}
            onKeyDown={(e) => e.key === 'Enter' && void handleVaultUnlock()}
            className="mt-3 w-full rounded-xl border border-[#34d399]/30 bg-black/30 px-4 py-2 text-center text-[var(--text-main)] focus:outline-none focus:ring-2 focus:ring-[#34d399]/50"
          />
          {vaultError && <p className="mt-2 text-xs text-red-500 dark:text-red-400">{vaultError}</p>}
          {pinLockRemaining > 0 && (
            <p className="mt-2 inline-flex items-center gap-1 text-xs text-amber-400">
              <Icon icon={Lock} className="h-4.5 w-4.5" /> الإدخل مقفل — انتظار {pinLockRemaining} ثانية.
            </p>
          )}
          <button
            onClick={() => void handleVaultUnlock()}
            disabled={pinLockRemaining > 0 || vaultBusy}
            className="mt-3 w-full rounded-xl bg-[#059669] py-2 text-sm text-white hover:bg-[#064e3b] disabled:opacity-50"
          >
            {vaultBusy ? 'جارٍ التحقق...' : 'فك القفل'}
          </button>
        </div>
      </div>
    );
  }

  if (!currentUser) {
    return (
      <div dir="rtl" className="crystal-bg relative flex min-h-dvh flex-col items-center justify-center overflow-hidden px-4 py-8 text-[var(--text-main)]">
        <div aria-hidden="true" className="pointer-events-none absolute inset-0">
          <div className="absolute -start-20 top-1/4 h-[520px] w-[520px] rounded-full bg-emerald-500/20 blur-[120px]" />
          <div className="absolute end-0 bottom-1/4 h-[420px] w-[420px] rounded-full bg-emerald-700/25 blur-[110px]" />
          <div className="absolute inset-0 bg-[radial-gradient(ellipse_at_center,rgba(16,185,129,0.10),transparent_70%)]" />
        </div>
        <div className="relative z-10 w-full max-w-md">
          <div className="auth-card mb-5 flex flex-col items-center gap-3 rounded-3xl px-6 py-5 text-center">
            <div className="flex h-16 w-16 items-center justify-center rounded-2xl bg-emerald-500/15 ring-1 ring-emerald-400/40 shadow-[0_0_30px_rgba(16,185,129,0.45)]">
              <VeloxLogo size={40} />
            </div>
            <div>
              <h1 className="font-display text-[24px] font-bold leading-tight text-white">Velox AI</h1>
              <p className="mt-0.5 text-xs leading-relaxed text-[var(--text-muted)]">مرحباً بك في عالم الذكاء الاصطناعي المتكامل</p>
            </div>
          </div>
          <div className="auth-card rounded-3xl p-5">
            <div className="auth-tabs mb-4">
              <button
                onClick={() => { setAuthMode("login"); setAuthError(""); }}
                aria-pressed={authMode === "login"}
                className="auth-tab"
              >
                تسجيل الدخول
              </button>
              <button
                onClick={() => { setAuthMode("register"); setAuthError(""); }}
                aria-pressed={authMode === "register"}
                className="auth-tab"
              >
                إنشاء حساب
              </button>
            </div>
            <form onSubmit={handleAuth} className="space-y-3">
              <label className="auth-field">
                <Icon icon={Envelope} className="h-5 w-5 shrink-0 text-emerald-400/80" />
                <input
                  type="text"
                  placeholder="البريد الإلكتروني أو اسم المستخدم"
                  value={nameInput}
                  onChange={(e) => setNameInput(e.target.value)}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className="w-full text-[15px] text-[var(--text-main)] placeholder:text-[var(--text-dim)] focus:outline-none"
                />
                <button type="button" onClick={() => setShowPassword((v) => !v)} title={showPassword ? "إخفاء كلمة المرور" : "إظهر كلمة المرور"} className="shrink-0 text-[var(--text-dim)] transition-colors hover:text-[var(--text-main)]">
                  <span className={showPassword ? "opacity-50" : ""}><Icon icon={Lock} className="h-5 w-5" /></span>
                </button>
              </label>
              <label className="auth-field">
                <Icon icon={Lock} className="h-5 w-5 shrink-0 text-emerald-400/80" />
                <input
                  type={showPassword ? "text" : "password"}
                  placeholder="كلمة المرور"
                  value={passInput}
                  onChange={(e) => setPassInput(e.target.value)}
                  autoCapitalize="none"
                  autoCorrect="off"
                  spellCheck={false}
                  className="w-full text-[15px] text-[var(--text-main)] placeholder:text-[var(--text-dim)] focus:outline-none"
                />
                <span className="shrink-0">
                  {passInput.length > 0 && <Icon icon={Check} className="h-5 w-5 text-emerald-400" />}
                </span>
              </label>
              {authError && <p className="text-xs text-red-400">{authError}</p>}
              {authMode === "login" && (
                <a href="/delete-account" className="block text-left text-xs text-emerald-400/80 hover:text-emerald-300">فقدان كلمة المرور؟</a>
              )}
              {loginLockRemaining > 0 && (
                <p className="inline-flex items-center gap-1 text-xs text-amber-400">
                  <Icon icon={Lock} className="h-4 w-4" /> الدخول مقفل — انتظار {loginLockRemaining} ثانية.
                </p>
              )}
              <button
                type="submit"
                disabled={loginLockRemaining > 0 || authBusy}
                className="btn-emerald w-full rounded-2xl py-3 text-sm"
              >
                {authBusy ? "جارٍ التحقق..." : authMode === "login" ? "تسجيل الدخول" : "brands حساب جديد"}
              </button>
            </form>
            <div className="my-4 flex items-center gap-3 text-[11px] text-[var(--text-dim)]" aria-hidden="true">
              <span className="h-px flex-1 bg-white/10" />
              <span>أو المتابعة عبر</span>
              <span className="h-px flex-1 bg-white/10" />
            </div>
            <button
              type="button"
              onClick={() => void handleGoogleSignIn()}
              disabled={googleBusy || authBusy}
              className="google-pill rounded-xl py-2.5 text-sm"
            >
              <GoogleIcon size={22} />
              <span>المتابعة باستخدام Google</span>
            </button>
            {accounts.length > 0 && authMode === "login" && (
              <div className="mt-3 flex flex-wrap gap-2">
                {accounts.map((acc) => (
                  <button key={acc.id} onClick={() => setNameInput(acc.name)} className="rounded-lg bg-white/[0.05] px-3 py-1 text-xs text-[var(--text-soft)] hover:bg-white/[0.08]">{acc.name}</button>
                ))}
              </div>
            )}
            <button onClick={() => { setAuthMode(authMode === "login" ? "register" : "login"); setAuthError(""); }} className="mt-3 w-full text-center text-xs text-emerald-400 hover:text-emerald-300">
              {authMode === "login" ? "ليس حساب؟ إنشاء حساب جديد" : "العوده لتسجيل الدخول"}
            </button>
          </div>
        </div>
      </div>

    );
  }

  if (currentUser.settings.pinCode && !isUnlocked) {
    return (
      <div dir="rtl" className="crystal-bg relative flex min-h-screen items-center justify-center p-4 text-[var(--text-main)]">
        <div className="auth-card w-full max-w-sm p-6 text-center">
          <div className="flex justify-center"><VeloxLogo size={44} /></div>
          <h2 className="mt-3 inline-flex items-center justify-center gap-1.5 text-lg font-bold text-[var(--text-strong)]"><Icon icon={Lock} className="h-4 w-4" /> أ entered رمز PIN</h2>
          <input
            type="password"
            maxLength={6}
            inputMode="numeric"
            value={pinInput}
            onChange={(e) => setPinInput(e.target.value)}
            onKeyDown={(e) => e.key === "Enter" && handlePinSubmit()}
            className="mt-4 w-full rounded-xl border border-emerald-400/30 bg-black/30 px-4 py-2 text-center text-[var(--text-main)] focus:outline-none focus:ring-2 focus:ring-emerald-400/50"
          />
          {pinLockRemaining > 0 && (
            <p className="mt-2 inline-flex items-center gap-1 text-xs text-amber-400">
              <Icon icon={Lock} className="h-4.5 w-4.5" /> الإدخل مقفل — انتظار {pinLockRemaining} ثانية.
            </p>
          )}
          <div className="mt-4 flex gap-2">
            <button onClick={handlePinSubmit} disabled={pinLockRemaining > 0} className="btn-emerald flex-1 rounded-xl py-2 text-sm">فتح</button>
            <button onClick={() => { setShowLogoutConfirm(true); setSidebarOpen(false); }} className="rounded-xl bg-white/[0.05] px-4 py-2 text-xs text-[var(--text-soft)] hover:bg-white/[0.08]">خروج</button>
          </div>
        </div>
      </div>
    );
  }`;

if (content.indexOf(oldBlock) !== -1) {
    content = content.replace(oldBlock, newBlock);
    fs.writeFileSync(path, content, 'utf8');
    console.log('OK: replaced lines 5225-5415');
} else {
    console.log('FAIL: old block not found');
    console.log('OLD starts with:', JSON.stringify(oldBlock.slice(0, 200)));
    console.log('OLD ends with:', JSON.stringify(oldBlock.slice(-200)));
}
import { VeloxIcon } from './VeloxIcon';

export function VeloxRobot({ className }: { className?: string }) {
  return (
    <div className={`velox-robot ${className ?? ''}`} aria-hidden="true">
      <svg viewBox="0 0 120 120" width="100%" height="100%" fill="none" className="velox-emerald-pulse">
        <defs>
          <radialGradient id="vr-body" cx="50%" cy="38%" r="62%">
            <stop offset="0%" stopColor="#a7f3d0" />
            <stop offset="38%" stopColor="#34d399" />
            <stop offset="74%" stopColor="#059669" />
            <stop offset="100%" stopColor="#03241b" />
          </radialGradient>
          <linearGradient id="vr-shell" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#ffffff" />
            <stop offset="45%" stopColor="#d1fae5" />
            <stop offset="100%" stopColor="#6ee7b7" />
          </linearGradient>
          <radialGradient id="vr-glow" cx="50%" cy="50%" r="55%">
            <stop offset="0%" stopColor="#ecfdf5" />
            <stop offset="45%" stopColor="#34d399" />
            <stop offset="100%" stopColor="#059669" stopOpacity="0" />
          </radialGradient>
        </defs>
        <circle cx="60" cy="60" r="52" fill="url(#vr-glow)" opacity="0.35" />
        <rect x="30" y="35" width="60" height="55" rx="14" fill="#0b2f24" stroke="#6ee7b7" strokeWidth="2" />
        <rect x="20" y="45" width="12" height="30" rx="6" fill="#1e293b" stroke="#34d399" strokeWidth="1.5" />
        <rect x="88" y="45" width="12" height="30" rx="6" fill="#1e293b" stroke="#34d399" strokeWidth="1.5" />
        <circle cx="45" cy="58" r="7" fill="#34d399" className="velox-icon-glow" />
        <circle cx="75" cy="58" r="7" fill="#34d399" className="velox-icon-glow" />
        <rect x="42" y="75" width="36" height="4" rx="2" fill="#a7f3d0" />
        <ellipse cx="60" cy="28" rx="18" ry="10" fill="url(#vr-body)" stroke="#a7f3d0" strokeWidth="1.5" />
        <circle cx="60" cy="18" r="3" fill="#ecfdf5" />
        <path d="M60 10l1.2 3.3 3.3 1.2-3.3 1.2L60 19l-1.2-3.3-3.3-1.2 3.3-1.2Z" fill="#ffffff" opacity="0.85" />
      </svg>
      <VeloxIcon icon="sparkle" className="absolute -top-1 -right-1 w-4 h-4 text-emerald-300" />
    </div>
  );
}

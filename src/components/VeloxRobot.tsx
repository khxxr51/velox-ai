import { VeloxIcon } from './VeloxIcon';

export function VeloxRobot({ className }: { className?: string }) {
  return (
    <div className={`velox-robot ${className ?? ''}`} aria-hidden="true">
      <svg viewBox="0 0 120 120" width="1em" height="1em" fill="none" className="velox-emerald-pulse">
        <defs>
          <radialGradient id="vr-body" cx="50%" cy="40%" r="60%">
            <stop offset="0%" stopColor="#34d399" />
            <stop offset="50%" stopColor="#10b981" />
            <stop offset="100%" stopColor="#047857" />
          </radialGradient>
        </defs>
        <rect x="30" y="35" width="60" height="55" rx="14" fill="#1e293b" stroke="#34d399" strokeWidth="2" />
        <rect x="20" y="45" width="12" height="30" rx="6" fill="#1e293b" stroke="#34d399" strokeWidth="1.5" />
        <rect x="88" y="45" width="12" height="30" rx="6" fill="#1e293b" stroke="#34d399" strokeWidth="1.5" />
        <circle cx="45" cy="58" r="6" fill="#10b981" className="velox-icon-glow" />
        <circle cx="75" cy="58" r="6" fill="#10b981" className="velox-icon-glow" />
        <rect x="42" y="75" width="36" height="4" rx="2" fill="#34d399" />
        <ellipse cx="60" cy="28" rx="18" ry="10" fill="url(#vr-body)" stroke="#6ee7b7" strokeWidth="1.5" />
        <circle cx="60" cy="18" r="3" fill="#6ee7b7" />
      </svg>
      <VeloxIcon icon="sparkle" className="absolute -top-1 -right-1 w-4 h-4 text-emerald-300" />
    </div>
  );
}

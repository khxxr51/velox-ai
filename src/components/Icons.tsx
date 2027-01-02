import { VeloxIcon, VeloxIconType } from './VeloxIcon';

interface IconProps { icon: VeloxIconType; className?: string; weight?: unknown; }

export function Icon({ icon, className, weight }: IconProps) {
  return <VeloxIcon icon={icon} className={className} />;
}

export function DuotoneSend({ className }: { className?: string }) {
  return <Icon icon="send" className={className} />;
}

export function DuotoneMic({ className }: { className?: string }) {
  return <Icon icon="mic" className={className} />;
}

export function DuotoneImage({ className }: { className?: string }) {
  return <Icon icon="image" className={className} />;
}

export function DuotoneAttach({ className }: { className?: string }) {
  return <Icon icon="paperclip" className={className} />;
}

export function DuotoneTasks({ className }: { className?: string }) {
  return <Icon icon="calendarCheck" className={className} />;
}

export function DuotoneNewChat({ className }: { className?: string }) {
  return <Icon icon="plus" className={className} />;
}

export function DuotoneSettings({ className }: { className?: string }) {
  return <Icon icon="gear" className={className} />;
}

// Backwards-compatible alias used in App.tsx for the muted-bell glyph.
export function BellSlash({ className }: { className?: string }) {
  return <Icon icon="bellOff" className={className} />;
}
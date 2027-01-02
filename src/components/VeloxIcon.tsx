import type { ReactNode } from 'react';
import './VeloxIcon3DContent';
import { P } from './VeloxIcon3D';

export const VeloxIcons = {
  Refresh: 'refresh', Undo: 'undo', Restart: 'restart', ArrowDown: 'arrowDown', ArrowUp: 'arrowUp',
  ArrowUpRight: 'arrowUpRight', Bell: 'bell', BellOff: 'bellOff', Book: 'book',
  BookOpen: 'bookOpen', CalendarCheck: 'calendarCheck', Camera: 'camera', Chart: 'chart',
  Check: 'check', CheckCircle: 'checkCircle', Code: 'code', Copy: 'copy', Download: 'download',
  FileText: 'fileText', File: 'file', Play: 'play', Ghost: 'ghost', Globe: 'globe',
  Study: 'study', Image: 'image', Lightbulb: 'lightbulb', Link: 'link', ListChecks: 'listChecks',
  Lock: 'lock', Search: 'search', Mic: 'mic', Moon: 'moon', MoonStars: 'moonStars',
  Palette: 'palette', Paperclip: 'paperclip', Pencil: 'pencil', PhoneCall: 'phoneCall',
  PlayCircle: 'playCircle', Plus: 'plus', Pin: 'pin', PinOff: 'pinOff', Shield: 'shield', ShieldAlert: 'shieldAlert', Activity: 'activity', Wrench: 'wrench', Heart: 'heart',
  SignOut: 'signOut', Sparkle: 'sparkle', Square: 'square', Sun: 'sun', Timer: 'timer',
  Translate: 'translate', Trash: 'trash', User: 'user', UserCircle: 'userCircle',
  Speaker: 'speaker', Gear: 'gear', Send: 'send', Envelope: 'envelope', Menu: 'menu',
  Flag: 'flag', X: 'x', CloseCircle: 'closeCircle',
  Brain: 'brain', Network: 'network', Eye: 'eye', Star: 'star',
} as const;

export type VeloxIconType = (typeof VeloxIcons)[keyof typeof VeloxIcons];

export function VeloxIcon({ icon, className }: { icon: VeloxIconType; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      className={className ? `velox-glass-icon ${className}` : 'velox-glass-icon'}
      aria-hidden="true"
      focusable="false"
    >{P[icon] ?? P.sparkle}</svg>
  );
}
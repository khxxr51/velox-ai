import type { ReactNode } from 'react';

export const VeloxIcons = {
  Refresh: 'refresh', Undo: 'undo', Restart: 'restart', ArrowDown: 'arrowDown',
  ArrowUpRight: 'arrowUpRight', Bell: 'bell', BellOff: 'bellOff', Book: 'book',
  BookOpen: 'bookOpen', CalendarCheck: 'calendarCheck', Camera: 'camera', Chart: 'chart',
  Check: 'check', CheckCircle: 'checkCircle', Code: 'code', Copy: 'copy', Download: 'download',
  FileText: 'fileText', File: 'file', Play: 'play', Ghost: 'ghost', Globe: 'globe',
  Study: 'study', Image: 'image', Lightbulb: 'lightbulb', Link: 'link', ListChecks: 'listChecks',
  Lock: 'lock', Search: 'search', Mic: 'mic', Moon: 'moon', MoonStars: 'moonStars',
  Palette: 'palette', Paperclip: 'paperclip', Pencil: 'pencil', PhoneCall: 'phoneCall',
  PlayCircle: 'playCircle', Plus: 'plus', Pin: 'pin', PinOff: 'pinOff', Shield: 'shield',
  SignOut: 'signOut', Sparkle: 'sparkle', Square: 'square', Sun: 'sun', Timer: 'timer',
  Translate: 'translate', Trash: 'trash', User: 'user', UserCircle: 'userCircle',
  Speaker: 'speaker', Gear: 'gear', Send: 'send', Envelope: 'envelope', Menu: 'menu',
  Flag: 'flag', X: 'x', CloseCircle: 'closeCircle',
} as const;

export type VeloxIconType = (typeof VeloxIcons)[keyof typeof VeloxIcons];

const F = 'currentColor';
const PATHS: Record<VeloxIconType, ReactNode> = {
  refresh: <><path d="M20 12a8 8 0 1 1-2.34-5.66" /><path d="M20 3v4h-4" /></>,
  undo: <><path d="M9 14 4 9l5-5" /><path d="M4 9h9a7 7 0 0 1 0 14h-3" /></>,
  restart: <><path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" /><circle cx="12" cy="12" r="1.6" fill={F} stroke="none" /></>,
  arrowDown: <path d="M12 4v15M6 13l6 6 6-6" />,
  arrowUpRight: <path d="M7 17 17 7M9 7h8v8" />,
  bell: <><path d="M6 16v-5a6 6 0 1 1 12 0v5l1.5 3h-15L6 16Z" /><path d="M10 21a2.2 2.2 0 0 0 4 0" /></>,
  bellOff: <><path d="M6 16v-5a6 6 0 1 1 12 0v5l1.5 3h-15L6 16Z" /><path d="M10 21a2.2 2.2 0 0 0 4 0" /><path d="M4 4l16 16" strokeWidth={2.4} /></>,
  book: <><path d="M5 4a1 1 0 0 1 1-1h13v18H6a1 1 0 0 1-1-1V4Z" /><path d="M5 18a2 2 0 0 1 2-2h12" /></>,
  bookOpen: <><path d="M12 6c-1.6-1.4-3.8-2-7-2v14c3.2 0 5.4.6 7 2 1.6-1.4 3.8-2 7-2V4c-3.2 0-5.4.6-7 2Z" /><path d="M12 6v14" /></>,
  calendarCheck: <><rect x="3.5" y="5" width="17" height="16" rx="2.5" /><path d="M3.5 10h17M8 3v4M16 3v4" /><path d="m9 15.5 2 2 4-4.5" /></>,
  camera: <><rect x="3" y="7" width="18" height="13" rx="2.5" /><path d="M8.5 7 10 4h4l1.5 3" /><circle cx="12" cy="13.5" r="3.5" /></>,
  chart: <><path d="M4 4v16h16" /><path d="M8 16v-5M12 16V7M16 16v-8" strokeWidth={2.6} /></>,
  check: <path d="m3 12.5 4 4L15 8M13 16.5l1.5 1.5L21 10" strokeWidth={2.4} />,
  checkCircle: <><circle cx="12" cy="12" r="8.5" /><path d="m8.5 12.5 2.5 2.5 4.5-5.5" strokeWidth={2.4} /></>,
  code: <path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 4l-3 16" />,
  copy: <><rect x="9" y="9" width="11" height="11" rx="2" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" /></>,
  download: <><path d="M12 3v11M7 10l5 5 5-5" /><path d="M4 17v1a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-1" /></>,
  fileText: <><path d="M6 2h8l5 5v15H6Z" /><path d="M14 2v5h5M9 12h6M9 16h6" /></>,
  file: <><path d="M6 2h8l5 5v15H6Z" /><path d="M14 2v5h5" /></>,
  play: <path d="M7 4.5v15l13-7.5Z" fill={F} stroke="none" />,
  ghost: <><path d="M5 21v-8a7 7 0 0 1 14 0v8l-2.3-1.8-2.4 1.8-2.3-1.8L9.7 21 7.3 19.2 5 21Z" /><circle cx="9.5" cy="11" r="1.1" fill={F} stroke="none" /><circle cx="14.5" cy="11" r="1.1" fill={F} stroke="none" /></>,
  globe: <><circle cx="12" cy="12" r="9" /><path d="M3 12h18M12 3c2.7 2.6 4 5.6 4 9s-1.3 6.4-4 9c-2.7-2.6-4-5.6-4-9s1.3-6.4 4-9Z" /></>,
  study: <><path d="m12 4 10 4.5L12 13 2 8.5 12 4Z" fill={F} stroke="none" /><path d="M6 11v5c0 1.7 2.7 3 6 3s6-1.3 6-3v-5" /><path d="M22 8.5V15" /></>,
  image: <><rect x="3" y="4" width="18" height="16" rx="2.5" /><circle cx="9" cy="9.5" r="1.8" fill={F} stroke="none" /><path d="m4 18 5-5 3 3 4-4 4 4" /></>,
  lightbulb: <><path d="M9 18h6M10 21h4" /><path d="M12 2a7 7 0 0 1 4 12.7c-.6.5-1 1.3-1 2.3H9c0-1-.4-1.8-1-2.3A7 7 0 0 1 12 2Z" /></>,
  link: <><path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.7 1.7" /><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.7-1.7" /></>,
  listChecks: <><path d="M9 6h12M9 12h12M9 18h12" /><path d="m3 6 1.2 1.2L6.5 5M3 12l1.2 1.2L6.5 11M3 18l1.2 1.2L6.5 17" strokeWidth={2.2} /></>,
  lock: <><rect x="4.5" y="10.5" width="15" height="10" rx="2.5" /><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5" /><circle cx="12" cy="15.5" r="1.7" fill={F} stroke="none" /></>,
  search: <><circle cx="10.5" cy="10.5" r="6.5" /><path d="m20.5 20.5-5-5" strokeWidth={2.6} /></>,
  mic: <><rect x="9" y="2.5" width="6" height="11" rx="3" fill={F} stroke="none" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" /><path d="M2.5 11h2M19.5 11h2" strokeWidth={2.4} /></>,
  moon: <path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z" fill={F} stroke="none" />,
  moonStars: <><path d="M17 15.5A6.5 6.5 0 1 1 8.5 7a5.2 5.2 0 0 0 8.5 8.5Z" fill={F} stroke="none" /><path d="M18 3l.6 1.8L20.5 5.4l-1.9.6L18 7.8l-.6-1.8L15.5 5.4l1.9-.6L18 3Z" fill={F} stroke="none" /><path d="M20.5 10l.4 1.2 1.2.4-1.2.4-.4 1.2-.4-1.2-1.2-.4 1.2-.4.4-1.2Z" fill={F} stroke="none" /></>,
  palette: <><path d="M12 3a9 9 0 1 0 0 18c1.2 0 2-.9 2-2 0-.6-.2-1-.5-1.4-.3-.4-.5-.8-.5-1.3 0-1 .8-1.8 2-1.8h2a5 5 0 0 0 5-5C22 5.8 17.5 3 12 3Z" /><circle cx="7.5" cy="10" r="1.3" fill={F} stroke="none" /><circle cx="12" cy="7.5" r="1.3" fill={F} stroke="none" /><circle cx="16.5" cy="10" r="1.3" fill={F} stroke="none" /></>,
  paperclip: <path d="m20 12.5-8.5 8.5a5.5 5.5 0 0 1-8-8L13 3.5a4 4 0 0 1 6 6l-9.5 9.5a2.5 2.5 0 0 1-4-4L14 6.5a1 1 0 0 1 1.5 1.5L7 16.5" />,
  pencil: <><path d="M4 20h4.5L20 8.5a2.1 2.1 0 0 0-3-3L5.5 17 4 20Z" /><path d="m14.5 6 3 3" /></>,
  phoneCall: <><path d="M5 3h4l1.5 5L8 10a12 12 0 0 0 6 6l2-2.5 5 1.5v4a2 2 0 0 1-2.2 2A17.5 17.5 0 0 1 3 5.2 2 2 0 0 1 5 3Z" /><path d="M15 5a5 5 0 0 1 5 5M15 8.5A1.5 1.5 0 0 1 16.5 10" /></>,
  playCircle: <><circle cx="12" cy="12" r="9" fill={F} stroke="none" /><path d="M10 8.5v7l6-3.5Z" fill="#fff" stroke="none" /></>,
  plus: <><circle cx="12" cy="12" r="9" /><path d="M12 8v8M8 12h8" strokeWidth={2.6} /></>,
  pin: <><path d="M9 3h6l-1 7 4 4H6l4-4-1-7Z" fill={F} stroke="none" /><path d="M12 14v7" /></>,
  pinOff: <><path d="M9 3h6l-1 7 4 4H6l4-4-1-7Z" fill={F} stroke="none" /><path d="M12 14v7M4 4l16 16" strokeWidth={2.4} /></>,
  shield: <><path d="M12 2.5 4 5.5V11c0 5 3.4 8.4 8 10.5 4.6-2.1 8-5.5 8-10.5V5.5L12 2.5Z" /><path d="m8.8 11.8 2.2 2.2 4.2-4.8" strokeWidth={2.4} /></>,
  signOut: <><path d="M9 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h3" /><path d="M15 8l4 4-4 4M19 12H9" strokeWidth={2.4} /></>,
  sparkle: <><path d="M12 2l1.8 6.2L20 10l-6.2 1.8L12 18l-1.8-6.2L4 10l6.2-1.8L12 2Z" fill={F} stroke="none" /><path d="M19 15l.9 3 3 .9-3 .9L19 23l-.9-3.1-3-.9 3-.9L19 15Z" fill={F} stroke="none" transform="translate(-1 -1) scale(0.85)" /></>,
  square: <rect x="5.5" y="5.5" width="13" height="13" rx="2" fill={F} stroke="none" />,
  sun: <><circle cx="12" cy="12" r="4" fill={F} stroke="none" /><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.5 4.5l1.8 1.8M17.7 17.7l1.8 1.8M19.5 4.5l-1.8 1.8M6.3 17.7l-1.8 1.8" strokeWidth={2.4} /></>,
  timer: <><circle cx="12" cy="13" r="8" /><path d="M12 9.5V13l2.5 1.8M9.5 2.5h5" strokeWidth={2.4} /></>,
  translate: <><path d="M4 5h8M8 3v2c0 3.5-2 6.5-4.5 8.5M6 8.5c1 2.3 3 4.3 5.5 5.5" /><path d="M12.5 21 17 9l4.5 12M14 17h6" /><path d="M13 21h7" /></>,
  trash: <><path d="M4 6.5h16M9.5 6V4a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 4v2" /><path d="M6 6.5 7.2 20a1.5 1.5 0 0 0 1.5 1.4h6.6a1.5 1.5 0 0 0 1.5-1.4L18 6.5M10 10.5v6M14 10.5v6" /></>,
  user: <><circle cx="12" cy="8" r="3.8" fill={F} stroke="none" /><path d="M4.5 20a7.5 7.5 0 0 1 15 0" strokeWidth={2.4} /></>,
  userCircle: <><circle cx="12" cy="12" r="9" /><circle cx="12" cy="9.5" r="3" fill={F} stroke="none" /><path d="M6 18.5a6.5 6.5 0 0 1 12 0" /></>,
  speaker: <><path d="M4 9.5v5h3.5L13 19V5L7.5 9.5H4Z" fill={F} stroke="none" /><path d="M16 9a4.5 4.5 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11" strokeWidth={2.4} /></>,
  gear: <><path d="M12 8.5A3.5 3.5 0 1 0 12 15.5 3.5 3.5 0 0 0 12 8.5Z" fill={F} stroke="none" /><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5 5l2.1 2.1M16.9 16.9 19 19M19 5l-2.1 2.1M7.1 16.9 5 19" strokeWidth={2.6} /></>,
  send: <path d="M21.5 2.5 11 13M21.5 2.5 14.8 21.5l-3.8-8.5-8.5-3.8L21.5 2.5Z" fill={F} stroke="none" />,
  envelope: <><rect x="3" y="5" width="18" height="14" rx="2.5" /><path d="m3.5 7 8.5 6 8.5-6" /></>,
  menu: <path d="M4 6.5h16M4 12h16M4 17.5h16" strokeWidth={2.6} />,
  flag: <><path d="M5 21V4" /><path d="M5 4h13l-2.5 4L18 12H5" fill={F} stroke="none" /></>,
  x: <path d="m5 5 14 14M19 5 5 19" strokeWidth={2.8} />,
  closeCircle: <><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6M15 9l-6 6" strokeWidth={2.4} /></>,
};

export function VeloxIcon({ icon, className }: { icon: VeloxIconType; className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      width="1em"
      height="1em"
      fill="none"
      stroke="currentColor"
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className ? `velox-solar-icon ${className}` : 'velox-solar-icon'}
      aria-hidden="true"
      focusable="false"
    >{PATHS[icon] ?? PATHS.sparkle}</svg>
  );
}

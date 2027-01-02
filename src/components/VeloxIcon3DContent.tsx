import type { ReactNode } from 'react';
import { P } from './VeloxIcon3D';

const D3 = (
  <defs>
    <radialGradient id="b" cx="42%" cy="34%" r="68%">
      <stop offset="0%" stop-color="#a7f3d0" />
      <stop offset="40%" stop-color="#34d399" />
      <stop offset="78%" stop-color="#059669" />
      <stop offset="100%" stop-color="#03241b" />
    </radialGradient>
    <linearGradient id="s" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#ffffff" />
      <stop offset="50%" stop-color="#d1fae5" />
      <stop offset="100%" stop-color="#6ee7b7" />
    </linearGradient>
    <linearGradient id="a" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#ecfdf5" />
      <stop offset="100%" stop-color="#34d399" />
    </linearGradient>
    <radialGradient id="gl" cx="50%" cy="50%" r="50%">
      <stop offset="0%" stop-color="#ecfdf5" />
      <stop offset="60%" stop-color="#34d399" stop-opacity="0.5" />
      <stop offset="100%" stop-color="#059669" stop-opacity="0" />
    </radialGradient>
  </defs>
);

const G = ({ children }: { children: ReactNode }) => <>{D3}{children}</>;

P.sparkle = <G><circle cx="12" cy="12" r="9" fill="url(#gl)" /><path d="M12 2l1.8 6.2L20 10l-6.2 1.8L12 18l-1.8-6.2L4 10l6.2-1.8L12 2Z" fill="url(#a)" stroke="url(#s)" stroke-width="0.5" /></G>;
P.camera = <G><rect x="3" y="7" width="18" height="13" rx="2.5" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><path d="M8.5 7L10 4h4l1.5 3" stroke="url(#s)" stroke-width="1.5" fill="none" stroke-linecap="round" /><circle cx="12" cy="13.5" r="3.5" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" /><circle cx="12" cy="13.5" r="1.6" fill="#ffffff" opacity="0.6" /></G>;
P.image = <G><rect x="3" y="4" width="18" height="16" rx="2.5" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><circle cx="9" cy="9.5" r="1.8" fill="url(#a)" stroke="url(#s)" stroke-width="1" /><path d="m4 18 5-5 3 3 4-4 4 4" stroke="url(#s)" stroke-width="1.5" fill="none" stroke-linecap="round" stroke-linejoin="round" /></G>;
P.paperclip = <G><path d="m20 12.5-8.5 8.5a5.5 5.5 0 0 1-8-8L13 3.5a4 4 0 0 1 6 6l-9.5 9.5a2.5 2.5 0 0 1-4-4L14 6.5a1 1 0 0 1 1.5 1.5L7 16.5" fill="none" stroke="url(#s)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" /></G>;
P.mic = <G><rect x="9" y="2.5" width="6" height="11" rx="3" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><path d="M5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21M8.5 21h7" stroke="url(#s)" stroke-width="1.5" fill="none" stroke-linecap="round" /><path d="M2.5 11h2M19.5 11h2" stroke="url(#a)" stroke-width="2" stroke-linecap="round" /></G>;
P.send = <G><path d="M21.5 2.5 11 13M21.5 2.5 14.8 21.5l-3.8-8.5-8.5-3.8L21.5 2.5Z" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /></G>;
P.globe = <G><circle cx="12" cy="12" r="9" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><path d="M3 12h18M12 3c2.7 2.6 4 5.6 4 9s-1.3 6.4-4 9c-2.7-2.6-4-5.6-4-9s1.3-6.4 4-9Z" stroke="url(#a)" stroke-width="1.5" fill="none" /></G>;
P.search = <G><circle cx="10.5" cy="10.5" r="6.5" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><path d="m20.5 20.5-5-5" stroke="url(#a)" stroke-width="2" stroke-linecap="round" /></G>;
P.lightbulb = <G><path d="M9 18h6M10 21h4" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" /><path d="M12 2a7 7 0 0 1 4 12.7c-.6.5-1 1.3-1 2.3H9c0-1-.4-1.8-1-2.3A7 7 0 0 1 12 2Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></G>;
P.book = <G><path d="M5 4a1 1 0 0 1 1-1h13v18H6a1 1 0 0 1-1-1V4Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M5 18a2 2 0 0 1 2-2h12" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" /></G>;
P.translate = <G><path d="M4 5h8M8 3v2c0 3.5-2 6.5-4.5 8.5M6 8.5c1 2.3 3 4.3 5.5 5.5" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M12.5 21 17 9l4.5 12M14 17h6M13 21h7" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.calendar = <G><rect x="3.5" y="5" width="17" height="16" rx="2.5" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M3.5 10h17M8 3v4M16 3v4" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" /><path d="m9 15.5 2 2 4-4.5" stroke="url(#a)" stroke-width="2" stroke-linecap="round" fill="none" /></G>;
P.calendarCheck = P.calendar;
P.gear = <G><circle cx="12" cy="12" r="3.5" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" /><path d="M12 2.5v3M12 18.5v3M2.5 12h3M18.5 12h3M5 5l2.1 2.1M16.9 16.9 19 19M19 5l-2.1 2.1M7.1 16.9 5 19" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" /></G>;
P.plus = <G><circle cx="12" cy="12" r="9" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><path d="M12 8v8M8 12h8" stroke="url(#a)" stroke-width="2" stroke-linecap="round" /></G>;
P.bell = <G><path d="M6 16v-5a6 6 0 1 1 12 0v5l1.5 3h-15L6 16Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /><path d="M10 21a2.2 2.2 0 0 0 4 0" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" /></G>;
P.moon = <G><path d="M20 14.5A8.5 8.5 0 1 1 9.5 4a7 7 0 0 0 10.5 10.5Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /></G>;
P.sun = <G><circle cx="12" cy="12" r="4" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" /><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.5 4.5l1.8 1.8M17.7 17.7l1.8 1.8M19.5 4.5l-1.8 1.8M6.3 17.7l-1.8 1.8" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" /></G>;
P.user = <G><circle cx="12" cy="8" r="3.8" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" /><path d="M4.5 20a7.5 7.5 0 0 1 15 0" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.signOut = <G><path d="M9 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h3" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /><path d="M15 8l4 4-4 4M19 12H9" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" /></G>;
P.menu = <G><path d="M4 6.5h16M4 12h16M4 17.5h16" stroke="url(#a)" stroke-width="2" stroke-linecap="round" /></G>;
P.flag = <G><path d="M5 21V4" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" /><path d="M5 4h13l-2.5 4L18 12H5" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /></G>;
P.trash = <G><path d="M4 6.5h16M9.5 6V4a1.5 1.5 0 0 1 1.5-1.5h2A1.5 1.5 0 0 1 14.5 4v2" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M6 6.5 7.2 20a1.5 1.5 0 0 0 1.5 1.4h6.6a1.5 1.5 0 0 0 1.5-1.4L18 6.5M10 10.5v6M14 10.5v6" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" /></G>;
P.lock = <G><rect x="4.5" y="10.5" width="15" height="10" rx="2.5" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M8 10.5V7a4 4 0 0 1 8 0v3.5" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><circle cx="12" cy="15.5" r="1.7" fill="url(#a)" /></G>;
P.shield = <G><path d="M12 2.5 4 5.5V11c0 5 3.4 8.4 8 10.5 4.6-2.1 8-5.5 8-10.5V5.5L12 2.5Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="m8.8 11.8 2.2 2.2 4.2-4.8" stroke="url(#a)" stroke-width="2" stroke-linecap="round" fill="none" /></G>;
P.brain = <G><path d="M12 3c-2.5 0-4.5 1.5-5 3.5-.8.2-1.5.7-2 1.3-1 .9-1.3 2.3-.9 3.5.2.5.1 1.1-.2 1.5-.4.4-1 .5-1.5.2-.6-.4-.9-1.1-.9-1.8v-.5c-.7.3-1.2.8-1.5 1.4-1 1.6-.6 3.7.7 5 .7.6 1.6.9 2.5.8.4 1.3 1.4 2.3 2.7 2.7.2 1 .9 1.7 1.8 2.1.8.3 1.7.3 2.5 0 .9-.4 1.6-1.1 1.8-2.1 1.3-.4 2.3-1.4 2.7-2.7.9.1 1.8-.2 2.5-.8 1.3-1.3 1.7-3.4.7-5-.3-.6-.8-1.1-1.5-1.4v.5c0 .7-.3 1.4-.9 1.8-.5.3-1.1.2-1.5-.2-.3-.4-.4-1-.2-1.5.4-1.2.1-2.6-.9-3.5-.5-.6-1.2-1.1-2-1.3-.5-2-2.5-3.5-5-3.5Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><circle cx="8.5" cy="9.5" r="1.1" fill="url(#a)" /><circle cx="15.5" cy="9.5" r="1.1" fill="url(#a)" /><path d="M9 17c.6-1 2-1.5 3-1.5s2.4.5 3 1.5" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" /></G>;
P.network = <G><circle cx="6" cy="6" r="2" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" /><circle cx="18" cy="6" r="2" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" /><circle cx="12" cy="18" r="2" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" /><path d="m8 7 4 4M16 7l-4 4M8 17l4-4M16 17l-4-4" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" /></G>;
P.star = <G><path d="M12 2l3.2 6.5L22 9.5l-5 5 1.2 6.8L12 18l-6.2 3.8L7 14.5l-5-5 6.8-1Z" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /></G>;
P.eye = <G><path d="M2 12s3.5-6 10-6 10 6 10 6-3.5 6-10 6-10-6-10-6Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><circle cx="12" cy="12" r="3.5" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" /></G>;
P.check = <G><path d="m3 12.5 4 4L15 8M13 16.5l1.5 1.5L21 10" stroke="url(#a)" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" fill="none" /></G>;
P.checkCircle = <G><circle cx="12" cy="12" r="8.5" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><path d="m8.5 12.5 2.5 2.5 4.5-5.5" stroke="url(#a)" stroke-width="2" stroke-linecap="round" fill="none" /></G>;
P.x = <G><path d="m5 5 14 14M19 5 5 19" stroke="url(#s)" stroke-width="2" stroke-linecap="round" fill="none" /></G>;
P.closeCircle = <G><circle cx="12" cy="12" r="9" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><path d="m9 9 6 6M15 9l-6 6" stroke="url(#a)" stroke-width="2" stroke-linecap="round" fill="none" /></G>;
P.copy = <G><rect x="9" y="9" width="11" height="11" rx="2" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.download = <G><path d="M12 3v11M7 10l5 5 5-5" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M4 17v1a3 3 0 0 0 3 3h10a3 3 0 0 0 3-3v-1" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.play = <G><path d="M7 4.5v15l13-7.5Z" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /></G>;
P.square = <G><rect x="5.5" y="5.5" width="13" height="13" rx="2" fill="url(#b)" stroke="url(#a)" stroke-width="1" stroke-linejoin="round" /></G>;
P.timer = <G><circle cx="12" cy="13" r="8" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><path d="M12 9.5V13l2.5 1.8M9.5 2.5h5" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.heart = <G><path d="M19 14c1.49-1.46 3-3.21 3-5.5A5.5 5.5 0 0 0 16.5 3c-1.76 0-3.05 1.29-4 2.6-0.95-1.31-2.24-2.6-4-2.6A5.5 5.5 0 0 0 2 8.5c0 2.3 1.5 4.04 3 5.5l7 7Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /><path d="M12 21l7-7" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" /></G>;
P.activity = <G><path d="M3 12h4l2.2-5 3.6 10 2.2-5H21" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none" /></G>;
P.wrench = <G><path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 19l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.4 2.4-2.8-.6-.6-2.8 2.9-2.4Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></G>;
P.palette = <G><path d="M12 3a9 9 0 1 0 0 18c1.2 0 2-.9 2-2 0-.6-.2-1-.5-1.4-.3-.4-.5-.8-.5-1.3 0-1 .8-1.8 2-1.8h2a5 5 0 0 0 5-5C22 5.8 17.5 3 12 3Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><circle cx="7.5" cy="10" r="1.3" fill="url(#a)" /><circle cx="12" cy="7.5" r="1.3" fill="url(#a)" /><circle cx="16.5" cy="10" r="1.3" fill="url(#a)" /></G>;
P.code = <G><path d="m8 7-5 5 5 5M16 7l5 5-5 5M13.5 4l-3 16" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none" /></G>;
P.study = <G><path d="m12 4 10 4.5L12 13 2 8.5 12 4Z" fill="url(#a)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M6 11v5c0 1.7 2.7 3 6 3s6-1.3 6-3v-5" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M22 8.5V15" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" /></G>;
P.bellOff = <G><path d="M6 16v-5a6 6 0 1 1 12 0v5l1.5 3h-15L6 16Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /><path d="M10 21a2.2 2.2 0 0 0 4 0" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" /><path d="M4 4l16 16" stroke="url(#a)" stroke-width="2" stroke-linecap="round" fill="none" /></G>;
P.moonStars = <G><path d="M17 15.5A6.5 6.5 0 1 1 8.5 7a5.2 5.2 0 0 0 8.5 8.5Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><path d="M18 3l.6 1.8L20.5 5.4l-1.9.6L18 7.8l-.6-1.8L15.5 5.4l1.9-.6L18 3Z" fill="url(#a)" stroke="url(#s)" stroke-width="0.8" stroke-linejoin="round" /><path d="M20.5 10l.4 1.2 1.2.4-1.2.4-.4 1.2-.4-1.2-1.2-.4 1.2-.4.4-1.2Z" fill="url(#a)" stroke="url(#s)" stroke-width="0.8" stroke-linejoin="round" /></G>;
P.moonNight = P.moon;
P.sunDay = P.sun;
P.undo = <G><path d="M9 14 4 9l5-5" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M4 9h9a7 7 0 0 1 0 14h-3" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.chart = <G><path d="M4 4v16h16" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M8 16v-5M12 16V7M16 16v-8" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.pencil = <G><path d="M4 20h4.5L20 8.5a2.1 2.1 0 0 0-3-3L5.5 17 4 20Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" /><path d="m14.5 6 3 3" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.pin = <G><path d="M9 3h6l-1 7 4 4H6l4-4-1-7Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M12 14v7" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.pinOff = <G><path d="M9 3h6l-1 7 4 4H6l4-4-1-7Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M12 14v7M4 4l16 16" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.restart = <G><path d="M21 12a9 9 0 1 1-2.64-6.36" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M21 3v6h-6" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><circle cx="12" cy="12" r="1.6" fill="url(#a)" /></G>;
P.refresh = <G><path d="M20 12a8 8 0 1 1-2.34-5.66" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M20 3v4h-4" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.bookOpen = <G><path d="M12 6c-1.6-1.4-3.8-2-7-2v14c3.2 0 5.4.6 7 2 1.6-1.4 3.8-2 7-2V4c-3.2 0-5.4.6-7 2Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M12 6v14" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.fileText = <G><path d="M6 2h8l5 5v15H6Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M14 2v5h5M9 12h6M9 16h6" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.file = <G><path d="M6 2h8l5 5v15H6Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M14 2v5h5" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.ghost = <G><path d="M5 21v-8a7 7 0 0 1 14 0v8l-2.3-1.8-2.4 1.8-2.3-1.8L9.7 21 7.3 19.2 5 21Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><circle cx="9.5" cy="11" r="1.1" fill="url(#a)" /><circle cx="14.5" cy="11" r="1.1" fill="url(#a)" /></G>;
P.link = <G><path d="M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1.7 1.7" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1.7-1.7" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.listChecks = <G><path d="M9 6h12M9 12h12M9 18h12" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="m3 6 1.2 1.2L6.5 5M3 12l1.2 1.2L6.5 11M3 18l1.2 1.2L6.5 17" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" fill="none" /></G>;
P.phoneCall = <G><path d="M5 3h4l1.5 5L8 10a12 12 0 0 0 6 6l2-2.5 5 1.5v4a2 2 0 0 1-2.2 2A17.5 17.5 0 0 1 3 5.2 2 2 0 0 1 5 3Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round" /><path d="M15 5a5 5 0 0 1 5 5M15 8.5A1.5 1.5 0 0 1 16.5 10" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.playCircle = <G><circle cx="12" cy="12" r="9" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><path d="M10 8.5v7l6-3.5Z" fill="url(#a)" /></G>;
P.userCircle = <G><circle cx="12" cy="12" r="9" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" /><circle cx="12" cy="9.5" r="3" fill="url(#a)" /><path d="M6 18.5a6.5 6.5 0 0 1 12 0" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.speaker = <G><path d="M4 9.5v5h3.5L13 19V5L7.5 9.5H4Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M16 9a4.5 4.5 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.envelope = <G><rect x="3" y="5" width="18" height="14" rx="2.5" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="m3.5 7 8.5 6 8.5-6" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.arrowDown = <G><path d="M12 4v15" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M6 13l6 6 6-6" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.arrowUp = <G><path d="M12 20v-15" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M6 11l6-6 6 6" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.arrowUpRight = <G><path d="M7 17 17 7" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /><path d="M9 7h8v8" stroke="url(#s)" stroke-width="1.5" stroke-linecap="round" fill="none" /></G>;
P.shieldAlert = <G><path d="M12 2.5 4 5.5V11c0 5 3.4 8.4 8 10.5 4.6-2.1 8-5.5 8-10.5V5.5L12 2.5Z" fill="url(#b)" stroke="url(#s)" stroke-width="1.5" stroke-linejoin="round" /><path d="M12 7.5v4.2" stroke="url(#a)" stroke-width="1.5" stroke-linecap="round" fill="none" /><circle cx="12" cy="16" r="1.1" fill="url(#a)" /></G>;
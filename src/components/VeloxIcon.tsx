import { Icon as IconifyIcon } from '@iconify/react';
import type { IconifyIcon as IconifyIconType } from '@iconify/react';
import AddCircleBold from '@iconify/icons-solar/add-circle-bold';
import ArrowDownBold from '@iconify/icons-solar/arrow-down-bold';
import RefreshBold from '@iconify/icons-solar/refresh-bold';
import BellBold from '@iconify/icons-solar/bell-bold';
import BellOffBold from '@iconify/icons-solar/bell-off-bold';
import BookBold from '@iconify/icons-solar/book-bold';
import BookBookmarkBold from '@iconify/icons-solar/book-bookmark-bold';
import CalendarMarkBold from '@iconify/icons-solar/calendar-mark-bold';
import CameraBold from '@iconify/icons-solar/camera-bold';
import ChartSquareBold from '@iconify/icons-solar/chart-square-bold';
import CheckCircleBold from '@iconify/icons-solar/check-circle-bold';
import CheckReadBold from '@iconify/icons-solar/check-read-bold';
import CodeSquareBold from '@iconify/icons-solar/code-square-bold';
import CopyBold from '@iconify/icons-solar/copy-bold';
import DownloadMinimalisticBold from '@iconify/icons-solar/download-minimalistic-bold';
import DocumentTextBold from '@iconify/icons-solar/document-text-bold';
import DocumentBold from '@iconify/icons-solar/document-bold';
import PlayBold from '@iconify/icons-solar/play-bold';
import GhostBold from '@iconify/icons-solar/ghost-bold';
import EarthBold from '@iconify/icons-solar/earth-bold';
import SquareAcademicCapBold from '@iconify/icons-solar/square-academic-cap-bold';
import GalleryWideBold from '@iconify/icons-solar/gallery-wide-bold';
import LightbulbBold from '@iconify/icons-solar/lightbulb-bold';
import LinkBold from '@iconify/icons-solar/link-bold';
import ClipboardListBold from '@iconify/icons-solar/clipboard-list-bold';
import LockBold from '@iconify/icons-solar/lock-bold';
import MagniferBold from '@iconify/icons-solar/magnifer-bold';
import MicrophoneLargeBold from '@iconify/icons-solar/microphone-large-bold';
import MoonBold from '@iconify/icons-solar/moon-bold';
import MoonStarsBold from '@iconify/icons-solar/moon-stars-bold';
import PaletteBold from '@iconify/icons-solar/palette-bold';
import PaperclipBold from '@iconify/icons-solar/paperclip-bold';
import PenNewSquareBold from '@iconify/icons-solar/pen-new-square-bold';
import PhoneCallingBold from '@iconify/icons-solar/phone-calling-bold';
import PlayCircleBold from '@iconify/icons-solar/play-circle-bold';
import PinBold from '@iconify/icons-solar/pin-bold';
import ShieldCheckBold from '@iconify/icons-solar/shield-check-bold';
import Logout2Bold from '@iconify/icons-solar/logout-2-bold';
import StarsBold from '@iconify/icons-solar/stars-bold';
import StopBold from '@iconify/icons-solar/stop-bold';
import SunBold from '@iconify/icons-solar/sun-bold';
import ClockCircleBold from '@iconify/icons-solar/clock-circle-bold';
import TranslationBold from '@iconify/icons-solar/translation-bold';
import TrashBinTrashBold from '@iconify/icons-solar/trash-bin-trash-bold';
import UserBold from '@iconify/icons-solar/user-bold';
import VolumeLoudBold from '@iconify/icons-solar/volume-loud-bold';
import SettingsBold from '@iconify/icons-solar/settings-bold';
import Plain3BoldDuotone from '@iconify/icons-solar/plain-3-bold-duotone';
import LetterBold from '@iconify/icons-solar/letter-bold';
import HamburgerMenuBold from '@iconify/icons-solar/hamburger-menu-bold';
import FlagBold from '@iconify/icons-solar/flag-bold';
import CloseCircleBold from '@iconify/icons-solar/close-circle-bold';
import UndoLeftRoundBold from '@iconify/icons-solar/undo-left-round-bold';
import BookmarkBold from '@iconify/icons-solar/bookmark-bold';
import RestartBold from '@iconify/icons-solar/restart-bold';

// Solar bold identity: filled geometric glyphs that stay legible at small
// sizes. Color is inherited from the parent button (text-white, text-sky-400,
// text-amber-300, ...) — never forced here — so each control keeps the bright
// tint its label already declares. The send plane uses bold-duotone so it
// reads as a solid white paper plane on the electric gradient.
export type VeloxIconType = IconifyIconType;

export const VeloxIcons = {
  Refresh: RefreshBold,
  Undo: UndoLeftRoundBold,
  Restart: RestartBold,
  ArrowDown: ArrowDownBold,
  Bell: BellBold,
  BellOff: BellOffBold,
  Book: BookBold,
  BookOpen: BookBookmarkBold,
  CalendarCheck: CalendarMarkBold,
  Camera: CameraBold,
  Chart: ChartSquareBold,
  Check: CheckReadBold,
  CheckCircle: CheckCircleBold,
  Code: CodeSquareBold,
  Copy: CopyBold,
  Download: DownloadMinimalisticBold,
  FileText: DocumentTextBold,
  File: DocumentBold,
  Play: PlayBold,
  Ghost: GhostBold,
  Globe: EarthBold,
  Study: SquareAcademicCapBold,
  Image: GalleryWideBold,
  Lightbulb: LightbulbBold,
  Link: LinkBold,
  ListChecks: ClipboardListBold,
  Lock: LockBold,
  Search: MagniferBold,
  Mic: MicrophoneLargeBold,
  Moon: MoonBold,
  MoonStars: MoonStarsBold,
  Palette: PaletteBold,
  Paperclip: PaperclipBold,
  Pencil: PenNewSquareBold,
  PhoneCall: PhoneCallingBold,
  PlayCircle: PlayCircleBold,
  Plus: AddCircleBold,
  Pin: PinBold,
  PinOff: BookmarkBold,
  Shield: ShieldCheckBold,
  SignOut: Logout2Bold,
  Sparkle: StarsBold,
  Square: StopBold,
  Sun: SunBold,
  Timer: ClockCircleBold,
  Translate: TranslationBold,
  Trash: TrashBinTrashBold,
  User: UserBold,
  Speaker: VolumeLoudBold,
  Gear: SettingsBold,
  Send: Plain3BoldDuotone,
  Envelope: LetterBold,
  Menu: HamburgerMenuBold,
  Flag: FlagBold,
  X: CloseCircleBold,
  CloseCircle: CloseCircleBold,
} as const;

export function VeloxIcon({ icon, className }: { icon: VeloxIconType; className?: string }) {
  return (
    <IconifyIcon
      icon={icon}
      className={className ? `velox-solar-icon ${className}` : 'velox-solar-icon'}
      aria-hidden="true"
      focusable="false"
    />
  );
}

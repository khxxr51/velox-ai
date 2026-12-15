import { Icon as IconifyIcon } from '@iconify/react';
import type { IconifyIcon as IconifyIconType } from '@iconify/react';
import AddCircleLinear from '@iconify/icons-solar/add-circle-linear';
import ArrowDownLinear from '@iconify/icons-solar/arrow-down-linear';
import RefreshLinear from '@iconify/icons-solar/refresh-linear';
import BellLinear from '@iconify/icons-solar/bell-linear';
import BellOffLinear from '@iconify/icons-solar/bell-off-linear';
import BookLinear from '@iconify/icons-solar/book-linear';
import BookBookmarkLinear from '@iconify/icons-solar/book-bookmark-linear';
import CalendarMarkLinear from '@iconify/icons-solar/calendar-mark-linear';
import CameraLinear from '@iconify/icons-solar/camera-linear';
import ChartSquareLinear from '@iconify/icons-solar/chart-square-linear';
import CheckCircleLinear from '@iconify/icons-solar/check-circle-linear';
import CheckReadLinear from '@iconify/icons-solar/check-read-linear';
import CodeSquareLinear from '@iconify/icons-solar/code-square-linear';
import CopyLinear from '@iconify/icons-solar/copy-linear';
import DownloadMinimalisticLinear from '@iconify/icons-solar/download-minimalistic-linear';
import DocumentTextLinear from '@iconify/icons-solar/document-text-linear';
import DocumentLinear from '@iconify/icons-solar/document-linear';
import PlayLinear from '@iconify/icons-solar/play-linear';
import GhostLinear from '@iconify/icons-solar/ghost-linear';
import EarthLinear from '@iconify/icons-solar/earth-linear';
import SquareAcademicCapLinear from '@iconify/icons-solar/square-academic-cap-linear';
import GalleryWideLinear from '@iconify/icons-solar/gallery-wide-linear';
import LightbulbLinear from '@iconify/icons-solar/lightbulb-linear';
import LinkLinear from '@iconify/icons-solar/link-linear';
import ClipboardListLinear from '@iconify/icons-solar/clipboard-list-linear';
import LockLinear from '@iconify/icons-solar/lock-linear';
import MagniferLinear from '@iconify/icons-solar/magnifer-linear';
import MicrophoneLargeLinear from '@iconify/icons-solar/microphone-large-linear';
import MoonLinear from '@iconify/icons-solar/moon-linear';
import MoonStarsLinear from '@iconify/icons-solar/moon-stars-linear';
import PaletteLinear from '@iconify/icons-solar/palette-linear';
import PaperclipLinear from '@iconify/icons-solar/paperclip-linear';
import PenNewSquareLinear from '@iconify/icons-solar/pen-new-square-linear';
import PhoneCallingLinear from '@iconify/icons-solar/phone-calling-linear';
import PlayCircleLinear from '@iconify/icons-solar/play-circle-linear';
import PinLinear from '@iconify/icons-solar/pin-linear';
import ShieldCheckLinear from '@iconify/icons-solar/shield-check-linear';
import Logout2Linear from '@iconify/icons-solar/logout-2-linear';
import StarsLinear from '@iconify/icons-solar/stars-linear';
import StopLinear from '@iconify/icons-solar/stop-linear';
import SunLinear from '@iconify/icons-solar/sun-linear';
import ClockCircleLinear from '@iconify/icons-solar/clock-circle-linear';
import TranslationLinear from '@iconify/icons-solar/translation-linear';
import TrashBinTrashLinear from '@iconify/icons-solar/trash-bin-trash-linear';
import UserLinear from '@iconify/icons-solar/user-linear';
import VolumeLoudLinear from '@iconify/icons-solar/volume-loud-linear';
import SettingsLinear from '@iconify/icons-solar/settings-linear';
import Plain3Linear from '@iconify/icons-solar/plain-3-linear';
import LetterLinear from '@iconify/icons-solar/letter-linear';
import HamburgerMenuLinear from '@iconify/icons-solar/hamburger-menu-linear';
import FlagLinear from '@iconify/icons-solar/flag-linear';
import CloseCircleLinear from '@iconify/icons-solar/close-circle-linear';
import UndoLeftRoundLinear from '@iconify/icons-solar/undo-left-round-linear';
import BookmarkLinear from '@iconify/icons-solar/bookmark-linear';
import RestartLinear from '@iconify/icons-solar/restart-linear';

// Solar geometric line identity: silver #94A3B8 at rest, electric blue #38BDF8
// when active. The active state is class-driven (`velox-icon-active`) so any
// toggle can light up without re-rendering a different glyph.
export type VeloxIconType = IconifyIconType;

export const VeloxIcons = {
  Refresh: RefreshLinear,
  Undo: UndoLeftRoundLinear,
  Restart: RestartLinear,
  ArrowDown: ArrowDownLinear,
  Bell: BellLinear,
  BellOff: BellOffLinear,
  Book: BookLinear,
  BookOpen: BookBookmarkLinear,
  CalendarCheck: CalendarMarkLinear,
  Camera: CameraLinear,
  Chart: ChartSquareLinear,
  Check: CheckReadLinear,
  CheckCircle: CheckCircleLinear,
  Code: CodeSquareLinear,
  Copy: CopyLinear,
  Download: DownloadMinimalisticLinear,
  FileText: DocumentTextLinear,
  File: DocumentLinear,
  Play: PlayLinear,
  Ghost: GhostLinear,
  Globe: EarthLinear,
  Study: SquareAcademicCapLinear,
  Image: GalleryWideLinear,
  Lightbulb: LightbulbLinear,
  Link: LinkLinear,
  ListChecks: ClipboardListLinear,
  Lock: LockLinear,
  Search: MagniferLinear,
  Mic: MicrophoneLargeLinear,
  Moon: MoonLinear,
  MoonStars: MoonStarsLinear,
  Palette: PaletteLinear,
  Paperclip: PaperclipLinear,
  Pencil: PenNewSquareLinear,
  PhoneCall: PhoneCallingLinear,
  PlayCircle: PlayCircleLinear,
  Plus: AddCircleLinear,
  Pin: PinLinear,
  PinOff: BookmarkLinear,
  Shield: ShieldCheckLinear,
  SignOut: Logout2Linear,
  Sparkle: StarsLinear,
  Square: StopLinear,
  Sun: SunLinear,
  Timer: ClockCircleLinear,
  Translate: TranslationLinear,
  Trash: TrashBinTrashLinear,
  User: UserLinear,
  Speaker: VolumeLoudLinear,
  Gear: SettingsLinear,
  Send: Plain3Linear,
  Envelope: LetterLinear,
  Menu: HamburgerMenuLinear,
  Flag: FlagLinear,
  X: CloseCircleLinear,
  CloseCircle: CloseCircleLinear,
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

import {
  QrCode, ListChecks, RefreshCw, Shield, Layers, Hourglass, CircleX, Trash2, UserPlus,
  ExternalLink, ArrowLeft, Share2, Bot, Check, ChevronDown, ChevronRight, CodeXml,
  Copy, CreditCard, Dice5, Eye, EyeOff, History, KeyRound,
  LockKeyhole, LogOut, MessageCircle, PanelRight, Pencil, Plus, Settings, TerminalSquare, TextCursorInput, UserRound,
  AtSign, CircleQuestionMark, Download, KeySquare, Link, UserCog, UserRoundKey, Info, TriangleAlert,
} from 'lucide-react';

const icons = {
  refresh: RefreshCw,
  vault: Shield,
  vaults: Layers,
  pending: Hourglass,
  denied: CircleX,
  delete: Trash2,
  enrolled: UserPlus,
  external: ExternalLink,
  key: KeyRound,
  generator: Dice5,
  lock: LockKeyhole,
  logout: LogOut,
  copy: Copy,
  eye: Eye,
  'eye-off': EyeOff,
  check: Check,
  plus: Plus,
  settings: Settings,
  back: ArrowLeft,
  edit: Pencil,
  share: Share2,
  'share-history': ListChecks,
  qr: QrCode,
  agent: Bot,
  logs: History,
  chevron: ChevronRight,
  script: CodeXml,
  card: CreditCard,
  terminal: TerminalSquare,
  panel: PanelRight,
  user: UserRound,
  reason: MessageCircle,
  expand: ChevronDown,
  input: TextCursorInput,
  at: AtSign,
  download: Download,
  apikey: KeySquare,
  link: Link,
  role: UserCog,
  passkey: UserRoundKey,
  unsupported: CircleQuestionMark,
  info: Info,
  warning: TriangleAlert,
};
export type PopupIconName = keyof typeof icons;

export function PopupIcon({ name }: { name: PopupIconName }): React.JSX.Element {
  const Icon = icons[name];
  return <Icon className="popup-icon" size={18} strokeWidth={1.75} aria-hidden="true" />;
}

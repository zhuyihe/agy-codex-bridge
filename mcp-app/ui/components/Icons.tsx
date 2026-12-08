import type { SVGProps } from "react";

type IconProps = SVGProps<SVGSVGElement>;

function Icon({ children, ...props }: IconProps) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      {...props}
    >
      {children}
    </svg>
  );
}

export const PlusIcon = (p: IconProps) => <Icon {...p}><path d="M8 3v10M3 8h10" /></Icon>;
export const RefreshIcon = (p: IconProps) => <Icon {...p}><path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" /><path d="M13.5 2.5v2.8h-2.8" /></Icon>;
export const SendIcon = (p: IconProps) => <Icon {...p}><path d="M8 12.5V3.5" /><path d="M4.5 7 8 3.5 11.5 7" /></Icon>;
export const StopIcon = (p: IconProps) => <Icon {...p}><rect x="4" y="4" width="8" height="8" rx="1.5" fill="currentColor" stroke="none" /></Icon>;
export const BellIcon = (p: IconProps) => <Icon {...p}><path d="M12 10.5H4c.8-.8 1.2-1.8 1.2-3.3a2.8 2.8 0 0 1 5.6 0c0 1.5.4 2.5 1.2 3.3Z" /><path d="M6.8 12.8a1.4 1.4 0 0 0 2.4 0" /></Icon>;
export const BellOffIcon = (p: IconProps) => <Icon {...p}><path d="M2.5 2.5l11 11" /><path d="M6 4.7a2.8 2.8 0 0 1 4.8 2c0 1.1.2 1.9.7 2.6" /><path d="M4 10.5h6.5" /><path d="M6.8 12.8a1.4 1.4 0 0 0 2.4 0" /></Icon>;
export const AlertIcon = (p: IconProps) => <Icon {...p}><path d="M8 2.5 14 13H2L8 2.5Z" /><path d="M8 6.5v3" /><circle cx="8" cy="11.2" r="0.6" fill="currentColor" stroke="none" /></Icon>;
export const SparklesIcon = (p: IconProps) => <Icon {...p}><path d="M8 2.5 9.2 6.2 13 7.5 9.2 8.8 8 12.5 6.8 8.8 3 7.5 6.8 6.2 8 2.5Z" /></Icon>;
export const SplitIcon = (p: IconProps) => <Icon {...p}><rect x="2.2" y="3" width="11.6" height="10" rx="1.8" /><path d="M8 3v10" /></Icon>;
export const CommandIcon = (p: IconProps) => <Icon {...p}><path d="M5.2 5.2A1.5 1.5 0 1 1 6.7 3.7v8.6a1.5 1.5 0 1 1-1.5-1.5h5.6a1.5 1.5 0 1 1-1.5 1.5V3.7a1.5 1.5 0 1 1 1.5 1.5H5.2Z" /></Icon>;
export const ArchiveIcon = (p: IconProps) => <Icon {...p}><rect x="2.5" y="3" width="11" height="2.6" rx="0.8" /><path d="M3.5 5.6v6.4a1 1 0 0 0 1 1h7a1 1 0 0 0 1-1V5.6" /><path d="M6.5 8.5h3" /></Icon>;
export const RestoreIcon = (p: IconProps) => <Icon {...p}><path d="M4 6.5A4.8 4.8 0 1 1 4.4 11" /><path d="M3.5 3.5v3h3" /></Icon>;
export const HandoffIcon = (p: IconProps) => <Icon {...p}><path d="M3 8h9.5" /><path d="M9.5 4.8 12.8 8l-3.3 3.2" /></Icon>;
export const TerminalIcon = (p: IconProps) => <Icon {...p}><rect x="2.2" y="3" width="11.6" height="10" rx="1.8" /><path d="M4.8 6.2 7 8 4.8 9.8M8.2 9.8h2.6" /></Icon>;
export const FileIcon = (p: IconProps) => <Icon {...p}><path d="M4.5 2.5h4.8l2.7 2.7v8.3h-7.5v-11Z" /><path d="M9.3 2.5v2.7H12" /></Icon>;
export const ChevronRightIcon = (p: IconProps) => <Icon {...p}><path d="M6 4l4 4-4 4" /></Icon>;
export const TrashIcon = (p: IconProps) => <Icon {...p}><path d="M3 4.5h10M6 4.5V3h4v1.5M4.5 4.5l.6 8a1 1 0 0 0 1 .9h3.8a1 1 0 0 0 1-.9l.6-8" /></Icon>;
export const CheckIcon = (p: IconProps) => <Icon {...p}><path d="M3.5 8.2 6.5 11.2 12.5 4.8" /></Icon>;
export const GlobeIcon = (p: IconProps) => <Icon {...p}><circle cx="8" cy="8" r="5.5" /><path d="M2.5 8h11M8 2.5c1.6 1.5 2.2 3.5 2.2 5.5S9.6 12 8 13.5C6.4 12 5.8 10 5.8 8S6.4 4 8 2.5Z" /></Icon>;
export const UserIcon = (p: IconProps) => <Icon {...p}><circle cx="8" cy="5.5" r="2.3" /><path d="M3.5 13c.7-2.2 2.4-3.3 4.5-3.3s3.8 1.1 4.5 3.3" /></Icon>;
export const CodexIcon = (p: IconProps) => <Icon {...p}><rect x="2.2" y="2.2" width="11.6" height="11.6" rx="3" /><path d="M5.2 6.2 7 8 5.2 9.8M8.3 9.8h2.5" /></Icon>;
export const CopyIcon = (p: IconProps) => <Icon {...p}><rect x="5.5" y="5.5" width="7.5" height="7.5" rx="1.4" /><path d="M10.5 5.5V4.2A1.2 1.2 0 0 0 9.3 3H4.2A1.2 1.2 0 0 0 3 4.2v5.1a1.2 1.2 0 0 0 1.2 1.2h1.3" /></Icon>;
export const SettingsIcon = (p: IconProps) => <Icon {...p}><circle cx="8" cy="8" r="2.2" /><path d="M8 2.2v1.5M8 12.3v1.5M2.2 8h1.5M12.3 8h1.5M3.9 3.9l1.1 1.1M11 11l1.1 1.1M12.1 3.9 11 5M5 11l-1.1 1.1" /></Icon>;
export const MoreIcon = (p: IconProps) => <Icon {...p}><circle cx="4" cy="8" r="1" fill="currentColor" stroke="none" /><circle cx="8" cy="8" r="1" fill="currentColor" stroke="none" /><circle cx="12" cy="8" r="1" fill="currentColor" stroke="none" /></Icon>;

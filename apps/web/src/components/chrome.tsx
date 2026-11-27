import { PanelsTopLeft } from 'lucide-react';
import Link from 'next/link';

/** Top bar shared by all signed-in pages. Sign-out is a POST form (no cross-site GET logout). */
export function TopBar({
  userName,
  tenantName,
  role,
}: {
  userName: string;
  tenantName?: string;
  role?: string;
}) {
  return (
    <header className="topbar">
      <Link href="/" className="brand">
        <span className="brand-mark">
          <PanelsTopLeft aria-hidden="true" />
        </span>
        AI Company OS
      </Link>
      {tenantName && (
        <span className="tenant">
          {tenantName}
          {role ? ` (${role})` : ''}
        </span>
      )}
      <div className="who">
        <span>{userName}</span>
        <form action="/auth/logout" method="post">
          <button type="submit">Sign out</button>
        </form>
      </div>
    </header>
  );
}

/** Record version as a small horizontal badge; subordinate to the title and primary action. */
export function VersionStamp({ version }: { version: number }) {
  return (
    <span
      className="version-badge"
      title="Record version. Edits must start from the latest version."
    >
      Version {version}
    </span>
  );
}

const fmt = new Intl.DateTimeFormat('en-GB', {
  dateStyle: 'medium',
  timeStyle: 'short',
  timeZone: 'UTC',
});
export const when = (iso: string) => `${fmt.format(new Date(iso))} UTC`;
export const label = (s: string) => `${s[0]?.toUpperCase() ?? ''}${s.slice(1)}`;
/** Integer micro-dollars as US dollars; sub-cent amounts keep their precision (OPS-002). */
export const usd = (micros: number) =>
  `$${(micros / 1e6).toFixed(micros !== 0 && Math.abs(micros) < 10_000 ? 6 : 2)}`;

export { ago, elapsed } from './time';

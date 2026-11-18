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

export function VersionStamp({ version }: { version: number }) {
  return (
    <div
      className="stamp"
      role="img"
      aria-label={`Version ${version}`}
      title="Record version. Edits must start from the latest version."
    >
      <span aria-hidden="true">
        v{version}
        <small>version</small>
      </span>
    </div>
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

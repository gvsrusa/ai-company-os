import Link from 'next/link';

const REASONS: Record<string, string> = {
  expired: 'Your sign-in attempt took too long. Start again.',
  failed: 'Sign-in could not be completed. Start again.',
};

export default async function SignedOut({
  searchParams,
}: {
  searchParams: Promise<{ reason?: string }>;
}) {
  const { reason } = await searchParams;
  return (
    <main id="main" className="page">
      <h1>{reason ? 'Sign-in did not finish' : 'You are signed out'}</h1>
      <p className="hint">
        {(reason && Object.hasOwn(REASONS, reason) ? REASONS[reason] : undefined) ??
          'Your session has ended on this device.'}
      </p>
      <p>
        <Link href="/auth/login">Sign in</Link>
      </p>
    </main>
  );
}

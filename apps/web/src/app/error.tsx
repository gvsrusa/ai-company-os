'use client';

export default function ErrorPage({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  return (
    <main id="main" className="page">
      <h1>Something went wrong</h1>
      <p className="hint">
        The request did not complete. Nothing was changed by this error page. Try again; if it keeps
        failing, share this reference with support: {error.digest ?? 'none'}.
      </p>
      <button type="button" onClick={reset}>
        Try again
      </button>
    </main>
  );
}

import Link from 'next/link';

export default function NotFound() {
  return (
    <main id="main" className="page">
      <h1>Not found</h1>
      <p className="hint">
        This page does not exist, or it belongs to an organization you are not a member of.
      </p>
      <p>
        <Link href="/">Go to your organizations</Link>
      </p>
    </main>
  );
}

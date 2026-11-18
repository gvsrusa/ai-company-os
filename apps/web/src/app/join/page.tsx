import { ActionForm } from '@/components/action-form';
import { TopBar } from '@/components/chrome';
import { joinAction } from '@/app/people-actions';
import { sessionName } from '@/server/data';
import type { Metadata } from 'next';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Join an organization' };

export const dynamic = 'force-dynamic';

export default async function Join({ searchParams }: { searchParams: Promise<{ code?: string }> }) {
  const { code } = await searchParams;
  return (
    <>
      <TopBar userName={await sessionName()} />
      <main id="main" className="page">
        <h1>Join an organization</h1>
        <p className="hint">
          You were sent an invitation. Joining gives you the role it was created with; you can see
          what you joined right after.
        </p>
        <ActionForm
          id="join"
          action={joinAction}
          submit="Join organization"
          pending="Joining…"
          fields={[
            {
              kind: 'text',
              name: 'code',
              label: 'Invitation code',
              required: true,
              maxLength: 100,
              ...(code ? { defaultValue: code } : {}),
            },
          ]}
        />
      </main>
    </>
  );
}

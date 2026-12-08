import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { PageHead } from '@/components/bits';
import { ActionForm } from '@/components/action-form';
import { redeemHandoffAction } from './actions';

export const metadata: Metadata = { title: 'Continue here' };
export const dynamic = 'force-dynamic';

const NONCE = /^[A-Za-z0-9_-]{43}$/;

/**
 * ADR-0232: the page a handoff QR code or link opens. You are already signed in as yourself (the
 * organization layout asks for ordinary sign-in); continuing redeems the code once, and only for
 * you. Opening the page alone redeems nothing, so link previews cannot spend the code.
 */
export default async function HandoffPage({
  params,
}: {
  params: Promise<{ tenantId: string; nonce: string }>;
}) {
  const { tenantId, nonce } = await params;
  if (!NONCE.test(nonce)) notFound();
  return (
    <>
      <PageHead
        title="Continue on this device"
        lede="You opened a code from another device. Continue to open the page it was shown on. The code works once and only for the person who made it."
      />
      <ActionForm
        id="handoff-continue"
        action={redeemHandoffAction.bind(null, tenantId, nonce)}
        fields={[]}
        submit="Continue"
        pending="Opening…"
      />
    </>
  );
}

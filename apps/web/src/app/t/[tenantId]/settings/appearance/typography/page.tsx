import type { Metadata } from 'next';
import Link from 'next/link';
import { PageHead } from '@/components/bits';
import { appearancePersonKey } from '@/server/appearance';
import { TypographyEditor } from './typography-editor';

/** Page title (WCAG 2.4.2); the root layout appends the product name. */
export const metadata: Metadata = { title: 'Zoom and text size' };

export const dynamic = 'force-dynamic';

/**
 * Zoom and text size (Cowork slice 24b): this person's page zoom and interface, chat and code
 * text sizes on this device. Tenant access is checked by the signed-in layout; the page reads no
 * tenant record and writes nothing to the API. The editor keeps choices in this browser only,
 * in the same record as the colour mode, density and sidebar on the Appearance page.
 */
export default async function TypographyPage({
  params,
}: {
  params: Promise<{ tenantId: string }>;
}) {
  const { tenantId } = await params;
  const personKey = await appearancePersonKey();
  return (
    <>
      <PageHead
        title="Zoom and text size"
        meta={<span className="appearance-scope-label">On this device</span>}
        lede="These choices apply to you in this browser only. Fonts stay Geist and Geist Mono, and browser zoom still works on top."
      />
      <p className="appearance-subnav">
        <Link href={`/t/${encodeURIComponent(tenantId)}/settings/appearance`}>
          Color mode, density and sidebar
        </Link>
      </p>
      {/* Keyed by person: an account switch starts from that person's choices, never a draft. */}
      <TypographyEditor key={personKey} personKey={personKey} />
    </>
  );
}

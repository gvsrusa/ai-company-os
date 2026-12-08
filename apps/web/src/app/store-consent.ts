import type { z } from 'zod';
import type { Problem, StoreRetentionAcknowledgement } from '@aicos/contracts';

/**
 * Retention consent for stored completions (07a, ADR-0088 addendum), shared by both endpoint
 * forms and their server actions. The form posts `storeCompletions` and a separate
 * `storeConsent` checkbox; the acknowledgement names the company, the base URL being saved and
 * the version the person reviewed (null when creating). The native API decides whether one is
 * required, from the locked row, and records it in the change audit.
 */
export function retentionAcknowledgement(
  fd: FormData,
  companyId: string,
  baseUrl: string,
  reviewedVersion: number | null,
): z.input<typeof StoreRetentionAcknowledgement> | undefined {
  if (fd.get('storeCompletions') !== 'true' || fd.get('storeConsent') !== 'true') return undefined;
  return { acknowledged: true, companyId, baseUrl, reviewedVersion };
}

/** Shows an acknowledgement problem on the consent checkbox the person can act on. */
export function consentProblem(p: Problem): Problem {
  if (!p.errors?.length) return p;
  return {
    ...p,
    errors: p.errors.map((e) =>
      e.path === 'retentionAcknowledgement' || e.path.startsWith('retentionAcknowledgement.')
        ? { ...e, path: 'storeConsent' }
        : e,
    ),
  };
}

/** Form values with the consent field always present, so its error lands on the checkbox. */
export const withConsent = (v: Record<string, string>) => ({ storeConsent: '', ...v });

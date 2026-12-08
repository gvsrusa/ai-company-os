import { describe, expect, it } from 'vitest';
import { ModelEndpointCreate, ModelEndpointUpdate } from '@aicos/contracts';
import { consentProblem, retentionAcknowledgement, withConsent } from './store-consent';

const COMPANY = '0b9d3c4e-1f2a-4b5c-8d6e-7f8091a2b3c4';
const URL = 'https://llm.example.com/v1';
const form = (entries: Record<string, string>) => {
  const fd = new FormData();
  for (const [k, v] of Object.entries(entries)) fd.set(k, v);
  return fd;
};

describe('retention acknowledgement from the endpoint forms', () => {
  it('is sent only when storage and consent are both ticked', () => {
    expect(retentionAcknowledgement(form({}), COMPANY, URL, null)).toBeUndefined();
    expect(
      retentionAcknowledgement(form({ storeCompletions: 'true' }), COMPANY, URL, null),
    ).toBeUndefined();
    expect(
      retentionAcknowledgement(form({ storeConsent: 'true' }), COMPANY, URL, 3),
    ).toBeUndefined();
    expect(
      retentionAcknowledgement(
        form({ storeCompletions: 'true', storeConsent: 'true' }),
        COMPANY,
        URL,
        3,
      ),
    ).toEqual({ acknowledged: true, companyId: COMPANY, baseUrl: URL, reviewedVersion: 3 });
  });

  it('matches the strict contracts', () => {
    const fd = form({ storeCompletions: 'true', storeConsent: 'true' });
    const base = { baseUrl: URL, pricePer1kPromptMicros: 0, pricePer1kCompletionMicros: 0 };
    expect(
      ModelEndpointCreate.safeParse({
        ...base,
        alias: 'kept',
        storeCompletions: true,
        retentionAcknowledgement: retentionAcknowledgement(fd, COMPANY, URL, null),
      }).success,
    ).toBe(true);
    expect(
      ModelEndpointUpdate.safeParse({
        retentionAcknowledgement: retentionAcknowledgement(fd, COMPANY, URL, 2),
      }).success,
    ).toBe(true);
    expect(
      ModelEndpointUpdate.safeParse({
        retentionAcknowledgement: {
          acknowledged: false,
          companyId: COMPANY,
          baseUrl: URL,
          reviewedVersion: 2,
        },
      }).success,
    ).toBe(false);
    expect(
      ModelEndpointUpdate.safeParse({
        retentionAcknowledgement: {
          acknowledged: true,
          companyId: COMPANY,
          baseUrl: URL,
          reviewedVersion: 2,
          actorId: COMPANY,
        },
      }).success,
    ).toBe(false);
  });

  it('shows acknowledgement problems on the consent checkbox', () => {
    const p = consentProblem({
      type: 'about:blank',
      title: 'Bad Request',
      status: 400,
      code: 'validation_failed',
      detail: 'x',
      errors: [
        { path: 'retentionAcknowledgement', message: 'needed' },
        { path: 'retentionAcknowledgement.baseUrl', message: 'mismatch' },
        { path: 'baseUrl', message: 'bad url' },
      ],
    } as Parameters<typeof consentProblem>[0]);
    expect(p.errors?.map((e) => e.path)).toEqual(['storeConsent', 'storeConsent', 'baseUrl']);
    expect(withConsent({ alias: 'a' })).toEqual({ storeConsent: '', alias: 'a' });
    expect(withConsent({ storeConsent: 'true' })).toEqual({ storeConsent: 'true' });
  });
});

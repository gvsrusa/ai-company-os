import { expect } from 'vitest';
import { DeploymentTrace, DeploymentVerification } from '@aicos/contracts';
import type { ApiClient } from './api.js';

async function compare(
  caller: ApiClient,
  nativeUrl: string,
  id: string,
  headers: Record<string, string>,
  section: 'trace' | 'verification',
) {
  const started = Date.now();
  const [native, original] = await Promise.all(
    [caller.at(nativeUrl), caller].map((c) =>
      c.get(`/v1/deployments/${id}/${section}`, headers).expect(200),
    ),
  );
  const expected = structuredClone(original.body);
  const actualView = section === 'trace' ? native.body.verification : native.body;
  const expectedView = section === 'trace' ? expected.verification : expected;
  const actual = DeploymentVerification.parse(actualView);
  const reference = DeploymentVerification.parse(expectedView);
  // The upper bound advances with the clock until 24 hours after the release.
  if (actual.nearbySignals.to !== reference.nearbySignals.to) {
    for (const bound of [actual.nearbySignals.to, reference.nearbySignals.to]) {
      expect(Date.parse(bound)).toBeGreaterThanOrEqual(started - 1000);
      expect(Date.parse(bound)).toBeLessThanOrEqual(Date.now() + 1000);
    }
  } else {
    expect(native.headers.etag).toBe(original.headers.etag);
  }
  expectedView.nearbySignals.to = actual.nearbySignals.to;
  expect(native.body).toEqual(expected);
  return native.body;
}

export async function compareVerification(
  caller: ApiClient,
  nativeUrl: string,
  id: string,
  headers: Record<string, string>,
) {
  return DeploymentVerification.parse(
    await compare(caller, nativeUrl, id, headers, 'verification'),
  );
}
export async function compareTrace(
  caller: ApiClient,
  nativeUrl: string,
  id: string,
  headers: Record<string, string>,
) {
  return DeploymentTrace.parse(await compare(caller, nativeUrl, id, headers, 'trace'));
}

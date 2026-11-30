import { expect } from 'vitest';
import { DeploymentVerification } from '@aicos/contracts';
import type { ApiClient } from './api.js';

export async function compareVerification(
  caller: ApiClient,
  nativeUrl: string,
  id: string,
  headers: Record<string, string>,
) {
  const started = Date.now();
  const [native, original] = await Promise.all(
    [caller.at(nativeUrl), caller].map((c) =>
      c.get(`/v1/deployments/${id}/verification`, headers).expect(200),
    ),
  );
  const actual = DeploymentVerification.parse(native.body);
  const reference = DeploymentVerification.parse(original.body);
  // The upper bound advances with the clock until 24 hours after the release.
  if (actual.nearbySignals.to !== reference.nearbySignals.to) {
    for (const bound of [actual.nearbySignals.to, reference.nearbySignals.to]) {
      expect(Date.parse(bound)).toBeGreaterThanOrEqual(started - 1000);
      expect(Date.parse(bound)).toBeLessThanOrEqual(Date.now() + 1000);
    }
  } else {
    expect(native.headers.etag).toBe(original.headers.etag);
  }
  expect(native.body).toEqual({
    ...original.body,
    nearbySignals: { ...original.body.nearbySignals, to: actual.nearbySignals.to },
  });
  return actual;
}

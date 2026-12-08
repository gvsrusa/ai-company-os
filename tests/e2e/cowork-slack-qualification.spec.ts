import { test } from '@playwright/test';
import { reviewProviderEvidence } from './channel-qualification.js';

/** Cowork 21b: Slack's per-operation evidence on the adapter page (not run here; see the lead). */
test('an owner reads Slack evidence per operation', async ({ page }) => {
  await reviewProviderEvidence(
    page,
    'slack',
    'Slack',
    'an authorized Slack workspace with the app installed',
  );
});

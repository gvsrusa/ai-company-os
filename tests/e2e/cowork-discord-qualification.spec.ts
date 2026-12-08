import { test } from '@playwright/test';
import { reviewProviderEvidence } from './channel-qualification.js';

/** Cowork 21b: Discord's per-operation evidence on the adapter page (not run here; see the lead). */
test('an owner reads Discord evidence per operation', async ({ page }) => {
  await reviewProviderEvidence(
    page,
    'discord',
    'Discord',
    'an authorized Discord application and test server',
  );
});

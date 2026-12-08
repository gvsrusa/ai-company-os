import { test } from '@playwright/test';
import { reviewProviderEvidence } from './channel-qualification.js';

/** Cowork 21b: corporate WeCom's per-operation evidence on the adapter page (not run here; see the lead). */
test('an owner reads WeCom evidence per operation', async ({ page }) => {
  await reviewProviderEvidence(page, 'wecom', 'WeCom', 'an authorized WeCom corporate application');
});

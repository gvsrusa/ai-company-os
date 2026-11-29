import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { PushEndpointDigest } from '@aicos/contracts';
import { endpointDigest } from './push-digest';

describe('endpointDigest (ADR-0141)', () => {
  it('matches the API digest (node sha256 base64url) and the contract', async () => {
    for (const e of [
      'https://fcm.googleapis.com/fcm/send/abc:DEF-123_xyz',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAAAAB?x=1',
      `https://push.example.test/${'é'.repeat(300)}`,
    ]) {
      const d = await endpointDigest(e);
      expect(d).toBe(createHash('sha256').update(e, 'utf8').digest('base64url'));
      expect(PushEndpointDigest.safeParse(d).success).toBe(true);
    }
  });
});

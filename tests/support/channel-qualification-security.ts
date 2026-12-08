import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTenant } from './api.js';
import {
  REFS,
  adapterWorld,
  slackHeaders,
  slackMessage,
  type AdapterWorld,
} from './channel-adapters.js';
import {
  approveClaim,
  discordCommand,
  discordHeaders,
  openCode,
  sendsOf,
  textTest,
  wecomText,
} from './channel-qualification.js';

type Provider = 'slack' | 'discord' | 'wecom';

/** Claim `who`'s new code for `provider` as the given external person, through signed ingress. */
async function claim(
  w: AdapterWorld,
  provider: Provider,
  code: { code: string; pairText: string },
  n: number,
) {
  const path = (await w.overview(w.alice, provider)).account!.ingressPath!;
  if (provider === 'slack') {
    const raw = slackMessage(code.pairText, { user: `U0SEC${n}`, channel: `D0SEC${n}` });
    await w.api.anon.post(path, raw, slackHeaders(raw)).expect(200);
  } else if (provider === 'discord') {
    const raw = discordCommand('pair', {
      value: code.code,
      user: `77000000000000${String(n).padStart(4, '0')}`,
      channel: `88000000000000${String(n).padStart(4, '0')}`,
    });
    await w.api.anon.post(path, raw, discordHeaders(raw)).expect(200);
  } else {
    const m = wecomText(code.pairText, { member: `member${n}` });
    await w.api.anon.post(`${path}${m.query}`, m.body, m.headers).expect(200);
  }
}

/**
 * Cowork 21b security negatives shared by the three qualification suites. Every case asserts
 * **zero** provider sends: foreign tenant, another company's account, auditor test/send, member
 * configuring credentials or running tests, stale account version and binding revision,
 * revocation between review and send, and a suspended person.
 */
export function qualificationSecurity(provider: Provider) {
  let w: AdapterWorld;
  let bindingId = '';

  beforeAll(async () => {
    w = await adapterWorld(`${provider}-qual-sec`);
    await w.connect(provider);
    const code = await openCode(w, w.dave, provider);
    await claim(w, provider, code, 1);
    bindingId = (await approveClaim(w, w.dave, code.id)).binding.id;
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });

  const none = () => expect(sendsOf(w, provider)).toEqual([]);

  describe(`${provider} qualification: authority`, () => {
    it('refuses an auditor test or send and a member configuring credentials or testing', async () => {
      const tests = `${w.base(provider)}/tests`;
      await w.carol.post(tests, { operation: 'credential_check' }, w.h).expect(403);
      await w.carol.post(tests, { operation: 'text_delivery', bindingId }, w.h).expect(403);
      await w.dave.post(tests, { operation: 'text_delivery', bindingId }, w.h).expect(403);
      const v = (await w.overview(w.alice, provider)).account!.version;
      await w.dave
        .put(w.base(provider), { credentials: REFS[provider], expectedVersion: v }, w.h)
        .expect(403);
      await w.carol
        .put(w.base(provider), { credentials: REFS[provider], expectedVersion: v }, w.h)
        .expect(403);
      // An auditor reads content-free evidence but no credential references or ingress path.
      const seen = await w.overview(w.carol, provider);
      expect(seen.account?.credentials).toBeNull();
      expect(seen.account?.ingressPath).toBeNull();
      expect(seen.qualification.every((q) => q.state !== 'qualified')).toBe(true);
      expect(JSON.stringify(seen.qualification)).not.toMatch(/env:|vault:/);
      none();
    });

    it('refuses another tenant and another company’s account', async () => {
      const other = await createTenant(w.bob, `${provider}-qual-other`);
      const foreign = { 'X-Tenant-Id': other };
      await w.bob.get(w.base(provider), foreign).expect(404);
      await w.bob
        .post(`${w.base(provider)}/tests`, { operation: 'text_delivery', bindingId }, foreign)
        .expect(404);
      // A second company of the same tenant with its own account cannot reach this binding.
      const second = (
        await w.alice
          .post(
            `/v1/tenants/${w.tenant}/companies`,
            { slug: `${provider}-second`, name: 'Second' },
            w.h,
          )
          .expect(201)
      ).body as { id: string };
      const secondBase = w.base(provider, second.id);
      await w.alice
        .post(`${secondBase}/tests`, { operation: 'text_delivery', bindingId }, w.h)
        .expect(409);
      await w.alice
        .put(secondBase, { credentials: REFS[provider], expectedVersion: 0 }, w.h)
        .expect(200);
      await w.alice.post(`${secondBase}/tests`, { operation: 'credential_check' }, w.h).expect(200);
      const r = await w.alice
        .post(`${secondBase}/tests`, { operation: 'text_delivery', bindingId }, w.h)
        .expect(404);
      expect(r.body.status).toBe(404);
      none();
    });
  });

  describe(`${provider} qualification: preconditions and revocation`, () => {
    it('refuses a stale account version or binding revision before sending', async () => {
      const o = await w.overview(w.alice, provider);
      const stale = await w.alice
        .post(
          `${w.base(provider)}/tests`,
          { operation: 'credential_check', expectedAccountVersion: o.account!.version + 1 },
          w.h,
        )
        .expect(412);
      expect(stale.body.status).toBe(412);
      await w.alice
        .post(
          `${w.base(provider)}/tests`,
          { operation: 'text_delivery', bindingId, expectedRevision: 9 },
          w.h,
        )
        .expect(412);
      await w.alice
        .post(
          `${w.base(provider)}/tests`,
          { operation: 'credential_check', expectedRevision: 1 },
          w.h,
        )
        .expect(400);
      none();
    });

    it('sends nothing to a binding revoked between review and send', async () => {
      const code = await openCode(w, w.bob, provider);
      await claim(w, provider, code, 2);
      const { binding } = await approveClaim(w, w.bob, code.id);
      const reviewed = binding.revision;
      await w.bob
        .post(`/v1/channel-bindings/${binding.id}/disconnect`, { expectedRevision: reviewed }, w.h)
        .expect(200);
      await w.alice
        .post(
          `${w.base(provider)}/tests`,
          { operation: 'text_delivery', bindingId: binding.id, expectedRevision: reviewed },
          w.h,
        )
        .expect(404);
      none();
    });

    it('sends nothing to the binding of a suspended person', async () => {
      const [user] = await w.q<{ user_id: string }>(
        `SELECT user_id::text FROM channel_bindings WHERE id=$1`,
        [bindingId],
      );
      await w.q(`UPDATE memberships SET state='suspended' WHERE tenant_id=$1 AND user_id=$2`, [
        w.tenant,
        user!.user_id,
      ]);
      try {
        const res = await w.alice.post(
          `${w.base(provider)}/tests`,
          { operation: 'text_delivery', bindingId },
          w.h,
        );
        expect([404, 409]).toContain(res.status);
        none();
      } finally {
        await w.q(`UPDATE memberships SET state='active' WHERE tenant_id=$1 AND user_id=$2`, [
          w.tenant,
          user!.user_id,
        ]);
      }
      // Restored membership: the owner's test reaches only the bound destination, once.
      const t = await textTest(w, provider, bindingId);
      expect(t.delivery).toBe('confirmed');
      expect(sendsOf(w, provider)).toHaveLength(1);
    });
  });
}

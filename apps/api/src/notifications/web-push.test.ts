import { createECDH, createPublicKey, verify } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { isSafeAppPath, PushPayload, PushSubscriptionCreate } from '@aicos/contracts';
import { encryptPayload, loadVapid, vapidAuthorization } from './web-push.js';
import { itemPath, queueKindOf } from './push.sender.js';

const unb64u = (s: string) => Buffer.from(s, 'base64url');

describe('Web Push message encryption (RFC 8291)', () => {
  // RFC 8291 Appendix A.
  const plaintext = unb64u('V2hlbiBJIGdyb3cgdXAsIEkgd2FudCB0byBiZSBhIHdhdGVybWVsb24');
  const keys = {
    p256dh:
      'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
    auth: 'BTBZMqHH6r4Tts7J_aSIgg',
  };
  it('matches the RFC test vector byte for byte', () => {
    const out = encryptPayload(plaintext, keys, {
      salt: unb64u('DGv6ra1nlYgDCS1FRnbzlw'),
      senderPrivateKey: unb64u('yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw'),
    });
    // Header (salt, record size 4096, key id = sender public key), then the one record.
    const header = unb64u(
      'DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8',
    );
    const record = unb64u(
      '8pfeW0KbunFT06SuDKoJH9Ql87S1QUrdirN6GcG7sFz1y1sqLgVi1VhjVkHsUoEsbI_0LpXMuGvnzQ',
    );
    expect(out.equals(Buffer.concat([header, record]))).toBe(true);
  });
  it('uses a fresh salt and sender key per message', () => {
    const a = encryptPayload(plaintext, keys);
    const b = encryptPayload(plaintext, keys);
    expect(a.subarray(0, 16).equals(b.subarray(0, 16))).toBe(false);
    expect(a.subarray(21, 86).equals(b.subarray(21, 86))).toBe(false);
  });
  it('refuses malformed subscription keys', () => {
    expect(() => encryptPayload(plaintext, { p256dh: 'AAAA', auth: keys.auth })).toThrow();
  });
});

describe('VAPID (RFC 8292)', () => {
  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const env = {
    VAPID_PUBLIC_KEY: ecdh.getPublicKey().toString('base64url'),
    VAPID_PRIVATE_KEY: ecdh.getPrivateKey().toString('base64url'),
    VAPID_SUBJECT: 'mailto:ops@example.test',
  };

  it('is off when nothing is configured and refuses partial or mismatched keys', () => {
    expect(loadVapid({})).toBeNull();
    expect(() => loadVapid({ VAPID_PUBLIC_KEY: env.VAPID_PUBLIC_KEY })).toThrow(/together/);
    const other = createECDH('prime256v1');
    other.generateKeys();
    expect(() =>
      loadVapid({ ...env, VAPID_PUBLIC_KEY: other.getPublicKey().toString('base64url') }),
    ).toThrow(/does not belong/);
    expect(() => loadVapid({ ...env, VAPID_SUBJECT: 'ops' })).toThrow(/mailto/);
  });

  it('signs an ES256 JWT for the push service origin', () => {
    const vapid = loadVapid(env)!;
    const h = vapidAuthorization(
      vapid,
      'https://push.example.test/send/abc?x=1',
      1_700_000_000_000,
    );
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h)!;
    expect(m[4]).toBe(env.VAPID_PUBLIC_KEY);
    const claims = JSON.parse(unb64u(m[2]!).toString()) as Record<string, unknown>;
    expect(claims).toEqual({
      aud: 'https://push.example.test',
      exp: 1_700_000_000 + 12 * 3600,
      sub: 'mailto:ops@example.test',
    });
    const pub = createPublicKey({
      key: {
        kty: 'EC',
        crv: 'P-256',
        x: unb64u(env.VAPID_PUBLIC_KEY).subarray(1, 33).toString('base64url'),
        y: unb64u(env.VAPID_PUBLIC_KEY).subarray(33).toString('base64url'),
      },
      format: 'jwk',
    });
    expect(
      verify(
        'sha256',
        Buffer.from(`${m[1]}.${m[2]}`),
        { key: pub, dsaEncoding: 'ieee-p1363' },
        unb64u(m[3]!),
      ),
    ).toBe(true);
  });
});

describe('push contracts', () => {
  const t = '4e55ccd2-a11d-4e51-98dd-9f0b569d0cd4';
  const id = 'ad44e648-19bf-4822-83b2-1f88e0a228fb';
  it('admits only same-origin app paths as the click target', () => {
    expect(isSafeAppPath(`/t/${t}`)).toBe(true);
    expect(isSafeAppPath(`/t/${t}/task/${id}`)).toBe(true);
    expect(isSafeAppPath(`/t/${t}/i/${id}?tab=proposals`)).toBe(true);
    for (const bad of [
      'https://evil.example/t/x',
      `//evil.example/t/${t}`,
      `/\\evil.example`,
      'javascript:alert(1)',
      `/t/${t}/../../logout`,
      `/t/${t}/task/${id}?next=https://evil.example`,
      `/t/${t}/task/${id}#x`,
      `/auth/logout`,
      `/t/not-a-uuid/task`,
    ])
      expect(isSafeAppPath(bad), bad).toBe(false);
    expect(
      PushPayload.safeParse({ title: 'x', body: 'y', url: 'https://evil.example', tag: 'z' })
        .success,
    ).toBe(false);
  });
  it('the service worker opens only what the contract admits, else the home page', () => {
    const code = readFileSync(new URL('../../../web/public/sw.js', import.meta.url), 'utf8');
    const safePath = runInNewContext(`${code}\n;safePath`, {
      self: { addEventListener: () => undefined },
    }) as (v: unknown) => string;
    for (const v of [
      `/t/${t}/task/${id}`,
      `/t/${t}/a/${id}?tab=access`,
      'https://evil.example/t/x',
      `//evil.example/t/${t}`,
      'javascript:alert(1)',
      `/t/${t}/../x`,
      42,
    ])
      expect(safePath(v), String(v)).toBe(isSafeAppPath(v) ? v : '/');
  });
  it('builds the same paths the web queue links to', () => {
    expect(itemPath(t, { resource: 'task', id, tab: null, anchor: null })).toBe(
      `/t/${t}/task/${id}`,
    );
    expect(itemPath(t, { resource: 'application', id, tab: 'access', anchor: null })).toBe(
      `/t/${t}/a/${id}?tab=access`,
    );
    expect(itemPath(t, { resource: 'approval_request', id, tab: null, anchor: null })).toBe(
      `/t/${t}/approvals/${id}`,
    );
    // A notification never carries a fragment (the service worker refuses one).
    expect(itemPath(t, { resource: 'task', id, tab: null, anchor: 'handoff' })).toBe(
      `/t/${t}/task/${id}`,
    );
    expect(itemPath(t, { resource: 'deployment', id, tab: null, anchor: 'verification' })).toBe(
      `/t/${t}/d/${id}`,
    );
  });
  it('delivers a failed handoff under the failed-run opt-in', () => {
    expect(queueKindOf('failed_run', `run_intent:${id}`)).toBe('failed_handoff');
    expect(queueKindOf('failed_run', `task:${id}:x`)).toBe('failed_run');
    expect(queueKindOf('blocked_task', `run_intent:${id}`)).toBe('blocked_task');
    expect(queueKindOf('verification_due', `verification:${id}:unchecked`)).toBe(
      'verification_due',
    );
  });
  it('accepts only https endpoints and well-formed keys', () => {
    const ok = {
      endpoint: 'https://push.example.test/send/abc',
      keys: {
        p256dh:
          'BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4',
        auth: 'BTBZMqHH6r4Tts7J_aSIgg',
      },
      kinds: ['task_review'],
    };
    expect(PushSubscriptionCreate.safeParse(ok).success).toBe(true);
    for (const endpoint of [
      'http://push.example.test/send/abc',
      'https://user:pw@push.example.test/x',
      `https://push.example.test/${'a'.repeat(1100)}`,
      'javascript:alert(1)',
    ])
      expect(PushSubscriptionCreate.safeParse({ ...ok, endpoint }).success, endpoint).toBe(false);
    expect(
      PushSubscriptionCreate.safeParse({ ...ok, keys: { ...ok.keys, auth: 'short' } }).success,
    ).toBe(false);
    expect(PushSubscriptionCreate.safeParse({ ...ok, kinds: ['everything'] }).success).toBe(false);
    expect(PushSubscriptionCreate.safeParse({ ...ok, kinds: ['failed_handoff'] }).success).toBe(
      false,
    );
    expect(PushSubscriptionCreate.safeParse({ ...ok, tenantId: 'x' }).success).toBe(false);
  });
});

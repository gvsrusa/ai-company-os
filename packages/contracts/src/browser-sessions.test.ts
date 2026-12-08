import { describe, expect, it } from 'vitest';
import {
  BROWSER_SESSION_STATES,
  BrowserSession,
  BrowserSessionClear,
  BrowserSessionControl,
  BrowserSessionCreate,
  BrowserSessionNavigate,
  RunBrowserSessions,
} from './browser-sessions.js';

const id = '11111111-1111-4111-8111-111111111111';
const at = '2026-12-08T10:00:00.000Z';
const session = {
  id,
  companyId: id,
  projectId: id,
  runId: id,
  ownerId: id,
  source: {
    toolSeq: 4,
    eventSeq: 6,
    citationRef: 3,
    rank: 3,
    title: 'Third',
    origin: 'https://example.org',
    path: '/3',
    query: 'row level security',
    retrievedAt: at,
    responseSha256: 'a'.repeat(64),
    brokerReceiptId: null,
    connector: 'web',
  },
  approvedOrigins: ['https://example.org'],
  state: 'requested',
  stateReason: null,
  generation: 1,
  runtime: { identity: null, qualified: false, leaseExpiresAt: null },
  control: { holder: 'person', revision: 1, agentId: null, expiresAt: null, current: false },
  controlHistory: [],
  commands: [],
  navigation: [],
  receipts: [],
  version: 1,
  createdAt: at,
  updatedAt: at,
  viewer: { canNavigate: false, canControl: false, canStop: true, canClear: true },
};

describe('browser session contracts (ADR-0227 addendum)', () => {
  it('opens from one citation of one recorded search, strictly', () => {
    expect(BrowserSessionCreate.parse({ toolSeq: 4, citationRef: 3 })).toEqual({
      toolSeq: 4,
      citationRef: 3,
    });
    expect(BrowserSessionCreate.safeParse({ toolSeq: 4 }).success).toBe(false);
    expect(BrowserSessionCreate.safeParse({ toolSeq: 4, citationRef: 1000 }).success).toBe(false);
    expect(BrowserSessionCreate.safeParse({ toolSeq: 0, citationRef: 1 }).success).toBe(false);
    expect(
      BrowserSessionCreate.safeParse({ toolSeq: 4, citationRef: 1, url: 'https://x' }).success,
    ).toBe(false);
  });

  it('bounds control grants and requires an explicit clear confirmation', () => {
    expect(BrowserSessionControl.parse({ holder: 'agent', durationSeconds: 60 })).toBeTruthy();
    expect(BrowserSessionControl.parse({ holder: 'person' })).toEqual({ holder: 'person' });
    expect(BrowserSessionControl.safeParse({ holder: 'agent', durationSeconds: 59 }).success).toBe(
      false,
    );
    expect(BrowserSessionControl.safeParse({ holder: 'person', durationSeconds: 60 }).success).toBe(
      false,
    );
    expect(BrowserSessionClear.safeParse({}).success).toBe(false);
    expect(BrowserSessionClear.safeParse({ confirm: 'yes' }).success).toBe(false);
    expect(BrowserSessionNavigate.safeParse({ url: 'x'.repeat(2001) }).success).toBe(false);
  });

  it('gives worker loss, isolation failure, denial, stop, clear and unconfirmed cleanup distinct states', () => {
    for (const s of [
      'worker_lost',
      'isolation_failed',
      'destination_denied',
      'stopped',
      'cleared',
      'cleanup_unconfirmed',
    ])
      expect(BROWSER_SESSION_STATES).toContain(s);
    expect(new Set(BROWSER_SESSION_STATES).size).toBe(BROWSER_SESSION_STATES.length);
  });

  it('parses a session and rejects page content or unknown fields', () => {
    expect(BrowserSession.parse(session).state).toBe('requested');
    expect(BrowserSession.safeParse({ ...session, pageText: 'x' }).success).toBe(false);
    expect(
      BrowserSession.safeParse({
        ...session,
        navigation: [
          {
            seq: 1,
            generation: 1,
            actor: 'worker',
            kind: 'search_snippet',
            origin: null,
            path: null,
            disposition: 'denied',
            reason: null,
            at,
          },
        ],
      }).success,
    ).toBe(false);
    expect(
      RunBrowserSessions.parse({
        runId: id,
        isolation: { available: false, qualified: false, reason: 'none' },
        items: [session],
      }).items,
    ).toHaveLength(1);
  });
});

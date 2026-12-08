import { describe, expect, it } from 'vitest';
import {
  ACP_CHECKS,
  AcpHandshakeOutcome,
  AcpRegistrationState,
  type AcpRegistration,
} from '@aicos/contracts';
import {
  ACP_CHECK_LABEL,
  ACP_OUTCOME,
  ACP_STATE,
  explainAcp,
  parseArguments,
  parseReferences,
} from './acp';

describe('custom ACP registration words (ADR-0236)', () => {
  it('names every state, and only a certified mode reads as healthy', () => {
    for (const s of AcpRegistrationState.options) {
      expect(ACP_STATE[s].text.length).toBeGreaterThan(0);
      expect(explainAcp({ state: s } as AcpRegistration).length).toBeGreaterThan(0);
    }
    const healthy = AcpRegistrationState.options.filter((s) => ACP_STATE[s].badge === 'healthy');
    expect(healthy).toEqual(['certified']);
    // A successful handshake is not a passed task.
    expect(ACP_STATE.handshaken.badge).not.toBe('healthy');
    expect(ACP_OUTCOME.handshaken.badge).not.toBe('healthy');
    for (const o of AcpHandshakeOutcome.options) expect(ACP_OUTCOME[o].text).toBeTruthy();
    for (const c of ACP_CHECKS) expect(ACP_CHECK_LABEL[c]).toBeTruthy();
  });

  it('parses one argument per line without interpreting it', () => {
    expect(parseArguments('--acp\n\n  --model  gpt x \r\n')).toEqual(['--acp', '--model  gpt x']);
    expect(parseArguments('')).toEqual([]);
  });

  it('parses ENV=SECRET references and reports anything else', () => {
    expect(parseReferences('ACME_API_KEY=ACME_KEY\nTOKEN = vault:GH_TOKEN\n')).toEqual({
      refs: [
        { env: 'ACME_API_KEY', secret: 'ACME_KEY' },
        { env: 'TOKEN', secret: 'GH_TOKEN' },
      ],
      invalid: [],
    });
    expect(parseReferences('ACME_API_KEY=sk-live-123').invalid).toEqual([
      'ACME_API_KEY=sk-live-123',
    ]);
  });
});

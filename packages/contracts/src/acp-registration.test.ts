import { describe, expect, it } from 'vitest';
import {
  AcpHandshakeAttempt,
  AcpHandshakeAttemptRequest,
  AcpRegistrationCreate,
  AcpResolutionReport,
} from './acp-registration.js';

const sha = (c: string) => `sha256:${c.repeat(64)}`;
const create = {
  name: 'Acme agent',
  executablePath: '/opt/agents/acme-acp',
  arguments: ['--acp'],
  transport: 'stdio',
  credentialReferences: [{ env: 'ACME_API_KEY', secret: 'ACME_KEY' }],
};

describe('ACP registration contracts (ADR-0236)', () => {
  it('accepts structured registration data only', () => {
    expect(AcpRegistrationCreate.safeParse(create).success).toBe(true);
    for (const bad of [
      { ...create, transport: 'websocket' },
      { ...create, executablePath: 'acme-acp' },
      { ...create, executablePath: '/opt/../bin/sh' },
      { ...create, arguments: '--acp --yolo' },
      { ...create, credentialReferences: [{ env: 'PATH', secret: 'ACME_KEY' }] },
      { ...create, credentialReferences: [{ env: 'AICOS_X', secret: 'ACME_KEY' }] },
      { ...create, credentialReferences: [{ env: 'K', secret: 'ACME_KEY', value: 'raw' }] },
      {
        ...create,
        credentialReferences: [
          { env: 'K', secret: 'AAA' },
          { env: 'K', secret: 'BBB' },
        ],
      },
      { ...create, approved: true },
    ])
      expect(AcpRegistrationCreate.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it('binds a handshake request to a revision and a reviewed digest', () => {
    const ok = (v: unknown) => AcpHandshakeAttemptRequest.safeParse(v).success;
    expect(ok({ revision: 1, executableSha256: null })).toBe(true);
    expect(ok({ revision: 1, executableSha256: sha('a') })).toBe(true);
    expect(ok({ revision: 0, executableSha256: null })).toBe(false);
    expect(ok({ revision: 1 })).toBe(false);
  });

  it('keeps a resolution digest exactly when resolved', () => {
    const base = {
      registrationId: crypto.randomUUID(),
      revision: 1,
      observedAt: new Date().toISOString(),
    };
    const ok = (v: object) => AcpResolutionReport.safeParse({ ...base, ...v }).success;
    expect(ok({ status: 'resolved', executableSha256: sha('a') })).toBe(true);
    expect(ok({ status: 'resolved', executableSha256: null })).toBe(false);
    expect(ok({ status: 'missing', executableSha256: sha('a') })).toBe(false);
    expect(ok({ status: 'missing', executableSha256: null })).toBe(true);
  });

  it('never reads a refusal as executed, nor a handshake as passed without every check', () => {
    const attempt = {
      id: crypto.randomUUID(),
      revision: 1,
      invocationDigest: sha('b'),
      executableSha256: sha('a'),
      resolutionStatus: 'resolved',
      adapter: 'acp_stdio',
      adapterVersion: '1.0.0',
      protocolVersion: 'acp/1',
      transport: 'stdio',
      outcome: 'refused',
      code: 'runtime_unqualified',
      reason: 'x',
      checks: [{ check: 'isolatingRuntime', met: false, observedBy: 'notObserved', detail: 'x' }],
      handshake: null,
      runtime: null,
      exit: null,
      requestedBy: crypto.randomUUID(),
      requestedAt: new Date().toISOString(),
    };
    expect(AcpHandshakeAttempt.safeParse(attempt).success).toBe(true);
    expect(AcpHandshakeAttempt.safeParse({ ...attempt, runtime: 'runc' }).success).toBe(false);
    const handshake = {
      protocolVersion: 1,
      agentName: null,
      agentVersion: null,
      capabilities: {},
      authMethods: [],
      modes: [],
    };
    expect(
      AcpHandshakeAttempt.safeParse({
        ...attempt,
        outcome: 'handshaken',
        runtime: 'runsc',
        exit: {},
        handshake,
      }).success,
    ).toBe(false);
  });
});

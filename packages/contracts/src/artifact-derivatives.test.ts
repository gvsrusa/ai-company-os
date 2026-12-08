import { describe, expect, it } from 'vitest';
import {
  ArtifactDerivative,
  ArtifactDerivativePage,
  ArtifactDerivativePageQuery,
  ArtifactDerivativeQuery,
  ArtifactSourceRevision,
  DERIVATIVE_FORMATS_AVAILABLE,
  DERIVATIVE_FORMATS_NOT_QUALIFIED,
} from './index.js';

const id = () => crypto.randomUUID();
const digest = `sha256:${'a'.repeat(64)}`;

describe('artifact derivative contracts (ADR-0233)', () => {
  it('addresses a derivative by a criterion selection, never by digest alone', () => {
    const live = { position: '1', criterion: 'Totals match', taskVersion: '3', evidenceId: id() };
    expect(ArtifactDerivativeQuery.safeParse(live).success).toBe(true);
    expect(ArtifactDerivativeQuery.safeParse({ ...live, transitionId: id() }).success).toBe(false);
    expect(ArtifactDerivativeQuery.safeParse({ ...live, evidenceId: undefined }).success).toBe(
      false,
    );
    expect(ArtifactDerivativeQuery.safeParse({ ...live, sha256: digest }).success).toBe(false);
    // A receipt may omit the evidence only to learn that none was recorded.
    expect(
      ArtifactDerivativeQuery.safeParse({ position: 0, criterion: 'x', transitionId: id() })
        .success,
    ).toBe(true);
    expect(ArtifactDerivativePageQuery.safeParse({ ...live, sha256: digest }).success).toBe(true);
    expect(ArtifactDerivativePageQuery.safeParse(live).success).toBe(false);
    expect(ArtifactDerivativePageQuery.safeParse({ sha256: digest }).success).toBe(false);
  });

  it('freezes the source-revision identity for successor edits', () => {
    const run = {
      kind: 'run_file',
      artifactId: id(),
      runId: id(),
      seq: 11,
      path: 'report.md',
      sha256: digest,
      mime: 'text/plain; charset=utf-8',
    };
    expect(ArtifactSourceRevision.safeParse(run).success).toBe(true);
    expect(ArtifactSourceRevision.safeParse({ ...run, seq: null }).success).toBe(false);
    expect(ArtifactSourceRevision.safeParse({ ...run, sha256: 'abc' }).success).toBe(false);
    const art = { ...run, kind: 'artifact', runId: null, seq: null, path: null };
    expect(ArtifactSourceRevision.safeParse(art).success).toBe(true);
    expect(ArtifactSourceRevision.safeParse({ ...art, path: 'x' }).success).toBe(false);
    expect(ArtifactSourceRevision.safeParse({ ...art, extra: 1 }).success).toBe(false);
  });

  it('describes every state with or without output', () => {
    const base = {
      state: 'not_requested',
      reason: null,
      context: {
        taskId: id(),
        taskVersion: 2,
        currentTaskVersion: 2,
        citation: 'proposed',
        transitionId: null,
        position: 0,
        criterion: 'Report renders',
        evidenceId: id(),
      },
      source: null,
      derivativeId: null,
      renderer: null,
      format: null,
      jobState: null,
      outputSha256: null,
      pages: [],
      truncated: false,
      fidelityLoss: [],
      pinned: false,
      createdAt: null,
      completedAt: null,
      expiresAt: null,
      availableFormats: [...DERIVATIVE_FORMATS_AVAILABLE],
    };
    expect(ArtifactDerivative.safeParse(base).success).toBe(true);
    expect(ArtifactDerivative.safeParse({ ...base, state: 'pending' }).success).toBe(false);
    expect(
      ArtifactDerivative.safeParse({
        ...base,
        state: 'unsupported',
        reason: 'not_qualified',
        format: 'pdf',
      }).success,
    ).toBe(true);
    expect(
      ArtifactDerivative.safeParse({
        ...base,
        state: 'available',
        derivativeId: id(),
        renderer: { build: 'aicos-inert@2026.12.1', profile: 'inert-v1' },
        format: 'png',
        jobState: 'completed',
        outputSha256: digest,
        pages: [
          {
            page: 0,
            kind: 'image',
            mime: 'image/png',
            sha256: digest,
            bytes: 73,
            width: 3,
            height: 2,
            truncated: false,
          },
        ],
      }).success,
    ).toBe(true);
    // No converter format is ever advertised as available.
    for (const f of DERIVATIVE_FORMATS_NOT_QUALIFIED)
      expect((DERIVATIVE_FORMATS_AVAILABLE as readonly string[]).includes(f)).toBe(false);
  });

  it('carries exactly the payload of a page kind', () => {
    const page = {
      derivativeId: id(),
      page: 0,
      kind: 'text',
      mime: 'text/plain; charset=utf-8',
      sha256: digest,
      truncated: false,
      text: 'hello',
      table: null,
      image: null,
    };
    expect(ArtifactDerivativePage.safeParse(page).success).toBe(true);
    expect(ArtifactDerivativePage.safeParse({ ...page, text: null }).success).toBe(false);
    expect(
      ArtifactDerivativePage.safeParse({ ...page, table: { columns: 1, rows: [['a']] } }).success,
    ).toBe(false);
    expect(
      ArtifactDerivativePage.safeParse({
        ...page,
        kind: 'table',
        mime: 'application/json',
        text: null,
        table: { columns: 2, rows: [['a', 'b']] },
      }).success,
    ).toBe(true);
  });
});

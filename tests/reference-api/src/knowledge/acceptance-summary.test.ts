import { describe, expect, it } from 'vitest';
import {
  acceptanceSummaryBody,
  KNOWLEDGE_BODY_MAX_BYTES,
  shorten,
  utf8Bytes,
  type AcceptanceSummaryInput,
  type Assessed,
  type SummaryEvidence,
} from './acceptance-summary.js';

const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const ev = (n: number, uri = `https://ci.test/${n}`): SummaryEvidence => ({
  id: id(n),
  evidence_type: 'ci_check',
  origin: 'github',
  artifact_uri: uri,
  content_sha256: `sha256:${'a'.repeat(64)}`,
  observed_at: new Date('2026-11-01T00:00:00Z'),
});
const LINK = '/t/tenant/task/task#receipt-h';

function input(over: Partial<AcceptanceSummaryInput> = {}): AcceptanceSummaryInput {
  return {
    title: 'Export totals',
    acceptedAt: new Date('2026-11-29T00:00:00Z'),
    reason: 'Totals match',
    decisionLink: LINK,
    receipt: { transitionId: id(999), taskVersion: 4 },
    description: 'Do it',
    criteria: ['Totals match', 'Export is documented'],
    criteriaVersion: 4,
    assessed: null,
    evidence: [ev(1)],
    cited: new Set([id(1)]),
    ...over,
  };
}
const supported = (...ids: string[]): Assessed => ({ assessment: 'supported', evidenceIds: ids });
const unassessed: Assessed = { assessment: 'unassessed', evidenceIds: [] };
/** Lines from a heading (by prefix) to the next blank line. */
const block = (body: string, heading: string) => {
  const lines = body.split('\n');
  const at = lines.findIndex((l) => l.startsWith(heading));
  expect(at, heading).toBeGreaterThanOrEqual(0);
  const end = lines.findIndex((l, i) => i > at && l === '');
  return lines.slice(at + 1, end === -1 ? undefined : end);
};

describe('acceptance summary body (ADR-0120)', () => {
  it('gives each cited record one reference, reused beside every criterion it supports', () => {
    const criteria = Array.from({ length: 20 }, (_, i) => `Criterion ${i}`);
    const body = acceptanceSummaryBody(
      input({
        criteria,
        evidence: [ev(1), ev(2), ev(3)],
        cited: new Set([id(1), id(2)]),
        assessed: new Map(criteria.map((_, i) => [i, supported(id(1))])),
      }),
    );
    // The record's description appears once; the criteria carry only its reference.
    expect(body.split(`[evidence ${id(1)}]`)).toHaveLength(2);
    const lines = block(body, 'Acceptance criteria (');
    expect(lines.filter((l) => l === '   Supported by cited evidence: E1')).toHaveLength(20);
    expect(block(body, 'Cited by the reviewer:')).toEqual([
      expect.stringMatching(
        new RegExp(`^- \\[cited\\] ci_check from github .*\\[evidence ${id(1)}\\] \\(E1\\)$`),
      ),
      expect.stringMatching(new RegExp(`\\[evidence ${id(2)}\\] \\(E2\\)$`)),
    ]);
    // An uncited record is listed apart, without a reference, never beside a criterion.
    const linked = block(body, 'Linked to the task, not cited by the reviewer:');
    expect(linked).toEqual([expect.stringContaining(`[evidence ${id(3)}]`)]);
    expect(linked[0]).not.toMatch(/\(E\d+\)/);
    expect(lines.join('\n')).not.toContain(id(3));
    expect(body).not.toContain('To fit the');
  });

  it('keeps explicitly unassessed and unrecorded criteria distinct', () => {
    const body = acceptanceSummaryBody(
      input({
        criteria: ['A', 'B', 'C'],
        assessed: new Map([
          [0, supported(id(1))],
          [1, unassessed],
        ]),
      }),
    );
    expect(block(body, 'Acceptance criteria (')).toEqual([
      '1. A',
      '   Supported by cited evidence: E1',
      '2. B',
      '   Unassessed: the reviewer recorded that they did not assess it.',
      '3. C',
      '   No assessment recorded for this criterion.',
    ]);
    expect(body).toContain('1 supported by cited evidence, 1 explicitly unassessed, 1 with no');
  });

  it('fits an oversized multibyte summary by shortening text, keeping every assessment and the receipt link', () => {
    const criteria = Array.from({ length: 20 }, (_, i) => `${i} ${'€'.repeat(490)}`);
    const x = input({
      title: `Huge ${'é'.repeat(290)}`,
      reason: '漢'.repeat(2000),
      description: '€'.repeat(10_000),
      criteria,
      assessed: new Map(criteria.map((_, i) => [i, i % 5 === 4 ? unassessed : supported(id(1))])),
      evidence: [ev(1, `https://ci.test/${'🙂'.repeat(500)}`)],
    });
    const body = acceptanceSummaryBody(x);
    expect(utf8Bytes(body)).toBeLessThanOrEqual(KNOWLEDGE_BODY_MAX_BYTES);
    expect(body).toContain(`Decision: acceptance ${id(999)} of version 4, receipt at ${LINK}`);
    expect(body).toContain('(version 4; 16 supported by cited evidence, 4 explicitly unassessed)');
    const lines = block(body, 'Acceptance criteria (');
    expect(lines.filter((l) => l === '   Supported by cited evidence: E1')).toHaveLength(16);
    expect(lines.filter((l) => l.startsWith('   Unassessed:'))).toHaveLength(4);
    // Shortening never splits a character and is marked.
    expect(body).not.toContain('�');
    expect(body).toMatch(/€…/);
    expect(body).toContain(`text marked … was shortened. Full detail: ${LINK}`);
    // The cited record is still fully described (detail is dropped only after text).
    expect(body).toContain(`sha256:${'a'.repeat(64)}, observed`);
  });

  it('drops uncited detail with an exact count before touching cited records', () => {
    const many = Array.from({ length: 60 }, (_, i) =>
      ev(i + 1, `https://ci.test/${'x'.repeat(2000)}`),
    );
    const x = input({
      description: null,
      criteria: ['Only'],
      assessed: new Map([[0, supported(id(1))]]),
      evidence: many,
      cited: new Set([id(1)]),
    });
    // A small budget forces dropping uncited records.
    const body = acceptanceSummaryBody(x, 8000);
    expect(utf8Bytes(body)).toBeLessThanOrEqual(8000);
    const listed = block(body, 'Linked to the task, not cited by the reviewer:').filter((l) =>
      l.startsWith('- ci_check'),
    ).length;
    expect(listed).toBeGreaterThan(0);
    expect(listed).toBeLessThan(49);
    // Exact: 60 linked, 1 cited and `listed` uncited are listed.
    expect(body).toContain(`- …and ${60 - 1 - listed} more linked evidence records`);
    expect(body).toContain(`${49 - listed} uncited records were not listed`);
    expect(block(body, 'Cited by the reviewer:')[0]).toContain(`sha256:${'a'.repeat(64)}`);
    // Without the budget, the fullest rendering lists 49 and counts the 10 past the cap.
    const full = acceptanceSummaryBody(x);
    expect(full).toContain('- …and 10 more linked evidence records');
    expect(full).not.toContain('uncited records were not listed');
  });

  it('falls back to brief and then reference-only cited records under a tight budget', () => {
    const cited = Array.from({ length: 20 }, (_, i) =>
      ev(i + 1, `https://ci.test/${'y'.repeat(300)}`),
    );
    const x = input({
      criteria: ['Only'],
      assessed: new Map([[0, supported(...cited.map((e) => e.id))]]),
      evidence: cited,
      cited: new Set(cited.map((e) => e.id)),
    });
    const brief = acceptanceSummaryBody(x, 3500);
    expect(utf8Bytes(brief)).toBeLessThanOrEqual(3500);
    expect(brief).toContain(`- [cited] ci_check from github [evidence ${id(1)}] (E1)`);
    expect(brief).toContain('URIs, digests and times of 20 cited records were left out');
    expect(brief).toContain(
      `Supported by cited evidence: ${cited.map((_, i) => `E${i + 1}`).join(', ')}`,
    );
    // One byte less than the brief rendering needs: only reference-only cited records fit.
    const tight = utf8Bytes(brief) - 1;
    const ref = acceptanceSummaryBody(x, tight);
    expect(utf8Bytes(ref)).toBeLessThanOrEqual(tight);
    expect(ref).toContain(`- [cited] [evidence ${id(20)}] (E20)`);
    expect(ref).toContain('descriptions of 20 cited records were left out');
  });

  it('shortens by code points', () => {
    expect(shorten('🙂🙂🙂', 2)).toBe('🙂…');
    expect(shorten('abc', 3)).toBe('abc');
  });
});

describe('rebuilt acceptance summary (ADR-0124)', () => {
  it('says it was rebuilt, from which failure, and what it leaves out', () => {
    const body = acceptanceSummaryBody(
      input({
        description: null,
        rebuilt: {
          failureId: id(77),
          rebuiltAt: new Date('2026-11-30T00:00:00Z'),
          omitted: ['the task description as it read at acceptance.'],
        },
      }),
    );
    const lines = body.split('\n');
    expect(lines[0]).toBe('Task "Export totals" was accepted on 2026-11-29T00:00:00.000Z.');
    expect(lines[3]).toBe(
      `Rebuilt on 2026-11-30T00:00:00.000Z from the acceptance's recorded receipt, assessments and citations, after ingestion failure ${id(77)}.`,
    );
    expect(lines[4]).toBe('Not included: the task description as it read at acceptance.');
    expect(body).not.toContain('Description:');
  });

  it('keeps the rebuild note within the byte budget', () => {
    const body = acceptanceSummaryBody(
      input({
        description: null,
        criteria: Array.from({ length: 20 }, () => '€'.repeat(500)),
        rebuilt: { failureId: id(77), rebuiltAt: new Date(), omitted: ['x'] },
      }),
      4000,
    );
    expect(utf8Bytes(body)).toBeLessThanOrEqual(4000);
    expect(body).toContain(`after ingestion failure ${id(77)}.`);
  });
});

import { describe, expect, it } from 'vitest';
import { BuiltinToolName } from './runtime.js';
import {
  RunWebRetrievalDetail,
  RunWebRetrievals,
  WebCitation,
  WebRetrieval,
  WebSearchArguments,
} from './web-retrieval.js';

const retrieval = {
  toolSeq: 4,
  eventSeq: 6,
  state: 'succeeded',
  requestedAt: '2026-12-07T10:00:00.000Z',
  outcome: 'ok',
  adapter: 'search-json-v1',
  connector: 'web',
  connectorName: 'Web search',
  connectionId: '0b6c3f4e-8a59-4c1e-9d0c-2f6f0c1d7a11',
  query: 'postgres rls',
  bounds: { maxResults: 3, maxBytes: 262144, timeoutMs: 10000 },
  destination: 'https://search.example/search',
  requested: true,
  status: 200,
  retrievedAt: '2026-12-07T10:00:01.000Z',
  responseSha256: 'sha256:' + 'a'.repeat(64),
  credentialPath: 'broker',
  brokerReceiptId: '5e0c1b0a-27c3-4f55-9b77-1c2d3e4f5a6b',
  charge: 'unknown',
  dropped: 0,
  error: null,
  evidence: 'current',
  citations: [
    {
      ref: 1,
      rank: 1,
      kind: 'search_snippet',
      title: 'Row security',
      url: 'https://docs.example/rls',
      excerpt: 'Row security policies…',
    },
  ],
};
const context = {
  runId: '9d7e7c2a-3f0b-4b8e-a1c2-0d9e8f7a6b5c',
  companyId: '1a2b3c4d-5e6f-4a1b-8c2d-3e4f5a6b7c8d',
  runState: 'succeeded',
  answer: { text: 'Use RLS [1].', truncated: false, citedRefs: [1], unknownRefs: [] },
  excerptRetentionDays: 30,
  inspection: { available: false, reason: 'No isolated renderer is qualified.' },
};

describe('web retrieval contracts (Cowork 13, ADR-0227)', () => {
  it('grants web_search as a built-in tool', () => {
    expect(BuiltinToolName.parse('web_search')).toBe('web_search');
  });

  it('bounds the search arguments', () => {
    expect(WebSearchArguments.parse({ connector: 'web', query: ' rls ' })).toEqual({
      connector: 'web',
      query: 'rls',
    });
    for (const bad of [
      { connector: 'Web', query: 'x' },
      { connector: 'web', query: '' },
      { connector: 'web', query: 'x'.repeat(401) },
      { connector: 'web', query: 'x', maxResults: 11 },
      { connector: 'web', query: 'x', maxResults: 0 },
      { connector: 'web', query: 'x', extra: true },
    ])
      expect(WebSearchArguments.safeParse(bad).success).toBe(false);
  });

  it('parses a receipt and refuses unknown outcomes, fields and charges', () => {
    expect(RunWebRetrievals.parse({ ...context, items: [retrieval] }).items).toHaveLength(1);
    expect(RunWebRetrievalDetail.parse({ ...context, retrieval }).retrieval.toolSeq).toBe(4);
    expect(WebRetrieval.safeParse({ ...retrieval, outcome: 'maybe' }).success).toBe(false);
    expect(WebRetrieval.safeParse({ ...retrieval, charge: '0.00' }).success).toBe(false);
    expect(WebRetrieval.safeParse({ ...retrieval, secret: 'x' }).success).toBe(false);
    expect(
      WebCitation.safeParse({ ...retrieval.citations[0], kind: 'answer', excerpt: null }).success,
    ).toBe(false);
    // An expired excerpt is withheld, the receipt stays.
    expect(
      WebRetrieval.parse({
        ...retrieval,
        evidence: 'expired',
        citations: [{ ...retrieval.citations[0], excerpt: null }],
      }).citations[0]!.excerpt,
    ).toBeNull();
  });

  it('records a denial before sending as not requested', () => {
    const denied = WebRetrieval.parse({
      ...retrieval,
      state: 'failed',
      outcome: 'destination_denied',
      requested: false,
      status: null,
      retrievedAt: null,
      responseSha256: null,
      error: 'web search destination denied: …',
      citations: [],
    });
    expect(denied.requested).toBe(false);
  });
});

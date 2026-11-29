import { describe, expect, it } from 'vitest';
import type { ChatMessage } from './model.js';
import { toolError, untrusted } from './tools.js';
import {
  indispensable,
  jsonBytes,
  modelWindow,
  POOL_MODEL_MAX_MESSAGES,
  resultRecord,
  utf8Bytes,
} from './window.js';

const PINNED: ChatMessage[] = [
  { role: 'system', content: 'You are an engineer.' },
  { role: 'user', content: 'Task: change it.' },
];
let n = 0;
/** One turn: a write of `content` to `path` and its recorded result. */
function write(path: string, content: string, refused = false): ChatMessage[] {
  const id = `c${n++}`;
  return [
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id, name: 'workspace_write', arguments: { path, content } }],
    },
    {
      role: 'tool',
      toolCallId: id,
      name: 'workspace_write',
      content: refused
        ? toolError(`this write would make the run's publication too large; nothing was written`)
        : untrusted('workspace_write', { written: path, sha256: 'a'.repeat(64) }),
    },
  ];
}
function read(path: string, content: string): ChatMessage[] {
  const id = `c${n++}`;
  return [
    {
      role: 'assistant',
      content: '',
      toolCalls: [{ id, name: 'workspace_read', arguments: { path, maxBytes: 65536 } }],
    },
    {
      role: 'tool',
      toolCallId: id,
      name: 'workspace_read',
      content: untrusted('workspace_read', {
        path,
        content,
        start: 0,
        end: utf8Bytes(content),
        size: utf8Bytes(content) * 2,
        complete: false,
        nextCursor: 'x',
      }),
    },
  ];
}
/** The job body a pool would measure: the route's fields plus messages and tools. */
const job = (messages: ChatMessage[], endpoint: unknown = null) => ({
  tenantId: '00000000-0000-4000-8000-000000000001',
  runId: '00000000-0000-4000-8000-000000000002',
  route: 'test:scripted',
  endpoint,
  messages,
  tools: [{ name: 'workspace_write', description: 'Write', parameters: {} }],
  maxOutputTokens: 4096,
});
const fixed = (endpoint: unknown = null) => jsonBytes(job([], endpoint));
const shape = { pinned: PINNED.length, keep: [] as number[] };
/** Pairing: every tool result follows the assistant call with its id. */
function paired(messages: ChatMessage[]) {
  let open = new Set<string>();
  for (const m of messages) {
    if (m.role === 'assistant') open = new Set((m.toolCalls ?? []).map((c) => c.id));
    else if (m.role === 'tool') {
      expect(open.has(m.toolCallId)).toBe(true);
      open.delete(m.toolCallId);
    }
  }
}

describe('utf8Bytes (ADR-0137)', () => {
  it('counts exactly like Buffer.byteLength, escapes, multibyte and surrogates included', () => {
    for (const s of [
      '',
      'abc',
      'é€😀',
      '"\\\n\t\u0001',
      '\ud800 lone',
      'x\udc00',
      JSON.stringify({ a: 'é"😀\\' }),
    ])
      expect(utf8Bytes(s)).toBe(Buffer.byteLength(s));
  });
});

describe('modelWindow (ADR-0137)', () => {
  it('sends a conversation that fits exactly as it is', () => {
    const messages = [...PINNED, ...write('a.txt', 'a'), ...read('a.txt', 'a')];
    const w = modelWindow({ ...shape, messages, fixedBytes: fixed(), limitBytes: 1_000_000 });
    expect(w.ok && w.messages).toEqual(messages);
    expect(w.ok && w.bytes).toBe(Buffer.byteLength(JSON.stringify(job(messages))));
  });

  it('shortens older workspace exchanges first, then leaves out whole turns; the measure is exact', () => {
    const big = 'é'.repeat(20_000) + '"\\\n'.repeat(5_000) + '😀'.repeat(5_000);
    const messages = [
      ...PINNED,
      ...write('a.txt', big),
      ...write('b.txt', big, true),
      ...read('c.txt', big),
      ...write('d.txt', 'small'),
    ];
    const full = Buffer.byteLength(JSON.stringify(job(messages)));
    const limit = Math.floor(full / 4);
    const w = modelWindow({ ...shape, messages, fixedBytes: fixed(), limitBytes: limit });
    if (!w.ok) throw new Error('expected a window');
    expect(w.bytes).toBe(Buffer.byteLength(JSON.stringify(job(w.messages))));
    expect(w.bytes).toBeLessThanOrEqual(limit);
    expect(w.omittedTurns).toBe(0);
    expect(w.shortenedTurns).toBeGreaterThan(0);
    paired(w.messages);
    expect(w.messages.slice(0, 2)).toEqual(PINNED);
    expect(w.messages.slice(-2)).toEqual(messages.slice(-2));
    const text = JSON.stringify(w.messages);
    // The committed write keeps its digest; the refused one still says nothing was written;
    // the large page and the written content are gone.
    expect(text).toContain('a'.repeat(64));
    expect(text).toContain('nothing was written');
    expect(text).toContain('left out of this earlier call by the platform');
    expect(
      w.messages.some((m) => m.role === 'tool' && m.content.includes('"outcome":"read"')),
    ).toBe(true);
    expect(text).not.toContain('é'.repeat(100));
    // The original list is untouched.
    expect(messages[2]).toMatchObject({ toolCalls: [{ arguments: { content: big } }] });

    const tight = modelWindow({
      ...shape,
      messages,
      fixedBytes: fixed(),
      limitBytes: jsonBytes(job([...PINNED, ...messages.slice(-2)])) + 600,
    });
    if (!tight.ok) throw new Error('expected a window');
    expect(tight.omittedTurns).toBeGreaterThan(0);
    expect(tight.messages[2]).toMatchObject({ role: 'user' });
    expect((tight.messages[2] as { content: string }).content).toMatch(
      /earlier turns? of this run/,
    );
    paired(tight.messages);
    expect(tight.bytes).toBe(Buffer.byteLength(JSON.stringify(job(tight.messages))));
  });

  it('measures the route actually used: a fallback with larger endpoint metadata leaves out more', () => {
    const big = 'x'.repeat(30_000);
    const messages = [
      ...PINNED,
      ...write('a.txt', big),
      ...write('b.txt', big),
      ...write('c.txt', 'c'),
    ];
    const endpoint = {
      alias: 'fallback',
      baseUrl: `https://models.example.test/${'p'.repeat(480)}`,
      credentialRef: 'env:MODEL_KEY',
      pricing: { promptPer1kMicros: 1, completionPer1kMicros: 2 },
    };
    const limit = jsonBytes(job(messages)) - 100;
    const primary = modelWindow({ ...shape, messages, fixedBytes: fixed(), limitBytes: limit });
    const fallback = modelWindow({
      ...shape,
      messages,
      fixedBytes: fixed(endpoint),
      limitBytes: limit,
    });
    if (!primary.ok || !fallback.ok) throw new Error('expected windows');
    expect(Buffer.byteLength(JSON.stringify(job(fallback.messages, endpoint)))).toBe(
      fallback.bytes,
    );
    expect(fallback.bytes).toBeLessThanOrEqual(limit);
    expect(primary.bytes).toBeLessThanOrEqual(limit);
  });

  it('holds the 500-message cap at its boundary', () => {
    const turns = (k: number) => {
      const out: ChatMessage[] = [...PINNED];
      for (let i = 0; i < k; i += 1) out.push(...write(`f${i}.txt`, 'x'));
      return out;
    };
    const exact = turns((POOL_MODEL_MAX_MESSAGES - 2) / 2);
    expect(exact).toHaveLength(500);
    const a = modelWindow({
      ...shape,
      messages: exact,
      fixedBytes: fixed(),
      limitBytes: 10_000_000,
    });
    expect(a.ok && a.messages).toEqual(exact);
    const over = [...exact, ...write('g.txt', 'x')];
    const b = modelWindow({
      ...shape,
      messages: over,
      fixedBytes: fixed(),
      limitBytes: 10_000_000,
    });
    if (!b.ok) throw new Error('expected a window');
    expect(b.messages.length).toBeLessThanOrEqual(500);
    // Two turns out, one note in: 502 - 4 + 1.
    expect(b.messages).toHaveLength(499);
    expect(b.omittedTurns).toBe(2);
    paired(b.messages);
    expect(b.messages.slice(-2)).toEqual(over.slice(-2));
  });

  it('always keeps the pinned messages, a kept repair request and the latest turn', () => {
    const big = 'y'.repeat(50_000);
    const messages: ChatMessage[] = [
      ...PINNED,
      ...write('a.txt', big),
      { role: 'assistant', content: 'Done.' },
      { role: 'user', content: 'The final tests failed; repair them.' },
      ...write('b.txt', big),
      ...write('c.txt', big),
    ];
    const keep = [5];
    const w = modelWindow({
      pinned: 2,
      keep,
      messages,
      fixedBytes: fixed(),
      limitBytes: jsonBytes(job(messages.slice(-2))) + 2_000,
    });
    if (!w.ok) throw new Error('expected a window');
    expect(w.messages).toContainEqual(messages[5]);
    expect(w.messages.slice(-2)).toEqual(messages.slice(-2));
    paired(w.messages);
  });

  it('says what cannot fit: the indispensable job is over the limit', () => {
    const latest = write('z.txt', 'z'.repeat(60_000));
    const messages = [...PINNED, ...write('a.txt', 'a'), ...latest];
    const w = modelWindow({ ...shape, messages, fixedBytes: fixed(), limitBytes: 50_000 });
    expect(w.ok).toBe(false);
    const min = [...PINNED, { role: 'user', content: '' } as ChatMessage, ...latest];
    expect(w.bytes).toBeGreaterThan(50_000);
    expect(w.messages).toBe(min.length);
    // The indispensable payload plus the route's fields is the minimal job's exact size.
    const ind = indispensable(messages, shape, job([]).tools);
    const routeOnly = jsonBytes({ ...job([]), tools: [] });
    expect(routeOnly + ind.payloadBytes).toBe(w.bytes);
    expect(ind.messages).toBe(min.length);
  });
});

describe('resultRecord (ADR-0137)', () => {
  it('keeps small results and never repeats file content', () => {
    const small = untrusted('workspace_write', { written: 'a', sha256: 'b' });
    expect(resultRecord('workspace_write', small, { path: 'a' })).toBe(small);
    const page = untrusted('workspace_read', {
      path: 'src/x.ts',
      content: 'secret'.repeat(500),
      start: 0,
      end: 3000,
      size: 9000,
      complete: false,
    });
    const r = resultRecord('workspace_read', page, { path: 'src/x.ts' });
    expect(r).not.toContain('secret');
    expect(r).toContain('"start":0');
    expect(r).toContain('trust="untrusted-data"');
  });
});

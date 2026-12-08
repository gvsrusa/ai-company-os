import { describe, expect, it } from 'vitest';
import { addRange, chatDraftHref, lineDiff, parseTools, redacted } from './model';

describe('skill chat draft model', () => {
  it('merges redaction ranges and redacts like the API', () => {
    let r = addRange([], { start: 6, end: 9 });
    r = addRange(r, { start: 0, end: 2 });
    r = addRange(r, { start: 8, end: 12 });
    expect(r).toEqual([
      { start: 0, end: 2 },
      { start: 6, end: 12 },
    ]);
    expect(addRange(r, { start: 3, end: 3 })).toBe(r);
    expect(redacted('ab cd SECRET!x', [{ start: 6, end: 12 }])).toBe('ab cd [redacted]!x');
  });

  it('diffs lines with numbering and falls back when too long', () => {
    const d = lineDiff('a\nb\nc', 'a\nB\nc\nd');
    expect(d.minimal).toBe(true);
    expect(d.lines.map((l) => `${l.op}:${l.text}`)).toEqual([
      'context:a',
      'remove:b',
      'add:B',
      'context:c',
      'add:d',
    ]);
    expect(lineDiff('', 'x').lines).toEqual([{ op: 'add', oldLine: null, newLine: 1, text: 'x' }]);
    const big = Array.from({ length: 2001 }, (_, i) => String(i)).join('\n');
    expect(lineDiff(big, 'x').minimal).toBe(false);
  });

  it('parses tools and builds links', () => {
    expect(parseTools('task_details, web_search\ntask_details\n')).toEqual([
      'task_details',
      'web_search',
    ]);
    expect(chatDraftHref('t', 'c', 'd', 'data/a b.md')).toBe(
      '/t/t/c/c/agents/skills/chat-drafts/d?file=data%2Fa%20b.md',
    );
  });
});

import { describe, expect, it } from 'vitest';
import { parseBatchLines } from './batch-lines';

describe('parseBatchLines', () => {
  it('reads move, merge and delete lines', () => {
    expect(
      parseBatchLines(
        'move docs/a.md -> archive/a.md\n\nMERGE a.md, b.md -> all.md\ndelete old.txt',
      ),
    ).toEqual({
      operations: [
        { kind: 'move', sources: ['docs/a.md'], destination: 'archive/a.md' },
        { kind: 'merge', sources: ['a.md', 'b.md'], destination: 'all.md' },
        { kind: 'delete', sources: ['old.txt'] },
      ],
    });
  });

  it('names the line that is wrong', () => {
    expect(parseBatchLines('copy a -> b')).toEqual({
      error: 'Line 1: start with move, merge or delete.',
    });
    expect(parseBatchLines('move a.md')).toMatchObject({ error: expect.stringMatching(/^Line 1/) });
    expect(parseBatchLines('delete a -> b')).toMatchObject({
      error: expect.stringMatching(/^Line 1/),
    });
    expect(parseBatchLines('move a, b -> c')).toMatchObject({
      error: expect.stringMatching(/^Line 1/),
    });
    expect(parseBatchLines('  \n')).toEqual({ error: 'Add at least one operation.' });
  });
});

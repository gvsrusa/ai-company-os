import { describe, expect, it } from 'vitest';
import { PoolPublished, PoolPublishInput, testReport, withheldReason } from './pool-contract.js';
import { readIdentity } from './read-identity.js';

const node = { runner: 'node_test' as const, version: 2, timeoutSeconds: 60 };
const sandbox = (stdout: string, exitCode = 0, timedOut = false) => ({
  exitCode,
  stdout,
  stderr: '',
  timedOut,
  durationMs: 40,
});
const revision = `sha256:${'c'.repeat(64)}`;
const base = {
  repo: {
    tenantId: '00000000-0000-4000-8000-000000000001',
    runId: '0123abcd-1111-4222-8333-444455556666',
    owner: 'o',
    name: 'r',
    credentialRef: 'env:GITHUB_TOKEN',
  },
  baseSha: 'a'.repeat(40),
  defaultBranch: 'main',
  branch: 'aicos/run-0123abcd-1111-4222-8333-444455556666',
  paths: ['a.js'],
  taskTitle: 't',
  testProfile: node,
  continuation: null,
};

describe('publish only if the final tests pass (ADR-0169)', () => {
  it('the publish input carries only `onlyIfGreen: true`; an older strict input refuses it', () => {
    expect(PoolPublishInput.safeParse({ ...base, onlyIfGreen: true }).success).toBe(true);
    expect(PoolPublishInput.safeParse({ ...base, onlyIfGreen: false }).success).toBe(false);
    const older = PoolPublishInput.omit({ onlyIfGreen: true }).strict();
    expect(older.safeParse({ ...base, onlyIfGreen: true }).success).toBe(false);
  });

  it('a withheld result names the tested revision; no pull request fields are accepted', () => {
    const held = {
      status: 'withheld',
      sandbox: sandbox('x', 1),
      testRunner: 'node_test',
      revision,
    };
    expect(PoolPublished.safeParse(held).success).toBe(true);
    expect(PoolPublished.safeParse({ ...held, sandbox: null }).success).toBe(true);
    expect(PoolPublished.safeParse({ ...held, revision: undefined }).success).toBe(false);
    expect(
      PoolPublished.safeParse({ ...held, pr: { number: 1, url: 'x', state: 'open' } }).success,
    ).toBe(false);
  });

  it('the reason states the exact outcome, command, exit code and counts, and that nothing was written', () => {
    const failed = testReport(
      node,
      sandbox(
        '# tests 2\n# suites 0\n# pass 1\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n',
        1,
      ),
      'sha256:x',
    );
    expect(withheldReason(failed, revision)).toMatch(
      /^publication_withheld: the run publishes only if the final tests pass, and on its final workspace revision sha256:c{64} the tests (failed|did not pass|the test report was unreadable)/,
    );
    const empty = testReport(node, sandbox('# tests 0\n# pass 0\n# fail 0\n', 0), 'sha256:x');
    expect(empty.passed).toBe(false);
    const timedOut = testReport(node, sandbox('', 124, true), 'sha256:x');
    expect(withheldReason(timedOut, revision)).toContain('the tests timed out');
    expect(withheldReason(timedOut, revision)).toContain(', timed out;');
    const none = testReport(node, null, 'sha256:x');
    expect(withheldReason(none, revision)).toContain(
      "this executor does not offer the profile's runner",
    );
    for (const r of [failed, empty, timedOut, none])
      expect(withheldReason(r, revision)).toContain(
        'Nothing was written to the repository: no branch, no commit, no pull request.',
      );
  });
});

describe('repeated workspace read identity (ADR-0169)', () => {
  const page = (content: string, over: Record<string, unknown> = {}) => ({
    path: 'src/a.txt',
    content,
    start: 0,
    end: Buffer.byteLength(content),
    size: 100,
    complete: false,
    nextCursor: 'wr1:next',
    ...over,
  });
  it('the same request and the same page give the same key; anything else another', () => {
    const args = { path: './src/a.txt', maxBytes: 64 };
    const a = readIdentity(args, page('hello'));
    expect(a).toEqual({
      key: expect.stringMatching(/^sha256:[0-9a-f]{64}$/),
      path: 'src/a.txt',
      start: 0,
      end: 5,
      nextCursor: 'wr1:next',
    });
    expect(readIdentity(args, page('hello'))?.key).toBe(a?.key);
    const keys = [
      readIdentity(args, page('hellp')),
      readIdentity({ ...args, maxBytes: 128 }, page('hello')),
      readIdentity({ ...args, cursor: 'wr1:x' }, page('hello')),
      readIdentity(args, page('hello', { revision: revision })),
      readIdentity(args, page('hello', { size: 101 })),
      readIdentity(args, page('hello', { nextCursor: 'wr1:other' })),
      readIdentity(args, page('hello', { path: 'src/b.txt' })),
    ].map((r) => r?.key);
    expect(new Set([a?.key, ...keys]).size).toBe(keys.length + 1);
    // A whole-file read: the whole content is the page; it reaches the end of the file.
    expect(readIdentity({ path: 'src/a.txt' }, { path: 'src/a.txt', content: 'x' })).toMatchObject({
      start: 0,
      end: 1,
      nextCursor: null,
    });
    expect(readIdentity(args, { written: 'x' })).toBeUndefined();
    expect(readIdentity(args, null)).toBeUndefined();
  });
});

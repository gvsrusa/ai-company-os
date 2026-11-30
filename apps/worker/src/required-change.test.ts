import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pino } from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { tenantSecretPrefix, type RepositoryService } from '@aicos/integrations';
import { createPoolActivities } from './pool.js';
import { PoolPublished, PoolPublishInput } from './pool-contract.js';
import { poolPublication } from './publication-limit.js';
import { workspaceRevision } from './publication.js';
import { correctionMessage, missingReason, unchangedOutcome } from './required-change.js';
import { cleanCopy, contentSha, finalFiles, holdsNetChange, type FileOp } from './working-copy.js';

/**
 * ADR-0179 on real archives and directories: the net change is judged on the recorded tree
 * against the base commit, never on whether anything was written.
 */
const TENANT = randomUUID();
const HEAD = 'f'.repeat(40);
const ref = `env:${tenantSecretPrefix(TENANT)}POOL_CHANGE_TOKEN`;
let src = '';
let tar: Uint8Array;
const roots: string[] = [];
const BASE: Record<string, string> = {
  'src/add.mjs': 'export const add = (a, b) => a - b;\n',
  'docs/old.md': 'obsolete\n',
  'empty.txt': '',
};

beforeAll(async () => {
  process.env[ref.slice(4)] = 'test-only-token';
  src = await mkdtemp(path.join(tmpdir(), 'required-change-'));
  for (const [p, c] of Object.entries(BASE)) {
    await mkdir(path.dirname(path.join(src, 'repo-c', p)), { recursive: true });
    await writeFile(path.join(src, 'repo-c', p), c);
  }
  execFileSync('tar', ['-czf', path.join(src, 'r.tgz'), '-C', src, 'repo-c']);
  tar = readFileSync(path.join(src, 'r.tgz'));
});
afterAll(async () => {
  await rm(src, { recursive: true, force: true });
  for (const r of roots) await rm(r, { recursive: true, force: true });
});
const freshDir = async () => {
  const r = await mkdtemp(path.join(tmpdir(), 'required-change-root-'));
  roots.push(r);
  return path.join(r, 'run');
};

async function judged(ops: FileOp[]) {
  const clean = await cleanCopy(await freshDir(), HEAD, tar, finalFiles(ops));
  try {
    return { net: holdsNetChange(clean), unchanged: clean.unchanged, changes: clean.changes };
  } finally {
    await clean.remove();
  }
}

describe('the net change against the base (ADR-0179)', () => {
  it('a write followed by a full revert, or a rewrite with the same bytes, is no change', async () => {
    const r = await judged([
      { path: 'src/add.mjs', content: 'export const add = (a, b) => a + b;\n' },
      { path: 'src/add.mjs', content: BASE['src/add.mjs'] ?? '' },
      { path: 'empty.txt', content: '' },
    ]);
    expect(r.net).toBe(false);
    expect(r.unchanged).toEqual(['src/add.mjs', 'empty.txt']);
    // The publication's own tree changes are as before (the list is informative only).
    expect(r.changes.map((c) => c.path)).toEqual(['src/add.mjs', 'empty.txt']);
  });

  it('a file created and deleted again is no change; a deletion of a base file is', async () => {
    expect(
      (
        await judged([
          { path: 'tmp.md', content: 'x' },
          { path: 'tmp.md', content: null },
        ])
      ).net,
    ).toBe(false);
    const del = await judged([{ path: 'docs/old.md', content: null }]);
    expect(del.net).toBe(true);
    expect(del.unchanged).toEqual([]);
  });

  it('an edit, a new file, or an empty file where content was are changes', async () => {
    expect((await judged([{ path: 'src/add.mjs', content: 'changed\n' }])).net).toBe(true);
    expect((await judged([{ path: 'new.md', content: '' }])).net).toBe(true);
    expect((await judged([{ path: 'docs/old.md', content: '' }])).net).toBe(true);
    // One real change among reverted ones is enough.
    expect(
      (
        await judged([
          { path: 'src/add.mjs', content: BASE['src/add.mjs'] ?? '' },
          { path: 'docs/old.md', content: 'still useful\n' },
        ])
      ).net,
    ).toBe(true);
  });
});

describe('the private worker judges before any test or provider write (ADR-0179)', () => {
  const repo = (runId: string) => ({
    tenantId: TENANT,
    runId,
    owner: 'acme',
    name: 'c',
    credentialRef: ref,
  });
  const provider = { downloads: 0, writes: 0 };
  const worker = async () =>
    createPoolActivities({
      tenantId: TENANT,
      modelFor: () => {
        throw new Error('no model');
      },
      log: pino({ level: 'silent' }),
      repoFor: () =>
        new Proxy({} as RepositoryService, {
          get: (_t, prop) => {
            if (prop === 'provider') return 'github';
            if (prop === 'downloadTarball')
              return async () => {
                provider.downloads += 1;
                return tar;
              };
            return async () => {
              provider.writes += 1;
              throw new Error(`no provider call ${String(prop)} expected`);
            };
          },
        }),
      workspaceRoot: path.dirname(await freshDir()),
      testRunners: ['node_test'],
    });
  const input = (runId: string, files: FileOp[], requireChange: boolean) =>
    poolPublication({
      runId,
      repo: repo(runId),
      prepared: { baseSha: HEAD, defaultBranch: 'main', branch: `aicos/run-${runId}` },
      files,
      taskTitle: 'Change it',
      testProfile: { runner: 'node_test', version: 1, timeoutSeconds: 60 },
      repair: false,
      requireChange,
    });

  it('the field is carried only when chosen and is part of the strict input', () => {
    const id = randomUUID();
    const files = [{ path: 'src/add.mjs', content: 'x' }];
    expect(input(id, files, true).requireChange).toBe(true);
    expect(input(id, files, false)).not.toHaveProperty('requireChange');
    expect(
      PoolPublishInput.safeParse({ ...input(id, files, false), requireChange: false }).success,
    ).toBe(false);
    expect(PoolPublished.parse({ status: 'unchanged', revision: contentSha('x') }).status).toBe(
      'unchanged',
    );
  });

  it('a reverted tree comes back unchanged with its revision; nothing tested, nothing written', async () => {
    const w = await worker();
    const runId = randomUUID();
    const files = finalFiles([
      { path: 'src/add.mjs', content: 'export const add = (a, b) => a + b;\n' },
      { path: 'src/add.mjs', content: BASE['src/add.mjs'] ?? '' },
      { path: 'tmp.md', content: 'x' },
      { path: 'tmp.md', content: null },
    ]);
    const out = PoolPublished.parse(await w.poolPublish(input(runId, files, true)));
    expect(out).toEqual({ status: 'unchanged', revision: workspaceRevision(HEAD, files) });
    expect(provider.writes).toBe(0);
    expect(provider.downloads).toBe(1);
  });
});

describe('what the run and the agent are told (ADR-0179)', () => {
  const base = { revision: contentSha('t'), baseSha: HEAD, operations: 0, paths: 0 };
  it('the correction names what was found and that it is the only one', () => {
    const m = { ...base, correction: 'offered' as const };
    expect(correctionMessage(m)).toMatch(
      /^repository_change_missing: this task requires a repository change, and your final answer left none: no file was written, edited or deleted\..*This is your one correction/,
    );
    expect(unchangedOutcome(m).correction).toBe(correctionMessage(m));
  });
  it('the failure says whether a correction was given or no allowance remained', () => {
    const after = { ...base, operations: 2, paths: 1, correction: 'none' as const };
    expect(missingReason({ ...after, afterCorrection: true })).toContain(
      "the one changed path holds exactly the base commit's content again (2 recorded operations), again after its one correction",
    );
    expect(missingReason(after)).toContain('no model step or tool call remained for a correction');
    expect(unchangedOutcome(after).correction).toBeNull();
    expect(missingReason(after)).toContain(`base commit ${HEAD.slice(0, 12)}`);
  });
});

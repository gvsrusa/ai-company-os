import { describe, expect, it } from 'vitest';
import { decideSync, projectToIssue, type TrackedTask } from '@aicos/domain';
import { GitHubIssuesTracker, GitHubRepositoryService } from '@aicos/integrations';

/**
 * Live GitHub Issues contract check for the tracker adapter and the sync rules (WORK-003,
 * INT-006). Runs only when GITHUB_TOKEN and AICOS_DEMO_REPO (owner/name) are provided; creates
 * one issue, syncs a platform change to it, then closes it (not planned). Skips visibly otherwise.
 */
const token = process.env.GITHUB_TOKEN;
const repo = process.env.AICOS_DEMO_REPO;

describe.skipIf(!token || !repo)('GitHub Issues tracker against a real repository', () => {
  const tracker = new GitHubIssuesTracker(new GitHubRepositoryService(token ?? ''));
  const [owner, name] = (repo ?? '/').split('/') as [string, string];
  const where = { owner, name };

  it('creates an issue, pushes a platform change, reads it back, and closes it', async () => {
    const stamp = new Date().toISOString();
    const task: TrackedTask = {
      title: `AICOS tracker live check ${stamp}`,
      description: 'Created by the AI Company OS tracker live test; closed by it.',
      state: 'ready',
      source: 'human',
      version: 1,
    };
    const created = await tracker.createItem(where, {
      title: task.title,
      body: task.description,
      labels: ['aicos:source:human'],
    });
    try {
      expect(created).toMatchObject({ state: 'open', title: task.title });
      expect(created.url).toMatch(
        new RegExp(`^https://github\\.com/${owner}/${name}/issues/\\d+$`),
      );
      const read = await tracker.getItem(where, created.number);
      expect(read.labels).toContain('aicos:source:human');
      const marks = {
        localVersionSynced: 1,
        externalUpdatedAt: read.updatedAt,
        policy: 'manual' as const,
      };
      expect(decideSync(task, read, marks)).toEqual({ kind: 'in_sync' });

      const edited = { ...task, title: `${task.title} (edited)`, version: 2 };
      const d = decideSync(edited, read, marks);
      expect(d.kind).toBe('push');
      if (d.kind !== 'push') return;
      const pushed = await tracker.updateItem(where, created.number, d.issue);
      expect(pushed.title).toBe(edited.title);
      expect(Date.parse(pushed.updatedAt)).toBeGreaterThanOrEqual(Date.parse(read.updatedAt));
      expect(
        decideSync(edited, pushed, {
          ...marks,
          localVersionSynced: 2,
          externalUpdatedAt: pushed.updatedAt,
        }),
      ).toEqual({ kind: 'in_sync' });
    } finally {
      const cancelled = { ...task, state: 'cancelled' as const };
      const closed = await tracker.updateItem(
        where,
        created.number,
        projectToIssue(cancelled, await tracker.getItem(where, created.number)),
      );
      expect(closed.state).toBe('closed');
    }
  });

  it('reports a missing issue as a non-transient 404', async () => {
    await expect(tracker.getItem(where, 2_000_000_000)).rejects.toMatchObject({
      status: 404,
      transient: false,
    });
  });
});

it.skipIf(Boolean(token && repo))(
  'live GitHub Issues checks need GITHUB_TOKEN and AICOS_DEMO_REPO (skipped)',
  () => {
    expect(token && repo).toBeFalsy();
  },
);

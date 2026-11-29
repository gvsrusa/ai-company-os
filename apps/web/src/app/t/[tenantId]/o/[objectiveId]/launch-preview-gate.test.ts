import { describe, expect, it } from 'vitest';
import { PreviewGate, sameKey, type PreviewKey } from './launch-preview-gate';

const hosted: PreviewKey = { version: 3, agentId: 'hosted', repositoryId: 'repo-a' };
const priv: PreviewKey = { version: 3, agentId: 'private', repositoryId: 'repo-a' };

/** ADR-0139: a launch row shows only its latest request's answer. */
describe('launch row preview gate', () => {
  it('hosted → private → hosted with answers out of order: only the last request is shown', () => {
    const g = new PreviewGate();
    const shown: string[] = [];
    const answer = (t: ReturnType<PreviewGate['begin']>, agentId: string) => {
      if (g.current(t) && PreviewGate.matches(t, { taskVersion: 3, agentId })) shown.push(agentId);
    };
    const t1 = g.begin(hosted);
    const t2 = g.begin(priv);
    const t3 = g.begin(hosted);
    answer(t3, 'hosted'); // the newest arrives first
    answer(t1, 'hosted'); // a stale answer for an equal selection, asked earlier
    answer(t2, 'private'); // the slow private answer arrives last
    expect(shown).toEqual(['hosted']);
    expect([g.current(t1), g.current(t2), g.current(t3)]).toEqual([false, false, true]);
  });

  it('a repository change voids the pending answer for the previous repository', () => {
    const g = new PreviewGate();
    const a = g.begin(hosted);
    const b = g.begin({ ...hosted, repositoryId: 'repo-b' });
    expect(g.current(a)).toBe(false);
    expect(g.current(b)).toBe(true);
    expect(sameKey(a.key, b.key)).toBe(false);
  });

  it('an answer for another task version or employee does not match its ticket', () => {
    const g = new PreviewGate();
    const t = g.begin(hosted);
    expect(PreviewGate.matches(t, { taskVersion: 4, agentId: 'hosted' })).toBe(false);
    expect(PreviewGate.matches(t, { taskVersion: 3, agentId: 'private' })).toBe(false);
    expect(PreviewGate.matches(t, { taskVersion: 3, agentId: 'hosted' })).toBe(true);
  });
});

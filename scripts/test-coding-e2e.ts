import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { serverEnv } from '../tests/e2e/origins.js';
import { codingGitHubFixture } from '../tests/support/github-coding.js';

// Run the normal M4 assertions with local GitHub transport. The browser still uses Keycloak,
// Rust, PostgreSQL, Temporal, the worker, Docker and the selected real Ollama model.
const ollama = new URL(serverEnv.OLLAMA_URL ?? 'http://127.0.0.1:11434');
const model = serverEnv.AICOS_E2E_CODER_MODEL ?? 'qwen3:30b-a3b';
const tags = await fetch(new URL('/api/tags', ollama), { signal: AbortSignal.timeout(10_000) });
assert.ok(tags.ok, 'Ollama must be available');
const models = (await tags.json()) as { models: { name: string }[] };
assert.ok(
  models.models.some((m) => m.name === model),
  'Ollama needs the selected coding model: ' + model,
);
const fixture = await codingGitHubFixture();
try {
  const cli = fileURLToPath(import.meta.resolve('@playwright/test/cli'));
  const child = spawn(
    process.execPath,
    [
      cli,
      'test',
      'm4-engineering.spec.ts',
      '--grep',
      'sandboxed coding run',
      ...process.argv.slice(2),
    ],
    {
      env: { ...serverEnv, ...fixture.env, AICOS_E2E_REQUIRE_PULL_REQUEST: 'true' },
      stdio: 'inherit',
    },
  );
  const [code] = await once(child, 'exit');
  if (code !== 0) process.exitCode = typeof code === 'number' ? code : 1;
  else {
    assert.ok(
      fixture.repo.tarballs.length,
      'The worker must download the repository from the fixture',
    );
    assert.ok(fixture.repo.pulls.length, 'The coding journey must open a local pull request');
    for (const pull of fixture.repo.pulls) {
      assert.ok(
        fixture.repo.isAncestor('main', pull.headSha),
        'Published commit must descend from main',
      );
      assert.ok(
        fixture.refreshedHeads.has(pull.headSha),
        'The browser must refresh evidence from the published head',
      );
      console.log('Local pull request #%d at %s', pull.number, pull.headSha);
    }
  }
} finally {
  await fixture.close();
}

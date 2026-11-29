import { parseArgs } from 'node:util';
import { temporalTlsFromEnv } from '@aicos/integrations';
import {
  DEFAULT_HISTORY_READ_LIMIT_BYTES,
  historyConnection,
  readExecutionHistory,
  replayExecution,
} from './history.js';

/**
 * ADR-0142 maintainer command: retrieve one execution's complete history in bounded pages and
 * replay it against the current workflow code. Read-only: it changes no run, pool job or spend.
 *
 *   pnpm --filter @aicos/worker replay -- <workflowId> [--run-id <id>] [--limit-mib <n>]
 *     [--out <file>]   (also writes the verified history as JSON, e.g. for a replay fixture)
 *
 * Uses TEMPORAL_ADDRESS, TEMPORAL_NAMESPACE and TEMPORAL_TLS* like the worker. Exit 0: complete
 * and replayed identically; 1: retrieval failed explicitly or the replay diverged; 2: usage.
 */
const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    'run-id': { type: 'string' },
    'limit-mib': { type: 'string' },
    out: { type: 'string' },
  },
});
const workflowId = positionals[0];
const limitMib = values['limit-mib'] ? Number(values['limit-mib']) : null;
if (!workflowId || positionals.length > 1 || (limitMib !== null && !(limitMib > 0))) {
  process.stderr.write(
    'usage: replay <workflowId> [--run-id <id>] [--limit-mib <n>] [--out <file>]\n',
  );
  process.exit(2);
}
const limitBytes =
  limitMib !== null ? Math.floor(limitMib * 1024 * 1024) : DEFAULT_HISTORY_READ_LIMIT_BYTES;
const env = process.env;
const namespace = env.TEMPORAL_NAMESPACE || 'aicos';
const connection = await historyConnection({
  address: env.TEMPORAL_ADDRESS || '127.0.0.1:7233',
  tls: temporalTlsFromEnv(env),
  limitBytes,
});
try {
  const h = await readExecutionHistory(connection.workflowService, {
    namespace,
    workflowId,
    ...(values['run-id'] ? { runId: values['run-id'] } : {}),
    limitBytes,
  });
  const bytes = Buffer.byteLength(JSON.stringify(h.history));
  process.stdout.write(
    `read ${h.history.events.length} events (${bytes} JSON bytes) of ${workflowId} run ${h.runId} in ${h.pages} pages (${h.smallerRetries} smaller retries); ${h.closed ? 'closed' : 'still running'}\n`,
  );
  if (values.out) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(values.out, JSON.stringify(h.history));
    process.stdout.write(`wrote ${values.out}\n`);
  }
  await replayExecution(h);
  process.stdout.write('replayed: the current workflow code makes the recorded decisions\n');
} catch (e) {
  process.stderr.write(`${e instanceof Error ? `${e.name}: ${e.message}` : String(e)}\n`);
  process.exitCode = 1;
} finally {
  await connection.close();
}

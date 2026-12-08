import { createHash, randomBytes } from 'node:crypto';
import pg from 'pg';
import { pgUrl } from './env.js';

/**
 * ADR-0227 addendum (Cowork 13b): a local stand-in for the isolated browser worker. It speaks
 * only the frozen worker interface (the SECURITY DEFINER functions granted to `aicos_worker`)
 * over a real `aicos_worker` connection. It runs no browser and isolates nothing; it lets tests
 * drive the lifecycle a qualified worker would.
 */
export class StandInWorker {
  readonly token = randomBytes(24).toString('hex');
  readonly sha = createHash('sha256').update(this.token).digest('hex');
  private constructor(private readonly client: pg.Client) {}

  static async connect(database: string) {
    const client = new pg.Client({ connectionString: pgUrl('aicos_worker', database) });
    await client.connect();
    return new StandInWorker(client);
  }

  close() {
    return this.client.end();
  }

  /** Raw query as the worker role (for privilege checks). */
  query(text: string, values: unknown[] = []) {
    return this.client.query(text, values);
  }

  async claim(runtime = 'stand-in/test', seconds = 30) {
    const r = await this.client.query<{
      session_id: string;
      tenant_id: string;
      generation: number;
      purpose: 'browse' | 'dispose';
      source_url: string | null;
      approved_origins: string[];
    }>('SELECT * FROM browser_session_claim($1, $2, $3)', [runtime, this.sha, seconds]);
    return r.rows[0];
  }

  async renew(session: string, generation: number, seconds = 30) {
    const r = await this.client.query<{ s: string | null }>(
      'SELECT browser_session_renew($1, $2, $3, $4) AS s',
      [session, generation, this.sha, seconds],
    );
    return r.rows[0]!.s;
  }

  async next(session: string, generation: number) {
    const r = await this.client.query<{ seq: number; actor: string; url: string }>(
      'SELECT * FROM browser_session_next_command($1, $2, $3)',
      [session, generation, this.sha],
    );
    return r.rows[0];
  }

  async report(
    session: string,
    generation: number,
    e: {
      actor?: string;
      kind: string;
      origin?: string | null;
      path?: string | null;
      disposition: 'allowed' | 'denied';
      reason?: string | null;
    },
  ) {
    const r = await this.client.query<{ ok: boolean }>(
      'SELECT browser_session_report($1, $2, $3, $4, $5, $6, $7, $8, $9) AS ok',
      [
        session,
        generation,
        this.sha,
        e.actor ?? 'worker',
        e.kind,
        e.origin ?? null,
        e.path ?? null,
        e.disposition,
        e.reason ?? null,
      ],
    );
    return r.rows[0]!.ok;
  }

  async finish(
    session: string,
    generation: number,
    outcome: 'stopped' | 'cleared' | 'isolation_failed' | 'destination_denied',
    disposed: boolean | null = null,
    reason: string | null = null,
  ) {
    const r = await this.client.query<{ s: string | null }>(
      'SELECT browser_session_finish($1, $2, $3, $4, $5, $6) AS s',
      [session, generation, this.sha, outcome, disposed, reason],
    );
    return r.rows[0]!.s;
  }

  /** The run's agent runtime navigating inside its own run context. */
  async agentNavigate(
    ctx: { tenant: string; run: string },
    session: string,
    revision: number,
    url: string,
  ) {
    const u = new URL(url);
    await this.client.query('BEGIN');
    try {
      await this.client.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('app.run_id', $2, true)",
        [ctx.tenant, ctx.run],
      );
      const r = await this.client.query<{ seq: number }>(
        'SELECT browser_session_agent_navigate($1, $2, $3, $4, $5) AS seq',
        [session, revision, u.href, u.origin, u.pathname],
      );
      await this.client.query('COMMIT');
      return r.rows[0]!.seq;
    } catch (e) {
      await this.client.query('ROLLBACK');
      throw e;
    }
  }
}

/** A recorded `web_search` receipt's three run events, arranged directly (as a worker writes). */
export async function seedCitations(
  su: pg.Client,
  scope: { tenant: string; company: string; run: string },
  at: number,
  citations: { ref: number; url: string; title?: string }[],
) {
  const receipt = {
    version: 1,
    adapter: 'search-json-v1',
    toolSeq: at,
    connector: 'web',
    connectionId: null,
    connectorName: 'Web search',
    query: 'row security',
    destination: 'https://search.example/search',
    requested: true,
    bounds: { maxResults: 5, maxBytes: 262144, timeoutMs: 10000 },
    outcome: 'ok',
    status: 200,
    retrievedAt: '2026-12-08T10:00:01.000Z',
    responseSha256: 'sha256:' + 'b'.repeat(64),
    credentialPath: 'broker',
    brokerReceiptId: null,
    charge: 'unknown',
    dropped: 0,
    citations: citations.map((c, i) => ({
      ref: c.ref,
      rank: i + 1,
      kind: 'search_snippet',
      title: c.title ?? `Source ${c.ref}`,
      url: c.url,
      excerpt: 'Policies restrict rows.',
    })),
  };
  for (const [seq, type, payload] of [
    [at, 'TOOL_REQUESTED', { tool: 'web_search', argumentsPreview: '{}' }],
    [at + 1, 'TOOL_ALLOWED', { tool: 'web_search' }],
    [at + 2, 'TOOL_SUCCEEDED', { tool: 'web_search', webRetrieval: receipt }],
  ] as const)
    await su.query(
      `INSERT INTO run_events (tenant_id, company_id, run_id, seq, type, payload)
       VALUES ($1,$2,$3,$4,$5,$6)`,
      [scope.tenant, scope.company, scope.run, seq, type, JSON.stringify(payload)],
    );
}

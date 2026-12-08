import { randomUUID } from 'node:crypto';
import { ArtifactProduction, ArtifactProductionPreview } from '@aicos/contracts';
import type { ApiClient } from './api.js';
import { artifact, CRITERIA, evidence, sha, type PreviewWorld } from './criterion-preview.js';

/**
 * Cowork 23a (ADR-0238) fixture: the known order dataset (a duplicate row, thousands separators,
 * half-way rounding, formula-like text) stored as a worker stores a run artifact, offered as run
 * evidence, and a spreadsheet request over it.
 */
export const ORDERS =
  'order_id,region,ordered_on,quantity,amount,note\r\n' +
  'A-1,North,2026-11-02,2,"1,200.50",first\r\n' +
  'A-2,South,2026-11-03,1,19.99,\r\n' +
  'A-2,South,2026-11-03,1,19.99,\r\n' +
  'A-3,North,2026-11-04,3,0.105,"=HYPERLINK(""http://x.test"")"\r\n' +
  "A-4,=cmd|' /C calc'!A0,2026-11-05,1,100.00,\r\n" +
  'A-5,South,2026-11-06,5,95.555,\r\n' +
  'A-6,East,2026-11-07,1,0.05,\r\n';

export const SPREADSHEET = {
  sheetName: 'Orders',
  columns: [
    { header: 'order_id', type: 'text' },
    { header: 'region', type: 'text' },
    { header: 'ordered_on', type: 'date' },
    { header: 'quantity', type: 'integer' },
    { header: 'amount', type: 'number' },
  ],
  dedupe: true,
  groupBy: 'region',
  measure: 'amount',
  decimals: 2,
  chart: { kind: 'column', title: 'Amount by region' },
  csv: true,
  expectedRows: 6,
  expectedTotal: '1416.20',
};

/** Run evidence holding `bytes` on the reviewed run. */
export async function inputEvidence(w: PreviewWorld, run: string, bytes: Buffer) {
  const id = await artifact(w, bytes, { run, type: 'text/plain; charset=utf-8' });
  return {
    artifactId: id,
    evidenceId: await evidence(w, 'run', run, `artifact:${id}`, sha(bytes)),
  };
}

export function request(
  w: PreviewWorld,
  version: number,
  evidenceId: string,
  over: Record<string, unknown> = {},
) {
  return {
    criterion: { position: 0, criterion: CRITERIA[0]!, taskVersion: version },
    inputs: [{ evidenceId }],
    agentId: w.agent.id,
    skillKey: null,
    location: 'platform_network_denied',
    limits: null,
    spreadsheet: SPREADSHEET,
    ...over,
  };
}

export const base = (task: string) => `/v1/tasks/${task}/artifact-productions`;

export async function previewOf(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
) {
  const res = await who.post(`${base(task)}/preview`, body, w.h).expect(200);
  return ArtifactProductionPreview.parse(res.body);
}

export function confirm(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
  previewSha256: string,
  key: string = randomUUID(),
) {
  return who.post(base(task), { ...body, previewSha256 }, { ...w.h, 'Idempotency-Key': key });
}

/** Preview and confirm in one go; returns the job after its first attempt. */
export async function produce(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
) {
  const p = await previewOf(w, who, task, body);
  const res = await confirm(w, who, task, body, p.previewSha256).expect(201);
  return { preview: p, job: ArtifactProduction.parse(res.body) };
}

export function download(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  job: string,
  role: 'workbook' | 'csv' | 'deck',
) {
  return who
    .get(`${base(task)}/${job}/outputs/${role}`, w.h)
    .buffer(true)
    .parse((r, cb) => {
      const parts: Buffer[] = [];
      r.on('data', (c: Buffer) => parts.push(c));
      r.on('end', () => cb(null, Buffer.concat(parts)));
    });
}

/**
 * Arrange a job whose worker vanished: a copy of `job` leased to `api:gone` for attempt 1, with
 * the lease already expired and no outputs (as a crashed worker leaves it).
 */
export async function lostJob(w: PreviewWorld, job: string) {
  const r = await w.db.su.query<{ id: string }>(
    `INSERT INTO artifact_production_jobs
       (tenant_id,company_id,project_id,task_id,task_version,criterion_position,criterion,format,
        agent_id,skill_key,skill_version_id,location,producer_build,validator_build,limits,spec,
        preview_sha256,state,attempt,lease_owner,lease_expires_at,requested_by,idempotency_key,
        request_sha256)
     SELECT tenant_id,company_id,project_id,task_id,task_version,criterion_position,criterion,format,
        agent_id,skill_key,skill_version_id,location,producer_build,validator_build,limits,spec,
        preview_sha256,'leased',1,'api:gone',now() - interval '1 minute',requested_by,
        'lost-' || gen_random_uuid(),request_sha256
       FROM artifact_production_jobs WHERE id = $1 RETURNING id`,
    [job],
  );
  const id = r.rows[0]!.id;
  await w.db.su.query(
    `INSERT INTO artifact_production_inputs
       (tenant_id,company_id,job_id,ordinal,evidence_id,source_kind,artifact_id,run_id,event_seq,path,sha256,mime,size_bytes)
     SELECT tenant_id,company_id,$2,ordinal,evidence_id,source_kind,artifact_id,run_id,event_seq,path,sha256,mime,size_bytes
       FROM artifact_production_inputs WHERE job_id = $1`,
    [job, id],
  );
  await w.db.su.query(
    `INSERT INTO artifact_production_dispatches
       (tenant_id,company_id,job_id,attempt,lease_owner,leased_at,lease_expires_at)
     SELECT tenant_id,company_id,id,1,'api:gone',now() - interval '2 minutes',now() - interval '1 minute'
       FROM artifact_production_jobs WHERE id = $1`,
    [id],
  );
  return id;
}

/**
 * An independent calculation of the order dataset: a plain RFC 4180 split, exact duplicates
 * dropped, amounts summed per region in thousandths and rounded half away from zero to cents.
 */
export function independentTotals(csv: string) {
  const rows: string[][] = [];
  for (const line of csv.split('\r\n').filter(Boolean)) {
    const cells: string[] = [];
    let cur = '';
    let quoted = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (quoted && ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') quoted = !quoted;
      else if (ch === ',' && !quoted) {
        cells.push(cur);
        cur = '';
      } else cur += ch;
    }
    cells.push(cur);
    rows.push(cells);
  }
  const [, ...data] = rows;
  const seen = new Set<string>();
  const kept = data.filter((r) => {
    const k = JSON.stringify(r.slice(0, 5));
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
  const milli = (s: string) => {
    const [i, f = ''] = s.replace(/,/g, '').split('.');
    return Number(i) * 1000 + Number(f.padEnd(3, '0').slice(0, 3));
  };
  const cents = (m: number) => {
    const c = Math.floor(m / 10) + (m % 10 >= 5 ? 1 : 0);
    return `${Math.floor(c / 100)}.${String(c % 100).padStart(2, '0')}`;
  };
  const groups = new Map<string, { sum: number; rows: number }>();
  for (const r of kept) {
    const g = groups.get(r[1]!) ?? { sum: 0, rows: 0 };
    g.sum += milli(r[4]!);
    g.rows += 1;
    groups.set(r[1]!, g);
  }
  const names = [...groups.keys()].sort();
  return {
    rows: kept.length,
    duplicates: data.length - kept.length,
    groups: names.map((n) => ({
      group: n,
      total: cents(groups.get(n)!.sum),
      rows: groups.get(n)!.rows,
    })),
    total: cents(kept.reduce((s, r) => s + milli(r[4]!), 0)),
  };
}

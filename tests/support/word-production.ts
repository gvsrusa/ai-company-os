import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ArtifactProductionList, WordProduction, WordProductionPreview } from '@aicos/contracts';
import type { ApiClient } from './api.js';
import { artifact, CRITERIA, evidence, sha, type PreviewWorld } from './criterion-preview.js';

/**
 * Cowork 23c (ADR-0238 addendum) fixtures: DOCX templates (safe, macro-bearing, externally
 * linked, over-expanding; see tests/fixtures/artifact-production/word/make-fixtures.py) and a
 * Markdown source, stored as a worker stores run artifacts and offered as run evidence, and
 * Word document/form requests over them.
 */
export const DOCX = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
const dir = 'tests/fixtures/artifact-production/word';
export const fixture = (name: string) => readFileSync(join(dir, name));

/** Run evidence holding a Markdown source on the reviewed run. */
/** The Markdown source with CRLF line endings, whatever line endings the checkout kept. */
const crlfSource = () =>
  Buffer.from(fixture('source.txt').toString('utf8').replace(/\r?\n/g, '\r\n'));

export async function sourceEvidence(w: PreviewWorld, run: string, bytes = crlfSource()) {
  const id = await artifact(w, bytes, { run, type: 'text/plain; charset=utf-8' });
  return {
    artifactId: id,
    evidenceId: await evidence(w, 'run', run, `artifact:${id}`, sha(bytes)),
  };
}

/** Run evidence holding a DOCX template on the reviewed run. */
export async function templateEvidence(w: PreviewWorld, run: string, bytes: Buffer) {
  const id = await artifact(w, bytes, { run, type: DOCX, kind: 'document' });
  return {
    artifactId: id,
    evidenceId: await evidence(w, 'run', run, `artifact:${id}`, sha(bytes)),
  };
}

export const DOCUMENT = {
  kind: 'document',
  title: 'Northwind supplier review',
  sections: [
    {
      id: 'background',
      heading: 'Background',
      level: 1,
      paragraphs: ['This review covers the 2026 contract.'],
      fromSource: 'Background',
      table: {
        columns: ['Site', 'Desks', 'Chairs'],
        rows: [
          ['Leeds', '40', '42'],
          ['Porto', '25', ''],
        ],
      },
    },
    {
      id: 'risks',
      heading: 'Risks & mitigations',
      level: 2,
      paragraphs: ['A second chair supplier is being evaluated.'],
      fromSource: 'Risks',
      table: null,
    },
  ],
  fields: [],
};

export const FORM = {
  kind: 'form',
  title: 'Supplier onboarding form',
  sections: [
    {
      id: 'supplier',
      heading: 'Supplier',
      level: 1,
      paragraphs: ['Complete every required field.'],
      fromSource: null,
      table: { columns: ['Document', 'Received'], rows: [['W-9', 'no']] },
    },
  ],
  fields: [
    {
      id: 'legal_name',
      label: 'Legal name',
      type: 'text',
      required: true,
      default: null,
      options: null,
      maxLength: 120,
      sectionId: 'supplier',
    },
    {
      id: 'notes',
      label: 'Notes',
      type: 'multiline',
      required: false,
      default: null,
      options: null,
      maxLength: null,
      sectionId: 'supplier',
    },
    {
      id: 'start_date',
      label: 'Start date',
      type: 'date',
      required: true,
      default: '2026-12-01',
      options: null,
      maxLength: null,
      sectionId: 'supplier',
    },
    {
      id: 'tier',
      label: 'Tier',
      type: 'dropdown',
      required: true,
      default: null,
      options: ['Standard', 'Preferred'],
      maxLength: null,
      sectionId: 'supplier',
    },
    {
      id: 'terms_ok',
      label: 'Accepts terms',
      type: 'checkbox',
      required: true,
      default: 'false',
      options: null,
      maxLength: null,
      sectionId: 'supplier',
    },
  ],
};

export function wordRequest(
  w: PreviewWorld,
  version: number,
  evidenceIds: string[],
  word: Record<string, unknown> = DOCUMENT,
  over: Record<string, unknown> = {},
) {
  return {
    criterion: { position: 0, criterion: CRITERIA[0]!, taskVersion: version },
    inputs: evidenceIds.map((evidenceId) => ({ evidenceId })),
    agentId: w.agent.id,
    skillKey: null,
    location: 'platform_network_denied',
    limits: null,
    word,
    ...over,
  };
}

export const base = (task: string) => `/v1/tasks/${task}/artifact-productions`;

export async function wordPreview(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
) {
  const res = await who.post(`${base(task)}/preview`, body, w.h).expect(200);
  return WordProductionPreview.parse(res.body);
}

export function wordConfirm(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
  previewSha256: string,
  key: string = randomUUID(),
) {
  return who.post(base(task), { ...body, previewSha256 }, { ...w.h, 'Idempotency-Key': key });
}

export async function produceWord(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  body: Record<string, unknown>,
) {
  const p = await wordPreview(w, who, task, body);
  const res = await wordConfirm(w, who, task, body, p.previewSha256).expect(201);
  return { preview: p, job: WordProduction.parse(res.body) };
}

export async function wordJobs(w: PreviewWorld, who: ApiClient, task: string) {
  const list = ArtifactProductionList.parse((await who.get(base(task), w.h).expect(200)).body);
  return list.items;
}

export function downloadWord(
  w: PreviewWorld,
  who: ApiClient,
  task: string,
  job: string,
  role: 'document' | 'form',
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
 * Open the delivered bytes in the independent stdlib reader (scripts/independent-docx-reader.py),
 * edit/fill, save, reopen; returns the receipt body without its digest.
 */
export function readIndependently(bytes: Buffer, plan: Record<string, unknown>) {
  const d = mkdtempSync(join(tmpdir(), 'aicos-docx-'));
  writeFileSync(join(d, 'in.docx'), bytes);
  writeFileSync(join(d, 'plan.json'), JSON.stringify(plan));
  const out = execFileSync(process.env.AICOS_DOCX_READER_PYTHON ?? 'python3', [
    '-I',
    'scripts/independent-docx-reader.py',
    join(d, 'in.docx'),
    join(d, 'plan.json'),
    join(d, 'out.docx'),
  ]).toString();
  return JSON.parse(out) as Record<string, unknown>;
}

/** A Word job whose worker vanished: a copy leased to `api:gone`, lease expired, no outputs. */
export async function lostWordJob(w: PreviewWorld, job: string) {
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

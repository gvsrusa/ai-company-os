import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { z } from 'zod';
import { TaskEvidence, WordProduction } from '@aicos/contracts';
import { previewWorld, reviewed, sha, type PreviewWorld } from '../support/criterion-preview.js';
import { inputEvidence, ORDERS, produce, request } from '../support/artifact-production.js';
import {
  base,
  DOCUMENT,
  downloadWord,
  fixture,
  FORM,
  lostWordJob,
  produceWord,
  readIndependently,
  sourceEvidence,
  templateEvidence,
  wordConfirm,
  wordJobs,
  wordPreview,
  wordRequest,
} from '../support/word-production.js';

/**
 * Cowork 23c (ADR-0238 addendum): produce an editable Word document and a fillable Word form from
 * a Markdown source and a DOCX template, validate each independently, and record reader receipts.
 * Real PostgreSQL under app_runtime, the native API and real Keycloak principals. Inputs are
 * stored as a worker stores run artifacts.
 */
type Job = z.infer<typeof WordProduction>;
let w: PreviewWorld;
let t: Awaited<ReturnType<typeof reviewed>>;
let source: Awaited<ReturnType<typeof sourceEvidence>>;
let template: Awaited<ReturnType<typeof templateEvidence>>;
let docBody: ReturnType<typeof wordRequest>;
let formBody: ReturnType<typeof wordRequest>;
let doc: Job;
let form: Job;
beforeAll(async () => {
  w = await previewWorld('word-production');
  t = await reviewed(w, 'Supplier review pack');
  source = await sourceEvidence(w, t.run.id);
  template = await templateEvidence(w, t.run.id, fixture('template.docx'));
  docBody = wordRequest(w, t.version, [source.evidenceId, template.evidenceId]);
  formBody = wordRequest(w, t.version, [source.evidenceId], FORM);
}, 120_000);
afterAll(async () => {
  await w?.api.close();
  await w?.db.drop();
});

const passed = (j: Job) => j.validation?.checks.every((c) => c.outcome === 'passed');

describe('produce and validate a Word document and a Word form', () => {
  it('previews sections, inputs, losses and checks before anything runs', async () => {
    const p = await wordPreview(w, w.alice, t.task.id, docBody);
    expect(p).toMatchObject({
      taskId: t.task.id,
      format: 'docx',
      location: 'platform_network_denied',
      employee: { id: w.agent.id, name: 'Builder' },
    });
    expect(p.inputs.map((i) => i.role)).toEqual(['source', 'template']);
    expect(p.inputs[0]!.headings).toEqual(['Background', 'Risks']);
    expect(p.inputs[1]!.carried).toEqual(['styles']);
    expect(p.document.sections).toEqual([
      {
        id: 'background',
        heading: 'Background',
        level: 1,
        paragraphs: 1,
        sourceParagraphs: 2,
        table: { columns: 3, rows: 2 },
      },
      {
        id: 'risks',
        heading: 'Risks & mitigations',
        level: 2,
        paragraphs: 1,
        sourceParagraphs: 1,
        table: null,
      },
    ]);
    expect(p.losses).toEqual([
      'template_body_replaced',
      'template_headers_footers_dropped',
      'template_page_setup_dropped',
    ]);
    expect(p.checks.map((c) => c.id)).toContain('form_controls');
    expect((await wordPreview(w, w.alice, t.task.id, docBody)).previewSha256).toBe(p.previewSha256);
    expect(await wordJobs(w, w.alice, t.task.id)).toHaveLength(0);
  });

  it('produces a document whose every check passes against the source and template', async () => {
    ({ job: doc } = await produceWord(w, w.alice, t.task.id, docBody));
    expect(doc.state).toBe('validated');
    expect(doc.attempts[0]).toMatchObject({
      attempt: 1,
      inputsRehashed: true,
      outcome: 'completed',
    });
    expect(passed(doc)).toBe(true);
    expect(doc.validation!.checks).toHaveLength(9);
    expect(doc.inventory).toEqual({
      role: 'document',
      sections: 2,
      paragraphs: 5,
      tables: 1,
      fields: [],
    });
    expect(doc.validation!.expected).toMatchObject({
      title: 'Northwind supplier review',
      headings: ['Background', 'Risks & mitigations'],
      fields: [],
    });
    expect(doc.validation!.expected!.templateStylesSha256).toMatch(/^sha256:/);
    expect(doc.outputs).toHaveLength(1);
    expect(doc.outputs[0]).toMatchObject({ role: 'document', ordinal: 0 });
    expect(doc.outputs[0]!.losses).toContain('template_body_replaced');
    expect(doc.independentlyAccepted).toBe(false);
  });

  it('produces a form with one live, identified control per field', async () => {
    ({ job: form } = await produceWord(w, w.alice, t.task.id, formBody));
    expect(form.state).toBe('validated');
    expect(passed(form)).toBe(true);
    expect(form.inventory!.fields.map((f) => [f.id, f.type, f.required])).toEqual([
      ['legal_name', 'text', true],
      ['notes', 'multiline', false],
      ['start_date', 'date', true],
      ['tier', 'dropdown', true],
      ['terms_ok', 'checkbox', true],
    ]);
    expect(form.outputs[0]!.role).toBe('form');
    expect(form.outputs[0]!.losses).toEqual(['required_not_enforced', 'max_length_not_enforced']);
    expect(form.validation!.checks.find((c) => c.id === 'form_controls')!.detail).toContain('5');
  });

  it('delivers digest-checked DOCX bytes as an attachment and never through the raw artifact URL', async () => {
    const res = await downloadWord(w, w.dave, t.task.id, doc.id, 'document').expect(200);
    expect(res.headers['content-type']).toContain('wordprocessingml.document');
    expect(res.headers['content-disposition']).toMatch(/^attachment; filename="document-/);
    expect(res.headers['cache-control']).toBe('no-store');
    const bytes = res.body as Buffer;
    expect(sha(bytes)).toBe(doc.outputs[0]!.sha256);
    expect(bytes.subarray(0, 4).toString('latin1')).toBe('PK\x03\x04');
    // The role is part of the address: a document is not served as a form or workbook.
    await downloadWord(w, w.dave, t.task.id, doc.id, 'form').expect(404);
    await w.dave.get(`${base(t.task.id)}/${doc.id}/outputs/workbook`, w.h).expect(404);
    const ids = await w.db.su.query<{ artifact_id: string }>(
      `SELECT artifact_id FROM artifact_production_outputs WHERE job_id = ANY($1)`,
      [[doc.id, form.id]],
    );
    expect(ids.rows).toHaveLength(2);
    for (const r of ids.rows) await w.dave.get(`/v1/artifacts/${r.artifact_id}`, w.h).expect(404);
  });

  it('offers the validated document as task evidence without accepting the task', async () => {
    const ev = TaskEvidence.parse(
      (await w.dave.get(`/v1/tasks/${t.task.id}/evidence`, w.h).expect(200)).body,
    );
    expect(ev.evidence.find((e) => e.id === doc.evidenceId)).toMatchObject({
      evidenceType: 'artifact_production',
    });
    const task = await w.db.su.query<{ state: string }>(`SELECT state FROM tasks WHERE id = $1`, [
      t.task.id,
    ]);
    expect(task.rows[0]!.state).toBe('in_review');
  });

  it('keeps the spreadsheet lane unchanged beside Word jobs', async () => {
    const csv = await inputEvidence(w, t.run.id, Buffer.from(ORDERS));
    const { job } = await produce(w, w.alice, t.task.id, request(w, t.version, csv.evidenceId));
    expect(job.state).toBe('validated');
    expect(job.format).toBe('xlsx');
    const all = await wordJobs(w, w.alice, t.task.id);
    expect(all.map((j) => j.format).sort()).toEqual(['docx', 'docx', 'xlsx']);
  });
});

const observation = () => ({
  opened: {
    headings: ['Background', 'Risks & mitigations'],
    fieldIds: [] as string[],
    tables: 1,
  },
  edit: {
    paragraph: { sectionId: 'background', index: 1, text: 'Deliveries are weekly.' },
    tableCell: { sectionId: 'background', row: 1, column: 2, text: '30' },
  },
  fill: {} as Record<string, string>,
  afterReopen: {
    headings: ['Background', 'Risks & mitigations'],
    fieldIds: [] as string[],
    tables: 1,
    paragraph: 'Deliveries are weekly.',
    tableCell: '30',
    fields: {} as Record<string, string>,
  },
});

describe('reader receipts', () => {
  it('records a receipt, names mismatches and refuses receipts for other bytes or operations', async () => {
    const url = `${base(t.task.id)}/${doc.id}/reader-receipts`;
    const receipt = {
      outputSha256: doc.outputs[0]!.sha256,
      reader: { name: 'manual check', version: '1' },
      operation: 'edit_reopen',
      observation: observation(),
      losses: [],
    };
    const lost = { ...receipt.observation.afterReopen, paragraph: 'Deliveries are monthly.' };
    const wrong = WordProduction.parse(
      (
        await w.dave
          .post(
            url,
            { ...receipt, observation: { ...receipt.observation, afterReopen: lost } },
            w.h,
          )
          .expect(201)
      ).body,
    );
    expect(wrong.readerReceipts[0]).toMatchObject({ outcome: 'failed', operation: 'edit_reopen' });
    expect(wrong.readerReceipts[0]!.mismatches.join(' ')).toContain('edited paragraph');
    expect(wrong.independentlyAccepted).toBe(false);
    const right = WordProduction.parse((await w.dave.post(url, receipt, w.h).expect(201)).body);
    expect(right.readerReceipts.at(-1)).toMatchObject({ outcome: 'passed', mismatches: [] });
    expect(right.independentlyAccepted).toBe(true);
    const other = await w.dave
      .post(url, { ...receipt, outputSha256: `sha256:${'0'.repeat(64)}` }, w.h)
      .expect(409);
    expect(other.body.code).toBe('artifact_production_inactive');
    await w.dave.post(url, { ...receipt, operation: 'fill_form' }, w.h).expect(400);
    const nowhere = {
      ...receipt.observation,
      edit: { ...receipt.observation.edit, paragraph: { sectionId: 'risks', index: 9, text: 'x' } },
    };
    await w.dave.post(url, { ...receipt, observation: nowhere }, w.h).expect(400);
  });

  it('fails a flattened or unfilled form', async () => {
    const url = `${base(t.task.id)}/${form.id}/reader-receipts`;
    const ids = FORM.fields.map((f) => f.id);
    const fields = { legal_name: 'Northwind Ltd', start_date: '2027-01-04', tier: 'Preferred' };
    const body = {
      outputSha256: form.outputs[0]!.sha256,
      reader: { name: 'manual check', version: '1' },
      operation: 'fill_form',
      observation: {
        opened: { headings: ['Supplier'], fieldIds: ids, tables: 1 },
        edit: {
          paragraph: { sectionId: 'supplier', index: 0, text: 'Edited.' },
          tableCell: { sectionId: 'supplier', row: 0, column: 1, text: 'yes' },
        },
        fill: fields,
        afterReopen: {
          headings: ['Supplier'],
          fieldIds: [],
          tables: 1,
          paragraph: 'Edited.',
          tableCell: 'yes',
          fields,
        },
      },
      losses: ['controls shown as plain text'],
    };
    const r = WordProduction.parse((await w.dave.post(url, body, w.h).expect(201)).body);
    const m = r.readerReceipts.at(-1)!.mismatches.join(' ');
    expect(m).toContain('flattened');
    expect(m).toContain('“terms_ok” was not filled');
    expect(r.readerReceipts.at(-1)!.losses).toEqual(['controls shown as plain text']);
    expect(r.independentlyAccepted).toBe(false);
  });

  // Runs where the independent stdlib reader is enabled (scripts/independent-docx-reader.py).
  it.skipIf(!process.env.AICOS_DOCX_READER_PYTHON)(
    'is opened, edited, filled, saved and reopened by an independent reader',
    async () => {
      for (const [job, role, plan] of [
        [
          doc,
          'document',
          {
            operation: 'edit_reopen',
            paragraph: { sectionId: 'risks', index: 1, text: 'Two chair suppliers now.' },
            tableCell: { sectionId: 'background', row: 0, column: 1, text: '41' },
            fill: {},
          },
        ],
        [
          form,
          'form',
          {
            operation: 'fill_form',
            paragraph: { sectionId: 'supplier', index: 0, text: 'Thank you.' },
            tableCell: { sectionId: 'supplier', row: 0, column: 1, text: 'yes' },
            fill: {
              legal_name: 'Northwind Ltd',
              start_date: '2027-01-04',
              tier: 'Preferred',
              terms_ok: 'true',
            },
          },
        ],
      ] as const) {
        const res = await downloadWord(w, w.dave, t.task.id, job.id, role).expect(200);
        const out = readIndependently(res.body as Buffer, plan);
        const r = WordProduction.parse(
          (
            await w.dave
              .post(
                `${base(t.task.id)}/${job.id}/reader-receipts`,
                { outputSha256: job.outputs[0]!.sha256, ...out },
                w.h,
              )
              .expect((res) => {
                if (res.status !== 201) throw new Error(JSON.stringify([res.body, out]));
              })
          ).body,
        );
        expect(r.readerReceipts.at(-1)).toMatchObject({
          outcome: 'passed',
          mismatches: [],
          reader: 'python-zipfile-elementtree',
        });
        expect(r.independentlyAccepted).toBe(true);
      }
    },
  );
});

describe('refusals and recovery', () => {
  it('replays a confirm by key and refuses a reused key with another request', async () => {
    const p = await wordPreview(w, w.alice, t.task.id, formBody);
    const key = 'word-replay-0001';
    const [a, b] = await Promise.all([
      wordConfirm(w, w.alice, t.task.id, formBody, p.previewSha256, key),
      wordConfirm(w, w.alice, t.task.id, formBody, p.previewSha256, key),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 201]);
    expect(a.body.id).toBe(b.body.id);
    const other = { ...formBody, word: { ...FORM, title: 'Another form' } };
    const p2 = await wordPreview(w, w.alice, t.task.id, other);
    await wordConfirm(w, w.alice, t.task.id, other, p2.previewSha256, key).expect(422);
  });

  it('refuses a stale preview, another template than reviewed, and an old task version', async () => {
    const p = await wordPreview(w, w.alice, t.task.id, docBody);
    const changed = { ...docBody, word: { ...DOCUMENT, title: 'Renamed' } };
    const r = await wordConfirm(w, w.alice, t.task.id, changed, p.previewSha256).expect(412);
    expect(r.body.code).toBe('artifact_production_preview_stale');
    // Another template revision than the one reviewed (its own evidence) previews differently.
    const tpl2 = await templateEvidence(w, t.run.id, fixture('template.docx'));
    const swapped = wordRequest(w, t.version, [source.evidenceId, tpl2.evidenceId]);
    expect((await wordPreview(w, w.alice, t.task.id, swapped)).previewSha256).not.toBe(
      p.previewSha256,
    );
    await wordConfirm(w, w.alice, t.task.id, swapped, p.previewSha256).expect(412);
    const old = wordRequest(w, t.version - 1, [source.evidenceId]);
    const r2 = await w.alice.post(`${base(t.task.id)}/preview`, old, w.h).expect(412);
    expect(r2.body.code).toBe('artifact_production_preview_stale');
  });

  it('refuses macro-bearing, externally linked, oversized and malformed templates', async () => {
    for (const [name, reason] of [
      ['macro-template.docx', 'macro_bearing'],
      ['external-template.docx', 'external_link'],
      ['oversized-template.docx', 'exceeds_limits'],
    ] as const) {
      const tpl = await templateEvidence(w, t.run.id, fixture(name));
      const res = await w.alice
        .post(`${base(t.task.id)}/preview`, wordRequest(w, t.version, [tpl.evidenceId]), w.h)
        .expect(409);
      expect(res.body.code).toBe('artifact_production_unavailable');
      expect(res.body.errors[0].message).toBe(reason);
    }
    const good = fixture('template.docx');
    const cut = await templateEvidence(w, t.run.id, good.subarray(0, good.length - 40));
    const res = await w.alice
      .post(`${base(t.task.id)}/preview`, wordRequest(w, t.version, [cut.evidenceId]), w.h)
      .expect(409);
    expect(res.body.errors[0].message).toBe('template_unsupported');
  });

  it('refuses duplicate ids, a missing source heading, joins and private routing', async () => {
    const dup = { ...FORM, fields: [FORM.fields[0], { ...FORM.fields[1], id: 'legal_name' }] };
    const d = await w.alice
      .post(`${base(t.task.id)}/preview`, wordRequest(w, t.version, [source.evidenceId], dup), w.h)
      .expect(400);
    expect(JSON.stringify(d.body.errors)).toContain('appears once');
    const missing = {
      ...DOCUMENT,
      sections: [{ ...DOCUMENT.sections[0], fromSource: 'Appendix' }],
    };
    const m = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        wordRequest(w, t.version, [source.evidenceId], missing),
        w.h,
      )
      .expect(409);
    expect(m.body.errors[0].message).toBe('missing_section');
    expect(m.body.detail).toContain('Background, Risks');
    const second = await sourceEvidence(w, t.run.id, Buffer.from('# Background\nOther.\n'));
    const j = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        wordRequest(w, t.version, [source.evidenceId, second.evidenceId]),
        w.h,
      )
      .expect(409);
    expect(j.body.errors[0].message).toBe('join_not_supported');
    const r = await w.alice
      .post(
        `${base(t.task.id)}/preview`,
        wordRequest(w, t.version, [source.evidenceId], DOCUMENT, { location: 'private_worker' }),
        w.h,
      )
      .expect(409);
    expect(r.body.code).toBe('artifact_production_route_unqualified');
  });

  it('shows a lost worker and recovers it with one fenced retry under duplicate requests', async () => {
    const lost = await lostWordJob(w, doc.id);
    const seen = WordProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(seen).toMatchObject({ state: 'worker_lost', attempt: 1, outputs: [] });
    const [a, b] = await Promise.all([
      w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h),
      w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h),
    ]);
    expect([a.status, b.status].sort()).toEqual([200, 409]);
    const done = WordProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(done.state).toBe('validated');
    expect(done.attempts.map((x) => x.outcome)).toEqual(['lost', 'completed']);
    expect(done.outputs).toHaveLength(1);
    expect(done.outputs[0]!.attempt).toBe(2);
    // Identical request and pinned bytes produce identical bytes.
    expect(done.outputs[0]!.sha256).toBe(doc.outputs[0]!.sha256);
    await w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h).expect(409);
  });

  it('fails an attempt whose pinned input changed after confirmation', async () => {
    const lost = await lostWordJob(w, doc.id);
    await w.db.su.query(
      `UPDATE artifact_production_inputs SET sha256 = $2 WHERE job_id = $1 AND ordinal = 1`,
      [lost, `sha256:${'f'.repeat(64)}`],
    );
    await w.alice.post(`${base(t.task.id)}/${lost}/attempts`, {}, w.h).expect(409);
    const failed = WordProduction.parse(
      (await w.dave.get(`${base(t.task.id)}/${lost}`, w.h).expect(200)).body,
    );
    expect(failed).toMatchObject({ state: 'production_failed', outputs: [], evidenceId: null });
    expect(failed.failure!.reason).toBe('input_changed');
  });
});

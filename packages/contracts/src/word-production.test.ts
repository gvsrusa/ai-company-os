import { describe, expect, it } from 'vitest';
import {
  ArtifactProductionList,
  WordProductionConfirm,
  WordProductionRequest,
  WordReaderReceiptCreate,
  WordSpec,
} from './index.js';

const id = () => crypto.randomUUID();
const digest = `sha256:${'b'.repeat(64)}`;

const form = {
  kind: 'form',
  title: 'Supplier intake',
  sections: [
    {
      id: 'summary',
      heading: 'Summary',
      level: 1,
      paragraphs: ['Prepared for review.'],
      fromSource: 'Background',
      table: { columns: ['Item', 'Cost'], rows: [['Desk', '120']] },
    },
  ],
  fields: [
    {
      id: 'name',
      label: 'Name',
      type: 'text',
      required: true,
      default: null,
      options: null,
      maxLength: 80,
      sectionId: 'summary',
    },
    {
      id: 'plan',
      label: 'Plan',
      type: 'dropdown',
      required: false,
      default: 'Pro',
      options: ['Basic', 'Pro'],
      maxLength: null,
      sectionId: 'summary',
    },
  ],
};
const request = {
  criterion: { position: 0, criterion: 'A fillable intake form', taskVersion: 2 },
  inputs: [{ evidenceId: id() }],
  agentId: id(),
  skillKey: null,
  location: 'platform_network_denied',
  limits: null,
  word: form,
};

describe('word production contracts (ADR-0238 addendum)', () => {
  it('accepts a form request and refuses unknown fields and the spreadsheet extension', () => {
    expect(WordProductionRequest.safeParse(request).success).toBe(true);
    expect(WordProductionRequest.safeParse({ ...request, tenantId: id() }).success).toBe(false);
    expect(WordProductionRequest.safeParse({ ...request, spreadsheet: {} }).success).toBe(false);
    expect(WordProductionConfirm.safeParse({ ...request, previewSha256: digest }).success).toBe(
      true,
    );
  });

  it('refuses duplicate ids, a document with fields and a form without', () => {
    const dup = { ...form, fields: [form.fields[0], { ...form.fields[1], id: 'name' }] };
    expect(WordSpec.safeParse(dup).success).toBe(false);
    const clash = { ...form, fields: [{ ...form.fields[0], id: 'summary' }] };
    expect(WordSpec.safeParse(clash).success).toBe(false);
    expect(WordSpec.safeParse({ ...form, kind: 'document' }).success).toBe(false);
    expect(WordSpec.safeParse({ ...form, fields: [] }).success).toBe(false);
    expect(WordSpec.safeParse({ ...form, kind: 'document', fields: [] }).success).toBe(true);
  });

  it('checks field constraints, table shape and stable ids', () => {
    const f = form.fields[1]!;
    expect(WordSpec.safeParse({ ...form, fields: [{ ...f, default: 'Gold' }] }).success).toBe(
      false,
    );
    expect(WordSpec.safeParse({ ...form, fields: [{ ...f, options: null }] }).success).toBe(false);
    const date = { ...f, type: 'date', options: null, default: '2023-02-29' };
    expect(WordSpec.safeParse({ ...form, fields: [date] }).success).toBe(false);
    expect(
      WordSpec.safeParse({ ...form, fields: [{ ...date, default: '2024-02-29' }] }).success,
    ).toBe(true);
    const ragged = {
      ...form,
      sections: [{ ...form.sections[0], table: { columns: ['A', 'B'], rows: [['x']] } }],
    };
    expect(WordSpec.safeParse(ragged).success).toBe(false);
    const badId = { ...form, sections: [{ ...form.sections[0], id: 'Summary' }] };
    expect(WordSpec.safeParse(badId).success).toBe(false);
    const control = { ...form, title: 'Bad\u0007title' };
    expect(WordSpec.safeParse(control).success).toBe(false);
  });

  it('describes a reader receipt by operation, observation and losses', () => {
    const receipt = {
      outputSha256: digest,
      reader: { name: 'independent-docx-reader', version: '1' },
      operation: 'fill_form',
      observation: {
        opened: { headings: ['Summary'], fieldIds: ['name', 'plan'], tables: 1 },
        edit: {
          paragraph: { sectionId: 'summary', index: 0, text: 'Edited.' },
          tableCell: { sectionId: 'summary', row: 0, column: 1, text: '130' },
        },
        fill: { name: 'Ada', plan: 'Basic' },
        afterReopen: {
          headings: ['Summary'],
          fieldIds: ['name', 'plan'],
          tables: 1,
          paragraph: 'Edited.',
          tableCell: '130',
          fields: { name: 'Ada', plan: 'Basic' },
        },
      },
      losses: [],
    };
    expect(WordReaderReceiptCreate.safeParse(receipt).success).toBe(true);
    expect(
      WordReaderReceiptCreate.safeParse({ ...receipt, operation: 'recalculate' }).success,
    ).toBe(false);
    expect(WordReaderReceiptCreate.safeParse({ ...receipt, recalculated: {} }).success).toBe(false);
  });

  it('lists jobs of both lanes', () => {
    expect(ArtifactProductionList.safeParse({ items: [] }).success).toBe(true);
    expect(ArtifactProductionList.safeParse({ items: [{ format: 'docx' }] }).success).toBe(false);
  });
});

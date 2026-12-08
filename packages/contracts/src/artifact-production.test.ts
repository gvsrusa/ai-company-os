import { describe, expect, it } from 'vitest';
import {
  ArtifactProductionConfirm,
  ArtifactProductionReaderReceiptCreate,
  ArtifactProductionRequest,
  SpreadsheetSpec,
} from './index.js';

const id = () => crypto.randomUUID();
const digest = `sha256:${'a'.repeat(64)}`;

const spreadsheet = {
  sheetName: 'Orders',
  columns: [
    { header: 'Region', type: 'text' },
    { header: 'Amount', type: 'number' },
  ],
  dedupe: true,
  groupBy: 'Region',
  measure: 'Amount',
  decimals: 2,
  chart: { kind: 'column', title: 'Totals by region' },
  csv: true,
  expectedRows: 6,
  expectedTotal: '1416.20',
};
const request = {
  criterion: { position: 0, criterion: 'Totals match', taskVersion: 3 },
  inputs: [{ evidenceId: id() }],
  agentId: id(),
  skillKey: null,
  location: 'platform_network_denied',
  limits: null,
  spreadsheet,
};

describe('artifact production contracts (ADR-0238)', () => {
  it('accepts a complete spreadsheet request and refuses unknown fields', () => {
    expect(ArtifactProductionRequest.safeParse(request).success).toBe(true);
    expect(ArtifactProductionRequest.safeParse({ ...request, tenantId: id() }).success).toBe(false);
    expect(ArtifactProductionRequest.safeParse({ ...request, inputs: [] }).success).toBe(false);
    expect(ArtifactProductionConfirm.safeParse(request).success).toBe(false);
    expect(ArtifactProductionConfirm.safeParse({ ...request, previewSha256: digest }).success).toBe(
      true,
    );
  });

  it('requires a text group column, a number measure and a non-reserved sheet name', () => {
    expect(SpreadsheetSpec.safeParse({ ...spreadsheet, groupBy: 'Amount' }).success).toBe(false);
    expect(SpreadsheetSpec.safeParse({ ...spreadsheet, measure: 'Region' }).success).toBe(false);
    expect(SpreadsheetSpec.safeParse({ ...spreadsheet, sheetName: 'Summary' }).success).toBe(false);
    expect(SpreadsheetSpec.safeParse({ ...spreadsheet, sheetName: 'a b' }).success).toBe(false);
    expect(SpreadsheetSpec.safeParse({ ...spreadsheet, expectedTotal: '1e3' }).success).toBe(false);
    expect(
      SpreadsheetSpec.safeParse({
        ...spreadsheet,
        columns: [...spreadsheet.columns, spreadsheet.columns[0]],
      }).success,
    ).toBe(false);
  });

  it('records a reader receipt only with the delivered digest and the edit made', () => {
    const receipt = {
      outputSha256: digest,
      reader: { name: 'formulas', version: '1.2.8' },
      recalculated: { 'Summary!B6': '1416.2' },
      editReopen: {
        cell: 'Orders!E2',
        value: '1300.5',
        afterReopen: { 'Summary!B6': '1516.2' },
        chartRanges: ['Summary!$A$2:$A$5'],
      },
    };
    expect(ArtifactProductionReaderReceiptCreate.safeParse(receipt).success).toBe(true);
    expect(
      ArtifactProductionReaderReceiptCreate.safeParse({ ...receipt, outputSha256: 'abc' }).success,
    ).toBe(false);
    expect(
      ArtifactProductionReaderReceiptCreate.safeParse({ ...receipt, accepted: true }).success,
    ).toBe(false);
  });
});

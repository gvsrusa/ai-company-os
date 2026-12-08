import { describe, expect, it } from 'vitest';
import {
  ArtifactProductionRequest,
  CONVERSION_PROFILE_CATALOG,
  CONVERSION_PROFILES,
  ConversionProductionConfirm,
  ConversionProductionRequest,
  ConversionReaderReceiptCreate,
  ConversionSpec,
} from './index.js';

const id = () => crypto.randomUUID();
const digest = `sha256:${'b'.repeat(64)}`;

const conversion = {
  profile: 'markdown_to_pdf',
  sourceMime: 'text/markdown; charset=utf-8',
  encoding: 'utf-8',
  title: 'Quarterly report',
  bounds: { maxPages: 20, maxElements: 500 },
  preserve: { textOrder: true, headings: true, links: true, tables: true, images: false },
  tolerance: { maxTextLossPermille: 0 },
};
const request = {
  criterion: { position: 0, criterion: 'A readable PDF of the report', taskVersion: 2 },
  inputs: [{ evidenceId: id() }],
  agentId: id(),
  skillKey: null,
  location: 'platform_network_denied',
  limits: null,
  conversion,
};

describe('conversion production contracts (ADR-0238 addendum, 23e)', () => {
  it('accepts a conversion request strictly and keeps it apart from the spreadsheet request', () => {
    expect(ConversionProductionRequest.safeParse(request).success).toBe(true);
    expect(ConversionProductionRequest.safeParse({ ...request, tenantId: id() }).success).toBe(
      false,
    );
    expect(ArtifactProductionRequest.safeParse(request).success).toBe(false);
    expect(
      ConversionProductionConfirm.safeParse({ ...request, previewSha256: digest }).success,
    ).toBe(true);
    expect(ConversionProductionConfirm.safeParse(request).success).toBe(false);
  });

  it('binds the source type and encoding to the profile', () => {
    expect(ConversionSpec.safeParse({ ...conversion, sourceMime: 'application/pdf' }).success).toBe(
      false,
    );
    const pdf = {
      ...conversion,
      profile: 'pdf_to_markdown',
      sourceMime: 'application/pdf',
      encoding: null,
    };
    expect(ConversionSpec.safeParse(pdf).success).toBe(true);
    expect(ConversionSpec.safeParse({ ...pdf, encoding: 'utf-8' }).success).toBe(false);
    expect(ConversionSpec.safeParse({ ...conversion, profile: 'docx_to_pdf' }).success).toBe(false);
  });

  it('bounds pages, elements and the tolerance', () => {
    for (const bad of [
      { bounds: { maxPages: 0, maxElements: 10 } },
      { bounds: { maxPages: 201, maxElements: 10 } },
      { bounds: { maxPages: 1, maxElements: 5001 } },
      { tolerance: { maxTextLossPermille: 1001 } },
      { title: ' padded ' },
    ])
      expect(ConversionSpec.safeParse({ ...conversion, ...bad }).success).toBe(false);
  });

  it('qualifies each pair separately and marks the DOCX target unavailable', () => {
    expect(Object.keys(CONVERSION_PROFILE_CATALOG).sort()).toEqual([...CONVERSION_PROFILES].sort());
    expect(CONVERSION_PROFILE_CATALOG.markdown_to_pdf.status).toBe('available');
    expect(CONVERSION_PROFILE_CATALOG.pdf_to_markdown.status).toBe('available');
    expect(CONVERSION_PROFILE_CATALOG.markdown_to_docx.status).toBe('unavailable');
  });

  it('accepts one reader observation per operation', () => {
    const head = { outputSha256: digest, reader: { name: 'pdftotext', version: '26.07.0' } };
    expect(
      ConversionReaderReceiptCreate.safeParse({
        ...head,
        operation: 'compare_pages',
        observation: { pages: 3, text: 'Quarterly report' },
      }).success,
    ).toBe(true);
    expect(
      ConversionReaderReceiptCreate.safeParse({
        ...head,
        operation: 'edit_reopen',
        observation: { find: 'old', replace: 'new', reopenedText: '# A', headings: ['A'] },
      }).success,
    ).toBe(true);
    expect(
      ConversionReaderReceiptCreate.safeParse({
        ...head,
        operation: 'compare_pages',
        observation: { find: 'old', replace: 'new', reopenedText: '', headings: [] },
      }).success,
    ).toBe(false);
    expect(
      ConversionReaderReceiptCreate.safeParse({
        ...head,
        operation: 'recalculate',
        observation: {},
      }).success,
    ).toBe(false);
  });
});

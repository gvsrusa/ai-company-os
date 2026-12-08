import { describe, expect, it } from 'vitest';
import {
  FeedbackReconcile,
  FeedbackReportCreate,
  FeedbackReportEdit,
  FeedbackScreenshotPut,
  FeedbackSubmit,
  SupportDestinationConfigure,
  collectDiagnostics,
  routePattern,
} from './feedback.js';

const digest = `sha256:${'a'.repeat(64)}`;
const uuid = '0b7f6a2e-1111-4222-8333-444455556666';

describe('Cowork 27 feedback contracts', () => {
  it('a draft takes a module, a description and only allowlisted diagnostics', () => {
    expect(
      FeedbackReportCreate.safeParse({
        module: 'cowork',
        description: 'The composer lost my text.',
        contact: null,
        diagnostics: [{ key: 'error_code', value: 'feedback_review_stale' }],
      }).success,
    ).toBe(true);
    expect(FeedbackReportCreate.safeParse({ module: 'cowork', description: '  ' }).success).toBe(
      false,
    );
    expect(
      FeedbackReportCreate.safeParse({
        module: 'cowork',
        description: 'x',
        diagnostics: [{ key: 'cookie', value: 'session=abc' }],
      }).success,
    ).toBe(false);
    expect(
      FeedbackReportCreate.safeParse({
        module: 'cowork',
        description: 'x',
        diagnostics: [{ key: 'route', value: '/t/[tenantId]', extra: 1 }],
      }).success,
    ).toBe(false);
    expect(FeedbackReportCreate.safeParse({ module: 'billing', description: 'x' }).success).toBe(
      false,
    );
    expect(
      FeedbackReportCreate.safeParse({ module: 'other', description: 'x', userId: uuid }).success,
    ).toBe(false);
  });

  it('an edit names its revision and changes something', () => {
    expect(FeedbackReportEdit.safeParse({ expectedRevision: 2 }).success).toBe(false);
    expect(FeedbackReportEdit.safeParse({ expectedRevision: 2, screenshot: null }).success).toBe(
      true,
    );
    expect(FeedbackReportEdit.safeParse({ module: 'runs' }).success).toBe(false);
  });

  it('a screenshot is a declared image type in base64', () => {
    expect(
      FeedbackScreenshotPut.safeParse({
        expectedRevision: 1,
        contentType: 'image/png',
        dataBase64: 'iVBORw0KGgo=',
      }).success,
    ).toBe(true);
    expect(
      FeedbackScreenshotPut.safeParse({
        expectedRevision: 1,
        contentType: 'image/svg+xml',
        dataBase64: 'PHN2Zz4=',
      }).success,
    ).toBe(false);
  });

  it('a submission binds digest, destination revision and report revision', () => {
    expect(
      FeedbackSubmit.safeParse({
        expectedRevision: 3,
        payloadDigest: digest,
        destinationRevision: 1,
      }).success,
    ).toBe(true);
    expect(
      FeedbackSubmit.safeParse({
        expectedRevision: 3,
        payloadDigest: 'abc',
        destinationRevision: 1,
      }).success,
    ).toBe(false);
    expect(FeedbackSubmit.safeParse({ expectedRevision: 3, payloadDigest: digest }).success).toBe(
      false,
    );
    expect(FeedbackReconcile.safeParse({ attemptId: uuid }).success).toBe(true);
  });

  it('a destination takes an http(s) intake and two different secret references', () => {
    const base = {
      label: 'Acme support',
      intakeUrl: 'https://support.example.com/intake',
      tokenRef: 'vault:SUPPORT_TOKEN',
      acceptanceKeyRef: 'vault:SUPPORT_ACCEPT',
      expectedRevision: 0,
    };
    expect(SupportDestinationConfigure.safeParse(base).success).toBe(true);
    expect(
      SupportDestinationConfigure.safeParse({ ...base, intakeUrl: 'https://u:p@x.example/' })
        .success,
    ).toBe(false);
    expect(
      SupportDestinationConfigure.safeParse({ ...base, intakeUrl: 'ftp://x.example/' }).success,
    ).toBe(false);
    expect(
      SupportDestinationConfigure.safeParse({ ...base, acceptanceKeyRef: base.tokenRef }).success,
    ).toBe(false);
    expect(
      SupportDestinationConfigure.safeParse({ ...base, tokenRef: 'raw-secret-value' }).success,
    ).toBe(false);
  });

  it('collects only allowlisted, identifier-free diagnostics', () => {
    const at = new Date('2026-12-08T10:00:00.000Z');
    expect(
      collectDiagnostics({
        errorCode: 'not_found',
        httpStatus: 404,
        buildId: 'web-1.2.3',
        occurredAt: at,
        routePattern:
          '/t/7d0c1a8e-3b8f-4a43-9a3c-2b1f8a3e9d10/c/0b7f6a2e-1111-4222-8333-444455556666/cowork?q=secret#x',
      }),
    ).toEqual([
      { key: 'error_code', value: 'not_found' },
      { key: 'http_status', value: '404' },
      { key: 'build_id', value: 'web-1.2.3' },
      { key: 'occurred_at', value: '2026-12-08T10:00:00.000Z' },
      { key: 'route', value: '/t/[tenantId]/c/[companyId]/cowork' },
    ]);
    expect(collectDiagnostics({ errorCode: 'Bearer abc', httpStatus: 200 })).toEqual([]);
    expect(routePattern('/settings')).toBeNull();
    expect(routePattern('/t/x/task/0b7f6a2e-1111-4222-8333-444455556666/runs/12345')).toBe(
      '/t/[tenantId]/task/[taskId]/runs/[id]',
    );
  });
});

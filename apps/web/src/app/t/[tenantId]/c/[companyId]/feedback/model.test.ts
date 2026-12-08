import { describe, expect, it } from 'vitest';
import { FeedbackDelivery } from '@aicos/contracts';
import {
  GROUPS,
  deliveryLabel,
  diagnosticValue,
  parseDiagnostics,
  payloadText,
  prefill,
} from './model';

describe('support report wording (Cowork 27)', () => {
  it('groups every delivery state exactly once', () => {
    const grouped = GROUPS.flatMap(([, states]) => states).sort();
    expect(grouped).toEqual([...FeedbackDelivery.options].sort());
    for (const d of FeedbackDelivery.options) expect(deliveryLabel(d).text).not.toBe('');
  });

  it('prefills only allowlisted, scrubbed diagnostics from a failure link', () => {
    const p = prefill({
      module: 'tasks',
      code: 'task_conflict',
      status: '409',
      from: '/t/2b1f0c55-0f3c-4f4e-9a52-7b3a3d1e2c10/c/acme/tasks',
      at: 'not a date',
      token: 'sk-live-should-never-appear',
    });
    expect(p.module).toBe('tasks');
    const text = JSON.stringify(p.diagnostics);
    expect(text).not.toContain('2b1f0c55');
    expect(text).not.toContain('sk-live');
    expect(p.diagnostics.map((d) => d.key)).toEqual(
      expect.arrayContaining(['error_code', 'http_status', 'route']),
    );
    expect(prefill({ module: 'nope' }).module).toBe('other');
  });

  it('round-trips diagnostics through checkbox values and drops forged ones', () => {
    const d = { key: 'error_code' as const, value: 'a "quoted", value' };
    expect(parseDiagnostics([diagnosticValue(d), '{not json'])).toEqual([d]);
  });

  it('shows the payload in the order and shape support receives', () => {
    const text = payloadText({
      module: 'other',
      description: 'It broke',
      contact: null,
      diagnostics: [],
      screenshot: null,
    });
    expect(Object.keys(JSON.parse(text))).toEqual([
      'format',
      'module',
      'description',
      'contact',
      'diagnostics',
      'screenshot',
    ]);
  });
});

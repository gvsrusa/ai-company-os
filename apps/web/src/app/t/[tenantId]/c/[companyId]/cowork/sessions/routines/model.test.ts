import { describe, expect, it } from 'vitest';
import { presetChoice } from './model';

describe('Cowork 19c routine preset form', () => {
  it('builds each preset from its own fields only', () => {
    expect(presetChoice({ presetId: 'hourly', minute: '15', time: '09:00' })).toEqual({
      ok: true,
      choice: { presetId: 'hourly', presetRevision: 1, minute: 15 },
    });
    expect(presetChoice({ presetId: 'weekdays', time: '07:30:00' })).toEqual({
      ok: true,
      choice: { presetId: 'weekdays', presetRevision: 1, time: '07:30' },
    });
    expect(presetChoice({ presetId: 'weekly', weekday: '1', time: '09:00' })).toMatchObject({
      ok: true,
      choice: { weekday: 1 },
    });
    expect(presetChoice({ presetId: 'custom', expression: ' 0  */2 * * * ' })).toMatchObject({
      ok: true,
      choice: { expression: '0 */2 * * *' },
    });
  });

  it('names the field that is wrong', () => {
    expect(presetChoice({ presetId: 'hourly', minute: '' })).toMatchObject({ field: 'minute' });
    expect(presetChoice({ presetId: 'hourly', minute: '60' })).toMatchObject({ field: 'minute' });
    expect(presetChoice({ presetId: 'daily', time: '7:30' })).toMatchObject({ field: 'time' });
    expect(presetChoice({ presetId: 'weekly', weekday: '7', time: '09:00' })).toMatchObject({
      field: 'weekday',
    });
    expect(presetChoice({ presetId: 'custom', expression: '* * *' })).toMatchObject({
      field: 'expression',
    });
    expect(presetChoice({ presetId: 'manual' })).toMatchObject({ field: 'presetId' });
  });
});

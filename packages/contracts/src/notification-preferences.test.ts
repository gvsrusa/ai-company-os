import { describe, expect, it } from 'vitest';
import {
  COWORK_CLASS_FIELD,
  CoworkNotificationClass,
  CoworkNotificationPreferencesUpdate,
  DeviceTestRequest,
} from './notification-preferences.js';
import { PushDeliveryKind, PushKind } from './notifications.js';

const ok = {
  expectedRevision: 0,
  turnComplete: true,
  needsInput: false,
  toolPermission: false,
  routineEvent: false,
};

describe('Cowork notification preferences (ADR-0247)', () => {
  it('requires every class and a whole revision, and nothing else', () => {
    expect(CoworkNotificationPreferencesUpdate.safeParse(ok).success).toBe(true);
    for (const bad of [
      { ...ok, extra: 1 },
      { ...ok, needsInput: undefined },
      { ...ok, needsInput: 'true' },
      { ...ok, expectedRevision: -1 },
      { ...ok, expectedRevision: 0.5 },
      { ...ok, expectedRevision: undefined },
    ])
      expect(CoworkNotificationPreferencesUpdate.safeParse(bad).success, JSON.stringify(bad)).toBe(
        false,
      );
  });

  it('takes an empty test request only', () => {
    expect(DeviceTestRequest.safeParse({}).success).toBe(true);
    expect(DeviceTestRequest.safeParse({ now: true }).success).toBe(false);
  });

  it('keeps the classes apart from subscription kinds but allowed in delivery records', () => {
    for (const c of CoworkNotificationClass.options) {
      expect(PushKind.safeParse(c).success).toBe(false);
      expect(PushDeliveryKind.safeParse(c).success).toBe(true);
      expect(COWORK_CLASS_FIELD[c]).toBeDefined();
    }
  });
});

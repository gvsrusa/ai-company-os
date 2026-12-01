import { describe, expect, it } from 'vitest';
import { can } from '@aicos/authz';
import { ineligibility, ineligibilityText, REVIEW_ROLES } from './review-authority.js';

describe('reviewer eligibility (ADR-0094)', () => {
  it('is exactly the roles that hold task.review, while active', () => {
    expect(REVIEW_ROLES).toEqual(['owner', 'admin', 'member']);
    for (const role of ['owner', 'admin', 'member', 'auditor'] as const)
      expect(ineligibility({ role, state: 'active' }) === null).toBe(can(role, 'task.review'));
  });
  it('names why someone cannot decide a review', () => {
    expect(ineligibility(undefined)).toBe('not_a_member');
    expect(ineligibility({ role: 'service', state: 'active' })).toBe('service_principal');
    expect(ineligibility({ role: 'member', state: 'suspended' })).toBe('suspended');
    expect(ineligibility({ role: 'admin', state: 'invited' })).toBe('invited');
    expect(ineligibility({ role: 'auditor', state: 'active' })).toBe('role_cannot_review');
    expect(ineligibilityText('role_cannot_review', 'auditor')).toBe(
      'is an auditor, a role that cannot accept or send back work',
    );
    expect(ineligibilityText('suspended')).toBe('is suspended');
  });
});

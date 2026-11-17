import { describe, expect, it } from 'vitest';
import { ROLES, type Role } from '@aicos/domain';
import { ACTIONS, can, type Action } from './policy.js';

const expected: Record<Role, Action[]> = {
  owner: [...ACTIONS],
  admin: [...ACTIONS],
  member: [
    'tenant.read',
    'company.read',
    'project.read',
    'project.create',
    'project.update',
    'objective.write',
    'requirement.write',
    'knowledge.read',
    'knowledge.write',
    'catalog.read',
    'catalog.write',
    'task.write',
    'task.review',
    'run.start',
    'run.read',
    'design.write',
    'design.review',
    'approval.read',
    'approval.request',
    'approval.decide',
  ],
  auditor: [
    'tenant.read',
    'company.read',
    'project.read',
    'knowledge.read',
    'catalog.read',
    'run.read',
    'audit.read',
    'approval.read',
  ],
};

describe('role matrix', () => {
  for (const role of ROLES) {
    for (const action of ACTIONS) {
      const allowed = expected[role].includes(action);
      it(`${role} ${allowed ? 'may' : 'may not'} ${action}`, () => {
        expect(can(role, action)).toBe(allowed);
      });
    }
  }
  it('denies unknown roles at runtime', () => {
    expect(can('ceo' as Role, 'company.read')).toBe(false);
  });
});

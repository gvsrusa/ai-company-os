import { describe, expect, it } from 'vitest';
import { isRole, ROLES, type PrincipalRole, type Role } from '@aicos/domain';
import { ACTIONS, can, SERVICE_ACTIONS, type Action } from './policy.js';

const people = ACTIONS.filter((a) => !(SERVICE_ACTIONS as readonly string[]).includes(a));
const expected: Record<PrincipalRole, Action[]> = {
  owner: people,
  admin: people.filter((a) => a !== 'member.suspend' && a !== 'run.abandon'),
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
    'signal.write',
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
  service: [
    'events.relay',
    'integration.reconcile',
    'knowledge.ingest',
    'signals.ingest',
    'releases.ingest',
    'tracker.sync',
  ],
};

describe('role matrix', () => {
  for (const role of [...ROLES, 'service' as const]) {
    for (const action of ACTIONS) {
      const allowed = expected[role].includes(action);
      it(`${role} ${allowed ? 'may' : 'may not'} ${action}`, () => {
        expect(can(role, action)).toBe(allowed);
      });
    }
  }
  it('no person role holds a service-only action, and service holds nothing else', () => {
    for (const role of ROLES) for (const a of SERVICE_ACTIONS) expect(can(role, a)).toBe(false);
    expect(ACTIONS.filter((a) => can('service', a))).toEqual([...SERVICE_ACTIONS]);
    // The tenant guard admits people's roles only: a service membership never reaches a route.
    expect(isRole('service')).toBe(false);
  });
  it('denies unknown roles at runtime', () => {
    expect(can('ceo' as Role, 'company.read')).toBe(false);
  });
});

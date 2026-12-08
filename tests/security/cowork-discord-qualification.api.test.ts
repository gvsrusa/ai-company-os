import { qualificationSecurity } from '../support/channel-qualification-security.js';

/**
 * Cowork 21b — Discord qualification security negatives against real Keycloak principals and
 * PostgreSQL as app_runtime: auditor and member authority, foreign tenant, another company's
 * account, stale account/binding preconditions, revocation between review and send and a
 * suspended person. Every case asserts zero provider sends.
 */
qualificationSecurity('discord');

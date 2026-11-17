import {
  createHash,
  createPrivateKey,
  createPublicKey,
  randomBytes,
  type KeyObject,
} from 'node:crypto';
import { Inject, Injectable } from '@nestjs/common';
import { sql, type Kysely, type Selectable, type Transaction } from 'kysely';
import { exportJWK, SignJWT, type JWK } from 'jose';
import type { z } from 'zod';
import type { AccessGrant, AccessGrantDecision, AccessGrantRequest } from '@aicos/contracts';
import { DomainError } from '@aicos/domain';
import { resolveSecret, SecretUnavailable } from '@aicos/integrations';
import {
  withTenantTx,
  type AccessGrantsTable,
  type DB as Schema,
  type TenantScope,
} from '@aicos/database';
import { DB, ENV } from '../tokens.js';
import type { Env } from '../config/env.js';
import { recordChange } from '../audit/record.js';

type In<T extends z.ZodType> = z.infer<T>;
type Trx = Transaction<Schema>;
export interface Ctx {
  scope: TenantScope;
  correlationId: string;
}
const notFound = () => new DomainError('not_found', 'The requested resource was not found.');
const sha = (s: string) => `sha256:${createHash('sha256').update(s).digest('hex')}`;
const iso = (d: Date | null) => (d ? d.toISOString() : null);

export const toGrant = (g: Selectable<AccessGrantsTable>): In<typeof AccessGrant> => ({
  id: g.id,
  consumerApplicationId: g.consumer_application_id,
  providerApplicationId: g.provider_application_id,
  interfaceId: g.interface_id,
  environment: g.environment,
  operations: g.operations,
  justification: g.justification,
  status: g.status,
  requestedBy: g.requested_by,
  decidedBy: g.decided_by,
  decidedAt: iso(g.decided_at),
  decisionReason: g.decision_reason,
  expiresAt: iso(g.expires_at),
  version: g.version,
  createdAt: g.created_at.toISOString(),
});

/**
 * Cross-application access (LIF-007, INT-010, SEC-010). Consumers request operation-scoped,
 * environment-scoped, expiring grants; a different person (owner/admin) decides. Deployed
 * applications authenticate with their own service credential and receive short-lived tokens
 * for exactly the granted operations — never an agent's or a person's credential.
 */
@Injectable()
export class GrantsService {
  private signingKey: { key: KeyObject; kid: string; jwk: JWK } | undefined;

  constructor(
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ENV) private readonly env: Env,
  ) {}

  private async key() {
    if (this.signingKey) return this.signingKey;
    let pem: string;
    try {
      pem = resolveSecret(this.env.SERVICE_TOKEN_SIGNING_KEY_REF);
    } catch (e) {
      if (e instanceof SecretUnavailable)
        throw new DomainError(
          'not_ready',
          'Service token signing is not configured on this server.',
        );
      throw e;
    }
    const key = createPrivateKey(pem.replace(/\\n/g, '\n'));
    const jwk = await exportJWK(createPublicKey(key));
    const kid = sha(JSON.stringify(jwk)).slice(7, 23);
    this.signingKey = { key, kid, jwk: { ...jwk, kid, alg: 'ES256', use: 'sig' } };
    return this.signingKey;
  }

  async jwks() {
    return { keys: [(await this.key()).jwk] };
  }

  private audit(
    trx: Parameters<typeof recordChange>[0],
    ctx: Ctx,
    action: string,
    id: string,
    metadata: Record<string, unknown>,
  ) {
    return recordChange(trx, {
      tenantId: ctx.scope.tenantId,
      actorId: ctx.scope.userId,
      correlationId: ctx.correlationId,
      action,
      resourceType: 'access_grant',
      resourceId: id,
      metadata,
      event: { type: 'AccessGrantChanged', version: 1, payload: { grantId: id, action } },
    });
  }

  async request(ctx: Ctx, input: In<typeof AccessGrantRequest>, outer?: Trx) {
    const run = async (trx: Trx) => {
      const iface = await trx
        .selectFrom('interfaces')
        .select(['id', 'application_id', 'company_id'])
        .where('id', '=', input.interfaceId)
        .executeTakeFirst();
      const consumer = await trx
        .selectFrom('applications')
        .select(['id', 'company_id'])
        .where('id', '=', input.consumerApplicationId)
        .executeTakeFirst();
      if (!iface || !consumer || iface.company_id !== consumer.company_id) throw notFound();
      if (iface.application_id === consumer.id)
        throw new DomainError(
          'validation_failed',
          'An application does not need a grant for its own interface.',
        );
      // Only operations that exist in a published version for this environment can be granted.
      const versions = await trx
        .selectFrom('interface_versions')
        .select(['operations', 'environments', 'lifecycle'])
        .where('interface_id', '=', iface.id)
        .execute()
        // CAP-015: retired versions grant nothing new (also refused by the database).
        .then((all) => {
          const forEnv = all.filter((v) => v.environments.includes(input.environment));
          if (forEnv.length && forEnv.every((v) => v.lifecycle === 'retired'))
            throw new DomainError(
              'conflict',
              `Every version of this interface for ${input.environment} is retired; access cannot be granted.`,
            );
          return all.filter((v) => v.lifecycle !== 'retired');
        });
      const available = new Set(
        versions
          .filter((v) => v.environments.includes(input.environment))
          .flatMap((v) =>
            (v.operations as { method: string; path: string }[]).map(
              (o) => `${o.method} ${o.path}`,
            ),
          ),
      );
      const unknown = input.operations.filter((o) => !available.has(o));
      if (unknown.length)
        throw new DomainError(
          'validation_failed',
          `Not published for ${input.environment}: ${unknown.join(', ')}`,
          {
            errors: unknown.map((o) => ({
              path: 'operations',
              message: `${o} is not a published operation`,
            })),
          },
        );
      const g = await trx
        .insertInto('access_grants')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: iface.company_id,
          consumer_application_id: consumer.id,
          provider_application_id: iface.application_id,
          interface_id: iface.id,
          environment: input.environment,
          operations: [...new Set(input.operations)].sort(),
          justification: input.justification,
          requested_by: ctx.scope.userId,
        })
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(trx, ctx, 'access_grant.requested', g.id, {
        operations: g.operations,
        environment: g.environment,
      });
      return toGrant(g);
    };
    return outer ? run(outer) : withTenantTx(this.db, ctx.scope, run);
  }

  async decide(ctx: Ctx, id: string, expected: number, input: In<typeof AccessGrantDecision>) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const g = await trx
        .selectFrom('access_grants')
        .selectAll()
        .where('id', '=', id)
        .executeTakeFirst();
      if (!g) throw notFound();
      if (g.version !== expected)
        throw new DomainError('precondition_failed', 'The grant changed since you loaded it.', {
          etag: `"${g.version}"`,
        });
      if (g.status !== 'requested')
        throw new DomainError('conflict', `The grant is already ${g.status}.`);
      if (g.requested_by === ctx.scope.userId)
        throw new DomainError('forbidden', 'The person who requested access cannot approve it.');
      if (input.decision === 'approved') {
        const live = await trx
          .selectFrom('interface_versions')
          .select('id')
          .where('interface_id', '=', g.interface_id)
          .where('lifecycle', '<>', 'retired')
          .where(sql<boolean>`${g.environment} = ANY (environments)`)
          .executeTakeFirst();
        if (!live)
          throw new DomainError(
            'conflict',
            `Every version of this interface for ${g.environment} is retired; access cannot be granted.`,
          );
      }
      const row = await trx
        .updateTable('access_grants')
        .set({
          status: input.decision,
          decided_by: ctx.scope.userId,
          decided_at: new Date(),
          decision_reason: input.reason,
          expires_at:
            input.decision === 'approved'
              ? new Date(Date.now() + input.expiresInDays * 86_400_000)
              : null,
        })
        .where('id', '=', id)
        .returningAll()
        .executeTakeFirstOrThrow();
      await this.audit(trx, ctx, `access_grant.${input.decision}`, id, {
        reason: input.reason,
        expiresAt: iso(row.expires_at),
      });
      return toGrant(row);
    });
  }

  async revoke(ctx: Ctx, id: string, reason: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const row = await trx
        .updateTable('access_grants')
        .set({ status: 'revoked', decision_reason: reason })
        .where('id', '=', id)
        .where('status', '=', 'approved')
        .returningAll()
        .executeTakeFirst();
      if (!row) throw new DomainError('conflict', 'Only an approved grant can be revoked.');
      await this.audit(trx, ctx, 'access_grant.revoked', id, { reason });
      return toGrant(row);
    });
  }

  async list(scope: TenantScope, applicationId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('applications')
          .select('id')
          .where('id', '=', applicationId)
          .executeTakeFirst())
      )
        throw notFound();
      const rows = await trx
        .selectFrom('access_grants')
        .selectAll()
        .where((eb) =>
          eb.or([
            eb('consumer_application_id', '=', applicationId),
            eb('provider_application_id', '=', applicationId),
          ]),
        )
        .orderBy('created_at', 'desc')
        .limit(200)
        .execute();
      return { items: rows.map(toGrant) };
    });
  }

  /** Issues a credential for a deployed application. The secret is returned once. */
  async issueCredential(
    ctx: Ctx,
    applicationId: string,
    environment: 'development' | 'staging' | 'production',
  ) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const app = await trx
        .selectFrom('applications')
        .select(['id', 'company_id'])
        .where('id', '=', applicationId)
        .executeTakeFirst();
      if (!app) throw notFound();
      const clientId = `svc_${randomBytes(16).toString('base64url')}`;
      const secret = randomBytes(32).toString('base64url');
      const row = await trx
        .insertInto('service_credentials')
        .values({
          tenant_id: ctx.scope.tenantId,
          company_id: app.company_id,
          application_id: app.id,
          client_id: clientId,
          secret_sha256: sha(secret),
          environment,
          created_by: ctx.scope.userId,
        })
        .returning(['id', 'created_at'])
        .executeTakeFirstOrThrow();
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'service_credential.issued',
        resourceType: 'application',
        resourceId: app.id,
        metadata: { clientId, environment },
        event: {
          type: 'ServiceCredentialIssued',
          version: 1,
          payload: { applicationId: app.id, clientId },
        },
      });
      return {
        id: row.id,
        applicationId: app.id,
        clientId,
        clientSecret: secret,
        environment,
        createdAt: row.created_at.toISOString(),
      };
    });
  }

  async listCredentials(scope: TenantScope, applicationId: string) {
    return withTenantTx(this.db, scope, async (trx) => {
      if (
        !(await trx
          .selectFrom('applications')
          .select('id')
          .where('id', '=', applicationId)
          .executeTakeFirst())
      )
        throw notFound();
      const rows = await trx
        .selectFrom('service_credentials')
        .select(['id', 'application_id', 'client_id', 'environment', 'created_at', 'revoked_at'])
        .where('application_id', '=', applicationId)
        .orderBy('created_at', 'desc')
        .execute();
      return {
        items: rows.map((r) => ({
          id: r.id,
          applicationId: r.application_id,
          clientId: r.client_id,
          environment: r.environment,
          createdAt: r.created_at.toISOString(),
          revokedAt: iso(r.revoked_at),
        })),
      };
    });
  }

  /** A leaked secret stops minting tokens at the next exchange. */
  async revokeCredential(ctx: Ctx, id: string) {
    return withTenantTx(this.db, ctx.scope, async (trx) => {
      const row = await trx
        .updateTable('service_credentials')
        .set({ revoked_at: new Date() })
        .where('id', '=', id)
        .where('revoked_at', 'is', null)
        .returning(['id', 'application_id', 'client_id', 'environment', 'created_at', 'revoked_at'])
        .executeTakeFirst();
      if (!row) {
        if (
          !(await trx
            .selectFrom('service_credentials')
            .select('id')
            .where('id', '=', id)
            .executeTakeFirst())
        )
          throw notFound();
        throw new DomainError('conflict', 'The credential is already revoked.');
      }
      await recordChange(trx, {
        tenantId: ctx.scope.tenantId,
        actorId: ctx.scope.userId,
        correlationId: ctx.correlationId,
        action: 'service_credential.revoked',
        resourceType: 'application',
        resourceId: row.application_id,
        metadata: { clientId: row.client_id },
        event: {
          type: 'ServiceCredentialRevoked',
          version: 1,
          payload: { applicationId: row.application_id, clientId: row.client_id },
        },
      });
      return {
        id: row.id,
        applicationId: row.application_id,
        clientId: row.client_id,
        environment: row.environment,
        createdAt: row.created_at.toISOString(),
        revokedAt: iso(row.revoked_at),
      };
    });
  }

  /**
   * Client-credentials exchange for a deployed application. Returns a 5-minute ES256 token whose
   * scope is the intersection of requested and granted operations for one interface.
   */
  async token(clientId: string, clientSecret: string, audience: string, scope?: string) {
    const interfaceId = audience.slice('interface:'.length);
    const rows = await sql<{
      tenant_id: string;
      application_id: string;
      environment: string;
      grant_id: string;
      interface_id: string;
      operations: string[];
      expires_at: Date;
    }>`SELECT * FROM auth.service_grants(${clientId}, ${sha(clientSecret)})`.execute(this.db);
    const grants = rows.rows.filter((r) => r.interface_id === interfaceId);
    const first = grants[0];
    if (!first)
      throw new DomainError(
        'unauthenticated',
        'Invalid client credentials or no active grant for this audience.',
      );
    const granted = new Set(grants.flatMap((g) => g.operations));
    const requested = scope ? scope.split(' ').map((s) => s.replace('+', ' ')) : [...granted];
    const ops = requested.filter((o) => granted.has(o));
    if (ops.length === 0)
      throw new DomainError('forbidden', 'None of the requested operations are granted.');
    const { key, kid } = await this.key();
    const token = await new SignJWT({
      scope: ops.map((o) => o.replace(' ', '+')).join(' '),
      env: first.environment,
      tenant: first.tenant_id,
      grants: grants.map((g) => g.grant_id),
    })
      .setProtectedHeader({ alg: 'ES256', kid, typ: 'at+jwt' })
      .setIssuer(this.env.SERVICE_TOKEN_ISSUER)
      .setSubject(`application:${first.application_id}`)
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .setJti(randomBytes(12).toString('base64url'))
      .sign(key);
    return {
      access_token: token,
      token_type: 'Bearer' as const,
      expires_in: 300,
      scope: ops.map((o) => o.replace(' ', '+')).join(' '),
    };
  }
}

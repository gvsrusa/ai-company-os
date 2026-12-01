import {
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Kysely } from 'kysely';
import { decodeJwt } from 'jose';
import { DomainError } from '@aicos/domain';
import { upsertOidcUser, type DB as Schema } from '@aicos/database';
import { DB, ENV, VERIFIER } from '../tokens.js';
import type { Env } from '../config/env.js';
import type { AppRequest } from '../common/request-context.js';
import { GrantsService, type BuildScope } from '../reuse/grants.service.js';
import { TokenRejected, type TokenVerifier } from './jwt-verifier.js';

const PUBLIC = 'aicos:public';
export const Public = () => SetMetadata(PUBLIC, true);
const BUILD_TOKEN = 'aicos:build-token';
/**
 * The route also accepts a deployed application's build token carrying `scope`
 * (ADR-0038 decision 4). The handler must check the caller's application itself.
 */
export const AcceptBuildToken = (scope: BuildScope) => SetMetadata(BUILD_TOKEN, scope);

/** Every route requires a verified bearer token unless explicitly marked @Public(). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(VERIFIER) private readonly verify: TokenVerifier,
    @Inject(DB) private readonly db: Kysely<Schema>,
    @Inject(ENV) private readonly env: Env,
    @Inject(GrantsService) private readonly grants: GrantsService,
  ) {}

  /** Our own service tokens name our issuer; anything else goes to the OIDC verifier. */
  private serviceIssued(token: string) {
    try {
      return decodeJwt(token).iss === this.env.SERVICE_TOKEN_ISSUER;
    } catch {
      return false;
    }
  }

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, [ctx.getHandler(), ctx.getClass()]))
      return true;
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const header = req.header('authorization') ?? '';
    const match = /^Bearer ([A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]*)$/.exec(header);
    if (!match?.[1]) throw new DomainError('unauthenticated', 'A valid bearer token is required.');
    const buildScope = this.reflector.get<BuildScope | undefined>(BUILD_TOKEN, ctx.getHandler());
    if (buildScope && this.serviceIssued(match[1])) {
      const caller = await this.grants.verifyBuildToken(match[1]);
      if (!caller.scopes.includes(buildScope))
        throw new DomainError('forbidden', `This token does not carry the ${buildScope} scope.`);
      // The principal is resolved by the tenant guard, once the tenant context is checked.
      req.build = { ...caller, principalId: '' };
      return true;
    }
    let principal;
    try {
      principal = await this.verify(match[1]);
    } catch (e) {
      if (e instanceof TokenRejected)
        throw new DomainError('unauthenticated', 'A valid bearer token is required.');
      throw e;
    }
    const userId = await upsertOidcUser(
      this.db,
      principal.issuer,
      principal.subject,
      principal.displayName,
    );
    req.actor = { userId, issuer: principal.issuer, subject: principal.subject };
    return true;
  }
}

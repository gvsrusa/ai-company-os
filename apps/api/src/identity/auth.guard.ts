import {
  Inject,
  Injectable,
  SetMetadata,
  type CanActivate,
  type ExecutionContext,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { Kysely } from 'kysely';
import { DomainError } from '@aicos/domain';
import { upsertOidcUser, type DB as Schema } from '@aicos/database';
import { DB, VERIFIER } from '../tokens.js';
import type { AppRequest } from '../common/request-context.js';
import { TokenRejected, type TokenVerifier } from './jwt-verifier.js';

const PUBLIC = 'aicos:public';
export const Public = () => SetMetadata(PUBLIC, true);

/** Every route requires a verified bearer token unless explicitly marked @Public(). */
@Injectable()
export class AuthGuard implements CanActivate {
  constructor(
    @Inject(Reflector) private readonly reflector: Reflector,
    @Inject(VERIFIER) private readonly verify: TokenVerifier,
    @Inject(DB) private readonly db: Kysely<Schema>,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (this.reflector.getAllAndOverride<boolean>(PUBLIC, [ctx.getHandler(), ctx.getClass()]))
      return true;
    const req = ctx.switchToHttp().getRequest<AppRequest>();
    const header = req.header('authorization') ?? '';
    const match = /^Bearer ([A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]+\.[A-Za-z0-9\-_]*)$/.exec(header);
    if (!match?.[1]) throw new DomainError('unauthenticated', 'A valid bearer token is required.');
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

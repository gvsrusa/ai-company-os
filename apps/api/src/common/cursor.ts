import { createHmac, timingSafeEqual } from 'node:crypto';
import { DomainError } from '@aicos/domain';

export interface CursorPosition {
  /** Exact PostgreSQL timestamptz text (microsecond precision preserved). */
  ts: string;
  id: string;
}

/**
 * Opaque keyset cursor: base64url(JSON) + HMAC-SHA256 tag bound to the listing scope, so a
 * cursor cannot be forged, altered, or replayed against a different list (SAD §8.3).
 * It contains only the last row's sort key, which the caller could already see.
 */
export class CursorCodec {
  constructor(private readonly key: string) {}

  encode(scope: string, pos: CursorPosition): string {
    const payload = Buffer.from(JSON.stringify(pos)).toString('base64url');
    return `${payload}.${this.tag(scope, payload)}`;
  }

  decode(scope: string, cursor: string): CursorPosition {
    const [payload, tag] = cursor.split('.');
    if (!payload || !tag) throw invalid();
    const expected = Buffer.from(this.tag(scope, payload));
    const given = Buffer.from(tag);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw invalid();
    let pos: unknown;
    try {
      pos = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    } catch {
      throw invalid();
    }
    if (
      typeof pos !== 'object' ||
      pos === null ||
      typeof (pos as CursorPosition).ts !== 'string' ||
      typeof (pos as CursorPosition).id !== 'string'
    ) {
      throw invalid();
    }
    return pos as CursorPosition;
  }

  /**
   * ADR-0106: the same signed, scope-bound encoding for a small JSON position that is not a
   * keyset (a checklist scan). `open` returns the parsed value; the caller validates its shape.
   */
  seal(scope: string, value: unknown): string {
    const payload = Buffer.from(JSON.stringify(value)).toString('base64url');
    return `${payload}.${this.tag(scope, payload)}`;
  }

  open(scope: string, token: string): unknown {
    const [payload, tag, extra] = token.split('.');
    if (!payload || !tag || extra !== undefined) throw invalid();
    const expected = Buffer.from(this.tag(scope, payload));
    const given = Buffer.from(tag);
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw invalid();
    try {
      return JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as unknown;
    } catch {
      throw invalid();
    }
  }

  private tag(scope: string, payload: string): string {
    return createHmac('sha256', this.key).update(`${scope}\n${payload}`).digest('base64url');
  }
}

const invalid = () => new DomainError('invalid_cursor', 'The pagination cursor is invalid.');

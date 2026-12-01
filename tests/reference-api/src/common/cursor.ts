import { NativeCursorCodec } from '@aicos/backend-native';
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
  private readonly native: NativeCursorCodec;
  constructor(key: string) {
    this.native = new NativeCursorCodec(key);
  }

  encode(scope: string, pos: CursorPosition): string {
    return this.seal(scope, pos);
  }

  decode(scope: string, cursor: string): CursorPosition {
    const pos = this.open(scope, cursor);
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
    return this.native.seal(scope, JSON.stringify(value));
  }

  open(scope: string, token: string): unknown {
    const json = this.native.open(scope, token);
    if (json === null) throw invalid();
    try {
      return JSON.parse(json) as unknown;
    } catch {
      throw invalid();
    }
  }
}

const invalid = () => new DomainError('invalid_cursor', 'The pagination cursor is invalid.');

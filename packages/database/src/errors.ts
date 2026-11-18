/** PostgreSQL SQLSTATE helpers so callers map constraint failures without string matching. */
function sqlState(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err && typeof err.code === 'string'
    ? err.code
    : undefined;
}

export const isUniqueViolation = (err: unknown): boolean => sqlState(err) === '23505';
export const isForeignKeyViolation = (err: unknown): boolean => sqlState(err) === '23503';
export const isCheckViolation = (err: unknown): boolean => sqlState(err) === '23514';
export const isRlsViolation = (err: unknown): boolean => sqlState(err) === '42501';

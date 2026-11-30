export function can(role: string, action: string): boolean;

interface SecretBinding {
  tenantId: string;
  companyId: string;
  name: string;
  version: number;
}
export function sealVault(
  row: SecretBinding,
  version: number,
  master: Buffer,
  value: Buffer,
): { valueCt: Buffer; dataKeyCt: Buffer };
export function openVault(
  row: SecretBinding,
  version: number,
  master: Buffer,
  wrapped: Buffer,
  value: Buffer,
): Buffer;
export function rewrapVault(
  row: SecretBinding,
  from: number,
  oldKey: Buffer,
  to: number,
  newKey: Buffer,
  wrapped: Buffer,
): Buffer;

export class NativeRateLimiter {
  constructor(limit: number, windowMs: number);
  consume(key: string, now: number): boolean;
}
export class NativeCursorCodec {
  constructor(key: string);
  seal(scope: string, json: string): string;
  open(scope: string, token: string): string | null;
}

export function stopReportOperation(
  dir: string,
  platform: string,
  poolId: string,
  now: number,
  operation: string,
): Promise<string>;

export class NativeHttpMetrics {
  observe(route: string, method: string, status: number, seconds: number): void;
  render(): string;
}
export function escapeMetricLabel(value: string): string;
export function renderMetricGauges(
  pool: { total: number; idle: number; max: number; waiting: number } | null,
  ops: {
    outbox: number;
    observedMs: number;
    oldestMs?: number | undefined;
    relayMs?: number | undefined;
    schedulerMs?: number | undefined;
  } | null,
): string;

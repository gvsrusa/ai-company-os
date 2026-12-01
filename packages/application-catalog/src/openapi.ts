import { validate } from '@readme/openapi-parser';
import { checkOpenApi } from '@aicos/backend-native';
import { exceedsNesting, MAX_NESTING } from './json-pointer.js';

export interface ContractOperation {
  method: string;
  path: string;
  operationId: string | null;
  summary: string | null;
}

export type ContractCheck =
  | { ok: true; title: string; openapi: string; operations: ContractOperation[] }
  | { ok: false; errors: string[] };

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'] as const;
const MAX_OPERATIONS = 2000;

/**
 * Validates an OpenAPI 3.0/3.1 document as a publishable contract (LIF-004). External `$ref`s are
 * rejected outright: resolving them would fetch attacker-chosen URLs (SSRF) and make the
 * snapshot non-reproducible.
 */
export async function validateOpenApi(doc: unknown): Promise<ContractCheck> {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc))
    return { ok: false, errors: ['contract must be a JSON object'] };
  const d = doc as Record<string, unknown>;
  if (typeof d.openapi !== 'string' || !/^3\.(0|1)\.\d+$/.test(d.openapi)) {
    return { ok: false, errors: ['only OpenAPI 3.0.x and 3.1.x documents are supported'] };
  }
  if (exceedsNesting(doc))
    return { ok: false, errors: [`contract is nested deeper than ${MAX_NESTING} levels`] };
  const checked = checkOpenApi(JSON.stringify(doc));
  if (checked) return JSON.parse(checked) as ContractCheck;

  let result: { valid: boolean; errors?: { message: string }[] };
  try {
    result = await validate(
      structuredClone(doc) as never,
      {
        resolve: { external: false },
        validate: { errors: { colorize: false } },
      } as never,
    );
  } catch (e) {
    // Untrusted input must never surface as a server error (stack exhaustion, malformed URIs).
    if (e instanceof RangeError || e instanceof URIError)
      return { ok: false, errors: [`contract could not be analysed: ${e.message.slice(0, 200)}`] };
    throw e;
  }
  if (!result.valid) {
    const errors = (result.errors ?? []).map((e: { message: string }) => e.message).slice(0, 20);
    return { ok: false, errors: errors.length ? errors : ['invalid OpenAPI document'] };
  }
  const operations = summarizeOperations(doc);
  if (operations.length > MAX_OPERATIONS)
    return { ok: false, errors: [`too many operations (max ${MAX_OPERATIONS})`] };
  const info = (d.info ?? {}) as Record<string, unknown>;
  return {
    ok: true,
    title: typeof info.title === 'string' ? info.title : '',
    openapi: d.openapi,
    operations,
  };
}

export function summarizeOperations(doc: unknown): ContractOperation[] {
  const paths = ((doc as Record<string, unknown>)?.paths ?? {}) as Record<
    string,
    Record<string, unknown>
  >;
  const ops: ContractOperation[] = [];
  for (const [path, item] of Object.entries(paths)) {
    if (!item || typeof item !== 'object') continue;
    for (const method of METHODS) {
      const op = item[method] as Record<string, unknown> | undefined;
      if (!op || typeof op !== 'object') continue;
      ops.push({
        method: method.toUpperCase(),
        path,
        operationId: typeof op.operationId === 'string' ? op.operationId : null,
        summary: typeof op.summary === 'string' ? op.summary : null,
      });
    }
  }
  return ops.sort((a, b) => a.path.localeCompare(b.path) || a.method.localeCompare(b.method));
}

import { modelUsageReceipt, sameReceiptModel } from '@aicos/backend-native';
import { modelHttp } from './model-http.js';
import { ModelError } from './model.js';
import { PROVIDER_RESPONSE_ID } from './openai-compatible.js';

/**
 * The provider's own usage record of one answer, read back by its response id (ADR-0083).
 *
 * Supported evidence: an OpenAI-compatible endpoint's stored chat completion,
 * `GET {baseUrl}/chat/completions/{id}` (OpenAI "Retrieve chat completion"), which returns the
 * `chat.completion` object with its `id`, `model`, `created` and `usage`. It exists only when
 * the provider retained the completion; otherwise the endpoint answers 404 and the hold stays
 * ambiguous. Nothing here accepts a total, an invoice or an operator-entered figure.
 */
export interface ProviderUsageRecord {
  id: string;
  model: string;
  /** The provider's creation time (unix seconds), when it reported one. */
  created: number | null;
  promptTokens: number;
  completionTokens: number;
}

export type UsageRecordLookup =
  | { kind: 'found'; record: ProviderUsageRecord }
  | { kind: 'not_found' }
  | { kind: 'unusable'; reason: string };

const text = (v: unknown) => (typeof v === 'string' ? v : undefined);
const number = (v: unknown) => (typeof v === 'number' ? v : undefined);

/** Only the provider's evidence fields cross the native boundary, including for callers with extra non-JSON fields. */
export function parseUsageRecord(body: unknown, expectedId: string): UsageRecordLookup {
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return modelUsageReceipt(null, expectedId);
  const b = body as Record<string, unknown>;
  const usage = b.usage as Record<string, unknown> | null | undefined;
  return modelUsageReceipt(
    {
      object: text(b.object),
      id: text(b.id),
      model: text(b.model),
      created: number(b.created),
      prompt: number(usage?.prompt_tokens),
      completion: number(usage?.completion_tokens),
    },
    expectedId,
  );
}

/** The route model itself or its year / date snapshot from the provider. */
export const sameModel = sameReceiptModel;

/**
 * Reads the stored completion `id` from the endpoint with its credential. Never follows a
 * redirect (the configured URL is the only host the key may reach). Throws ModelError when the
 * endpoint cannot be asked; a 404 is `not_found`.
 */
export async function retrieveChatCompletionUsage(a: {
  baseUrl: string;
  apiKey?: string | undefined;
  id: string;
  timeoutMs: number;
  fetchImpl?: typeof fetch;
}): Promise<UsageRecordLookup> {
  if (!PROVIDER_RESPONSE_ID.test(a.id))
    return { kind: 'unusable', reason: 'the response id is not one the ledger records' };
  const url = new URL(
    `chat/completions/${encodeURIComponent(a.id)}`,
    a.baseUrl.endsWith('/') ? a.baseUrl : `${a.baseUrl}/`,
  );
  let res: Response;
  try {
    res = await (a.fetchImpl ?? modelHttp)(url, {
      method: 'GET',
      headers: a.apiKey ? { authorization: `Bearer ${a.apiKey}` } : {},
      redirect: 'manual',
      signal: AbortSignal.timeout(a.timeoutMs),
    });
  } catch (e) {
    throw new ModelError(`model endpoint unreachable: ${(e as Error).name}`, true);
  }
  if (res.status === 404) return { kind: 'not_found' };
  if (res.status >= 300 && res.status < 400)
    throw new ModelError(
      `model endpoint redirected (${res.status}); redirects are not followed`,
      false,
    );
  if (!res.ok) throw new ModelError(`model endpoint returned ${res.status}`, res.status >= 500);
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return { kind: 'unusable', reason: 'the provider returned a malformed record' };
  }
  return parseUsageRecord(body, a.id);
}

import { parseModelReply } from '@aicos/backend-native';
import { ModelError, type ModelResponse } from './model.js';

export async function modelResponse(
  response: Response,
  provider: 'ollama' | 'openai-compatible',
  priced: boolean,
  started: number,
): Promise<ModelResponse> {
  let body: string;
  try {
    body = await response.text();
  } catch (error) {
    if (provider === 'ollama') throw error;
    throw new ModelError('model endpoint returned a malformed response', false);
  }
  const result = parseModelReply(provider, body, priced);
  if ('failure' in result) {
    if (result.failure === 'type') throw new TypeError(result.message);
    // Ollama's adapter exposes the JSON parser's SyntaxError to the worker.
    if (result.failure === 'malformed' && provider === 'ollama') JSON.parse(body);
    throw new ModelError(result.message, false, 'unknown', result.responseId);
  }
  const {
    content,
    toolCalls,
    promptTokens,
    completionTokens,
    durationNanos = 0,
    ...metadata
  } = JSON.parse(result.json) as Omit<ModelResponse, 'durationMs'> & { durationNanos?: number };
  return {
    content,
    toolCalls,
    promptTokens,
    completionTokens,
    durationMs: provider === 'ollama' ? Math.round(durationNanos / 1e6) : Date.now() - started,
    ...metadata,
  };
}

import type { ModelAdapter, ModelRequest, ModelResponse } from '@aicos/agent-runtime';
import type { ModelRegistry } from './models.js';

/**
 * TEST-ONLY scripted model for the private worker (AICOS_PRIVATE_POOL_TEST_MODEL=scripted:<text>).
 * It answers the `test:scripted` route with the fixed text and no tool calls, so the integration
 * test can start the private worker as a separate process and assert deterministically. The
 * private worker refuses the setting when NODE_ENV=production; every other route goes to the
 * production registry.
 */
export class FixedTestModel implements ModelAdapter {
  readonly id = 'scripted-test@1';
  readonly provider = 'test';
  readonly model = 'scripted';
  readonly pricing = { promptPer1kMicros: 0, completionPer1kMicros: 0 };
  constructor(private readonly text: string) {}
  async chat(_req: ModelRequest): Promise<ModelResponse> {
    return {
      content: this.text,
      toolCalls: [],
      promptTokens: 12,
      completionTokens: 6,
      durationMs: 1,
    };
  }
}

export function withTestModel(setting: string | undefined, registry: ModelRegistry): ModelRegistry {
  if (!setting) return registry;
  const model = new FixedTestModel(setting.slice('scripted:'.length));
  return (route, ctx) => (route === 'test:scripted' ? model : registry(route, ctx));
}

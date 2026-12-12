import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AgentConfig } from '../src/core/index.js';
import { resolveIntrospectionAgentConfig } from '../src/introspection/index.js';

const baseConfig = (model: string | null | undefined): AgentConfig =>
  ({
    model: { provider: 'openrouter', model: 'main-model', max_tokens: 4096, base_url: 'https://x' },
    memory: model === undefined ? {} : { introspection: { model } },
  }) as unknown as AgentConfig;

test('introspection.model swaps the model id on the same provider', () => {
  const out = resolveIntrospectionAgentConfig(baseConfig('cheap-model'));
  assert.equal(out.model.model, 'cheap-model');
  assert.equal(out.model.provider, 'openrouter');
  assert.equal(out.model.base_url, 'https://x');
  // Unknown to the registry: no known limit to clamp to, so it carries over.
  assert.equal(out.model.max_tokens, 4096);
});

test('null, blank or absent introspection.model keeps the main model', () => {
  for (const model of [null, '  ', undefined]) {
    const config = baseConfig(model);
    assert.equal(resolveIntrospectionAgentConfig(config), config);
  }
});

test('introspection.model clamps the inherited max_tokens to the override model limit', () => {
  const config = {
    model: { provider: 'openai', model: 'gpt-5', max_tokens: 64_000 },
    memory: { introspection: { model: 'gpt-4o-mini' } },
  } as unknown as AgentConfig;
  const out = resolveIntrospectionAgentConfig(config);
  assert.equal(out.model.model, 'gpt-4o-mini');
  assert.equal(out.model.max_tokens, 16_384);
  // The main config is not mutated.
  assert.equal(config.model.max_tokens, 64_000);
});

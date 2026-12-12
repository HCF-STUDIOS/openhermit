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
});

test('null, blank or absent introspection.model keeps the main model', () => {
  for (const model of [null, '  ', undefined]) {
    const config = baseConfig(model);
    assert.equal(resolveIntrospectionAgentConfig(config), config);
  }
});

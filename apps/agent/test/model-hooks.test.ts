import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { AssistantMessage, AssistantMessageEvent, Message } from '@earendil-works/pi-ai';

import { AgentEventBus, type ModelTurnPayload } from '../src/events.js';
import { withModelHooks } from '../src/agent-runner/model-hooks.js';

const finalMessage = { role: 'assistant', content: [{ type: 'text', text: 'hi' }] } as unknown as AssistantMessage;

const makeBase = (seen: Message[][]): StreamFn =>
  ((_model: unknown, context: { messages: Message[] }) => {
    seen.push(context.messages);
    const events: AssistantMessageEvent[] = [
      { type: 'done', reason: 'stop', message: finalMessage } as AssistantMessageEvent,
    ];
    return {
      async *[Symbol.asyncIterator]() {
        yield* events;
      },
      result: async () => finalMessage,
    };
  }) as unknown as StreamFn;

const drain = async (stream: unknown) => {
  for await (const _event of stream as AsyncIterable<AssistantMessageEvent>) {
    // consume
  }
};

const userMsg = (text: string) => ({ role: 'user', content: text, timestamp: 0 }) as unknown as Message;

test('withModelHooks lets model.before rewrite messages and reports model.after', async () => {
  const bus = new AgentEventBus();
  const after: ModelTurnPayload[] = [];
  bus.on('model.before@v1', (p: ModelTurnPayload) => ({ ...p, messages: [...p.messages, userMsg('injected')] }));
  bus.on('model.after@v1', (p: ModelTurnPayload) => {
    after.push(p);
  });
  const seen: Message[][] = [];
  const streamFn = withModelHooks(makeBase(seen), { bus, agentId: 'a', sessionId: 's' });

  await drain(await streamFn({} as never, { messages: [userMsg('hello')] } as never, {}));
  await drain(await streamFn({} as never, { messages: [userMsg('again')] } as never, {}));
  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(seen[0]!.length, 2, 'provider receives the transformed list');
  assert.equal(after.length, 2);
  assert.deepEqual(after.map((p) => p.turnIndex), [0, 1]);
  assert.equal(after[0]!.messages.at(-1), finalMessage, 'after carries the final assistant message');
  assert.equal(after[0]!.sessionId, 's');
});

test('withModelHooks is a pass-through with no subscribers', async () => {
  const bus = new AgentEventBus();
  const seen: Message[][] = [];
  const base = makeBase(seen);
  const streamFn = withModelHooks(base, { bus, agentId: 'a', sessionId: 's' });
  const messages = [userMsg('hello')];
  await drain(await streamFn({} as never, { messages } as never, {}));
  assert.equal(seen[0], messages, 'context is untouched');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { AgentRunner } from '../src/agent-runner.js';

// The overflowed attempt's SDK agent_end must not close the external turn while
// a shrink-and-retry is pending; the retry's agent_start must not re-open it.

const makeHarness = () => {
  const published: Array<{ type: string }> = [];
  const sideEffects: unknown[] = [];
  const fakeRunner = {
    scope: { agentId: 'agent-1' },
    bumpTurnWatchdog: () => {},
    logRuntime: () => {},
    persistSessionIndex: async () => {},
    events: { publish: async (event: { type: string }) => { published.push(event); } },
    queueSideEffect: (_s: unknown, fn: unknown) => { sideEffects.push(fn); return Promise.resolve(); },
  };
  const session = {
    spec: { sessionId: 's1', source: { kind: 'channel', type: 'direct' } },
    agent: { signal: undefined as AbortSignal | undefined },
    contextOverflowRetriesRemaining: 1,
    lastTurnModelError: undefined as unknown,
    status: 'running',
    completedTurnCount: 3,
    currentTurnCorrelationId: 'msg-1',
    latestAssistantText: undefined as string | undefined,
    pendingContextOverflowRetry: undefined as boolean | undefined,
    contextOverflowRetryInFlight: undefined as boolean | undefined,
  };
  const handle = (event: { type: string }) =>
    (AgentRunner.prototype as unknown as { handleAgentEvent: Function }).handleAgentEvent.call(
      fakeRunner,
      session,
      event,
    );
  return { published, sideEffects, session, handle };
};

test('agent_end is deferred while a context-overflow retry is pending', () => {
  const { published, sideEffects, session, handle } = makeHarness();
  session.pendingContextOverflowRetry = true;
  handle({ type: 'agent_end' });
  assert.equal(session.status, 'running');
  assert.equal(session.completedTurnCount, 3);
  assert.equal(session.currentTurnCorrelationId, 'msg-1');
  assert.deepEqual(published, []);
  assert.equal(sideEffects.length, 0);
});

test("the retry's agent_start is not re-published", () => {
  const { published, sideEffects, session, handle } = makeHarness();
  session.contextOverflowRetryInFlight = true;
  handle({ type: 'agent_start' });
  assert.deepEqual(published, []);
  assert.equal(sideEffects.length, 0);
});

test('agent_start is published normally outside a retry', () => {
  const { published, session, handle } = makeHarness();
  handle({ type: 'agent_start' });
  assert.equal(session.status, 'running');
  assert.deepEqual(published.map((e) => e.type), ['agent_start']);
});

const overflowMessageEnd = {
  type: 'message_end',
  message: {
    role: 'assistant',
    content: [],
    api: 'anthropic-messages',
    provider: 'test',
    model: 'test',
    usage: {},
    stopReason: 'error',
    errorMessage: "This model's maximum context length is 128000 tokens. However, your messages resulted in 140000 tokens.",
    timestamp: 0,
  },
};

test('a context-length error flags a shrink-and-retry and is not surfaced', () => {
  const { published, session, handle } = makeHarness();
  handle(overflowMessageEnd);
  assert.equal(session.pendingContextOverflowRetry, true);
  assert.equal(session.contextOverflowRetriesRemaining, 0);
  assert.equal(session.lastTurnModelError, undefined);
  assert.ok(!published.some((e) => e.type === 'error'));
});

test('an aborted attempt that overflowed is not retried', () => {
  const { published, session, handle } = makeHarness();
  const controller = new AbortController();
  controller.abort();
  session.agent.signal = controller.signal;
  handle(overflowMessageEnd);
  assert.equal(session.pendingContextOverflowRetry, undefined);
  assert.equal(session.contextOverflowRetriesRemaining, 1);
  assert.deepEqual(
    (session.lastTurnModelError as { kind: string } | undefined)?.kind,
    'context_too_long',
  );
  assert.ok(published.some((e) => e.type === 'error'));
});

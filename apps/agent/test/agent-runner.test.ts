import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';

import type { StreamFn } from '@earendil-works/pi-agent-core';
import {
  getCurrentSystemPrompt,
  getCurrentTools,
  createAssistantMessageEventStream,
  type AssistantMessage,
  type Context,
  type ToolCall,
  type Usage,
} from '@earendil-works/pi-ai';

import type { SessionAttachment } from '@openhermit/protocol';

import { AgentRunner } from '../src/agent-runner.js';
import { FALLBACK_DEFAULT_MODEL } from '../src/core/index.js';
import type { LangfuseClientLike } from '../src/langfuse.js';
import { DbAttachmentStore, DbInternalStateStore, LocalAttachmentStorage } from '@openhermit/store';

// Each test now uses a unique agentId from the security fixture.
import { createSecurityFixture } from './helpers.js';

const zeroUsage: Usage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    total: 0,
  },
};

const createAssistantMessage = (
  content: AssistantMessage['content'],
  stopReason: AssistantMessage['stopReason'],
): AssistantMessage => ({
  role: 'assistant',
  content,
  api: 'anthropic-messages',
  provider: 'anthropic',
  model: 'claude-opus-4-5',
  usage: zeroUsage,
  stopReason,
  timestamp: Date.now(),
});

const createTextResponseStream = (text: string) => {
  const stream = createAssistantMessageEventStream();
  const partial = createAssistantMessage(
    [
      {
        type: 'text',
        text,
      },
    ],
    'stop',
  );

  stream.push({
    type: 'start',
    partial: createAssistantMessage([], 'stop'),
  });
  stream.push({
    type: 'text_start',
    contentIndex: 0,
    partial,
  });
  stream.push({
    type: 'text_delta',
    contentIndex: 0,
    delta: text,
    partial,
  });
  stream.push({
    type: 'text_end',
    contentIndex: 0,
    content: text,
    partial,
  });
  stream.push({
    type: 'done',
    reason: 'stop',
    message: partial,
  });

  return stream;
};

const createToolCallResponseStream = (
  toolCall: ToolCall,
  options?: { prefixText?: string | undefined },
) => {
  const stream = createAssistantMessageEventStream();
  const content: AssistantMessage['content'] = [];

  if (options?.prefixText !== undefined) {
    content.push({
      type: 'text',
      text: options.prefixText,
    });
  }

  content.push(toolCall);

  const message = createAssistantMessage(content, 'toolUse');

  stream.push({
    type: 'start',
    partial: createAssistantMessage([], 'toolUse'),
  });
  stream.push({
    type: 'toolcall_start',
    contentIndex: 0,
    partial: message,
  });
  stream.push({
    type: 'toolcall_end',
    contentIndex: 0,
    toolCall,
    partial: message,
  });
  stream.push({
    type: 'done',
    reason: 'toolUse',
    message,
  });

  return stream;
};

/**
 * Stream where the model emits only thinking and then claims `toolUse` as the
 * stop reason — but never produces an actual `toolCall` block. Reproduces the
 * moonshotai/kimi-k2.6-via-OpenRouter pattern where pi-ai has nothing to
 * dispatch and the turn would otherwise persist with empty content and never
 * publish a text_final event.
 */
const createThinkingOnlyToolUseStream = (thinking: string) => {
  const stream = createAssistantMessageEventStream();
  const message = createAssistantMessage(
    [
      {
        type: 'thinking',
        thinking,
      },
    ],
    'toolUse',
  );

  stream.push({
    type: 'start',
    partial: createAssistantMessage([], 'toolUse'),
  });
  stream.push({
    type: 'thinking_start',
    contentIndex: 0,
    partial: message,
  });
  stream.push({
    type: 'thinking_delta',
    contentIndex: 0,
    delta: thinking,
    partial: message,
  });
  stream.push({
    type: 'thinking_end',
    contentIndex: 0,
    content: thinking,
    partial: message,
  });
  stream.push({
    type: 'done',
    reason: 'toolUse',
    message,
  });

  return stream;
};

/**
 * Stream that emits real text and then has its upstream socket torn down
 * (`terminated`) — pi-ai's streamFn catches the drop, stamps the accumulated
 * message with stopReason "error" + errorMessage, and emits an `error` event
 * carrying that partial message. Reproduces the production `terminated` case
 * where the answer was *already streamed live* before the cut. The A0 salvage
 * path should finish this as a truncated-but-successful turn, not an error.
 */
const createTextThenStreamCutStream = (text: string, errorMessage = 'terminated') => {
  const stream = createAssistantMessageEventStream();
  const partial = createAssistantMessage([{ type: 'text', text }], 'error');
  const errored: AssistantMessage = { ...partial, errorMessage };

  stream.push({
    type: 'start',
    partial: createAssistantMessage([], 'error'),
  });
  stream.push({
    type: 'text_start',
    contentIndex: 0,
    partial,
  });
  stream.push({
    type: 'text_delta',
    contentIndex: 0,
    delta: text,
    partial,
  });
  stream.push({
    type: 'text_end',
    contentIndex: 0,
    content: text,
    partial,
  });
  stream.push({
    type: 'error',
    reason: 'error',
    error: errored,
  });

  return stream;
};

const createSequentialStreamFn = (
  responders: Array<(context: Context) => ReturnType<typeof createAssistantMessageEventStream>>,
): StreamFn => {
  let index = 0;

  return async (_model, context) => {
    const responder = responders[index];
    index += 1;

    if (!responder) {
      throw new Error(`Unexpected stream call #${index}`);
    }

    return responder(context);
  };
};

const readSessionLog = async (
  runner: AgentRunner,
  sessionId: string,
): Promise<Array<Record<string, unknown>>> =>
  (await runner.listSessionLogEntries(sessionId)) as Array<Record<string, unknown>>;

/**
 * Poll until a session reaches `status`, or throw after `timeoutMs`. Used for
 * the watchdog force-release path: the wedged turn's `session.queue` never
 * settles (the run is blocked on an unabortable await), so `waitForSessionIdle`
 * — which awaits that queue — would hang. The force-release marks the session
 * idle out-of-band, so we observe recovery via status, not the queue.
 */
const waitForSessionStatus = async (
  runner: AgentRunner,
  kind: string,
  sessionId: string,
  status: string,
  timeoutMs = 5000,
): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const sessions = await runner.listSessions({ kind });
    const current = sessions.find((s) => s.sessionId === sessionId)?.status;
    if (current === status) return;
    if (Date.now() >= deadline) {
      throw new Error(
        `session ${sessionId} did not reach status "${status}" within ${timeoutMs}ms (last: "${current}")`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
};

class FakeLangfuseGeneration {
  readonly ended: Array<Record<string, unknown>> = [];

  end(body: Record<string, unknown>) {
    this.ended.push(body);
    return this;
  }
}

class FakeLangfuseTrace {
  readonly generations: Array<{
    body: Record<string, unknown>;
    client: FakeLangfuseGeneration;
  }> = [];

  readonly updates: Array<Record<string, unknown>> = [];

  generation(body: Record<string, unknown>) {
    const client = new FakeLangfuseGeneration();
    this.generations.push({ body, client });
    return client;
  }

  update(body: Record<string, unknown>) {
    this.updates.push(body);
    return this;
  }
}

class FakeLangfuseClient implements LangfuseClientLike {
  readonly traces: Array<{
    body: Record<string, unknown>;
    client: FakeLangfuseTrace;
  }> = [];

  async flushAsync(): Promise<void> {}

  trace(body: Record<string, unknown>) {
    const client = new FakeLangfuseTrace();
    this.traces.push({ body, client });
    return client;
  }
}

test('AgentRunner publishes SSE text events and writes minimal logs', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('hello from agent runner'),
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:test-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:test-session', {
    messageId: 'msg-1',
    text: 'hello',
  });
  await runner.waitForSessionIdle('cli:test-session');

  const backlog = runner.events.getBacklog('cli:test-session');

  assert.ok(
    backlog.some(
      (entry) =>
        entry.event.type === 'text_delta' &&
        entry.event.text === 'hello from agent runner',
    ),
  );
  assert.ok(
    backlog.some(
      (entry) =>
        entry.event.type === 'text_final' &&
        entry.event.text === 'hello from agent runner',
    ),
  );

  const sessionEntries = await readSessionLog(runner, 'cli:test-session');
  assert.ok(
    sessionEntries.some((entry) => entry.type === 'session_started'),
  );
  assert.ok(
    sessionEntries.some(
      (entry) => entry.role === 'user' && entry.content === 'hello',
    ),
  );
  assert.ok(
    sessionEntries.some(
      (entry) =>
        entry.role === 'assistant' &&
        entry.content === 'hello from agent runner',
    ),
  );
});

test('AgentRunner builds dynamic system prompt based on available tools', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  let capturedSystemPrompt = '';
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      (context) => {
        capturedSystemPrompt = getCurrentSystemPrompt(context.messages);
        return createTextResponseStream('captured');
      },
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:prompt-guidance',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:prompt-guidance', {
    text: 'Run a script in a container.',
  });
  await runner.waitForSessionIdle('cli:prompt-guidance');

  // Preamble always present
  assert.match(capturedSystemPrompt, /You are an AI agent with your own persistent identity/);
  assert.match(capturedSystemPrompt, /Your primary job is to help your owner and authorized users accomplish real tasks safely and effectively/);

  // Instruction section present
  assert.match(capturedSystemPrompt, /## Instructions/);

  // Principles section present
  assert.match(capturedSystemPrompt, /Built-in tools are execution primitives, not product goals/);

  // Container section absent (container tools are currently disabled)
  assert.doesNotMatch(capturedSystemPrompt, /Service Containers/);

  // Exec section present (local backend is always available as fallback)
  assert.match(capturedSystemPrompt, /### Execution/);

  // Memory section present (memoryProvider is always provided)
  assert.match(capturedSystemPrompt, /memory_recall/);
  assert.match(capturedSystemPrompt, /ID namespacing/);
});

test('AgentRunner injects additionalInstruction into the system prompt for that turn only', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const capturedPrompts: string[] = [];
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      (context) => {
        capturedPrompts.push(getCurrentSystemPrompt(context.messages));
        return createTextResponseStream('one');
      },
      (context) => {
        capturedPrompts.push(getCurrentSystemPrompt(context.messages));
        return createTextResponseStream('two');
      },
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:additional-instruction',
    source: { kind: 'cli', interactive: true },
  });

  const marker = 'The person you are talking to is the account owner, Alice.';

  // Turn 1 carries additionalInstruction.
  await runner.postMessage('cli:additional-instruction', {
    text: 'hi',
    additionalInstruction: marker,
  });
  await runner.waitForSessionIdle('cli:additional-instruction');

  // Turn 2 carries none.
  await runner.postMessage('cli:additional-instruction', {
    text: 'still there?',
  });
  await runner.waitForSessionIdle('cli:additional-instruction');

  assert.equal(capturedPrompts.length, 2);
  // Present on the turn that supplied it...
  assert.ok(
    capturedPrompts[0]?.includes(marker),
    'additionalInstruction should be appended to the system prompt on its own turn',
  );
  // ...and gone on the next turn (never persisted, never replayed).
  assert.ok(
    !capturedPrompts[1]?.includes(marker),
    'additionalInstruction must not leak into a later turn',
  );

  // And it is never written to session history.
  const entries = await readSessionLog(runner, 'cli:additional-instruction');
  assert.ok(
    !entries.some((e) => typeof e.content === 'string' && e.content.includes(marker)),
    'additionalInstruction must not be persisted to session history',
  );
});

test('AgentRunner keeps the prompt-cache prefix byte-stable across turns', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const captured: Context['messages'][] = [];
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      (context) => {
        captured.push(structuredClone(context.messages));
        return createTextResponseStream('one');
      },
      (context) => {
        captured.push(structuredClone(context.messages));
        return createTextResponseStream('two');
      },
    ]),
  });

  const sessionId = 'cli:prompt-cache-prefix';
  await runner.openSession({ sessionId, source: { kind: 'cli', interactive: true } });

  await runner.postMessage(sessionId, { text: 'first' });
  await runner.waitForSessionIdle(sessionId);
  // Cross a second boundary so a seconds-precision clock would show up.
  await new Promise((resolve) => setTimeout(resolve, 1100));
  await runner.postMessage(sessionId, { text: 'second' });
  await runner.waitForSessionIdle(sessionId);

  assert.equal(captured.length, 2);
  const [turn1, turn2] = captured as [Context['messages'], Context['messages']];

  // The system prompt (head of every request) must not change between turns.
  assert.equal(getCurrentSystemPrompt(turn2), getCurrentSystemPrompt(turn1));

  // Everything turn 1 sent before its latest user message is resent unchanged.
  const lastUser = (messages: Context['messages']) =>
    messages.map((m) => m.role).lastIndexOf('user');
  const stable = lastUser(turn1);
  assert.deepEqual(
    turn2.slice(0, stable).map((m) => ({ role: m.role, content: m.content })),
    turn1.slice(0, stable).map((m) => ({ role: m.role, content: m.content })),
  );

  // The precise time rides on the latest user message only.
  const note = /\[Turn context, added by the runtime, not written by the user\] Current time: \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC/;
  assert.match(JSON.stringify(turn2[lastUser(turn2)]?.content), note);
  assert.doesNotMatch(JSON.stringify(turn2.slice(0, lastUser(turn2))), /\[Turn context, added by the runtime/);

  // And it is never written to session history.
  const entries = await readSessionLog(runner, sessionId);
  assert.ok(!entries.some((e) => typeof e.content === 'string' && e.content.includes('[Turn context, added by the runtime')));
});

test('AgentRunner injects session working memory but not long-term memory', async (t) => {
  const { workspace, security, agentId } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  let capturedMessages: Context['messages'] = [];
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      (context) => {
        capturedMessages = context.messages.filter((m) => m.role !== 'system');
        return createTextResponseStream('captured');
      },
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:working-context',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  const store = await DbInternalStateStore.open();
  t.after(() => store.close());
  const scope = { agentId };
  await store.messages.setSessionWorkingMemory(
    scope,
    'cli:working-context',
    '# Session Working Memory\nsession local context\n',
    '2026-03-13T00:00:00.000Z',
  );
  await store.memories.add(
    scope,
    { id: 'project-plan', content: 'stable project knowledge' },
  );
  await runner.postMessage('cli:working-context', {
    text: 'use memory',
  });
  await runner.waitForSessionIdle('cli:working-context');

  // Session working memory is injected as context.
  assert.equal(capturedMessages[0]?.role, 'user');
  assert.match(
    JSON.stringify(capturedMessages[0]?.content ?? ''),
    /Session-local working memory/,
  );
  // Long-term memory is NOT auto-injected; the agent uses memory_recall instead.
  const allContent = JSON.stringify(capturedMessages);
  assert.ok(!allContent.includes('Long-term memory'));
});

test('AgentRunner compacts older context when the estimated prompt budget is exceeded', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const longUserA = 'alpha '.repeat(80).trim();
  const longAssistantA = 'response-alpha '.repeat(80).trim();
  const longUserB = 'beta '.repeat(80).trim();
  const longAssistantB = 'response-beta '.repeat(80).trim();
  let capturedMessages: Context['messages'] = [];
  const runner = await AgentRunner.create({
    workspace,
    security,
    contextCompactionMaxTokens: 180,
    contextCompactionRecentMessageCount: 2,
    contextCompactionSummaryMaxChars: 800,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream(longAssistantA),
      () => createTextResponseStream(longAssistantB),
      (context) => {
        capturedMessages = context.messages;
        return createTextResponseStream('final reply');
      },
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:compaction-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:compaction-session', {
    text: longUserA,
  });
  await runner.waitForSessionIdle('cli:compaction-session');
  await runner.postMessage('cli:compaction-session', {
    text: longUserB,
  });
  await runner.waitForSessionIdle('cli:compaction-session');
  await runner.postMessage('cli:compaction-session', {
    text: 'gamma request',
  });
  await runner.waitForSessionIdle('cli:compaction-session');

  assert.ok(
    capturedMessages.some(
      (message) =>
        message.role === 'user' &&
        JSON.stringify(message.content).includes('Context compaction summary'),
    ),
  );
  assert.ok(
    capturedMessages.some(
      (message) =>
        message.role === 'user' &&
        JSON.stringify(message.content).includes('gamma request'),
    ),
  );
});

test('AgentRunner retains the assistant tool call when compaction keeps a trailing tool result', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();
  await workspace.writeFile('files/fact.txt', '42');

  let capturedMessages: Context['messages'] = [];
  const runner = await AgentRunner.create({
    workspace,
    security,
    contextCompactionMaxTokens: 120,
    contextCompactionRecentMessageCount: 1,
    contextCompactionSummaryMaxChars: 400,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('alpha response '.repeat(60).trim()),
      () =>
        createToolCallResponseStream({
          type: 'toolCall',
          id: 'call-read-file',
          name: 'read_file',
          arguments: {
            path: 'files/fact.txt',
          },
        }),
      (context) => {
        capturedMessages = context.messages;
        return createTextResponseStream('final reply');
      },
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:compaction-tool-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:compaction-tool-session', {
    text: 'alpha '.repeat(60).trim(),
  });
  await runner.waitForSessionIdle('cli:compaction-tool-session');
  await runner.postMessage('cli:compaction-tool-session', {
    text: 'Read the fact file.',
  });
  await runner.waitForSessionIdle('cli:compaction-tool-session');

  const retainedToolCall = capturedMessages.find(
    (message) =>
      message.role === 'assistant'
      && message.content.some((item) => item.type === 'toolCall' && item.name === 'read_file'),
  );
  const retainedToolResult = capturedMessages.find(
    (message) =>
      message.role === 'toolResult' && message.toolName === 'read_file',
  );

  assert.ok(retainedToolCall);
  assert.ok(retainedToolResult);
  assert.ok(
    capturedMessages.findIndex((message) => message === retainedToolCall)
      < capturedMessages.findIndex((message) => message === retainedToolResult),
  );
});

test('AgentRunner executes built-in tools through pi-agent-core', async (t) => {
  const { workspace, security, agentId } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const store = await DbInternalStateStore.open();
  t.after(() => store.close());
  await store.memories.add({ agentId }, { id: 'fact', content: 'The answer is 42.' });

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () =>
        createToolCallResponseStream({
          type: 'toolCall',
          id: 'call-memory-get',
          name: 'memory_get',
          arguments: {
            key: 'fact',
          },
        }),
      () => createTextResponseStream('The fact is 42.'),
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:tool-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:tool-session', {
    text: 'What is the fact?',
  });
  await runner.waitForSessionIdle('cli:tool-session');

  const backlog = runner.events.getBacklog('cli:tool-session');

  assert.ok(
    backlog.some(
      (entry) =>
        entry.event.type === 'tool_call' &&
        entry.event.tool === 'memory_get' &&
        'args' in entry.event &&
        JSON.stringify(entry.event.args) === JSON.stringify({ key: 'fact' }),
      ),
  );
  assert.ok(
    backlog.some(
      (entry) =>
        entry.event.type === 'tool_result' &&
        entry.event.tool === 'memory_get' &&
        entry.event.isError === false &&
        typeof entry.event.text === 'string' &&
        entry.event.text.includes('42'),
    ),
  );
  assert.ok(
    backlog.some(
      (entry) =>
        entry.event.type === 'text_final' &&
        entry.event.text === 'The fact is 42.',
    ),
  );

  const sessionEntries = await readSessionLog(runner, 'cli:tool-session');

  assert.ok(
    sessionEntries.some(
      (entry) =>
        entry.role === 'tool_call' &&
        entry.type === 'tool_call' &&
        entry.name === 'memory_get',
    ),
  );
  assert.ok(
    sessionEntries.some(
      (entry) =>
        entry.role === 'tool_result' &&
        typeof entry.content === 'string' &&
        entry.content.includes('42'),
    ),
  );
});

test('AgentRunner ignores whitespace-only assistant messages emitted before tool use', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();
  await workspace.writeFile('files/fact.txt', '42');

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () =>
        createToolCallResponseStream({
          type: 'toolCall',
          id: 'call-read-file',
          name: 'read_file',
          arguments: {
            path: 'files/fact.txt',
          },
        }, { prefixText: ' ' }),
      () => createTextResponseStream('The fact is 42.'),
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:tool-whitespace-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:tool-whitespace-session', {
    text: 'Read the fact file.',
  });
  await runner.waitForSessionIdle('cli:tool-whitespace-session');

  const backlog = runner.events.getBacklog('cli:tool-whitespace-session');
  const eventTypes = backlog.map((entry) => entry.event.type);
  const toolResultIndex = eventTypes.indexOf('tool_result');
  const finalTextIndex = eventTypes.lastIndexOf('text_final');

  assert.notEqual(toolResultIndex, -1);
  assert.notEqual(finalTextIndex, -1);
  assert.ok(toolResultIndex < finalTextIndex);
  assert.equal(
    backlog.filter((entry) => entry.event.type === 'text_final').length,
    1,
  );

  const sessionEntries = await readSessionLog(runner, 'cli:tool-whitespace-session');
  const assistantEntries = sessionEntries.filter((entry) => entry.role === 'assistant');

  assert.equal(assistantEntries.length, 1);
  assert.equal(assistantEntries[0]?.content, 'The fact is 42.');

  const history = await runner.listSessionMessages('cli:tool-whitespace-session');
  const assistantHistory = history.filter((entry) => entry.role === 'assistant');

  assert.equal(assistantHistory.length, 1);
  assert.equal(assistantHistory[0]?.content, 'The fact is 42.');
});

test('AgentRunner promotes thinking to text when stopReason=toolUse but no tool_use blocks are emitted', async (t) => {
  // Regression: moonshotai/kimi-k2.6 via OpenRouter has been observed to set
  // stopReason="toolUse" while emitting only a thinking block and no actual
  // toolCall blocks. pi-ai's agent loop has nothing to dispatch and exits, so
  // without the rescue the runner would persist content="" and the channel
  // adapter would never see a text_final — looking like an interrupted reply.
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () =>
        createThinkingOnlyToolUseStream(
          'The user is asking if `lit` is installed. Let me verify.',
        ),
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:tooluse-empty-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:tooluse-empty-session', {
    text: 'lit 工具你已经安装了吗？',
  });
  await runner.waitForSessionIdle('cli:tooluse-empty-session');

  const backlog = runner.events.getBacklog('cli:tooluse-empty-session');

  // A text_final must be published carrying the thinking content so the
  // channel adapter has something to deliver to the user. (The runner also
  // double-publishes from agent_end on this path — same as DeepSeek R1's
  // final-thinking-only behavior — so we assert ≥1, not exactly 1.)
  const finalTextEvents = backlog.filter((entry) => entry.event.type === 'text_final');
  assert.ok(finalTextEvents.length >= 1, 'expected at least one text_final event');
  for (const entry of finalTextEvents) {
    assert.match((entry.event as { text: string }).text, /lit/);
  }

  // The persisted assistant entry must carry the thinking text as content,
  // not an empty string — otherwise resumed sessions show a phantom turn.
  const sessionEntries = await readSessionLog(runner, 'cli:tooluse-empty-session');
  const assistantEntries = sessionEntries.filter((entry) => entry.role === 'assistant');
  assert.equal(assistantEntries.length, 1);
  assert.match(String(assistantEntries[0]?.content ?? ''), /lit/);
});

test('AgentRunner surfaces a missing API key as an error event instead of crashing', async (t) => {
  // Keys exported in the developer's shell are a fallback key source; scrub
  // them so this test never reaches a real provider.
  for (const name of Object.keys(process.env)) {
    if (!/_API_KEY$/.test(name)) continue;
    const saved = process.env[name];
    delete process.env[name];
    t.after(() => { process.env[name] = saved; });
  }
  const { workspace, security } = await createSecurityFixture(t);
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
  });

  await runner.openSession({
    sessionId: 'cli:no-key-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:no-key-session', {
    text: 'hello',
  });
  await runner.waitForSessionIdle('cli:no-key-session');

  const backlog = runner.events.getBacklog('cli:no-key-session');
  const errorEvent = backlog.find((entry) => entry.event.type === 'error');

  // The user sees the classified, actionable message; the raw provider text
  // (which names env vars and agent ids) only goes to the persisted log.
  assert.ok(errorEvent);
  assert.equal(errorEvent?.event.type === 'error' ? errorEvent.event.kind : undefined, 'auth');
  assert.doesNotMatch(
    errorEvent?.event.type === 'error' ? errorEvent.event.message : '',
    /Missing API key/,
  );

  const sessionEntries = await readSessionLog(runner, 'cli:no-key-session');

  assert.ok(
    sessionEntries.some(
      (entry) =>
        entry.role === 'error' &&
        typeof entry.message === 'string' &&
        entry.message.includes('Missing API key for provider "'),
    ),
  );
});

test('AgentRunner salvages a stream cut that already produced text instead of erroring', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const salvaged = 'Here is the first half of my answer before the socket dropped.';

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([() => createTextThenStreamCutStream(salvaged, 'terminated')]),
  });

  await runner.openSession({
    sessionId: 'cli:salvage-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:salvage-session', {
    text: 'tell me a story',
  });
  await runner.waitForSessionIdle('cli:salvage-session');

  const backlog = runner.events.getBacklog('cli:salvage-session');

  // The user must NOT see a scary error bubble for content they already saw.
  assert.ok(
    !backlog.some((entry) => entry.event.type === 'error'),
    'no error event should be published for a salvaged stream cut',
  );

  // The turn completes with a text_final carrying the streamed text.
  assert.ok(
    backlog.some(
      (entry) => entry.event.type === 'text_final' && entry.event.text === salvaged,
    ),
    'a text_final with the salvaged text should be published',
  );

  // Persisted as a normal assistant turn (stopReason "stop"), tagged with the
  // raw stream error for diagnostics — never an `error` role entry.
  const sessionEntries = await readSessionLog(runner, 'cli:salvage-session');
  assert.ok(
    !sessionEntries.some((entry) => entry.role === 'error'),
    'no error entry should be persisted for a salvaged turn',
  );
  const assistantEntries = sessionEntries.filter((entry) => entry.role === 'assistant');
  assert.equal(assistantEntries.length, 1);
  assert.equal(assistantEntries[0]?.content, salvaged);
  assert.equal(assistantEntries[0]?.stopReason, 'stop');
  assert.deepEqual(assistantEntries[0]?.metadata, { salvagedStreamError: 'terminated' });
});

test('AgentRunner still surfaces a stream cut with no produced text as an error', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  // Empty text: nothing was streamed to the user, so there is nothing to
  // salvage — this must remain a (transient, `unavailable`-classified) error.
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([() => createTextThenStreamCutStream('', 'terminated')]),
  });

  await runner.openSession({
    sessionId: 'cli:no-salvage-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:no-salvage-session', {
    text: 'tell me a story',
  });
  await runner.waitForSessionIdle('cli:no-salvage-session');

  const backlog = runner.events.getBacklog('cli:no-salvage-session');
  const errorEvent = backlog.find((entry) => entry.event.type === 'error');
  assert.ok(errorEvent, 'a pre-text stream cut should still surface an error');
  assert.equal(
    errorEvent?.event.type === 'error' ? errorEvent.event.kind : undefined,
    'unavailable',
    'the transient stream cut should be classified as unavailable',
  );
});

test('AgentRunner publishes detailed tool failure messages', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () =>
        createToolCallResponseStream({
          type: 'toolCall',
          id: 'call-container-run',
          name: 'memory_add',
          arguments: {
            key: 'test/fail',
            content: '   ',
          },
        }),
      () => createTextResponseStream('The memory add failed because the key was empty.'),
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:tool-error-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:tool-error-session', {
    text: 'Run the Python script in a container.',
  });
  await runner.waitForSessionIdle('cli:tool-error-session');

  const backlog = runner.events.getBacklog('cli:tool-error-session');
  const toolResultEvent = backlog.find(
    (entry) => entry.event.type === 'tool_result' && entry.event.tool === 'memory_add',
  );

  assert.ok(toolResultEvent);
  assert.equal(toolResultEvent?.event.type, 'tool_result');
  assert.equal(toolResultEvent?.event.isError, true);
  assert.ok(
    toolResultEvent?.event.type === 'tool_result' && typeof toolResultEvent.event.text === 'string'
      && toolResultEvent.event.text.length > 0,
    'error text is non-empty',
  );
});

test('AgentRunner loop guard counts immediate tool errors that skip afterToolCall', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  // The model keeps calling a tool that does not exist. pi-agent-core fails
  // each call immediately ("Tool ... not found") without running the
  // afterToolCall hook, so only the tool_execution_end path can count them.
  const MAX_CALLS = 40;
  let streamCalls = 0;
  const streamFn: StreamFn = async (_model, _context, options) => {
    if (options?.signal?.aborted) {
      // Real providers end an aborted request with an `aborted` error event.
      const stream = createAssistantMessageEventStream();
      stream.push({
        type: 'error',
        reason: 'aborted',
        error: { ...createAssistantMessage([], 'aborted'), errorMessage: 'Request was aborted' },
      });
      return stream;
    }
    streamCalls += 1;
    if (streamCalls > MAX_CALLS) {
      return createTextResponseStream('giving up');
    }
    return createToolCallResponseStream({
      type: 'toolCall',
      id: `call-missing-${streamCalls}`,
      name: 'no_such_tool',
      arguments: { q: 'same' },
    });
  };

  const runner = await AgentRunner.create({ workspace, security, streamFn });
  await runner.openSession({
    sessionId: 'cli:loop-guard-immediate',
    source: { kind: 'cli', interactive: true },
  });
  await runner.postMessage('cli:loop-guard-immediate', { text: 'loop please' });
  await runner.waitForSessionIdle('cli:loop-guard-immediate');

  const failures = runner.events
    .getBacklog('cli:loop-guard-immediate')
    .filter((entry) => entry.event.type === 'tool_result' && entry.event.tool === 'no_such_tool');
  assert.ok(failures.length > 0, 'expected the immediate failures to be published');
  // Without counting immediate errors neither guard fires and the turn runs
  // until the stream gives up after MAX_CALLS.
  assert.ok(
    streamCalls < MAX_CALLS,
    `expected the loop guard to abort the turn, but the model was called ${streamCalls} times`,
  );
  assert.ok(failures.length <= 12, `expected abort by the 12th identical call, saw ${failures.length}`);
});

test('AgentRunner rebuilds and reuses persisted session index across restarts', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('first reply'),
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:persisted-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:persisted-session', {
    text: 'hello persistence',
  });
  await runner.waitForSessionIdle('cli:persisted-session');

  const indexedSessions = await runner.listSessions({ kind: 'cli' });
  assert.equal(indexedSessions.length, 1);
  assert.equal(indexedSessions[0]?.sessionId, 'cli:persisted-session');

  const restoredRunner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('second reply'),
    ]),
  });

  const restoredSessions = await restoredRunner.listSessions({ kind: 'cli' });
  assert.equal(restoredSessions.length, 1);
  assert.equal(restoredSessions[0]?.sessionId, 'cli:persisted-session');
  assert.equal(restoredSessions[0]?.status, 'idle');
  assert.equal(restoredSessions[0]?.lastEventId, 0);
  assert.equal(restoredSessions[0]?.messageCount, 2);
  assert.equal(restoredSessions[0]?.description, 'hello persistence');
  assert.equal(restoredSessions[0]?.lastMessagePreview, 'first reply');

  await restoredRunner.openSession({
    sessionId: 'cli:persisted-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });

  await restoredRunner.postMessage('cli:persisted-session', {
    text: 'continue persistence',
  });
  await restoredRunner.waitForSessionIdle('cli:persisted-session');

  const sessionEntries = await readSessionLog(
    restoredRunner,
    'cli:persisted-session',
  );
  assert.equal(
    sessionEntries.filter((entry) => entry.type === 'session_started').length,
    1,
  );
  assert.ok(
    sessionEntries.some(
      (entry) => entry.role === 'assistant' && entry.content === 'second reply',
    ),
  );
});

test('AgentRunner injects session resumption context when reopening a persisted session', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('first reply about architecture'),
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:resumption-session',
    source: { kind: 'cli', interactive: true },
  });
  await runner.postMessage('cli:resumption-session', {
    text: 'Explain the container sandbox model',
  });
  await runner.waitForSessionIdle('cli:resumption-session');

  // Create a second runner instance (simulates agent restart).
  let capturedMessages: Context['messages'] = [];
  const restoredRunner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      (context) => {
        capturedMessages = context.messages;
        return createTextResponseStream('resumed reply');
      },
    ]),
  });

  await restoredRunner.openSession({
    sessionId: 'cli:resumption-session',
    source: { kind: 'cli', interactive: true },
  });
  await restoredRunner.postMessage('cli:resumption-session', {
    text: 'Continue the discussion',
  });
  await restoredRunner.waitForSessionIdle('cli:resumption-session');

  // Resumption reconstructs the prior turns as raw user/assistant messages
  // (plus a compaction-summary block only when a compaction marker exists),
  // rather than a single labeled "Session resumption context" block. Assert the
  // prior conversation content is present in the restored context.
  const resumptionText = JSON.stringify(capturedMessages);
  assert.ok(
    resumptionText.includes('container sandbox model') ||
    resumptionText.includes('architecture'),
    'resumption context should include prior conversation content',
  );
});

test('AgentRunner restores history when a WARM session lost its in-memory messages', async (t) => {
  // Regression (Q3): the history-restore branch in transformContext used to be
  // gated on `session.resumed`, which is only ever true on the FIRST generation
  // after a *cold* load and is cleared immediately after. A session that stays
  // warm in the runner map (resumed === false) but whose live `state.messages`
  // was emptied any other way — a state reset, an aborted/rebuilt turn, a side
  // agent — would then skip the restore and hand the model working-memory-only
  // context with ZERO prior conversation. This was observed in production: a
  // turn just one round after delivery arrived with no history, so the agent
  // wrongly concluded earlier messages "没落库" (were never persisted).
  //
  // The fix keys the restore off the real invariant — an empty live context on
  // the main agent — not the stale flag. This test reproduces the warm loss and
  // asserts the next turn still sees prior history. Under the old code it fails:
  // resumed is false, so the restore never runs.
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  let capturedMessages: Context['messages'] = [];
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('first reply about the sandbox architecture'),
      (context) => {
        capturedMessages = context.messages;
        return createTextResponseStream('second reply');
      },
    ]),
  });

  const sessionId = 'cli:warm-loss-session';
  await runner.openSession({
    sessionId,
    source: { kind: 'cli', interactive: true },
  });
  await runner.postMessage(sessionId, {
    text: 'Explain the container sandbox model',
  });
  await runner.waitForSessionIdle(sessionId);

  // Reach into the live runner state and reproduce the warm history loss: the
  // session stays in the map (so it is NOT a cold resume), resumed is forced
  // false (the state after any normal turn), and its in-memory message list is
  // emptied — exactly the production condition.
  const session = (
    runner as unknown as {
      sessions: Map<string, { resumed: boolean; agent: { state: { messages: unknown[] } } }>;
    }
  ).sessions.get(sessionId);
  assert.ok(session, 'session should still be warm in the runner map');
  session!.resumed = false;
  session!.agent.state.messages.length = 0;

  await runner.postMessage(sessionId, {
    text: 'Continue the discussion',
  });
  await runner.waitForSessionIdle(sessionId);

  const restored = JSON.stringify(capturedMessages);
  assert.ok(
    restored.includes('container sandbox model') ||
      restored.includes('sandbox architecture'),
    'a warm session that lost its in-memory history must restore prior turns from DB',
  );
});

test('AgentRunner does not duplicate the new user message on the first turn after resume', async (t) => {
  // Regression: when a channel-driven session resumes (e.g. Telegram receives
  // a message for an existing chat), the new user message was previously
  // appearing twice in the LLM context. The DB-restore path and the
  // in-memory `messages` list both included it, and they were concatenated.
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('first reply'),
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:dup-check-session',
    source: { kind: 'cli', interactive: true },
  });
  await runner.postMessage('cli:dup-check-session', {
    text: 'original turn',
  });
  await runner.waitForSessionIdle('cli:dup-check-session');

  let capturedMessages: Context['messages'] = [];
  const restoredRunner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      (context) => {
        capturedMessages = context.messages;
        return createTextResponseStream('resumed reply');
      },
    ]),
  });

  await restoredRunner.openSession({
    sessionId: 'cli:dup-check-session',
    source: { kind: 'cli', interactive: true },
  });
  await restoredRunner.postMessage('cli:dup-check-session', {
    text: 'hi',
  });
  await restoredRunner.waitForSessionIdle('cli:dup-check-session');

  // Look at user messages and count the ones whose visible text is exactly
  // the new turn input. Content may be a string or an array of parts; the
  // resumption context block is a long "Session resumption context: ..."
  // string and won't be miscounted.
  // The runtime's per-turn "[Turn context …]" note rides on the latest user
  // message (request-only); strip it so we compare the user's own text.
  const stripTurnContext = (text: string): string =>
    text.replace(/\s*\[Turn context, added by the runtime[^\]]*\][^\n]*$/, '');
  const userTexts = capturedMessages
    .filter((msg) => msg.role === 'user')
    .map((msg) => {
      if (typeof msg.content === 'string') return stripTurnContext(msg.content).trim();
      if (Array.isArray(msg.content)) {
        return stripTurnContext(msg.content
          .map((c) => (typeof c === 'object' && c && 'text' in c ? String((c as { text: unknown }).text) : ''))
          .join(''))
          .trim();
      }
      return '';
    });
  const hiUserCount = userTexts.filter((t) => t === 'hi').length;
  const turnContextNotes = JSON.stringify(capturedMessages).match(/\[Turn context, added by the runtime/g) ?? [];
  assert.equal(turnContextNotes.length, 1, 'exactly one turn-context note, on the latest user message');
  assert.equal(
    hiUserCount,
    1,
    `new user message "hi" must appear exactly once in the LLM context (got ${hiUserCount})`,
  );
});

test('AgentRunner restores user-message attachments on the first turn after resume', async (t) => {
  // Regression: before this fix, when a session was rehydrated from DB (e.g.
  // after a gateway redeploy), `buildResumptionMessages` read only the text
  // content of historical user entries. Any attachments on those entries —
  // including the current turn's brand-new attachment, which the postMessage
  // handler had just inlined — were dropped when `transformContext` replaced
  // the in-memory message list with the DB-restored one. Result: vision models
  // saw plain text and had no idea a file was ever attached. Observed in prod
  // as a kimi-k2.6 reply of literally "&" (thinking-only fallback).
  const { workspace, security, agentId } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const attachmentStore = await DbAttachmentStore.open();
  t.after(() => attachmentStore.close());
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'openhermit-resume-att-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const attachmentStorage = new LocalAttachmentStorage({ root });

  // Minimal valid 1x1 PNG so magic-bytes.js can sniff `image/png`.
  const PNG_BYTES = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4' +
      '890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );

  const sessionId = 'cli:resume-att-session';
  const attachmentId = `att_${randomBytes(16).toString('hex')}`;
  const putResult = await attachmentStorage.put({
    agentId,
    sessionId,
    attachmentId,
    filename: 'pic.png',
    contentType: 'image/png',
    body: Readable.from(PNG_BYTES),
  });
  await attachmentStore.create({
    id: attachmentId,
    agentId,
    sessionId,
    uploaderUserId: null,
    originalName: 'pic.png',
    safeName: 'pic.png',
    mimeType: 'image/png',
    sizeBytes: putResult.sizeBytes,
    sha256: putResult.sha256,
    storageProvider: attachmentStorage.name,
    storageKey: putResult.storageKey,
  });

  const sessionAttachment: SessionAttachment = {
    id: attachmentId,
    type: 'file',
    name: 'pic.png',
    mimeType: 'image/png',
    size: PNG_BYTES.length,
    sha256: putResult.sha256,
    sandboxPath: '/sandbox/pic.png',
    materializationState: 'copied',
  };

  const runner1 = await AgentRunner.create({
    workspace,
    security,
    attachmentStore,
    attachmentStorage,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('first reply'),
    ]),
  });
  await runner1.openSession({
    sessionId,
    source: { kind: 'cli', interactive: true },
  });
  await runner1.postMessage(sessionId, {
    text: 'look at this',
    attachments: [sessionAttachment],
  });
  await runner1.waitForSessionIdle(sessionId);

  // Fresh runner instance simulates a gateway restart: in-memory session is
  // gone, but the persistent DB + storage are shared.
  let capturedMessages: Context['messages'] = [];
  const runner2 = await AgentRunner.create({
    workspace,
    security,
    attachmentStore,
    attachmentStorage,
    streamFn: createSequentialStreamFn([
      (context) => {
        capturedMessages = context.messages;
        return createTextResponseStream('second reply');
      },
    ]),
  });
  await runner2.openSession({
    sessionId,
    source: { kind: 'cli', interactive: true },
  });
  await runner2.postMessage(sessionId, {
    text: 'how about this one',
    attachments: [sessionAttachment],
  });
  await runner2.waitForSessionIdle(sessionId);

  const hasAttachmentBlock = (msg: { content: unknown }): boolean => {
    if (!Array.isArray(msg.content)) return false;
    return (msg.content as unknown[]).some((part) => {
      if (typeof part !== 'object' || part === null) return false;
      const p = part as { type?: string; text?: string };
      if (p.type === 'image') return true;
      if (p.type === 'text' && typeof p.text === 'string' && p.text.includes('[attachment]')) {
        return true;
      }
      return false;
    });
  };

  const userMessages = capturedMessages.filter((m) => m.role === 'user');
  const withAttachmentBlock = userMessages.filter(hasAttachmentBlock);
  assert.ok(
    withAttachmentBlock.length >= 1,
    `expected at least one resumed user message to carry an inlined image or [attachment] reference; got ${withAttachmentBlock.length} of ${userMessages.length} user messages`,
  );
});

test('AgentRunner emits Langfuse traces for LLM steps', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const langfuse = new FakeLangfuseClient();
  const runner = await AgentRunner.create({
    workspace,
    security,
    langfuse,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('hello with trace'),
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:langfuse-session',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:langfuse-session', {
    text: 'trace this request',
  });
  await runner.waitForSessionIdle('cli:langfuse-session');

  // Turn trace is created by startTurnTrace; LLM generation is a child of it.
  assert.equal(langfuse.traces.length, 1);
  assert.equal(langfuse.traces[0]?.body.name, 'openhermit.turn');
  assert.equal(langfuse.traces[0]?.body.sessionId, 'cli:langfuse-session');
  assert.equal((langfuse.traces[0]?.body.metadata as Record<string, unknown>)?.turnNumber, 1);
  assert.equal(langfuse.traces[0]?.client.generations.length, 1);
  assert.equal(
    langfuse.traces[0]?.client.generations[0]?.body.name,
    'llm_call',
  );
  // The generation records the configured model (the fixture has none, so the
  // fallback default); the stubbed stream's own model shows up in the output.
  assert.equal(
    langfuse.traces[0]?.client.generations[0]?.body.model,
    FALLBACK_DEFAULT_MODEL.model,
  );
  assert.equal(
    ((langfuse.traces[0]?.client.generations[0]?.body.input as Record<string, unknown>)?.messages as Array<Record<string, unknown>>)[0]?.role,
    'user',
  );
  assert.equal(
    ((langfuse.traces[0]?.client.generations[0]?.client.ended[0]?.output as Record<string, unknown>)?.model),
    'claude-opus-4-5',
  );
  assert.equal(
    (((langfuse.traces[0]?.client.generations[0]?.client.ended[0]?.output as Record<string, unknown>)?.content as Array<Record<string, unknown>>)[0]?.text),
    'hello with trace',
  );
  // Turn trace is updated with output when turn ends
  assert.ok(langfuse.traces[0]?.client.updates.length > 0);
});

test('AgentRunner uses a dedicated Langfuse trace name for internal checkpoints', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const langfuse = new FakeLangfuseClient();
  const runner = await AgentRunner.create({
    workspace,
    security,
    langfuse,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('first reply'),
      () =>
        createTextResponseStream(
          JSON.stringify({
            summary: 'checkpoint summary',
            sessionWorkingMemory: '# Session Working Memory\ncheckpoint memory',
          }),
        ),
    ]),
  });

  await runner.openSession({
    sessionId: 'cli:checkpoint-trace',
    source: {
      kind: 'cli',
      interactive: true,
    },
  });
  await runner.postMessage('cli:checkpoint-trace', {
    text: 'checkpoint this session',
  });
  await runner.waitForSessionIdle('cli:checkpoint-trace');
  await runner.checkpointSession('cli:checkpoint-trace', 'manual');

  // First trace: the user turn (postMessage creates a turn trace)
  assert.equal(langfuse.traces[0]?.body.name, 'openhermit.turn');
  assert.equal(langfuse.traces[0]?.body.sessionId, 'cli:checkpoint-trace');
  // The LLM call for "first reply" is a generation on the turn trace, not a separate trace
  assert.equal(langfuse.traces[0]?.client.generations.length, 1);

  // Second trace: standalone trace from the introspection agent's LLM call
  assert.equal(langfuse.traces[1]?.body.name, 'openhermit.introspection');
});

test('AgentRunner denies memory tools when no user role is resolved (guest-level)', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  // Capture the tools available to the agent
  let capturedTools: string[] = [];
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: async (_model, context) => {
      capturedTools = (context as any).tools?.map((t: any) => t.name) ?? [];
      return createTextResponseStream('ok');
    },
  });

  // schedule source has no channel user ID → no user resolved → guest
  await runner.openSession({
    sessionId: 'schedule:guest-check',
    source: { kind: 'schedule', interactive: false },
  });
  await runner.postMessage('schedule:guest-check', { text: 'hi' });
  await runner.waitForSessionIdle('schedule:guest-check');

  assert.ok(!capturedTools.includes('memory_add'), 'guest should not have memory_add');
  assert.ok(!capturedTools.includes('memory_recall'), 'guest should not have memory_recall');
  assert.ok(!capturedTools.includes('instruction_update'), 'guest should not have instruction_update');
  assert.ok(!capturedTools.includes('session_list'), 'guest should not have session_list');
});

test('AgentRunner populates userIds on session open and reopen', async (t) => {
  const { workspace, security, agentId } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('first reply'),
      () => createTextResponseStream('second reply'),
    ]),
  });

  // CLI caller is resolved (auto-guest on a public agent)
  await runner.openSession({
    sessionId: 'cli:userids-test',
    source: { kind: 'cli', interactive: true },
  });
  await runner.postMessage('cli:userids-test', { text: 'hello' });
  await runner.waitForSessionIdle('cli:userids-test');

  // Check session in DB has userIds populated
  const store = await DbInternalStateStore.open();
  t.after(() => store.close());
  const session = await store.sessions.get({ agentId }, 'cli:userids-test');
  assert.ok(session, 'session should exist in DB');
  assert.ok(Array.isArray(session.userIds), 'userIds should be an array');
  assert.ok(session.userIds!.length > 0, 'userIds should have at least one entry');
  // Users are global and the caller resolves to a real user id; owners come
  // from provisioning only, so an unknown CLI caller on a public agent gets a
  // guest binding, never owner.
  const bindings = await store.users.listByAgent({ agentId });
  assert.equal(bindings.length, 1, 'the CLI caller gets exactly one binding');
  assert.equal(bindings[0]!.role, 'guest', 'CLI caller must not self-bootstrap as owner');
  assert.ok(session.userIds!.includes(bindings[0]!.userId), 'userIds should include the caller');
});

test('AgentRunner.appendMessage with appendAs=assistant stores synthetic assistant entry without user_message', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([]),
  });

  const sessionId = 'cli:append-assistant';
  await runner.openSession({
    sessionId,
    source: { kind: 'cli', interactive: true },
  });

  const result = await runner.appendMessage(sessionId, {
    messageId: 'msg-assist-1',
    text: 'owner-as-assistant reply',
    appendAs: 'assistant',
    sender: { channel: 'cli', channelUserId: 'owner' },
  });
  assert.deepEqual(result, { appended: true });
  await runner.waitForSessionIdle(sessionId);

  const entries = await readSessionLog(runner, sessionId);
  const assistantEntry = entries.find(
    (e) => e.role === 'assistant' && e.content === 'owner-as-assistant reply',
  );
  assert.ok(assistantEntry, 'assistant entry should be persisted');
  const metadata = assistantEntry!.metadata as Record<string, unknown> | undefined;
  assert.equal(metadata?.synthetic, true, 'metadata.synthetic should be true');
  assert.ok(metadata?.appendedBy, 'metadata.appendedBy should be set');
  assert.equal(assistantEntry!.provider, undefined, 'provider should be unset');
  assert.equal(assistantEntry!.model, undefined, 'model should be unset');

  const backlog = runner.events.getBacklog(sessionId);
  assert.ok(
    !backlog.some((entry) => entry.event.type === 'user_message'),
    'no user_message event should be emitted for assistant-role append',
  );
});

test('AgentRunner.appendMessage is idempotent by messageId', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([]),
  });

  const sessionId = 'cli:append-idempotent';
  await runner.openSession({
    sessionId,
    source: { kind: 'cli', interactive: true },
  });

  const first = await runner.appendMessage(sessionId, {
    messageId: 'msg-dup',
    text: 'first',
    appendAs: 'user',
  });
  assert.deepEqual(first, { appended: true });
  await runner.waitForSessionIdle(sessionId);

  const second = await runner.appendMessage(sessionId, {
    messageId: 'msg-dup',
    text: 'first',
    appendAs: 'user',
  });
  assert.deepEqual(second, { appended: false, deduped: true });

  const entries = await readSessionLog(runner, sessionId);
  const matches = entries.filter((e) => e.messageId === 'msg-dup');
  assert.equal(matches.length, 1, 'only one entry persisted for duplicate messageId');
});

test('AgentRunner.postMessage is idempotent by messageId (safe re-delivery)', async (t) => {
  // A channel relay whose connection drops before it sees any event may re-POST
  // the same messageId. The second delivery must be a no-op: no duplicate log
  // entry and no second turn triggered (otherwise a retried order runs twice).
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  // Only ONE response is provisioned: a second triggered turn would exhaust the
  // stream, so a dedup failure surfaces as an error rather than passing silently.
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('first reply'),
    ]),
  });

  const sessionId = 'cli:post-idempotent';
  await runner.openSession({
    sessionId,
    source: { kind: 'cli', interactive: true },
  });

  const first = await runner.postMessage(sessionId, {
    messageId: 'post-dup',
    text: 'buy 1 eth',
  });
  assert.equal(first.triggered, true, 'first delivery triggers a turn');
  await runner.waitForSessionIdle(sessionId);

  const second = await runner.postMessage(sessionId, {
    messageId: 'post-dup',
    text: 'buy 1 eth',
  });
  assert.equal(second.triggered, false, 'duplicate delivery does not trigger a turn');
  assert.equal(second.messageId, 'post-dup');
  await runner.waitForSessionIdle(sessionId);

  const entries = await readSessionLog(runner, sessionId);
  const matches = entries.filter((e) => e.messageId === 'post-dup');
  assert.equal(matches.length, 1, 'only one entry persisted for duplicate messageId');
});

test('AgentRunner.appendMessage honours occurredAt as the persisted ts', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([]),
  });

  const sessionId = 'cli:append-occurredat';
  await runner.openSession({
    sessionId,
    source: { kind: 'cli', interactive: true },
  });

  const occurredAt = '2024-01-02T03:04:05.000Z';
  await runner.appendMessage(sessionId, {
    messageId: 'msg-ts',
    text: 'backfilled',
    appendAs: 'assistant',
    occurredAt,
  });
  await runner.waitForSessionIdle(sessionId);

  const entries = await readSessionLog(runner, sessionId);
  const entry = entries.find((e) => e.messageId === 'msg-ts');
  assert.ok(entry, 'entry persisted');
  assert.equal(entry!.ts, occurredAt, 'persisted ts should match occurredAt');
});

test('AgentRunner.appendMessage bumps messageCount and lastActivityAt', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([]),
  });

  const sessionId = 'cli:append-counters';
  await runner.openSession({
    sessionId,
    source: { kind: 'cli', interactive: true },
  });

  const before = (await runner.listSessions({ includeInactive: true })).find(
    (s) => s.sessionId === sessionId,
  );
  assert.ok(before, 'session should exist');
  const beforeCount = before!.messageCount;
  const beforeActivity = before!.lastActivityAt;

  const occurredAt = '2099-01-02T03:04:05.000Z';
  const first = await runner.appendMessage(sessionId, {
    messageId: 'msg-counters-1',
    text: 'real-time backfill',
    appendAs: 'user',
    occurredAt,
  });
  assert.deepEqual(first, { appended: true });

  const after = (await runner.listSessions({ includeInactive: true })).find(
    (s) => s.sessionId === sessionId,
  );
  assert.ok(after);
  assert.equal(after!.messageCount, beforeCount + 1, 'messageCount should bump by 1');
  assert.equal(after!.lastActivityAt, occurredAt, 'lastActivityAt should advance to occurredAt');

  // A dedup hit should NOT double-count.
  const second = await runner.appendMessage(sessionId, {
    messageId: 'msg-counters-1',
    text: 'real-time backfill',
    appendAs: 'user',
    occurredAt,
  });
  assert.deepEqual(second, { appended: false, deduped: true });

  const afterDedup = (await runner.listSessions({ includeInactive: true })).find(
    (s) => s.sessionId === sessionId,
  );
  assert.equal(
    afterDedup!.messageCount,
    beforeCount + 1,
    'dedup should not bump messageCount',
  );

  // An older occurredAt should not regress lastActivityAt.
  await runner.appendMessage(sessionId, {
    messageId: 'msg-counters-old',
    text: 'older backfill',
    appendAs: 'user',
    occurredAt: '2000-01-01T00:00:00.000Z',
  });
  const afterOld = (await runner.listSessions({ includeInactive: true })).find(
    (s) => s.sessionId === sessionId,
  );
  assert.equal(
    afterOld!.lastActivityAt,
    occurredAt,
    'out-of-order older append should not regress lastActivityAt',
  );
  assert.equal(
    afterOld!.messageCount,
    beforeCount + 2,
    'older append still counts toward messageCount',
  );

  // Suppress unused-variable warning.
  void beforeActivity;
});

test('AgentRunner strips a copied [Name] tag and transcodes @mentions in a group reply', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  // The model copies the input `[Name]` speaker tag and addresses two
  // participants by bare name — exactly the shape the fix targets.
  const reply = '[Ayush] sure, @Marty and @Titan are on it';
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([() => createTextResponseStream(reply)]),
  });

  await runner.openSession({
    sessionId: 'group:mentions-session',
    source: { kind: 'channel', interactive: false, type: 'group' },
  });

  await runner.postMessage('group:mentions-session', {
    messageId: 'msg-1',
    text: 'who is on it?',
    mentioned: true,
    sender: { channel: 'web', channelUserId: 'u-ayush', displayName: 'Ayush' },
    participants: [
      { id: 'u-ayush', type: 'user', displayName: 'Ayush', handle: 'shydev' },
      { id: 't-marty', type: 'agent', displayName: 'Marty' },
      { id: 't-titan', type: 'agent', displayName: 'Titan' },
    ],
  });
  await runner.waitForSessionIdle('group:mentions-session');

  const backlog = runner.events.getBacklog('group:mentions-session');
  const finals = backlog.filter((entry) => entry.event.type === 'text_final');
  assert.ok(finals.length >= 1, 'expected a text_final event');

  // The authoritative reply is the last text_final (agent_end), which carries
  // the resolved mention list.
  const final = finals.at(-1)!.event as {
    type: 'text_final';
    text: string;
    mentions?: { id: string; type: string }[];
  };

  // 1) The copied leading `[Ayush]` tag is stripped (Ayush is a participant).
  assert.ok(
    !final.text.startsWith('[Ayush]'),
    `leading [Name] tag not stripped: ${final.text}`,
  );
  // 2) `@Marty` / `@Titan` are rewritten into platform mention markup.
  assert.ok(
    final.text.includes('@[Marty](t-marty:agent)'),
    `Marty not transcoded: ${final.text}`,
  );
  assert.ok(
    final.text.includes('@[Titan](t-titan:agent)'),
    `Titan not transcoded: ${final.text}`,
  );
  // 3) The mention list is derived from the rendered markup and attached to
  //    text_final so the platform can fire notifications.
  assert.deepEqual(final.mentions, [
    { id: 't-marty', type: 'agent' },
    { id: 't-titan', type: 'agent' },
  ]);
});

test('AgentRunner emits no mentions when a group reply addresses nobody', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('no idea, ask someone else'),
    ]),
  });

  await runner.openSession({
    sessionId: 'group:no-mentions-session',
    source: { kind: 'channel', interactive: false, type: 'group' },
  });
  await runner.postMessage('group:no-mentions-session', {
    messageId: 'msg-1',
    text: 'who is on it?',
    mentioned: true,
    sender: { channel: 'web', channelUserId: 'u-ayush', displayName: 'Ayush' },
    participants: [
      { id: 'u-ayush', type: 'user', displayName: 'Ayush', handle: 'shydev' },
      { id: 't-marty', type: 'agent', displayName: 'Marty' },
    ],
  });
  await runner.waitForSessionIdle('group:no-mentions-session');

  const finals = runner.events
    .getBacklog('group:no-mentions-session')
    .filter((entry) => entry.event.type === 'text_final');
  assert.ok(finals.length >= 1, 'expected a text_final event');
  const final = finals.at(-1)!.event as {
    type: 'text_final';
    text: string;
    mentions?: { id: string; type: string }[];
  };
  assert.equal(final.text, 'no idea, ask someone else');
  assert.equal(final.mentions, undefined);
});

test('AgentRunner resets stale persisted running sessions to idle at hydration', async (t) => {
  const { workspace, security, agentId } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  // First runner: create and settle a session so a persisted index row exists.
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('reply'),
    ]),
  });
  await runner.openSession({
    sessionId: 'cli:crashed-turn',
    source: { kind: 'cli', interactive: true },
  });
  await runner.postMessage('cli:crashed-turn', { text: 'hello' });
  await runner.waitForSessionIdle('cli:crashed-turn');

  // Simulate a process that died mid-turn: the persisted row is left as
  // `running` while no runner holds an in-memory turn for it.
  const store = await DbInternalStateStore.open();
  t.after(() => store.close());
  const scope = { agentId };
  await store.sessions.updateStatus(scope, 'cli:crashed-turn', 'running');
  assert.equal((await store.sessions.get(scope, 'cli:crashed-turn'))?.status, 'running');

  // A fresh runner hydration must sweep that stale `running` back to `idle`.
  const restoredRunner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('reply-2'),
    ]),
  });
  const restored = await restoredRunner.listSessions({ kind: 'cli' });
  const entry = restored.find((s) => s.sessionId === 'cli:crashed-turn');
  assert.equal(entry?.status, 'idle');
  assert.equal((await store.sessions.get(scope, 'cli:crashed-turn'))?.status, 'idle');
});

test('turn watchdog aborts a wedged turn so the session queue is released', async (t) => {
  const prev = process.env.OPENHERMIT_TURN_WATCHDOG_MS;
  process.env.OPENHERMIT_TURN_WATCHDOG_MS = '80';
  t.after(() => {
    if (prev === undefined) delete process.env.OPENHERMIT_TURN_WATCHDOG_MS;
    else process.env.OPENHERMIT_TURN_WATCHDOG_MS = prev;
  });

  const { workspace, security } = await createSecurityFixture(t, {
    secrets: {
      OPENROUTER_API_KEY: 'test-openrouter-key',
    },
  });
  await security.load();

  let sawAbort = false;
  // A stream call that never yields — the exact zombie shape a wedged
  // MiniMax turn produces — but one that honors the abort signal. The
  // watchdog must trip and abort it, letting the run settle and the queue free.
  const hangingStreamFn = ((_model: unknown, _ctx: unknown, options: { signal?: AbortSignal }) =>
    new Promise((_resolve, reject) => {
      const signal = options?.signal;
      const onAbort = () => {
        sawAbort = true;
        reject(new Error('aborted by watchdog'));
      };
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
    })) as unknown as StreamFn;

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: hangingStreamFn,
  });

  await runner.openSession({
    sessionId: 'cli:wedged-turn',
    source: { kind: 'cli', interactive: true },
  });
  await runner.postMessage('cli:wedged-turn', { text: 'this turn will hang' });

  // Without the watchdog this would never resolve (the queue is blocked on the
  // hung run). With it, the abort fires at ~80ms and the run settles.
  await runner.waitForSessionIdle('cli:wedged-turn');

  assert.equal(sawAbort, true, 'watchdog should have aborted the wedged stream');
  const sessions = await runner.listSessions({ kind: 'cli' });
  assert.equal(
    sessions.find((s) => s.sessionId === 'cli:wedged-turn')?.status,
    'idle',
  );
});

test('turn watchdog force-releases a turn whose wedged await ignores the abort', async (t) => {
  const prevW = process.env.OPENHERMIT_TURN_WATCHDOG_MS;
  const prevF = process.env.OPENHERMIT_TURN_FORCE_RELEASE_MS;
  process.env.OPENHERMIT_TURN_WATCHDOG_MS = '80';
  process.env.OPENHERMIT_TURN_FORCE_RELEASE_MS = '80';
  t.after(() => {
    if (prevW === undefined) delete process.env.OPENHERMIT_TURN_WATCHDOG_MS;
    else process.env.OPENHERMIT_TURN_WATCHDOG_MS = prevW;
    if (prevF === undefined) delete process.env.OPENHERMIT_TURN_FORCE_RELEASE_MS;
    else process.env.OPENHERMIT_TURN_FORCE_RELEASE_MS = prevF;
  });

  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  // A stream that never yields AND never honors the abort signal — the real
  // failure shape from a hung MCP tool call. abort() is a no-op here, so the
  // run promise never settles; only the force-release can free the queue.
  const unabortableStreamFn = (() =>
    new Promise(() => {
      /* never resolves, never listens for abort */
    })) as unknown as StreamFn;

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: unabortableStreamFn,
  });

  await runner.openSession({
    sessionId: 'cli:unabortable-turn',
    source: { kind: 'cli', interactive: true },
  });
  await runner.postMessage('cli:unabortable-turn', { text: 'this turn hangs and ignores abort' });

  // Watchdog aborts at ~80ms (no-op), force-release fires ~80ms later and marks
  // the session idle so the serial queue is freed — without a process restart.
  // We poll status rather than `waitForSessionIdle`: the wedged run never
  // settles, so its `session.queue` (which that helper awaits) never resolves.
  await waitForSessionStatus(runner, 'cli', 'cli:unabortable-turn', 'idle');
});

test('turn watchdog rebuilds the SDK agent so the session recovers without a restart', async (t) => {
  const prevW = process.env.OPENHERMIT_TURN_WATCHDOG_MS;
  const prevF = process.env.OPENHERMIT_TURN_FORCE_RELEASE_MS;
  // Generous watchdog so the healthy follow-up turn's pre-prompt prep (config
  // refresh, skill index) can't trip it before its first stream event bumps it;
  // the wedged turn emits nothing, so it still trips and force-releases.
  process.env.OPENHERMIT_TURN_WATCHDOG_MS = '300';
  process.env.OPENHERMIT_TURN_FORCE_RELEASE_MS = '150';
  t.after(() => {
    if (prevW === undefined) delete process.env.OPENHERMIT_TURN_WATCHDOG_MS;
    else process.env.OPENHERMIT_TURN_WATCHDOG_MS = prevW;
    if (prevF === undefined) delete process.env.OPENHERMIT_TURN_FORCE_RELEASE_MS;
    else process.env.OPENHERMIT_TURN_FORCE_RELEASE_MS = prevF;
  });

  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  // First turn hangs unabortably (the real wedge shape: the SDK agent's
  // `activeRun` stays set forever). Every later turn answers normally. Without
  // the rebuild, the second `prompt()` would throw "Agent is already processing
  // a prompt" on the still-wedged agent and never reply.
  let calls = 0;
  const streamFn = (async () => {
    calls += 1;
    if (calls === 1) {
      return new Promise(() => {
        /* never resolves, never honors abort */
      });
    }
    return createTextResponseStream('recovered after force-release');
  }) as unknown as StreamFn;

  const runner = await AgentRunner.create({ workspace, security, streamFn });

  await runner.openSession({
    sessionId: 'cli:rebuild-turn',
    source: { kind: 'cli', interactive: true },
  });

  await runner.postMessage('cli:rebuild-turn', { text: 'wedge this turn' });
  // Abort (no-op) → force-release → SDK agent rebuilt → status idle.
  await waitForSessionStatus(runner, 'cli', 'cli:rebuild-turn', 'idle');

  // The follow-up must run on the rebuilt agent and actually reply.
  await runner.postMessage('cli:rebuild-turn', { text: 'are you back?' });
  await runner.waitForSessionIdle('cli:rebuild-turn');

  const finals = runner.events
    .getBacklog('cli:rebuild-turn')
    .filter((entry) => entry.event.type === 'text_final');
  assert.ok(
    finals.some((f) => (f.event as { text: string }).text.includes('recovered after force-release')),
    'the rebuilt agent replied to the follow-up message',
  );
  assert.equal(calls, 2, 'the follow-up ran a fresh stream call on the rebuilt agent');
});

test('afterToolCall hook from an abandoned (force-released) agent does not touch the replacement turn', async (t) => {
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([]),
  });
  await runner.openSession({
    sessionId: 'cli:stale-hook',
    source: { kind: 'cli', interactive: true },
  });

  type HookCtx = {
    toolCall: { id: string; name: string };
    args: unknown;
    isError: boolean;
    result: { content: Array<{ type: 'text'; text: string }> };
  };
  const internals = runner as unknown as {
    sessions: Map<string, {
      agent: { abort: () => void };
      loopGuard: { window: string[]; staleStreak: number };
      pendingToolCallArgs: Map<string, unknown>;
      consecutiveToolFailures: number;
    }>;
    makeAfterToolCallHook: (
      session: unknown,
      owner: () => unknown,
    ) => (ctx: HookCtx) => Promise<unknown>;
  };
  const session = internals.sessions.get('cli:stale-hook');
  assert.ok(session);
  let aborts = 0;
  session.agent.abort = () => {
    aborts += 1;
  };
  session.pendingToolCallArgs.set('call-current', { q: 1 });

  const abandonedAgent = {};
  const staleHook = internals.makeAfterToolCallHook.call(runner, session, () => abandonedAgent);
  const ctx = (id: string): HookCtx => ({
    toolCall: { id, name: 'probe' },
    args: { q: 1 },
    isError: true,
    result: { content: [{ type: 'text', text: 'late' }] },
  });
  for (let i = 0; i < 20; i += 1) {
    assert.equal(await staleHook(ctx('call-current')), undefined);
  }
  assert.deepEqual(session.loopGuard.window, []);
  assert.equal(session.consecutiveToolFailures, 0);
  assert.equal(session.pendingToolCallArgs.has('call-current'), true);
  assert.equal(aborts, 0);

  // The hook bound to the current agent still applies the guards.
  const liveHook = internals.makeAfterToolCallHook.call(runner, session, () => session.agent);
  await liveHook(ctx('call-current'));
  assert.equal(session.loopGuard.window.length, 1);
  assert.equal(session.consecutiveToolFailures, 1);
  assert.equal(session.pendingToolCallArgs.has('call-current'), false);
});

test('AgentRunner.postMessage dedupes concurrent re-deliveries of the same messageId', async (t) => {
  // Two re-deliveries racing each other must not both pass the DB-backed
  // dedupe check (neither has written its entry yet) and trigger two turns.
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([
      () => createTextResponseStream('only reply'),
    ]),
  });

  const sessionId = 'cli:post-concurrent-dup';
  await runner.openSession({ sessionId, source: { kind: 'cli', interactive: true } });

  const [a, b] = await Promise.all([
    runner.postMessage(sessionId, { messageId: 'race-dup', text: 'buy 1 eth' }),
    runner.postMessage(sessionId, { messageId: 'race-dup', text: 'buy 1 eth' }),
  ]);
  assert.equal(
    [a.triggered, b.triggered].filter(Boolean).length,
    1,
    'exactly one of the concurrent deliveries triggers a turn',
  );
  await runner.waitForSessionIdle(sessionId);

  const entries = await readSessionLog(runner, sessionId);
  assert.equal(entries.filter((e) => e.messageId === 'race-dup').length, 1);

  // The in-flight claim is released afterwards: a later re-delivery is still
  // deduped (by the DB check) rather than wedged.
  const later = await runner.postMessage(sessionId, { messageId: 'race-dup', text: 'buy 1 eth' });
  assert.equal(later.triggered, false);
});

test('AgentRunner.postMessage: a concurrent re-delivery fails when the original acceptance fails', async (t) => {
  // A duplicate must not report a final "not triggered" while the original is
  // still in flight: if the original then fails, the sender would believe the
  // message was accepted and never retry.
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: createSequentialStreamFn([() => createTextResponseStream('reply')]),
  });
  const sessionId = 'cli:post-dup-original-fails';
  await runner.openSession({ sessionId, source: { kind: 'cli', interactive: true } });

  const internals = runner as unknown as { persistSessionIndex: (s: unknown) => Promise<void> };
  const persist = internals.persistSessionIndex.bind(runner);
  let failNext = true;
  internals.persistSessionIndex = async (session) => {
    if (failNext) {
      failNext = false;
      await new Promise((resolve) => setTimeout(resolve, 10));
      throw new Error('store unavailable');
    }
    return persist(session);
  };

  const [original, duplicate] = await Promise.allSettled([
    runner.postMessage(sessionId, { messageId: 'dup-fail', text: 'buy 1 eth' }),
    runner.postMessage(sessionId, { messageId: 'dup-fail', text: 'buy 1 eth' }),
  ]);
  assert.equal(original.status, 'rejected');
  assert.equal(duplicate.status, 'rejected', 'the duplicate surfaces the failure instead of a silent no-op');

  // Nothing was persisted and the claim was released: a retry is accepted.
  const retry = await runner.postMessage(sessionId, { messageId: 'dup-fail', text: 'buy 1 eth' });
  assert.equal(retry.triggered, true);
  await runner.waitForSessionIdle(sessionId);
});

test('AgentRunner runs a queued group turn with its own sender role, not the next poster role', async (t) => {
  const { workspace, security, agentId } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  // A known owner on this agent, reachable via a channel identity.
  const store = await DbInternalStateStore.open();
  t.after(() => store.close());
  const ownerId = `usr-owner-${randomBytes(4).toString('hex')}`;
  const ownerChannelUserId = `owner-${randomBytes(4).toString('hex')}`;
  const now = new Date().toISOString();
  await store.users.upsert({ userId: ownerId, name: 'Owner', createdAt: now, updatedAt: now });
  await store.users.assignAgent({ agentId }, ownerId, 'owner', now);
  await store.users.linkIdentity({
    userId: ownerId, channel: 'web', channelUserId: ownerChannelUserId, createdAt: now,
  });

  // Turn 1 blocks until released, so the guest + owner turns queue behind it.
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const toolsPerCall: string[][] = [];
  let calls = 0;
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: async (_model, context) => {
      calls += 1;
      toolsPerCall.push(getCurrentTools(context.messages).map((tool) => tool.name));
      if (calls === 1) await firstGate;
      return createTextResponseStream(`reply ${calls}`);
    },
  });

  const sessionId = 'group:queued-caller-role';
  await runner.openSession({
    sessionId,
    source: { kind: 'channel', interactive: false, type: 'group' },
  });

  const guestSender = (id: string, name: string) =>
    ({ channel: 'web', channelUserId: `${id}-${randomBytes(4).toString('hex')}`, displayName: name });

  await runner.postMessage(sessionId, {
    messageId: 'q-1', text: 'first', mentioned: true, sender: guestSender('g-first', 'First'),
  });
  // Queued behind turn 1: a guest message, then an owner message.
  await runner.postMessage(sessionId, {
    messageId: 'q-2', text: 'guest asks', mentioned: true, sender: guestSender('g-second', 'Guest'),
  });
  await runner.postMessage(sessionId, {
    messageId: 'q-3',
    text: 'owner asks',
    mentioned: true,
    sender: { channel: 'web', channelUserId: ownerChannelUserId, displayName: 'Owner' },
  });

  releaseFirst();
  await runner.waitForSessionIdle(sessionId);

  assert.equal(toolsPerCall.length, 3, 'three turns ran');
  assert.ok(
    !toolsPerCall[1]!.includes('memory_add'),
    'queued guest turn must not run with the later owner toolset',
  );
  assert.ok(
    toolsPerCall[2]!.includes('memory_add'),
    'owner turn runs with the owner toolset',
  );
});

test('AgentRunner builds a turn caller from its own sender even when another post interleaves', async (t) => {
  const { workspace, security, agentId } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  const store = await DbInternalStateStore.open();
  t.after(() => store.close());
  const ownerId = `usr-owner-${randomBytes(4).toString('hex')}`;
  const ownerChannelUserId = `owner-${randomBytes(4).toString('hex')}`;
  const now = new Date().toISOString();
  await store.users.upsert({ userId: ownerId, name: 'Owner', createdAt: now, updatedAt: now });
  await store.users.assignAgent({ agentId }, ownerId, 'owner', now);
  await store.users.linkIdentity({
    userId: ownerId, channel: 'web', channelUserId: ownerChannelUserId, createdAt: now,
  });

  const toolsPerCall: string[][] = [];
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: async (_model, context) => {
      toolsPerCall.push(getCurrentTools(context.messages).map((tool) => tool.name));
      return createTextResponseStream('ok');
    },
  });

  const sessionId = 'group:interleaved-caller';
  await runner.openSession({
    sessionId,
    source: { kind: 'channel', interactive: false, type: 'group' },
  });

  // Hold the guest's post inside its first post-resolution await (after it
  // wrote its identity into the shared session.resolved* fields) while the
  // owner's post runs to completion and overwrites those fields.
  let releaseGuest!: () => void;
  const guestGate = new Promise<void>((resolve) => { releaseGuest = resolve; });
  let guestHeld!: () => void;
  const guestIsHeld = new Promise<void>((resolve) => { guestHeld = resolve; });
  const internals = runner as unknown as {
    persistSessionIndex: (s: { resolvedUserRole?: string }) => Promise<void>;
  };
  const persist = internals.persistSessionIndex.bind(runner);
  let gated = false;
  internals.persistSessionIndex = async (session) => {
    if (!gated && session.resolvedUserRole === 'guest') {
      gated = true;
      guestHeld();
      await guestGate;
    }
    return persist(session);
  };

  const guestPost = runner.postMessage(sessionId, {
    messageId: 'i-1',
    text: 'guest asks',
    mentioned: true,
    sender: { channel: 'web', channelUserId: `g-${randomBytes(4).toString('hex')}`, displayName: 'Guest' },
  });
  await guestIsHeld;
  await runner.postMessage(sessionId, {
    messageId: 'i-2',
    text: 'owner asks',
    mentioned: true,
    sender: { channel: 'web', channelUserId: ownerChannelUserId, displayName: 'Owner' },
  });
  releaseGuest();
  await guestPost;
  await runner.waitForSessionIdle(sessionId);

  // The owner's turn was queued first, the guest's second.
  assert.equal(toolsPerCall.length, 2, 'both turns ran');
  assert.ok(toolsPerCall[0]!.includes('memory_add'), 'owner turn has the owner toolset');
  assert.ok(
    !toolsPerCall[1]!.includes('memory_add'),
    'guest turn must not pick up the interleaved owner identity',
  );
});

const setupOwnerGroupSession = async (t: import('node:test').TestContext, sessionId: string) => {
  const { workspace, security, agentId } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  const store = await DbInternalStateStore.open();
  t.after(() => store.close());
  const ownerId = `usr-owner-${randomBytes(4).toString('hex')}`;
  const ownerChannelUserId = `owner-${randomBytes(4).toString('hex')}`;
  const now = new Date().toISOString();
  await store.users.upsert({ userId: ownerId, name: 'Owner', createdAt: now, updatedAt: now });
  await store.users.assignAgent({ agentId }, ownerId, 'owner', now);
  await store.users.linkIdentity({
    userId: ownerId, channel: 'telegram', channelUserId: ownerChannelUserId, createdAt: now,
  });

  const toolsPerCall: string[][] = [];
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: async (_model, context) => {
      toolsPerCall.push(getCurrentTools(context.messages).map((tool) => tool.name));
      return createTextResponseStream('ok');
    },
  });
  await runner.openSession({
    sessionId,
    source: { kind: 'channel', platform: 'telegram', interactive: false, type: 'group' },
  });

  // The owner speaks first, so the session's shared resolved* fields hold
  // the owner's identity when the next message arrives.
  await runner.postMessage(sessionId, {
    messageId: 'owner-1',
    text: 'owner asks',
    mentioned: true,
    sender: { channel: 'telegram', channelUserId: ownerChannelUserId, displayName: 'Owner' },
  });
  await runner.waitForSessionIdle(sessionId);
  assert.ok(toolsPerCall[0]!.includes('memory_add'), 'owner turn has the owner toolset');
  return { runner, security, store, toolsPerCall };
};

test('AgentRunner: a message without a sender never inherits the previous owner caller', async (t) => {
  const sessionId = 'group:no-sender-after-owner';
  const { runner, toolsPerCall } = await setupOwnerGroupSession(t, sessionId);

  await runner.postMessage(sessionId, { messageId: 'anon-1', text: 'who am i', mentioned: true });
  await runner.waitForSessionIdle(sessionId);

  assert.equal(toolsPerCall.length, 2, 'the no-sender turn ran');
  assert.ok(
    !toolsPerCall[1]!.includes('memory_add'),
    'a no-sender message runs as the session principal, not the last (owner) sender',
  );
});

test('AgentRunner: an unresolvable sender is rejected instead of inheriting the previous owner caller', async (t) => {
  const sessionId = 'group:unresolved-after-owner';
  const { runner, security, store, toolsPerCall } = await setupOwnerGroupSession(t, sessionId);

  // A globally-known user with no membership on this agent does not resolve
  // on a private agent (unknown senders are auto-created as guests instead).
  const strangerId = `usr-stranger-${randomBytes(4).toString('hex')}`;
  const strangerChannelUserId = `stranger-${randomBytes(4).toString('hex')}`;
  const now = new Date().toISOString();
  await store.users.upsert({ userId: strangerId, name: 'Stranger', createdAt: now, updatedAt: now });
  await store.users.linkIdentity({
    userId: strangerId, channel: 'telegram', channelUserId: strangerChannelUserId, createdAt: now,
  });
  (security as unknown as { getAccessLevel: () => string }).getAccessLevel = () => 'private';

  await assert.rejects(
    runner.postMessage(sessionId, {
      messageId: 'stranger-1',
      text: 'stranger asks',
      mentioned: true,
      sender: { channel: 'telegram', channelUserId: strangerChannelUserId },
    }),
    /not found/i,
  );
  await runner.waitForSessionIdle(sessionId);
  assert.equal(toolsPerCall.length, 1, 'no turn ran for the unresolved sender');
});

test('AgentRunner: a duplicate delivery during concurrent cold loads triggers exactly one turn', async (t) => {
  // Two deliveries of one messageId reach a runner that does not have the
  // session in memory (gateway restart / eviction). Both cold-load it at once;
  // they must share one RunnerSession, or each copy's private dedupe map lets
  // its delivery through and the message runs twice.
  const { workspace, security } = await createSecurityFixture(t, {
    secrets: { OPENROUTER_API_KEY: 'test-openrouter-key' },
  });
  await security.load();

  const sessionId = 'cli:cold-load-dedupe';
  const seeding = await AgentRunner.create({
    workspace,
    security,
    streamFn: async () => createTextResponseStream('unused'),
  });
  await seeding.openSession({ sessionId, source: { kind: 'cli', interactive: true } });

  let calls = 0;
  const runner = await AgentRunner.create({
    workspace,
    security,
    streamFn: async () => {
      calls += 1;
      return createTextResponseStream('reply');
    },
  });

  // Script the losing interleaving deterministically through store hooks:
  //  1. both deliveries' ensureSessionLoaded reads land together, so both see
  //     a cold session and both start opening it;
  //  2. the second open is held until the first delivery has already been
  //     posted (reached the persisted-log dedupe lookup) on its session;
  //  3. both dedupe lookups are held until both have run, so neither sees the
  //     other's entry in the log.
  // With separate RunnerSessions each delivery passes its own session's
  // in-flight claim and both run a turn. With opens of one id sharing a
  // single in-flight load, the second delivery reuses the first's session,
  // waits on its claim and never reaches the lookup (the holds then fall
  // through on a short timeout).
  const store = (runner as unknown as {
    store: {
      sessions: { get: (...args: unknown[]) => Promise<unknown> };
      messages: { findEntryIdByMessageId: (...args: unknown[]) => Promise<unknown> };
    };
  }).store;
  const deferred = () => {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
  };
  const hold = (p: Promise<void>) =>
    Promise.race([p, new Promise((resolve) => setTimeout(resolve, 300))]);
  const bothLoadReads = deferred();
  const firstLookup = deferred();
  const bothLookups = deferred();

  const realGet = store.sessions.get.bind(store.sessions);
  let gets = 0;
  store.sessions.get = async (...args: unknown[]) => {
    const n = ++gets;
    const result = await realGet(...args);
    if (n <= 2) {
      if (n === 2) bothLoadReads.resolve();
      await hold(bothLoadReads.promise);
    } else if (n === 4) {
      await hold(firstLookup.promise);
    }
    return result;
  };
  const realLookup = store.messages.findEntryIdByMessageId.bind(store.messages);
  let lookups = 0;
  store.messages.findEntryIdByMessageId = async (...args: unknown[]) => {
    const n = ++lookups;
    const result = await realLookup(...args);
    if (n === 1) firstLookup.resolve();
    if (n === 2) bothLookups.resolve();
    await hold(bothLookups.promise);
    return result;
  };

  const deliver = async () => {
    await runner.ensureSessionLoaded(sessionId);
    return runner.postMessage(sessionId, { messageId: 'cold-dup', text: 'buy 1 eth' });
  };
  const results = await Promise.all([deliver(), deliver()]);
  await runner.waitForSessionIdle(sessionId);

  assert.equal(
    results.filter((r) => r.triggered).length,
    1,
    'exactly one delivery triggers a turn',
  );
  assert.equal(calls, 1, 'the model ran once');
  const entries = await readSessionLog(runner, sessionId);
  assert.equal(entries.filter((e) => e.messageId === 'cold-dup').length, 1);
});

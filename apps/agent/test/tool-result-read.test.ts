import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AgentWorkspace } from '../src/core/index.js';
import {
  buildToolResultPreview,
  loadToolResult,
  toolResultPath,
  truncationNotice,
} from '../src/agent-runner/tool-result-persistence.js';
import {
  createToolResultReadTool,
  TOOL_RESULT_PAGE_DEFAULT_CHARS,
  TOOL_RESULT_PAGE_MAX_CHARS,
} from '../src/tools/tool-result.js';
import type { ToolContext } from '../src/tools/shared.js';

const makeWorkspace = (files: Record<string, string>): AgentWorkspace =>
  ({
    async readFile(relativePath: string): Promise<string> {
      const content = files[relativePath];
      if (content === undefined) throw new Error(`not found: ${relativePath}`);
      return content;
    },
    async writeFile(relativePath: string, content: string): Promise<void> {
      files[relativePath] = content;
    },
  }) as unknown as AgentWorkspace;

const textOf = (result: { content: Array<{ type: string; text?: string }> }): string =>
  result.content.map((item) => item.text ?? '').join('');

test('the offload preview points at tool_result_read, not a sandbox path', () => {
  const preview = buildToolResultPreview('call-9', 'x'.repeat(40_000))?.preview ?? '';
  assert.ok(preview.includes('tool_result_read'));
  assert.ok(preview.includes('call-9'));
  assert.ok(!preview.includes('read_file'));
  assert.match(truncationNotice('c', 100, 40), /showing ~40 of 100/);
});

test('loadToolResult reads the workspace first, then restores from the blob store', async () => {
  const files: Record<string, string> = { [toolResultPath('a')]: 'from-disk' };
  const workspace = makeWorkspace(files);
  const store = {
    get: async (_agentId: string, id: string) => (id === 'b' ? 'from-blob' : null),
    put: async () => {},
  } as never;

  assert.equal(await loadToolResult(workspace, 'a', { store, agentId: 'ag' }), 'from-disk');
  assert.equal(await loadToolResult(workspace, 'b', { store, agentId: 'ag' }), 'from-blob');
  assert.equal(files[toolResultPath('b')], 'from-blob', 'blob hit is restored to the workspace');
  assert.equal(await loadToolResult(workspace, 'missing', { store, agentId: 'ag' }), null);
  assert.equal(await loadToolResult(workspace, 'c'), null, 'no store → workspace only');
});

test('tool_result_read pages through the full text with a continuation footer', async () => {
  const full = Array.from({ length: 20_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join('');
  const tool = createToolResultReadTool({
    readToolResult: async (id: string) => (id === 'call-1' ? full : null),
  } as unknown as ToolContext);

  const first = textOf(await tool.execute('t1', { tool_call_id: 'call-1' }));
  assert.ok(first.startsWith(full.slice(0, TOOL_RESULT_PAGE_DEFAULT_CHARS)));
  assert.match(first, new RegExp(`continue with offset=${TOOL_RESULT_PAGE_DEFAULT_CHARS}`));

  const capped = textOf(await tool.execute('t2', { tool_call_id: 'call-1', offset: 0, limit: 100_000 }));
  assert.ok(capped.startsWith(full.slice(0, TOOL_RESULT_PAGE_MAX_CHARS)));
  assert.ok(!capped.includes(full.slice(0, TOOL_RESULT_PAGE_MAX_CHARS + 1)), 'limit is capped');

  const last = textOf(await tool.execute('t3', { tool_call_id: 'call-1', offset: 19_990 }));
  assert.ok(last.startsWith(full.slice(19_990)));
  assert.match(last, /end of output/);

  const past = textOf(await tool.execute('t4', { tool_call_id: 'call-1', offset: 50_000 }));
  assert.ok(!past.includes(full.slice(0, 10)));
});

test('tool_result_read rejects ids it cannot resolve', async () => {
  const tool = createToolResultReadTool({ readToolResult: async () => null } as unknown as ToolContext);
  await assert.rejects(() => tool.execute('t1', { tool_call_id: 'other-session-call' }));
});

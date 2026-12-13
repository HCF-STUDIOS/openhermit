import { Type, type Static } from 'typebox';
import { ValidationError } from '@openhermit/shared';

import {
  type PolicyAwareTool,
  type Toolset,
  type ToolContext,
  asTextContent,
} from './shared.js';

/**
 * Page size for `tool_result_read`. Kept below the runner's per-result inline
 * cap (`TOOL_RESULT_MAX_CHARS_CAP`, 8K chars) and the large-result offload
 * threshold, so a page is never itself truncated or re-offloaded.
 */
export const TOOL_RESULT_PAGE_DEFAULT_CHARS = 6_000;
export const TOOL_RESULT_PAGE_MAX_CHARS = 7_000;

const ToolResultReadParams = Type.Object({
  tool_call_id: Type.String({
    description: 'The id of the tool call whose full output you want (shown in the truncation notice).',
  }),
  offset: Type.Optional(Type.Number({
    description: 'Character offset to start reading from (default 0).',
  })),
  limit: Type.Optional(Type.Number({
    description: `Maximum characters to return (default ${TOOL_RESULT_PAGE_DEFAULT_CHARS}, max ${TOOL_RESULT_PAGE_MAX_CHARS}).`,
  })),
});

type ToolResultReadArgs = Static<typeof ToolResultReadParams>;

export const createToolResultReadTool = (
  context: ToolContext,
): PolicyAwareTool<typeof ToolResultReadParams> => ({
  // The output being read is the caller's own earlier tool result in this
  // session (the runner-side reader enforces that), so it carries no more
  // privilege than the original call already had.
  policy: { defaultGrants: [{ type: 'any' }] },
  name: 'tool_result_read',
  label: 'Read Full Tool Result',
  description:
    'Read the full text of an earlier tool result from THIS conversation that was truncated '
    + 'because it was too large. Pass the tool_call_id from the truncation notice and page '
    + 'through it with offset/limit (in characters).',
  parameters: ToolResultReadParams,
  execute: async (_toolCallId, args: ToolResultReadArgs) => {
    if (!context.readToolResult) {
      throw new ValidationError('tool_result_read is unavailable in this session.');
    }
    const fullText = await context.readToolResult(args.tool_call_id);
    if (fullText === null) {
      throw new ValidationError(
        `No stored output for tool call "${args.tool_call_id}" in this conversation.`,
      );
    }

    const offset = Math.max(0, Math.floor(args.offset ?? 0));
    const limit = Math.min(
      TOOL_RESULT_PAGE_MAX_CHARS,
      Math.max(1, Math.floor(args.limit ?? TOOL_RESULT_PAGE_DEFAULT_CHARS)),
    );
    const total = fullText.length;
    if (offset >= total) {
      return {
        content: asTextContent(`[offset ${offset} is past the end — total ${total} chars]`),
        details: { toolCallId: args.tool_call_id, offset, total, returned: 0 },
      };
    }

    const end = Math.min(total, offset + limit);
    const page = fullText.slice(offset, end);
    const footer = end < total
      ? `\n\n[chars ${offset}–${end} of ${total}; continue with offset=${end}]`
      : `\n\n[chars ${offset}–${end} of ${total}; end of output]`;

    return {
      content: asTextContent(page + footer),
      details: { toolCallId: args.tool_call_id, offset, end, total, returned: page.length },
    };
  },
});

const TOOL_RESULT_DESCRIPTION = `\
### Large Tool Output

Tool outputs over ~8K characters are shown as a head+tail preview with a truncation notice. Call \`tool_result_read\` with that call's \`tool_call_id\` to page through the full text.`;

export const createToolResultToolset = (context: ToolContext): Toolset => ({
  id: 'tool_result',
  description: TOOL_RESULT_DESCRIPTION,
  tools: [createToolResultReadTool(context)],
});

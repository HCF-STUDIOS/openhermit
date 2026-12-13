import type { StreamFn } from '@earendil-works/pi-agent-core';
import type { AssistantMessageEvent, Message } from '@earendil-works/pi-ai';
import { streamSimple } from '@earendil-works/pi-ai/compat';

import type { AgentEventBus } from '../events.js';

export interface ModelHookScope {
  bus: AgentEventBus;
  agentId: string;
  sessionId: string;
}

/**
 * Fire the plugin `model.before@v1` (transform) and `model.after@v1`
 * (listener) hooks around every provider call made through `base`.
 *
 * Subscribers are checked per call, so plugins registered after the agent
 * was built still see later turns; with none subscribed the call is a plain
 * pass-through. `model.after` fires once per call on the terminal `done` or
 * `error` event and never blocks the stream.
 */
export const withModelHooks = (base: StreamFn | undefined, scope: ModelHookScope): StreamFn => {
  const next = base ?? streamSimple;
  let turnIndex = 0;

  return (async (model, context, options) => {
    const index = turnIndex++;
    const { bus, agentId, sessionId } = scope;
    let effectiveContext = context;

    if (bus.hasSubscribers('model.before@v1')) {
      const payload = await bus.transform('model.before@v1', {
        agentId,
        sessionId,
        turnIndex: index,
        messages: [...context.messages],
      });
      if (payload.messages !== context.messages) {
        effectiveContext = { ...context, messages: payload.messages };
      }
    }

    const inner = await Promise.resolve(next(model, effectiveContext, options));
    if (!bus.hasSubscribers('model.after@v1')) {
      return inner;
    }

    const sent: Message[] = effectiveContext.messages;
    let fired = false;
    const fireAfter = (event: AssistantMessageEvent): void => {
      if (fired) return;
      const final = event.type === 'done' ? event.message : event.type === 'error' ? event.error : undefined;
      if (!final) return;
      fired = true;
      void bus
        .emit('model.after@v1', { agentId, sessionId, turnIndex: index, messages: [...sent, final] })
        .catch(() => undefined);
    };

    const iterate = async function* (): AsyncGenerator<AssistantMessageEvent> {
      for await (const event of inner) {
        fireAfter(event);
        yield event;
      }
    };

    return {
      [Symbol.asyncIterator]: () => iterate(),
      result: () => inner.result(),
    } as unknown as ReturnType<StreamFn>;
  }) as StreamFn;
};

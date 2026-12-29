/** Keeps an organization's usage limits on every model request. See gatewayLimit.service.ts. */
import type { GatewayLimit } from '@prisma/client';
import { logger } from '../../../../lib/logger';
import { recordBudgetBlock } from '../../../../observability/metrics';
import { hostedSpendProblem, limitsCovering, takeMinute, tokenProblem, type MinuteSlot, type UsedFor } from '../../../../services/gatewayLimit.service';
import { estimateMessagesTokens, estimateToolTokens } from '../context/tokens';
import { ModelBudgetError } from './errors';
import type { CompletionRequest, ModelClient, TokenUsage } from './types';

/** Longest a request waits for a free minute before the run stops and says why. */
const MAX_WAIT_MS = 10 * 60_000;

/** Wait, unless the run is cancelled first. */
function pause(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const stop = () => { clearTimeout(timer); reject(new Error('model request aborted')); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', stop); resolve(); }, ms);
    if (signal?.aborted) stop();
    else signal?.addEventListener('abort', stop, { once: true });
  });
}

export interface LimitDeps {
  readonly sleep?: typeof pause;
  readonly now?: () => number;
}

export function limitModelClient(base: ModelClient, who: UsedFor, opts: { hosted: boolean; priced: boolean }, deps: LimitDeps = {}): ModelClient {
  const { sleep = pause, now = Date.now } = deps;

  async function admit(req: CompletionRequest): Promise<MinuteSlot> {
    // Limits that cannot be read are not a reason to spend, so an error here ends the request.
    const limits: GatewayLimit[] = await limitsCovering(who);
    const problem = (opts.hosted ? await hostedSpendProblem(who, opts.priced, limits) : null) ?? await tokenProblem(limits);
    if (problem) {
      recordBudgetBlock();
      throw new ModelBudgetError(`${problem}.`, 'Usage limit: ');
    }
    const size = estimateMessagesTokens(req.messages) + estimateToolTokens(req.tools ?? []);
    const giveUp = now() + MAX_WAIT_MS;
    for (;;) {
      const slot = await takeMinute(limits, size, now());
      if (slot) return slot;
      if (now() >= giveUp) throw new ModelBudgetError('the limit per minute has been full for ten minutes.', 'Usage limit: ');
      // A little apart, so waiting requests do not all return at once.
      await sleep(60_000 - (now() % 60_000) + Math.random() * 2_000, req.signal);
    }
  }

  const settle = (slot: MinuteSlot, usage?: TokenUsage) => usage?.totalTokens
    ? slot.settle(usage.totalTokens).catch((err) => logger.warn({ err }, '[gateway] could not count the tokens of a request'))
    : undefined;

  return {
    model: base.model,
    limits: base.limits,
    providerKind: base.providerKind,
    async complete(req) {
      const slot = await admit(req);
      const res = await base.complete(req);
      await settle(slot, res.usage);
      return res;
    },
    async *stream(req) {
      const slot = await admit(req);
      let usage: TokenUsage | undefined;
      try {
        for await (const chunk of base.stream(req)) {
          if (chunk.usage) usage = chunk.usage;
          yield chunk;
        }
      } finally {
        await settle(slot, usage);
      }
    },
  };
}

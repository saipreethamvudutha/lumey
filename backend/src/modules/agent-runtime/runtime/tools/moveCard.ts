/**
 * `move_card`: the agent moves the card it is working on, and says why. Offered only when a person
 * allowed this agent to move cards. There is no way to name another card, and Done is not a choice:
 * a person decides that. The move itself is an injected callback, which checks the permission again.
 */
import { z } from 'zod';
import type { ToolDefinition } from './types';

export const MOVE_CARD_TOOL = 'move_card';
const MAX_MOVES_PER_RUN = 5;

const args = z.object({
  to: z.enum(['TODO', 'IN_PROGRESS', 'IN_REVIEW']),
  reason: z.string().trim().min(3).max(500),
});
export type MoveCardArgs = z.infer<typeof args>;

export function createMoveCardTool(move: (input: MoveCardArgs) => Promise<{ moved: true } | { moved: false; why: string }>): ToolDefinition<MoveCardArgs> {
  let calls = 0;
  return {
    name: MOVE_CARD_TOOL,
    description:
      'Move the card you are working on to another column, with a reason people will read. You rarely need this: the card already goes to In Progress when you start and to In Review when you finish. Use it when the board would otherwise be wrong, for example TODO when the work cannot be done yet. You cannot move a card to Done.',
    schema: args,
    mutates: true,
    async handler(input) {
      if (++calls > MAX_MOVES_PER_RUN) return { content: `Refused: you have already tried to move this card ${MAX_MOVES_PER_RUN} times in this run. Leave it where it is.` };
      const out = await move(input);
      return { content: out.moved ? `The card is now in ${input.to}.` : `The card was not moved: ${out.why}`, data: out };
    },
  };
}

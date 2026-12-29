import { z } from 'zod';

const ceiling = (max: number) => z.number().int().min(1).max(max).nullable();

/** Unknown fields are refused, so a new policy field is never writable here by accident. */
export const agentPolicySchema = z.object({
  body: z.object({
    enabled: z.boolean(),
    allowedTools: z.array(z.string().trim().min(1).max(200)).max(200).nullable(),
    maxRunTokens: ceiling(20_000_000),
    maxRunSteps: ceiling(1_000),
    maxDailyTokens: ceiling(100_000_000),
    subAgentMaxTokens: ceiling(20_000_000),
    subAgentMaxSteps: ceiling(1_000),
    model: z.string().trim().max(200).nullable(),
    modelTier: z.enum(['LOCAL', 'SELF_HOSTED', 'FRONTIER']).nullable(),
    canMoveCards: z.boolean(),
    autonomous: z.boolean(),
  }).partial().strict(),
});

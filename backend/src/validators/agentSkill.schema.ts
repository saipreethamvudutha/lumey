import { z } from 'zod';

// A skill's tool subset: a bounded list of tool names, or omitted for "all the
// agent's tools". Names are short identifiers (read_file, write_file, ...).
const toolList = z.array(z.string().min(1).max(64)).max(50).nullable().optional();

export const createSkillSchema = z.object({
  body: z.object({
    name: z.string().min(1).max(80),
    slug: z.string().min(1).max(60).regex(/^[a-z0-9-]+$/, 'slug must be kebab-case').optional(),
    description: z.string().max(300).nullable().optional(),
    persona: z.string().min(1).max(8_000),
    allowedTools: toolList,
    model: z.string().max(120).nullable().optional(),
    enabled: z.boolean().optional(),
  }),
});

export const updateSkillSchema = z.object({
  params: z.object({ id: z.string().uuid() }),
  body: z.object({
    name: z.string().min(1).max(80).optional(),
    description: z.string().max(300).nullable().optional(),
    persona: z.string().min(1).max(8_000).optional(),
    allowedTools: toolList,
    model: z.string().max(120).nullable().optional(),
    enabled: z.boolean().optional(),
  }),
});

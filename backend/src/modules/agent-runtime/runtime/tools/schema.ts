/**
 * Generate the model-facing JSON-Schema for a tool from its `zod` argument
 * schema, so a tool is declared exactly once. We cover the small, closed subset
 * our tools actually use (object · string · number · boolean · enum · array ·
 * optional/default wrappers) rather than pulling in a general converter — the
 * inputs are our own tool schemas, so the subset is fixed and fully tested.
 */
import { z } from 'zod';
import type { ModelTool, ToolDefinition } from './types';

function isOptional(schema: z.ZodType): boolean {
  return schema instanceof z.ZodOptional || schema instanceof z.ZodDefault;
}

export function zodToJsonSchema(schema: z.ZodType): Record<string, unknown> {
  let out: Record<string, unknown>;

  if (schema instanceof z.ZodObject) {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, value] of Object.entries(schema.shape as Record<string, z.ZodType>)) {
      properties[key] = zodToJsonSchema(value);
      if (!isOptional(value)) required.push(key);
    }
    out = { type: 'object', properties, additionalProperties: false };
    if (required.length) out.required = required;
  } else if (schema instanceof z.ZodString) {
    out = { type: 'string' };
  } else if (schema instanceof z.ZodNumber) {
    out = { type: 'number' };
  } else if (schema instanceof z.ZodBoolean) {
    out = { type: 'boolean' };
  } else if (schema instanceof z.ZodEnum) {
    out = { type: 'string', enum: [...schema.options] };
  } else if (schema instanceof z.ZodArray) {
    out = { type: 'array', items: zodToJsonSchema(schema.element as z.ZodType) };
  } else if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault) {
    out = zodToJsonSchema(schema.unwrap() as z.ZodType);
  } else {
    out = {}; // unknown → permissive (the zod schema still validates at runtime)
  }

  if (schema.description && out.description === undefined) out.description = schema.description;
  return out;
}

/** Advertise a tool to the model: name + description + generated JSON-Schema. */
export function toModelTool(tool: ToolDefinition): ModelTool {
  return { name: tool.name, description: tool.description, parameters: tool.parameters ?? zodToJsonSchema(tool.schema) };
}

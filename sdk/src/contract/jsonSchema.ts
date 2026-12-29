/**
 * The codegen seam — render the `zod` contract as JSON-Schema. This is the
 * artifact a Python (or any-language) generator consumes, so the cross-language
 * clients are produced from the *same* source the TypeScript client validates
 * against. Hand-written client code can never drift from the contract.
 *
 * Self-contained (no converter dependency): the contract uses a closed, known
 * subset of zod, so a small mapper is the right tradeoff and is fully tested.
 */
import { z } from 'zod';
import { CONTRACT } from './schemas';

function isOptional(schema: z.ZodType): boolean {
  return schema instanceof z.ZodOptional || schema instanceof z.ZodDefault;
}

/** Mark a schema nullable (OpenAPI-style) without losing its base shape. */
function withNullable(out: Record<string, unknown>): Record<string, unknown> {
  return { ...out, nullable: true };
}

export function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  let out: Record<string, unknown>;

  if (schema instanceof z.ZodObject) {
    const properties: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [key, value] of Object.entries(schema.shape as Record<string, z.ZodType>)) {
      properties[key] = toJsonSchema(value);
      if (!isOptional(value)) required.push(key);
    }
    out = { type: 'object', properties, additionalProperties: schema.def.catchall instanceof z.ZodUnknown };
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
    out = { type: 'array', items: toJsonSchema(schema.element as z.ZodType) };
  } else if (schema instanceof z.ZodNullable) {
    return withNullable(toJsonSchema(schema.unwrap() as z.ZodType));
  } else if (schema instanceof z.ZodOptional || schema instanceof z.ZodDefault) {
    out = toJsonSchema(schema.unwrap() as z.ZodType);
  } else {
    out = {}; // unknown → permissive (the zod schema still validates at runtime)
  }

  if (schema.description && out.description === undefined) out.description = schema.description;
  return out;
}

/** The whole contract as a `{ name → JSON-Schema }` map — the codegen input. */
export function contractJsonSchema(): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};
  for (const [name, schema] of Object.entries(CONTRACT)) {
    result[name] = toJsonSchema(schema as z.ZodType);
  }
  return result;
}

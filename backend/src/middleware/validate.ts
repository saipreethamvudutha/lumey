import { Request, Response, NextFunction } from 'express';
import type { z } from 'zod';

/** What a request schema may replace on the request. */
interface ParsedRequest {
  body?: unknown;
  query?: unknown;
  params?: unknown;
}

export function validate(schema: z.ZodType) {
  return (req: Request, _res: Response, next: NextFunction) => {
    const result = schema.safeParse({
      body: req.body,
      query: req.query,
      params: req.params,
    });

    if (!result.success) {
      return next(result.error);
    }

    const parsed = result.data as ParsedRequest;
    req.body = parsed.body ?? req.body;
    req.query = (parsed.query ?? req.query) as Request['query'];
    req.params = (parsed.params ?? req.params) as Request['params'];

    next();
  };
}

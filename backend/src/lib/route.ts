import type { NextFunction, Request, RequestHandler, Response } from 'express';

/** A handler that answers `{ success, data }` with what `fn` returns, and passes its errors on. */
export const reply = (fn: (req: Request) => Promise<unknown>, status = 200): RequestHandler => async (req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(status).json({ success: true, data: (await fn(req)) ?? null });
  } catch (err) {
    next(err);
  }
};

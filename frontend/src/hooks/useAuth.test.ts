import { describe, expect, it, vi } from 'vitest';
import { sessionRefused } from '@/api/client';
import { withPatience } from './useAuth';

const http = (status: number) => ({ response: { status } });

describe('withPatience', () => {
  it('keeps asking while the server is busy or away, and says so', async () => {
    const waited = vi.fn();
    const ask = vi.fn().mockRejectedValueOnce(new Error('Network Error')).mockRejectedValueOnce(http(429)).mockResolvedValue('in');
    expect(await withPatience(ask, [0, 0, 0], waited)).toBe('in');
    expect(waited).toHaveBeenCalledTimes(2);
  });
  it('takes a refusal at once', async () => {
    const ask = vi.fn().mockRejectedValue(http(401));
    await expect(withPatience(ask, [0, 0])).rejects.toEqual(http(401));
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

it('only a refusal ends a session', () => {
  expect([401, 403].map((s) => sessionRefused(http(s)))).toEqual([true, true]);
  expect([http(429), http(503), new Error('Network Error')].map(sessionRefused)).toEqual([false, false, false]);
});

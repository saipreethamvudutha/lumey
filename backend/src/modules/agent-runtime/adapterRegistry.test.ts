import './../../test/prismaMock';
import { describe, it, expect } from 'vitest';
import {
  getAdapter,
  listAdapters,
  registerAdapter,
  DEFAULT_ADAPTER_ID,
} from './adapterRegistry';
import { nativeAdapter } from './adapters/native';

describe('adapterRegistry', () => {
  it('resolves the built-in adapter and defaults to it', () => {
    expect(getAdapter('native')).toBe(nativeAdapter);
    expect(DEFAULT_ADAPTER_ID).toBe('native');
  });

  it('lists registered adapters', () => {
    // Nothing that only pretends to work may be reachable from the product.
    expect(listAdapters()).toEqual(['native']);
  });

  it('throws on an unknown adapter id', () => {
    expect(() => getAdapter('nope')).toThrow(/unknown runtime adapter/);
  });

  it('throws on a duplicate registration', () => {
    expect(() => registerAdapter(nativeAdapter)).toThrow(/duplicate adapter id/);
  });
});

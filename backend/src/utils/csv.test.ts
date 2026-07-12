import { describe, it, expect } from 'vitest';
import { parseCsv } from './csv';

describe('parseCsv', () => {
  it('parses a simple header + rows', () => {
    expect(parseCsv('a,b,c\n1,2,3\n4,5,6')).toEqual([
      ['a', 'b', 'c'],
      ['1', '2', '3'],
      ['4', '5', '6'],
    ]);
  });

  it('honours quoted fields containing commas', () => {
    expect(parseCsv('title,notes\nShip it,"a, b, c"')).toEqual([
      ['title', 'notes'],
      ['Ship it', 'a, b, c'],
    ]);
  });

  it('unescapes doubled quotes inside a quoted field', () => {
    expect(parseCsv('x\n"she said ""hi"""')).toEqual([['x'], ['she said "hi"']]);
  });

  it('allows newlines inside a quoted field', () => {
    expect(parseCsv('x\n"line1\nline2"')).toEqual([['x'], ['line1\nline2']]);
  });

  it('handles CRLF and a trailing newline without a phantom row', () => {
    expect(parseCsv('a,b\r\n1,2\r\n')).toEqual([['a', 'b'], ['1', '2']]);
  });

  it('drops fully-blank rows but keeps rows with any content', () => {
    expect(parseCsv('a,b\n\n1,\n,,')).toEqual([['a', 'b'], ['1', '']]);
  });

  it('preserves empty trailing cells', () => {
    expect(parseCsv('a,b,c\n1,,')).toEqual([['a', 'b', 'c'], ['1', '', '']]);
  });
});

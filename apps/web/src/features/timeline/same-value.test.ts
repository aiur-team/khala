import { describe, expect, it } from 'vitest';
import { sameList, sameValue } from './same-value';

describe('sameValue', () => {
  it('compares plain data structurally and functions by identity', () => {
    const open = () => undefined;
    expect(sameValue({ a: 1, b: [1, { c: 'x' }], open }, { a: 1, b: [1, { c: 'x' }], open })).toBe(true);
    expect(sameValue({ a: 1, b: [1, { c: 'x' }] }, { a: 1, b: [1, { c: 'y' }] })).toBe(false);
    expect(sameValue({ open }, { open: () => undefined })).toBe(false);
    expect(sameValue({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(sameValue([1], { 0: 1 })).toBe(false);
  });

  it('stops at the given depth', () => {
    expect(sameValue({ nested: { a: 1 } }, { nested: { a: 1 } }, 1)).toBe(false);
    expect(sameValue({ nested: { a: 1 } }, { nested: { a: 1 } }, 2)).toBe(true);
  });
});

describe('sameList', () => {
  it('keeps the previous list only when every element is the same object', () => {
    const one = { id: 1 };
    const previous = [one];
    expect(sameList(previous, [one])).toBe(previous);
    expect(sameList(previous, [{ id: 1 }])).not.toBe(previous);
    expect(sameList(undefined, [one])).toEqual([one]);
  });
});

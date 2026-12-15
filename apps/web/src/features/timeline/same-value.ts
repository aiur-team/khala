/** Structural equality of plain data, `depth` levels down; functions and other references compare by identity. */
export function sameValue(a: unknown, b: unknown, depth = 8): boolean {
  if (Object.is(a, b)) return true;
  if (depth === 0 || typeof a !== 'object' || typeof b !== 'object' || a === null || b === null || Array.isArray(a) !== Array.isArray(b)) return false;
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  return keys.length === Object.keys(right).length && keys.every(key => Object.hasOwn(right, key) && sameValue(left[key], right[key], depth - 1));
}

/** `previous` when it holds the same elements as `next`, so an unchanged list keeps its identity. */
export function sameList<T>(previous: readonly T[] | undefined, next: readonly T[]): readonly T[] {
  return previous && previous.length === next.length && previous.every((value, index) => value === next[index]) ? previous : next;
}

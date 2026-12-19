// @openuidev/lang-core's Min and Max built-ins take one `numbers: number[]`
// argument. A model sometimes writes them like JavaScript's Math.max(a, b),
// which silently drops the second number and returns 0. Rewriting only a
// closed, two-argument positional call keeps the array form (and malformed
// calls with another arity) untouched while making the common numeric pair
// behave as written. Strings and comments are copied verbatim.

const AGGREGATES = new Set(['Min', 'Max']);
const MAX_SOURCE_LENGTH = 200_000;
const MAX_NESTING = 32;

function skipString(source: string, start: number): number {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === '\\') {
      index += 2;
      continue;
    }
    if (source[index] === quote) return index + 1;
    index++;
  }
  return source.length;
}

function skipComment(source: string, start: number): number {
  const lineEnd = source.indexOf('\n', start);
  return lineEnd === -1 ? source.length : lineEnd;
}

const startsComment = (source: string, index: number) =>
  source[index] === '#' || (source[index] === '/' && source[index + 1] === '/');

function closingParen(source: string, open: number): number {
  let depth = 0;
  let index = open;
  while (index < source.length) {
    const character = source[index];
    if (character === '"' || character === "'") {
      index = skipString(source, index);
      continue;
    }
    if (startsComment(source, index)) {
      index = skipComment(source, index);
      continue;
    }
    if (character === '(') depth++;
    else if (character === ')' && --depth === 0) return index;
    index++;
  }
  return -1;
}

function topLevelArguments(inner: string): string[] {
  const args: string[] = [];
  let depth = 0;
  let start = 0;
  let index = 0;
  while (index < inner.length) {
    const character = inner[index];
    if (character === '"' || character === "'") {
      index = skipString(inner, index);
      continue;
    }
    if (startsComment(inner, index)) {
      index = skipComment(inner, index);
      continue;
    }
    if (character === '(' || character === '[' || character === '{') depth++;
    else if (character === ')' || character === ']' || character === '}') depth = Math.max(0, depth - 1);
    else if (character === ',' && depth === 0) {
      args.push(inner.slice(start, index));
      start = index + 1;
    }
    index++;
  }
  args.push(inner.slice(start));
  return args;
}

function rewrite(source: string, depth: number): string {
  if (depth > MAX_NESTING) return source;
  let output = '';
  let index = 0;
  while (index < source.length) {
    const character = source[index];
    if (character === '"' || character === "'") {
      const end = skipString(source, index);
      output += source.slice(index, end);
      index = end;
      continue;
    }
    if (startsComment(source, index)) {
      const end = skipComment(source, index);
      output += source.slice(index, end);
      index = end;
      continue;
    }
    if (character === '@') {
      const name = /^[A-Za-z_][A-Za-z0-9_]*/.exec(source.slice(index + 1))?.[0];
      if (name) {
        let open = index + 1 + name.length;
        while (source[open] === ' ' || source[open] === '\t' || source[open] === '\r') open++;
        if (AGGREGATES.has(name) && source[open] === '(') {
          const close = closingParen(source, open);
          if (close !== -1) {
            const inner = rewrite(source.slice(open + 1, close), depth + 1);
            const args = topLevelArguments(inner);
            // Only two scalar-looking positional arguments are retried as a pair;
            // an existing array/object argument, empty/missing argument, or a
            // different arity keeps its original meaning and diagnostics.
            const pair = args.length === 2 && args.every(arg => {
              const value = arg.trim();
              return value.length > 0 && value[0] !== '[' && value[0] !== '{';
            });
            output += source.slice(index, open + 1) + (pair ? '[' : '') + inner + (pair ? ']' : '') + ')';
            index = close + 1;
            continue;
          }
          // An open call is still streaming or malformed; leave the rest as-is
          // instead of rescanning to the end for every nested call.
          output += source.slice(index);
          break;
        }
        output += source.slice(index, index + 1 + name.length);
        index += 1 + name.length;
        continue;
      }
    }
    output += character;
    index++;
  }
  return output;
}

/** Make `@Min(a, b)` / `@Max(a, b)` mean `@Min([a, b])` / `@Max([a, b])`. */
export function normalizeTwoArgMinMax(source: string): string {
  if (source.length > MAX_SOURCE_LENGTH) return source;
  return rewrite(source, 0);
}

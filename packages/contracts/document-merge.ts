import {diffArrays} from 'diff';

// Half-open ranges in the common revision. An insertion occupies a gap, not either adjacent line.
type Change = {from: number; to: number; lines: string[]};

function changes(base: string[], text: string): Change[] {
  const next = text.split('\n');
  let start = 0, end = base.length, last = next.length;
  while (start < end && start < last && base[start] === next[start]) start++;
  while (end > start && last > start && base[end - 1] === next[last - 1]) { end--; last--; }
  const result: Change[] = [];
  function add(from: number, to: number, lines: string[]) {
    // Adjacent line edits can still be resolved independently, even if the diff grouped them.
    if (to - from === lines.length) {
      lines.forEach((line, i) => {
        if (line !== base[from + i]) result.push({from: from + i, to: from + i + 1, lines: [line]});
      });
    } else result.push({from, to, lines});
  }
  // Bound quadratic diff work for wholesale rewrites. Keep both unchanged ends as anchors.
  const parts = diffArrays(base.slice(start, end), next.slice(start, last), {maxEditLength: 2048});
  if (!parts) add(start, end, next.slice(start, last));
  else {
    let at = start;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.removed) {
        const lines = parts[i + 1]?.added ? parts[++i].value : [];
        add(at, at + part.count, lines);
      } else if (part.added) add(at, at, part.value);
      if (!part.added) at += part.count;
    }
  }
  return result;
}

function before(a: Change, b: Change) {
  return a.to < b.from || (a.to === b.from && (a.from !== a.to || b.from !== b.to));
}

// The editor and the server use the same merge when a save races another edit.
// A conflict rejects the entire proposal unless a human is superseding a model edit.
export function mergeText(base: string, current: string, incoming: string, preferIncoming: boolean): string | undefined {
  if (incoming === base || incoming === current) return current;
  if (current === base) return incoming;
  const lines = base.split('\n');
  const left = changes(lines, current), right = changes(lines, incoming);
  const output: string[] = [];
  let at = 0, i = 0, j = 0;
  function apply(change: Change) {
    while (at < change.from) output.push(lines[at++]);
    for (const line of change.lines) output.push(line);
    at = change.to;
  }
  while (i < left.length || j < right.length) {
    const a = left[i], b = right[j];
    if (!b || (a && before(a, b))) apply(left[i++]);
    else if (!a || before(b, a)) apply(right[j++]);
    else {
      if (!preferIncoming && !(a.from === b.from && a.to === b.to && a.lines.length === b.lines.length &&
          a.lines.every((line, k) => line === b.lines[k]))) return undefined;
      i++; // Keep the incoming change, dropping only the overlapping change from the head.
    }
  }
  while (at < lines.length) output.push(lines[at++]);
  return output.join('\n');
}

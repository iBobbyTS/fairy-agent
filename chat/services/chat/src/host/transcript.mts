export type TranscriptCursor = { before: number } | { after: number } | { message: number } | { boundary: number };

const turnsPerPage = 24;

function lowerBound<T>(items: readonly T[], predicate: (item: T) => boolean) {
  let lower = 0;
  let upper = items.length;
  while (lower < upper) {
    const middle = Math.floor((lower + upper) / 2);
    if (predicate(items[middle])) upper = middle;
    else lower = middle + 1;
  }
  return lower;
}

// A hidden Continue turn stays with the user prompt and answer that it extends.
export function transcriptPage<Row extends { id: number }>(rows: readonly Row[], starts: readonly number[], cursor?: TranscriptCursor) {
  let end = starts.length;
  let start = Math.max(0, end - turnsPerPage);
  if (cursor) {
    if ('before' in cursor) {
      end = lowerBound(starts, item => item >= cursor.before);
      start = Math.max(0, end - turnsPerPage);
    } else if ('after' in cursor) {
      start = lowerBound(starts, item => item >= cursor.after);
      end = Math.min(starts.length, start + turnsPerPage);
    } else {
      const index = 'message' in cursor
        ? Math.max(0, lowerBound(starts, item => item > cursor.message) - 1)
        : lowerBound(starts, item => item >= cursor.boundary);
      if (index < start) {
        start = Math.max(0, index - Math.floor(turnsPerPage / 2));
        end = Math.min(starts.length, start + turnsPerPage);
      }
    }
  }
  const from = start === 0 ? 0 : start === starts.length ? rows.length : lowerBound(rows, row => row.id >= starts[start]);
  const to = end === starts.length ? rows.length : lowerBound(rows, row => row.id >= starts[end]);
  return {
    rows: rows.slice(from, to),
    before: start === 0 ? null : starts[start] ?? null,
    after: end === starts.length ? null : starts[end],
  };
}

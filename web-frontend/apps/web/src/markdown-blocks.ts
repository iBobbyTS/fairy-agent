import {Parser, marked} from 'marked';

// A document is edited a block at a time. The block that was clicked shows its Markdown while every other block stays
// rendered, so each block knows where it is in the source, where typing in it begins, and how it is replaced.

interface Token {
  type: string;
  raw: string;
  items?: Token[];
  tokens?: Token[];
}

export interface MarkdownBlock {
  /** The source of the block, exactly as it stands in the document. */
  raw: string;
  /** The block as Markdown renders it on its own. It is not safe for a page until it is sanitized. */
  html: string;
  /** Where the block begins and ends in the document. */
  start: number;
  end: number;
  /** The line ends that end the block. They separate it from what follows and are not edited. */
  trailing: string;
  token: Token;
}

export type BlockAim = {
  /** The item that was clicked in a list, counted from its outermost list inward. */
  item?: number[];
  /** The row of a table that was clicked. Its header is the first row. */
  row?: number;
  /** The child of a quotation that was clicked. */
  inner?: number;
};

// Definitions of links are read with the blocks that use them, but have nothing to show or to edit.
const shown = (token: Token) => token.type !== 'space' && token.type !== 'def';
const firstLine = (token: Token) => token.raw.split('\n')[0].trim();
// A list item begins with its marker and, for a task, its box.
const marker = (text: string) => /^\s*(?:[-*+]|\d{1,9}[.)])(?:\s+|$)(?:\[[ xX]\]\s+)?/.exec(text)?.[0].length ?? 0;
// How much of a block precedes what was written in it.
function lead(token: Token): number {
  const raw = token.raw;
  switch (token.type) {
    case 'heading': return /^ {0,3}#{1,6}(?:[ \t]+|(?=\r?\n)|$)/.exec(raw)?.[0].length ?? 0;
    case 'code': return /^ {0,3}(?:`{3,}|~{3,})[^\n]*\r?\n/.exec(raw)?.[0].length ?? /^[ \t]*/.exec(raw)![0].length;
    case 'table': return /^\s*\|?\s*/.exec(raw)?.[0].length ?? 0;
    default: return /^[ \t]*/.exec(raw)![0].length;
  }
}

// The lexer rewrites the indentation of a nested list, so an item is found by the text of its first line inside the
// item that contains it.
function listCaret(scope: string, items: Token[], path: number[]): number {
  let caret = 0;
  let cursor = 0;
  path.forEach((index, depth) => {
    const entry = items[index];
    if (!entry) return;
    const at = scope.indexOf(firstLine(entry), cursor);
    if (at < 0) return;
    caret += at;
    if (depth === path.length - 1) {
      caret += marker(scope.slice(at));
      return;
    }
    const nested = entry.tokens?.find(token => token.type === 'list');
    if (!nested?.items) return;
    scope = scope.slice(at);
    items = nested.items;
    // A nested list begins on a line of its own.
    cursor = scope.indexOf('\n') + 1;
  });
  return caret;
}

function blockCaret(block: MarkdownBlock, aim: BlockAim = {}): number {
  const raw = block.raw;
  const token = block.token;
  // Where the source of a child of the block begins.
  const child = (entry: Token | undefined) => {
    const at = entry ? raw.indexOf(firstLine(entry)) : -1;
    return at < 0 || !entry ? 0 : at + lead(entry);
  };
  const children = (token.tokens ?? []).filter(shown);
  switch (token.type) {
    case 'list': return aim.item ? listCaret(raw, token.items ?? [], aim.item) : 0;
    case 'blockquote': {
      if (aim.item) {
        const list = children.find(entry => entry.type === 'list');
        if (!list?.items) return 0;
        const at = raw.indexOf(firstLine(list.items[0]));
        return at < 0 ? 0 : at + listCaret(raw.slice(at), list.items, aim.item);
      }
      return aim.inner === undefined ? /^ {0,3}>[ \t]?/.exec(raw)?.[0].length ?? 0 : child(children[aim.inner]);
    }
    case 'table': {
      const lines = raw.split('\n');
      const row = Math.max(0, Math.min(aim.row ?? 0, lines.length - 1));
      return lines.slice(0, row).reduce((offset, line) => offset + line.length + 1, 0) + lead({...token, raw: lines[row]});
    }
    default: return lead(token);
  }
}

/** Where typing begins in the block that is edited, for what was clicked in it. */
export function caretOf(block: MarkdownBlock, aim: BlockAim = {}): number {
  return Math.min(blockCaret(block, aim), block.raw.length - block.trailing.length);
}

/** The blocks of a document in reading order. */
export function markdownBlocks(markdown: string): MarkdownBlock[] {
  const parser = new Parser({...marked.options, renderer: undefined});
  const blocks: MarkdownBlock[] = [];
  let start = 0;
  for (const token of marked.lexer(markdown) as unknown as Token[]) {
    // The source of a block is verbatim. Should the lexer ever rework it, the block is placed by looking for it.
    const at = markdown.startsWith(token.raw, start) ? start : markdown.indexOf(token.raw, start);
    start = at + token.raw.length;
    if (at < 0 || !shown(token)) continue;
    blocks.push({
      raw: token.raw, html: parser.parse([token as unknown as Parameters<Parser['parse']>[0][number]]),
      start: at, end: start, trailing: /\n+$/.exec(token.raw)?.[0] ?? '', token,
    });
  }
  return blocks;
}

/** The document with a block replaced by what was written in it. A block that was emptied leaves the document. */
export function replaceBlock(
  markdown: string, block: Pick<MarkdownBlock, 'start' | 'end' | 'trailing'>, draft: string,
): string {
  // A block that is left as it was found leaves the document as it was.
  if (draft.trim() && markdown.slice(block.start, block.end) === draft + block.trailing) return markdown;
  const before = markdown.slice(0, block.start);
  const after = markdown.slice(block.end);
  if (draft.trim()) {
    // The line ends of a block separate it from what follows it. A block that is written where there was none
    // begins on a paragraph of its own.
    const gap = block.start === block.end && before && !/\n\n$/.test(before) ? '\n\n' : '';
    return before + gap + draft.replace(/\n+$/, '') + (after.trim() ? block.trailing : '') + after;
  }
  // The neighbours of a block that leaves keep one blank line between them, wherever the block stood.
  if (!after.trim()) return before.replace(/\n+$/, '');
  if (!before.trim()) return after.replace(/^\n+/, '');
  return before.replace(/\n{2,}$/, '\n\n') + after.replace(/^\n+/, '');
}

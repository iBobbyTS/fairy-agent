export interface SearchTarget {
  messageId: number;
  keyword: string;
}

const paragraphSelector = 'p, li, h1, h2, h3, h4, h5, h6, pre, td, th, blockquote, .ac-markdown-text';

function rangeFor(nodes: Text[], start: number, end: number) {
  const range = document.createRange();
  let offset = 0;
  let started = false;
  for (const node of nodes) {
    const next = offset + node.length;
    if (!started && start < next) {
      range.setStart(node, start - offset);
      started = true;
    }
    if (started && end <= next) {
      range.setEnd(node, end - offset);
      return range;
    }
    offset = next;
  }
  return range;
}

function matchingParagraph(message: HTMLElement, keyword: string) {
  const pattern = new RegExp(keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'giu');
  // Match rendered text across inline elements without changing the Markdown or links.
  const walker = document.createTreeWalker(message, NodeFilter.SHOW_TEXT);
  const blocks: { element: Element; nodes: Text[] }[] = [];
  for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null) {
    const parent = node.parentElement;
    if (!parent?.closest('.ac-user-text, .ac-prose') || parent.closest('.ac-code-bar, math')) continue;
    const element = parent.closest(paragraphSelector);
    if (!element) continue;
    const previous = blocks.at(-1);
    if (previous?.element === element) previous.nodes.push(node);
    else blocks.push({ element, nodes: [node] });
  }
  for (const { element, nodes } of blocks) {
    const text = nodes.map(node => node.data).join('');
    const first = text.matchAll(pattern).next().value;
    if (!first) continue;
    const end = first.index + first[0].length;
    const separator = element.matches('pre') ? /\r?\n/g
      : element.matches('.ac-user-text') ? /\r?\n[ \t]*\r?\n/g : /$^/g;
    let start = 0;
    let stop = text.length;
    for (const match of text.matchAll(separator)) {
      if (match.index >= end) {
        stop = match.index;
        break;
      }
      if (match.index + match[0].length <= first.index) start = match.index + match[0].length;
    }
    const paragraph = rangeFor(nodes, start, stop);
    const keywords = [...text.slice(start, stop).matchAll(pattern)]
      .map(match => rangeFor(nodes, start + match.index, start + match.index + match[0].length));
    return { element, paragraph, keywords };
  }
}

export function highlightSearchTarget(message: HTMLElement, keyword: string) {
  const match = keyword && matchingParagraph(message, keyword);
  if (!match) return { top: message.getBoundingClientRect().top, clear() {} };
  const { element, paragraph, keywords } = match;
  const word = keywords[0];
  const registry = globalThis.CSS?.highlights;
  const hasRanges = registry && typeof Highlight === 'function';
  const block = !hasRanges || !element.matches('.ac-user-text, pre');
  if (block) element.classList.add('ac-search-paragraph-hit');
  if (hasRanges) {
    if (!block) registry.set('ac-search-passage', new Highlight(paragraph));
    registry.set('ac-search-keyword', new Highlight(...keywords));
  }
  if (element instanceof HTMLElement && element.matches('pre')) {
    const wordLeft = word.getBoundingClientRect().left;
    const bounds = element.getBoundingClientRect();
    if (wordLeft < bounds.left || wordLeft >= bounds.right) element.scrollLeft += wordLeft - bounds.left - 16;
  }
  return {
    top: word.getBoundingClientRect().top,
    clear() {
      if (block) element.classList.remove('ac-search-paragraph-hit');
      registry?.delete('ac-search-passage');
      registry?.delete('ac-search-keyword');
    },
  };
}

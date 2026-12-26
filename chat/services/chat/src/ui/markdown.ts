import DOMPurify from 'dompurify';
import hljs from 'highlight.js/lib/common';
import katex from 'katex';
import { Marked, type Token, type Tokens, type TokenizerAndRendererExtension } from 'marked';
import { type ArtifactDirective, closedFence, parseArtifactDirective } from './artifact-directive';
import { appendTableControls } from './table-controls';
import 'katex/dist/katex.min.css';

type Section = { code: string; language: string; html: string } | { html: string } | { artifact: ArtifactDirective } | { app: string };

const blockMath = /^ {0,3}(?:\$\$(?!\$)([\s\S]+?)(?<!\\)\$\$|\\\[([\s\S]+?)(?<!\\)\\\])[ \t]*(?:\n|$)/m;
const inlineMath = /^(?:\$(?![\s$])((?:\\[^\n]|[^\\\n$])+?)(?<!\s)\$(?![\d$])|\\\(((?:\\[^\n]|[^\\\n])+?)\\\))/;

function escapeText(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
}

function mathExtension(level: 'inline' | 'block', pattern: RegExp): TokenizerAndRendererExtension {
  const name = level === 'block' ? 'displayMath' : 'inlineMath';
  return {
    name,
    level,
    start(src) {
      return level === 'block' ? blockMath.exec(src)?.index : src.search(/\$|\\\(/);
    },
    tokenizer(src) {
      const match = pattern.exec(src);
      if (match?.index !== 0) return;
      const formula = (match[1] ?? match[2]).trim();
      if (formula) return { type: name, raw: match[0], text: formula };
    },
    renderer(token) {
      const mode = level === 'block' ? 'display' : 'inline';
      return `<span class="ac-math-${mode}">${escapeText(token.text)}</span>`;
    },
  };
}

function formatCode({ text, lang }: Tokens.Code) {
  const language = lang?.match(/^[\w+.-]+/)?.[0] || 'Code';
  const html = hljs.getLanguage(language)
    ? hljs.highlight(text, { language, ignoreIllegals: true }).value
    : escapeText(text);
  return { code: text, language, html };
}

const markdown = new Marked({
  gfm: true,
  extensions: [mathExtension('block', blockMath), mathExtension('inline', inlineMath)],
  renderer: {
    html: () => '',
    code: token => `<pre><code>${formatCode(token).html}</code></pre>`,
    link(token) {
      // A sandbox path names a file inside the execution sandbox, not a browser-fetchable attachment.
      // Keep the readable label; the basename can differ from delivered cards and several revisions
      // can share a display name, so do not guess a card destination either.
      if (/^sandbox:/i.test(token.href)) return this.parser.parseInline(token.tokens);
      return false;
    },
  },
});

function renderText(tokens: Token[]) {
  const body = DOMPurify.sanitize(markdown.parser(tokens), {
    ALLOWED_TAGS: ['a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'hr', 'img', 'input', 'li', 'ol', 'p', 'pre', 'span', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'],
    ALLOWED_ATTR: ['href', 'src', 'alt', 'title', 'class', 'type', 'checked', 'disabled', 'start', 'align'],
    ALLOW_ARIA_ATTR: false,
    ALLOW_DATA_ATTR: false,
    RETURN_DOM: true,
  }) as HTMLElement;
  for (const image of body.querySelectorAll('img')) {
    image.loading = 'lazy';
    image.referrerPolicy = 'no-referrer';
  }
  for (const table of body.querySelectorAll('table')) {
    const wrapper = document.createElement('div');
    wrapper.className = 'ac-table-export';
    const scroll = document.createElement('div');
    scroll.className = 'ac-table-scroll';
    table.replaceWith(wrapper);
    scroll.append(table);
    wrapper.append(scroll);
    appendTableControls(wrapper);
  }
  // Only Marked's math tokens can create these slots. Keep KaTeX markup outside the Markdown allowlist.
  for (const slot of body.querySelectorAll<HTMLElement>('.ac-math-inline, .ac-math-display')) {
    katex.render(slot.textContent ?? '', slot, {
      displayMode: slot.classList.contains('ac-math-display'),
      throwOnError: false,
      trust: false,
      maxSize: 20,
    });
  }
  return body.innerHTML;
}

export function formatMarkdown(source: string, apps = false): Section[] {
  const sections: Section[] = [];
  let buffer: Token[] = [];
  for (const token of markdown.lexer(source)) {
    if (token.type === 'code') {
      if (buffer.length) sections.push({ html: renderText(buffer) });
      buffer = [];
      const code = token as Tokens.Code;
      if (code.lang?.trim() === 'artifact') {
        // Only a finished block with an ID becomes a card; a streaming or incomplete one shows nothing.
        const artifact = closedFence(code.raw) ? parseArtifactDirective(code.text) : undefined;
        if (artifact) sections.push({ artifact });
      } else if (apps && code.lang?.trim() === 'fairy-app-v1' && closedFence(code.raw) && code.text.trim()) {
        sections.push({ app: code.text });
      } else {
        sections.push(formatCode(code));
      }
    } else {
      buffer.push(token);
    }
  }
  if (buffer.length) sections.push({ html: renderText(buffer) });
  return sections;
}

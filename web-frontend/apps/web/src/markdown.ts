import DOMPurify from 'dompurify';
import {Marked} from 'marked';

// Only what Markdown itself produces is kept. Everything else that reaches the sanitizer is removed.
const allowedTags = ['a', 'blockquote', 'br', 'code', 'del', 'em', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'hr', 'img', 'input',
  'li', 'ol', 'p', 'pre', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'];
const allowedAttributes = ['href', 'title', 'type', 'checked', 'disabled', 'start', 'align', 'target', 'rel',
  'src', 'alt', 'referrerpolicy'];

const escapeHtml = (value: string) => value
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
// A link that leaves the app opens a new tab, because a phone has no way back into it.
const outsideApp = ' target="_blank" rel="noopener noreferrer"';
const linkTarget = (href: string) => href.startsWith('#') || href.startsWith('/#') ? '' : outsideApp;
// The portal's security policy loads images from HTTPS sources only. Another address stays a link.
const loadable = (href: string) => !/^[a-z][a-z0-9+.-]*:/i.test(href) || /^https:/i.test(href);

const markdown = new Marked({
  gfm: true,
  // A reply kept its line breaks while it was shown as plain text; Markdown would join them.
  breaks: true,
  renderer: {
    link({href, title, tokens}) {
      const label = this.parser.parseInline(tokens);
      // An empty address would reload the app, so it stays text.
      return href ? `<a href="${escapeHtml(href)}"${title ? ` title="${escapeHtml(title)}"` : ''}${linkTarget(href)}>${label}</a>` : label;
    },
    image({href, text}) {
      const label = escapeHtml(text);
      if (!href) return label;
      const source = escapeHtml(href);
      // The image is requested without the portal's address and opens full size in a new tab.
      return loadable(href)
        ? `<a href="${source}"${linkTarget(href)}><img src="${source}" alt="${label}" referrerpolicy="no-referrer"></a>`
        : `<a href="${source}"${linkTarget(href)}>${label || source}</a>`;
    },
  },
});

/** Markdown as HTML. It is not safe for a page until `renderMarkdown` has removed what Markdown did not produce. */
export function markdownHtml(source: string): string {
  return markdown.parse(source, {async: false});
}

export function renderMarkdown(source: string): string {
  return DOMPurify.sanitize(markdownHtml(source), {
    ALLOWED_TAGS: allowedTags, ALLOWED_ATTR: allowedAttributes, ALLOW_ARIA_ATTR: false, ALLOW_DATA_ATTR: false,
  });
}

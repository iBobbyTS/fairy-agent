import type { SessionEvent } from '../../../../packages/runtime/session.mjs';
import { defineTool } from '../../../../packages/runtime/tools.mjs';

export const PUBLISH_PART = 'publish_answer_part';
const kind = 'chat-answer-part';

function validPart(text: string) {
  return text.trim().length > 0 && text.length <= 12000 && !/^ {0,3}(?:`{3,}|~{3,})openui-v1\b/im.test(text);
}

export const publishAnswerPart = defineTool({
  name: PUBLISH_PART,
  description: 'For mixed requests, publish an independently useful portion before other work only if it needs no verification. For a single lookup or version-sensitive fix, check first. This becomes the opening of the final answer, not a separate introduction or outline.',
  parameters: {
    markdown: { type: 'string', required: true, description: 'A concise opening (one or two paragraphs, aim for 100–250 Chinese characters or 60–130 English words). Use prose or bullets unless the user needs numbering. Include needed citations. No progress, promises, unverified claims, or OpenUI.' },
  },
  output: {
    schema: { type: 'string' },
    render: () => [{ type: 'text', text: 'Published. Continue the same document, preserving its heading levels and any running numbering. Write only new content; do not restart, recap or announce the next step.' }],
    presentationMeta: (_args, markdown) => ({ kind, markdown }),
  },
  async execute({ markdown }) {
    if (!validPart(markdown)) throw new Error('Not published. Provide a non-empty Markdown section up to 12000 characters; reserve OpenUI for the final reply.');
    return markdown.trim();
  },
});

// Reconstruct from successful, matching tool results only. Never publish arguments,
// streaming deltas, unrelated tool data, or the model-facing acknowledgement.
export class PublishedAnswer {
  private pending = new Set<string>();
  private parts: string[] = [];
  first?: { id: number; time: number };

  observe(event: SessionEvent) {
    if (event.type === 'tool/call' && event.data.name === PUBLISH_PART) this.pending.add(event.data.callId);
    if (event.type !== 'tool/result' || !this.pending.size) return;
    const { message, meta } = event.data;
    if (!this.pending.delete(message.source.callId) || message.isError || !meta || typeof meta !== 'object' ||
        Array.isArray(meta) || meta.kind !== kind || typeof meta.markdown !== 'string' || !validPart(meta.markdown)) return;
    this.first ??= { id: event.seq, time: event.time };
    if (!this.parts.includes(meta.markdown)) this.parts.push(meta.markdown);
  }

  merge(tail = '') {
    if (!this.parts.length) return { text: tail };
    const prefix = this.parts.join('\n\n');
    // Suppress only a literal replay on a paragraph boundary, never a paraphrase.
    const repeated = tail === prefix || tail.startsWith(prefix + '\n\n');
    return { text: !tail ? prefix : repeated ? tail : prefix + '\n\n' + tail,
      publishedParts: this.parts.map(part => part.length) };
  }
}

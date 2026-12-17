import assert from 'node:assert/strict';
import test from 'node:test';
import { findExcerpt, searchableMessages, searchPattern, windowAround } from '../dist/host/search.mjs';

test('search preserves a late title hit and protects literal punctuation', () => {
  const keyword = '关键词[example]';
  const query = searchPattern(keyword);
  const title = '很长的标题'.repeat(12) + '关键词[Example]' + '后半部分'.repeat(12);
  const highlighted = windowAround(title, query, 22);
  assert.equal(highlighted[0].text, '…');
  assert.equal(highlighted.at(-1).text, '…');
  assert.deepEqual(highlighted.filter(part => part.match), [{ text: '关键词[Example]', match: true }]);
  assert.equal('关键词E'.search(query), -1);
});

test('body search gives exactly three lines on either side of a match', () => {
  const text = ['0', '1', '2', '3', 'SEARCH term, search', '5', '6', '7', '8'].join('\n');
  const excerpt = findExcerpt(text, searchPattern('search'));
  assert.deepEqual(excerpt.map(line => line.map(part => part.text).join('')), ['1', '2', '3', 'SEARCH term, search', '5', '6', '7']);
  assert.deepEqual(excerpt[3].filter(part => part.match).map(part => part.text), ['SEARCH', 'search']);
});

test('body search omits blank lines from the preview without expanding its source window', () => {
  const text = ['outside', '', 'First paragraph', '  ', 'She explained the result.', '', 'Last paragraph', '\t', 'outside'].join('\n');
  const excerpt = findExcerpt(text, searchPattern('explained'));
  assert.deepEqual(excerpt.map(line => line.map(part => part.text).join('')), [
    'First paragraph', 'She explained the result.', 'Last paragraph',
  ]);
  assert.deepEqual(excerpt[1].filter(part => part.match), [{ text: 'explained', match: true }]);
});

test('body search excludes working commentary, tool data, widget programs and hidden continue messages', () => {
  const text = text => ({ type: 'text', text });
  const prompt = (seq, kind, content) => ({ seq, time: seq + 100, type: 'user/message', data: { source: { kind }, content } });
  const answer = (seq, content) => ({ seq, time: seq + 100, type: 'assistant/message', data: { message: { content } } });
  const messages = searchableMessages([
    prompt(0, 'user', [text('visible user'), text('Chat attachment handles:\nprivate')]),
    prompt(1, 'agent-chat-continue', [text('hidden continue')]),
    answer(2, [text('working message'), { type: 'tool-call' }]),
    answer(3, [text('Final answer\n```openui-v1\nprivate widget source\n```')]),
  ]);
  assert.deepEqual(messages, [{ id: 0, time: 100, role: 'user', text: 'visible user' }, { id: 3, time: 103, role: 'assistant', text: 'Final answer\n' }]);
});

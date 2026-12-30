import test from 'node:test';
import assert from 'node:assert/strict';
import {marked} from 'marked';
import {caretOf, markdownBlocks, replaceBlock} from '../apps/web/src/markdown-blocks.ts';

const guide = [
  '# Guide', '', 'Intro with **bold** text.', '', '- one', '- two', '    - nested a', '        - deep b', '',
  '1. first', '2. second', '', '> quote line 1', '>', '> second para', '', '| a | b |', '|---|:-:|', '| 1 | 2 |', '',
  '```js', 'console.log(1)', '```', '', '    indented code', '', '[ref]: https://example.com', '',
  'Use [ref][] here.', '', '---', '', '## Part two', '', '- [ ] todo', '- [x] done', '',
].join('\n');

const types = markdown => markdownBlocks(markdown).map(block => block.token.type);
const edit = block => block.raw.slice(0, block.raw.length - block.trailing.length);

test('every block is a verbatim part of the document, in reading order', () => {
  const blocks = markdownBlocks(guide);
  assert.deepEqual(types(guide), [
    'heading', 'paragraph', 'list', 'list', 'blockquote', 'table', 'code', 'code', 'paragraph', 'hr', 'heading', 'list',
  ]);
  let end = 0;
  for (const block of blocks) {
    assert.ok(block.start >= end, block.raw);
    assert.equal(guide.slice(block.start, block.end), block.raw);
    end = block.end;
  }
});

test('the blocks render as the document does, each on its own', () => {
  const blocks = markdownBlocks(guide);
  const apart = blocks.map(block => block.html).join('').replace(/\s+/g, '');
  assert.equal(apart, marked.parse(guide, {async: false}).replace(/\s+/g, ''));
  // A link reference is resolved where it is used, although its definition is not a block.
  assert.match(blocks.find(block => block.raw.startsWith('Use')).html, /<a href="https:\/\/example\.com">ref<\/a>/);
  assert.equal(blocks.length, 12);
});

test('a block is edited without the line ends that separate it from the next', () => {
  const blocks = markdownBlocks(guide);
  assert.equal(blocks[0].trailing, '\n\n');
  assert.equal(edit(blocks[0]), '# Guide');
  assert.equal(blocks.find(block => block.raw.startsWith('| a')).trailing, '\n\n');
  assert.equal(blocks[2].trailing, '');
  assert.equal(blocks[1].trailing, '');
});

test('typing begins where the block was clicked', () => {
  const blocks = markdownBlocks(guide);
  const at = (index, aim) => edit(blocks[index]).slice(caretOf(blocks[index], aim));
  assert.equal(at(0), 'Guide');
  assert.equal(at(1), 'Intro with **bold** text.');
  assert.equal(at(10), 'Part two');
  assert.equal(at(2), '- one\n- two\n    - nested a\n        - deep b');
  assert.equal(at(2, {item: [1]}), 'two\n    - nested a\n        - deep b');
  assert.equal(at(2, {item: [1, 0]}), 'nested a\n        - deep b');
  assert.equal(at(2, {item: [1, 0, 0]}), 'deep b');
  assert.equal(at(3, {item: [1]}), 'second');
  assert.equal(at(11, {item: [1]}), 'done');
  assert.equal(at(11, {item: [0]}), 'todo\n- [x] done');
  assert.equal(at(4), 'quote line 1\n>\n> second para');
  assert.equal(at(4, {inner: 1}), 'second para');
  assert.equal(at(5), 'a | b |\n|---|:-:|\n| 1 | 2 |');
  assert.equal(at(5, {row: 2}), '1 | 2 |');
  assert.equal(at(6), 'console.log(1)\n```');
  assert.equal(at(7), 'indented code');
  assert.equal(at(9), '---');
});

test('a list nested with two spaces, and a quotation with a list, place their items too', () => {
  const source = '- one\n- two\n  - nested a\n  - nested b\n    continued\n\n> text\n>\n> - item x\n> - item y\n';
  const blocks = markdownBlocks(source);
  assert.equal(edit(blocks[0]).slice(caretOf(blocks[0], {item: [1, 1]})), 'nested b\n    continued');
  assert.equal(edit(blocks[1]).slice(caretOf(blocks[1], {item: [1]})), 'item y');
});

test('what is written replaces the block and keeps the document apart around it', () => {
  const source = '# Title\n\nIntro.\n\n- a\n- b\n\nAfter.';
  const [heading, intro, list] = markdownBlocks(source);
  const write = (block, draft) => replaceBlock(source, block, draft);
  assert.equal(write(heading, '# New title'), '# New title\n\nIntro.\n\n- a\n- b\n\nAfter.');
  assert.equal(write(heading, '# New title\n\nAdded paragraph'), '# New title\n\nAdded paragraph\n\nIntro.\n\n- a\n- b\n\nAfter.');
  assert.equal(write(intro, 'Changed.'), '# Title\n\nChanged.\n\n- a\n- b\n\nAfter.');
  assert.equal(write(list, '1. a\n2. b'), '# Title\n\nIntro.\n\n1. a\n2. b\n\nAfter.');
  assert.equal(write(list, '1. a\n\nMore\n\n'), '# Title\n\nIntro.\n\n1. a\n\nMore\n\nAfter.');
  // A block that was opened and left as it is changes nothing, and nothing is added after the last block.
  for (const block of markdownBlocks(source)) assert.equal(write(block, edit(block)), source);
  const page = markdownBlocks('Intro.\n\n# Last\n\n');
  assert.equal(replaceBlock('Intro.\n\n# Last\n\n', page[1], '# New'), 'Intro.\n\n# New');
  // The result is again a document of blocks at their own places.
  for (const text of [write(heading, '# New'), write(list, 'x\n\ny'), write(intro, '')]) {
    for (const block of markdownBlocks(text)) assert.equal(text.slice(block.start, block.end), block.raw);
  }
});

test('shortening the last block to a non-empty prefix is an edit', () => {
  for (const prefix of ['', 'Intro.\n\n']) {
    for (const ending of ['', '\n']) {
      const source = prefix + 'abcdef' + ending;
      const last = markdownBlocks(source).at(-1);
      assert.equal(replaceBlock(source, last, 'abc'), prefix + 'abc');
      assert.equal(replaceBlock(source, last, 'abcdef'), source);
    }
  }
});

test('a block that is emptied leaves, and its neighbours keep one blank line between them', () => {
  const source = 'First.\n\n- a\n- b\n\nLast.';
  const [, list] = markdownBlocks(source);
  const [first, , last] = markdownBlocks(source);
  assert.equal(replaceBlock(source, list, ''), 'First.\n\nLast.');
  assert.equal(replaceBlock(source, first, '   '), '- a\n- b\n\nLast.');
  assert.equal(replaceBlock(source, last, ''), 'First.\n\n- a\n- b');
  const only = markdownBlocks('- a\n- b\n\n')[0];
  assert.equal(replaceBlock('- a\n- b\n\n', only, ''), '');
  // The first block of a new document is written into an empty document.
  assert.equal(replaceBlock('', {start: 0, end: 0, trailing: ''}, '# Hello'), '# Hello');
  // A block that follows a table or a fenced block is separated from it.
  const fenced = '```\nconsole.log(1)\n```';
  assert.equal(replaceBlock(fenced, {start: fenced.length, end: fenced.length, trailing: ''}, 'After'), fenced + '\n\nAfter');
  assert.equal(replaceBlock('- a\n\n', {start: 6, end: 6, trailing: ''}, 'After'), '- a\n\nAfter');
});

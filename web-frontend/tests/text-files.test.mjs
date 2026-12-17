import test from 'node:test';
import assert from 'node:assert/strict';
import {decodeText, encodeText, fileKind, filePreview, fileSizeText, isMarkdown, lineEnds, looseText, readsAsText} from '../apps/web/src/text-files.ts';

const bytes = value => new Uint8Array(Buffer.from(value, 'utf8'));

test('a file is Markdown, text, binary or unknown by its name, and by its type where the name is silent', () => {
  assert.equal(fileKind('plan.md', 'text/plain'), 'markdown');
  assert.equal(fileKind('NOTES.MARKDOWN'), 'markdown');
  assert.equal(fileKind('notes', 'text/markdown'), 'markdown');
  // The service types a file by the name it was uploaded with, which a rename leaves behind: the name comes first.
  assert.equal(fileKind('plan.txt', 'text/markdown'), 'text');
  assert.equal(isMarkdown('plan.txt', 'text/markdown'), false);
  for (const name of ['notes.txt', 'data.json', 'run.py', 'style.css', 'page.html', 'drawing.svg', 'config.yml', '.env', 'README', 'Makefile']) {
    assert.equal(fileKind(name), 'text', name);
  }
  assert.equal(fileKind('sheet', 'application/json'), 'text');
  assert.equal(fileKind('notes;v=1', 'text/plain; charset=utf-8'), 'text');
  for (const name of ['photo.png', 'report.pdf', 'archive.tar.gz', 'library.wasm']) assert.equal(fileKind(name), 'binary', name);
  assert.equal(fileKind('blob.xyz'), 'unknown');
  assert.equal(fileKind('blob.xyz', 'image/png'), 'unknown');
});

test('a stated preview kind shows the file, and an unknown kind is read for text by its content', () => {
  assert.equal(filePreview('deck', 'application/octet-stream', 'office'), 'office');
  assert.equal(filePreview('paper', 'text/plain', 'pdf'), 'pdf');
  assert.equal(filePreview('clip', undefined, 'video'), 'video');
  assert.equal(filePreview('report', 'application/octet-stream', 'image'), 'image');
  assert.equal(filePreview('notes', 'application/octet-stream', 'text'), 'text');
  // A kind that is not one the service names is no kind at all.
  assert.equal(filePreview('report.pdf', undefined, 'docx'), 'pdf');
  // Older data states none: the type and the name decide as before.
  assert.equal(filePreview('chart.png', 'image/png'), 'image');
  assert.equal(filePreview('paper.pdf', undefined), 'pdf');
  assert.equal(filePreview('deck.pptx', undefined), 'office');
  assert.equal(filePreview('notes.txt', undefined), 'text');
  assert.equal(filePreview('archive.zip', undefined), 'binary');
  assert.equal(filePreview('blob.xyz', undefined), 'unknown');
  // Unknown is content: a name that reads like that of a binary file is read too. A text kind is shown as text.
  assert.equal(filePreview('payload.dat', 'application/octet-stream', 'unknown'), 'unknown');
  assert.equal(filePreview('payload.dat', 'application/octet-stream'), 'binary');
  assert.equal(filePreview('data.json', 'application/octet-stream', 'unknown'), 'text');
  assert.equal(filePreview('notes.txt', 'application/octet-stream', 'image'), 'image');
  assert.equal(filePreview('photo.png', 'application/octet-stream', 'text'), 'text');
});

test('bytes are text in their encoding with the byte order mark kept, or are not text at all', () => {
  assert.deepEqual(decodeText(bytes('héllo 中文\n')), {text: 'héllo 中文\n', encoding: 'utf-8'});
  assert.deepEqual(decodeText(new Uint8Array([0xef, 0xbb, 0xbf, 65])), {text: '\ufeffA', encoding: 'utf-8'});
  const wide = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hi', 'utf16le')]);
  assert.deepEqual(decodeText(new Uint8Array(wide)), {text: '\ufeffhi', encoding: 'utf-16le'});
  assert.equal(decodeText(new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0xff])), undefined);
  assert.equal(decodeText(new Uint8Array([0xc3])), undefined);
  // A sample that ends inside a character is not held against the file.
  assert.equal(decodeText(new Uint8Array([0xe4, 0xb8]), false)?.text, '');
  assert.equal(decodeText(bytes('%PDF-1.7 text')), undefined);
  assert.equal(looseText(new Uint8Array([65, 0xff, 66])), 'A\ufffdB');
});

test('bytes that no name calls text read as text once they are text throughout', () => {
  assert.equal(readsAsText(bytes('')), true);
  assert.equal(readsAsText(bytes('{"a": 1}\n')), true);
  assert.equal(readsAsText(new Uint8Array([0xe4, 0xb8])), true);
  // A UTF-16 file says so by its byte order mark; binary bytes remain binary.
  assert.equal(readsAsText(new Uint8Array([0xff, 0xfe, 0x68, 0x00])), true);
  assert.equal(readsAsText(new Uint8Array([0xfe, 0xff, 0x00, 0x68])), true);
  assert.equal(readsAsText(new Uint8Array([0xff, 0xfe, 0x00, 0x00, 0x01, 0x00])), false);
  for (const sample of [[0x50, 0x4b, 0x03, 0x04], [0x00, 0x41], [0x1b, 0x5b, 0x41], [0xc3, 0x28]]) {
    assert.equal(readsAsText(new Uint8Array(sample)), false, sample.join(','));
  }
});

test('text is written in its encoding with its byte order mark', () => {
  const text = 'héllo 中文 😀\n';
  for (const encoding of ['utf-8', 'utf-16le', 'utf-16be']) {
    assert.deepEqual(decodeText(encodeText(text, encoding, true)), {text: '\ufeff' + text, encoding}, encoding);
  }
  assert.deepEqual([...encodeText('A', 'utf-16le', true)], [0xff, 0xfe, 0x41, 0x00]);
  assert.deepEqual([...encodeText('A', 'utf-16be', true)], [0xfe, 0xff, 0x00, 0x41]);
  assert.deepEqual([...encodeText('A', 'utf-8', true)], [0xef, 0xbb, 0xbf, 0x41]);
  assert.deepEqual([...encodeText('A')], [0x41]);
});

test('the line ends of a text are put back where a field of the page keeps none', () => {
  assert.equal(lineEnds('one\r\ntwo\r\n'), '\r\n');
  assert.equal(lineEnds('one\ntwo\n'), '\n');
  assert.equal(lineEnds(''), '\n');
});

test('the size of a file is given in the units a page shows', () => {
  assert.equal(fileSizeText(19, 'en'), '19 byte');
  assert.equal(fileSizeText(2048, 'en'), '2 kB');
  assert.equal(fileSizeText(3 * 1024 * 1024, 'en'), '3 MB');
  assert.equal(fileSizeText(1536, 'zh-CN'), '1.5 kB');
});

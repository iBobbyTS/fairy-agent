import test from 'node:test';
import assert from 'node:assert/strict';
import {markdownHtml} from '../apps/web/src/markdown.ts';

const outside = ' target="_blank" rel="noopener noreferrer"';
const image = (href, alt = 'chart') => '<a href="' + href + '"' + outside + '><img src="' + href + '" alt="' + alt
  + '" referrerpolicy="no-referrer"></a>';

test('a reply is GitHub-flavored Markdown that keeps the line breaks of the plain text it replaces', () => {
  assert.equal(markdownHtml('**Done**\nnext line'), '<p><strong>Done</strong><br>next line</p>\n');
  assert.equal(markdownHtml('- one\n- two'), '<ul>\n<li>one</li>\n<li>two</li>\n</ul>\n');
  assert.equal(markdownHtml('Text that is only prose.'), '<p>Text that is only prose.</p>\n');
});

test('a link leaves the app in a new tab unless it addresses the app itself', () => {
  assert.equal(markdownHtml('[Open](https://example.com/a?b=1&c=2 "A & B")'),
    '<p><a href="https://example.com/a?b=1&amp;c=2" title="A &amp; B"' + outside + '>Open</a></p>\n');
  assert.equal(markdownHtml('[Home](/#ambient)'), '<p><a href="/#ambient">Home</a></p>\n');
  assert.equal(markdownHtml('[Here](#top)'), '<p><a href="#top">Here</a></p>\n');
  // An empty address would reload the app.
  assert.equal(markdownHtml('[Nowhere]()'), '<p>Nowhere</p>\n');
  assert.equal(markdownHtml('![alt]()'), '<p>alt</p>\n');
});

test('a remote image is requested without the portal address and opens full size in a new tab', () => {
  assert.equal(markdownHtml('![chart](https://example.com/c.png)'), '<p>' + image('https://example.com/c.png') + '</p>\n');
  assert.equal(markdownHtml('![chart](/static/c.png)'), '<p>' + image('/static/c.png') + '</p>\n');
  assert.equal(markdownHtml('![](https://example.com/c.png)'), '<p>' + image('https://example.com/c.png', '') + '</p>\n');
});

test('an address the portal cannot load stays a link', () => {
  assert.equal(markdownHtml('![chart](http://example.com/c.png)'), '<p><a href="http://example.com/c.png"' + outside + '>chart</a></p>\n');
  assert.equal(markdownHtml('![](http://example.com/c.png)'), '<p><a href="http://example.com/c.png"' + outside + '>http://example.com/c.png</a></p>\n');
});

test('attributes are quoted, so an address cannot add markup of its own', () => {
  assert.equal(markdownHtml('[q](https://example.com/"onmouseover="alert(1))'),
    '<p><a href="https://example.com/&quot;onmouseover=&quot;alert(1)"' + outside + '>q</a></p>\n');
  assert.equal(markdownHtml('[x](https://example.com/?a=1&b=2)'), '<p><a href="https://example.com/?a=1&amp;b=2"' + outside + '>x</a></p>\n');
});

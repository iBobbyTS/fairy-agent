import test from 'node:test';
import assert from 'node:assert/strict';
import {codeLanguage} from '../apps/web/src/code-languages.ts';
import {fileKind} from '../apps/web/src/text-files.ts';

test('the language of a file follows the extension of its name', () => {
  const language = name => codeLanguage(name)?.language.name;
  assert.equal(language('app.js'), 'javascript');
  assert.equal(language('app.jsx'), 'javascript');
  assert.equal(language('app.ts'), 'typescript');
  assert.equal(language('app.tsx'), 'typescript');
  assert.equal(language('data.json'), 'json');
  assert.equal(language('data.JSON'), 'json');
  assert.equal(language('styles.css'), 'css');
  assert.equal(language('page.html'), 'xml');
  assert.equal(language('chart.svg'), 'xml');
  assert.equal(language('run.py'), 'python');
  assert.equal(language('compose.yaml'), 'yaml');
  assert.equal(language('query.sql'), 'sql');
  for (const [name, expected] of [['setup.sh', 'shell'], ['deploy.ps1', 'powershell'], ['app.ini', 'properties'], ['.env', 'properties'],
    ['Cargo.toml', 'toml'], ['Dockerfile', 'dockerfile'], ['changes.patch', 'diff'], ['main.go', 'go'], ['lib.rs', 'rust'],
    ['gem.rb', 'ruby'], ['mod.lua', 'lua'], ['App.swift', 'swift'], ['main.c', 'c'], ['header.h', 'c'], ['impl.cpp', 'cpp'],
    ['Program.cs', 'csharp'], ['Main.kt', 'kotlin'], ['app.dart', 'dart'], ['view.mm', 'objectivec']]) {
    assert.equal(language(name), expected, name);
  }
  // A file that is not written in a language anyone named is plain text, and a document is not written here at all.
  for (const name of ['notes.txt', 'README', 'Makefile', 'list.csv', 'run.log', 'plan.md', 'data.lock', 'query.graphql']) {
    assert.equal(codeLanguage(name), undefined, name);
  }
  // Every extension that makes a file text has a kind, whether or not it has a language.
  assert.equal(fileKind('app.tsx'), 'text');
  assert.equal(fileKind('Dockerfile'), 'text');
  assert.equal(fileKind('query.graphql'), 'text');
});

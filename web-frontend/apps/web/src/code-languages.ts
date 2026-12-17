// The language a text file is written in, by the extension of its name, for the field it is written in. Files that
// are Markdown are read as documents and have no language here. A name that names no language leaves plain text.
import {LanguageSupport, StreamLanguage, type StreamParser} from '@codemirror/language';

// The languages of the field: by the extension of a name, one that makes a parsed language, or one read line by line.
type Parsed = Record<string, () => LanguageSupport>;
type Streamed = Record<string, StreamParser<unknown>>;
import {javascript} from '@codemirror/lang-javascript';
import {json} from '@codemirror/lang-json';
import {css} from '@codemirror/lang-css';
import {python} from '@codemirror/lang-python';
import {yaml} from '@codemirror/lang-yaml';
import {sql} from '@codemirror/lang-sql';
import {c, cpp, csharp, dart, java, kotlin, objectiveC, scala} from '@codemirror/legacy-modes/mode/clike';
import {xml} from '@codemirror/legacy-modes/mode/xml';
import {shell} from '@codemirror/legacy-modes/mode/shell';
import {powerShell} from '@codemirror/legacy-modes/mode/powershell';
import {properties} from '@codemirror/legacy-modes/mode/properties';
import {toml} from '@codemirror/legacy-modes/mode/toml';
import {dockerFile} from '@codemirror/legacy-modes/mode/dockerfile';
import {diff} from '@codemirror/legacy-modes/mode/diff';
import {go} from '@codemirror/legacy-modes/mode/go';
import {rust} from '@codemirror/legacy-modes/mode/rust';
import {ruby} from '@codemirror/legacy-modes/mode/ruby';
import {lua} from '@codemirror/legacy-modes/mode/lua';
import {swift} from '@codemirror/legacy-modes/mode/swift';
import {extensionOf} from './text-files.ts';

const same = <T>(value: T, ...names: string[]) => Object.fromEntries(names.map(name => [name, value]));

// Languages that are parsed. Each is made once it is asked for.
const parsed: Parsed = {
  ...same(() => javascript({jsx: true}), 'js', 'jsx', 'mjs', 'cjs'),
  ...same(() => javascript({typescript: true, jsx: true}), 'ts', 'tsx', 'mts', 'cts'),
  ...same(() => json(), 'json', 'jsonc', 'json5', 'jsonl'),
  ...same(() => css(), 'css', 'scss', 'less'),
  ...same(() => python(), 'py', 'pyi'),
  ...same(() => yaml(), 'yaml', 'yml'),
  ...same(() => sql(), 'sql'),
};

// Languages that are read line by line, as the smaller and older ones are.
const streamed: Streamed = {
  // Markup of any kind: XML and HTML, SVG, and the templates of Vue and Svelte.
  ...same(xml, 'html', 'htm', 'xhtml', 'xml', 'svg', 'vue', 'svelte'),
  ...same(shell, 'sh', 'bash', 'zsh', 'fish'),
  ...same(powerShell, 'ps1', 'psm1'),
  // Settings of a line at a time, whatever they are called.
  ...same(properties, 'ini', 'cfg', 'conf', 'config', 'properties', 'env', 'editorconfig', 'npmrc', 'gitignore', 'gitattributes'),
  ...same(diff, 'diff', 'patch'),
  ...same(c, 'c', 'h'),
  ...same(cpp, 'cc', 'cpp', 'cxx', 'hpp', 'hh'),
  ...same(java, 'java'),
  ...same(kotlin, 'kt', 'kts'),
  ...same(toml, 'toml'),
  ...same(go, 'go'),
  ...same(rust, 'rs'),
  ...same(ruby, 'rb'),
  ...same(lua, 'lua'),
  ...same(swift, 'swift'),
  ...same(csharp, 'cs'),
  ...same(objectiveC, 'mm'),
  ...same(dart, 'dart'),
  ...same(scala, 'scala'),
  dockerfile: dockerFile,
};

export function codeLanguage(name: string): LanguageSupport | undefined {
  const extension = extensionOf(name);
  const make = parsed[extension];
  if (make) return make();
  const mode = streamed[extension];
  // A mode that names itself by nothing is named by the extension that asked for it.
  return mode && new LanguageSupport(StreamLanguage.define({...mode, name: mode.name || extension}));
}

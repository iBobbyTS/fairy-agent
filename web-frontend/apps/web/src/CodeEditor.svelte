<script module lang="ts">
  import {Compartment, EditorState, type Extension} from '@codemirror/state';
  import {
    EditorView, drawSelection, highlightActiveLine, highlightActiveLineGutter, highlightSpecialChars, keymap, lineNumbers,
  } from '@codemirror/view';
  import {HighlightStyle, bracketMatching, foldGutter, indentOnInput, syntaxHighlighting} from '@codemirror/language';
  import {defaultKeymap, history, historyKeymap, indentWithTab} from '@codemirror/commands';
  import {highlightSelectionMatches, search, searchKeymap} from '@codemirror/search';
  import {closeBrackets} from '@codemirror/autocomplete';
  import {tags} from '@lezer/highlight';

  // The editor takes the colors of the page, which follow its color scheme, and adds a few of its own for what the
  // language of the file marks.
  const colors = HighlightStyle.define([
    {tag: tags.keyword, color: 'light-dark(#7a2fb8, #cba3ff)'},
    {tag: [tags.number, tags.bool, tags.null, tags.atom], color: 'light-dark(#9a4d00, #f2a65a)'},
    {tag: [tags.string, tags.special(tags.string), tags.character, tags.attributeValue, tags.regexp], color: 'light-dark(#0a6b45, #84d6a7)'},
    {tag: [tags.function(tags.variableName), tags.definition(tags.variableName), tags.function(tags.propertyName)], color: 'light-dark(#135fc2, #8dbdff)'},
    {tag: [tags.typeName, tags.className, tags.namespace], color: 'light-dark(#0c6a86, #7fd0e6)'},
    {tag: [tags.propertyName, tags.attributeName, tags.definition(tags.propertyName)], color: 'light-dark(#0c6a86, #7fd0e6)'},
    {tag: tags.comment, color: 'var(--agent-text-muted)', fontStyle: 'italic'},
    {tag: tags.invalid, color: 'light-dark(#b3261e, #ff8a80)'},
  ]);

  const theme = EditorView.theme({
    '&': {
      flex: '1 1 auto', minWidth: 0, minHeight: 0, overflow: 'hidden', color: 'var(--agent-text)',
      backgroundColor: 'var(--agent-surface)', border: '1px solid var(--agent-border)', borderRadius: '9px', fontSize: '14px',
    },
    '&.cm-focused': {outline: '2px solid var(--agent-focus)', outlineOffset: '1px'},
    '.cm-scroller': {overflow: 'auto', fontFamily: 'ui-monospace,SFMono-Regular,Menlo,monospace', lineHeight: '1.56'},
    '.cm-content': {padding: '12px 0', caretColor: 'var(--agent-text)'},
    '.cm-line': {padding: '0 12px 0 4px'},
    '.cm-gutters': {backgroundColor: 'var(--agent-surface)', color: 'var(--agent-text-muted)', border: 'none', paddingLeft: '8px'},
    '.cm-lineNumbers .cm-gutterElement': {minWidth: '24px', padding: '0 8px 0 4px'},
    '.cm-foldGutter .cm-gutterElement': {padding: '0 2px'},
    '.cm-activeLine': {backgroundColor: 'var(--agent-subtle)'},
    '.cm-activeLineGutter': {backgroundColor: 'var(--agent-subtle)', color: 'var(--agent-text)'},
    '.cm-foldPlaceholder': {
      backgroundColor: 'var(--agent-raised)', border: '1px solid var(--agent-border)', borderRadius: '4px', color: 'var(--agent-text-muted)',
    },
    '&.cm-focused .cm-cursor': {borderLeftColor: 'var(--agent-text)'},
    '.cm-selectionBackground, &.cm-focused .cm-selectionBackground, ::selection': {backgroundColor: 'var(--agent-selected)'},
    '.cm-selectionMatch': {backgroundColor: 'var(--agent-subtle)'},
    '.cm-matchingBracket, .cm-nonmatchingBracket': {backgroundColor: 'var(--agent-selected)', outline: 'none'},
    '.cm-searchMatch': {backgroundColor: 'light-dark(#fbe6a2, #5b4c14)', borderRadius: '2px'},
    '.cm-searchMatch.cm-searchMatch-selected': {backgroundColor: 'light-dark(#f3c94e, #8a6d12)'},
    '.cm-panels': {backgroundColor: 'var(--agent-surface)', color: 'var(--agent-text)', borderTop: '1px solid var(--agent-border)'},
    '.cm-panels-top': {borderBottom: '1px solid var(--agent-border)', borderTop: 'none'},
    '.cm-panel.cm-search': {padding: '6px 8px', fontSize: '13px', fontFamily: 'inherit'},
    '.cm-textfield': {
      backgroundColor: 'var(--agent-raised)', color: 'var(--agent-text)', border: '1px solid var(--agent-border)', borderRadius: '6px',
      padding: '3px 6px',
    },
    '.cm-button': {
      backgroundImage: 'none', backgroundColor: 'var(--agent-raised)', color: 'var(--agent-text)', border: '1px solid var(--agent-border)',
      borderRadius: '6px', padding: '3px 8px',
    },
    '.cm-button:hover': {backgroundColor: 'var(--agent-hover)'},
    '.cm-tooltip': {
      backgroundColor: 'var(--agent-raised)', border: '1px solid var(--agent-border)', color: 'var(--agent-text)', borderRadius: '9px',
      boxShadow: 'var(--agent-shadow-soft)',
    },
  });

  // What the editor says in its panels, in the languages of the page. What a language leaves out is said in English.
  const phrases: Record<string, Record<string, string>> = {
    'zh-CN': {
      Find: '查找', Replace: '替换', next: '下一个', previous: '上一个', all: '全部', 'match case': '区分大小写', 'by word': '整词',
      regexp: '正则表达式', replace: '替换', 'replace all': '全部替换', close: '关闭', 'Go to line': '跳到行', go: '跳转',
      'Current match': '当前匹配', 'replaced $ matches': '替换了 $ 处', 'replaced match on line $': '替换了第 $ 行的匹配',
      'on line': '在第', 'Fold line': '折叠该行', 'Unfold line': '展开该行', 'folded code': '折叠的代码', 'unfolded code': '展开的代码',
      'Selection deleted': '已删除选中内容',
    },
  };

  // A field that keeps to a length: a change that would go past it is not made.
  const limited = (maxlength: number): Extension => EditorState.transactionFilter.of(transaction => transaction.newDoc.length > maxlength ? [] : transaction);
</script>

<script lang="ts">
  import {untrack} from 'svelte';
  import {codeLanguage} from './code-languages.ts';

  let {value, name, label, language = 'en', maxlength = 1_000_000, onchange, onleave, onsave}: {
    // What the field holds. What is typed is reported, and what the page sets is shown where it is not what is typed.
    value: string;
    // The name of the file, which says what language it is written in.
    name: string;
    label: string;
    // The language of the page, for what the editor says in its panels.
    language?: string;
    maxlength?: number;
    onchange: (text: string) => void;
    // The field was left, as by a defocus of a field of the page.
    onleave: () => void;
    // The save of the page was asked for from the keyboard, which the page saves and not the browser.
    onsave: () => void;
  } = $props();
  let host = $state<HTMLElement>();
  // The editor itself is not state: only the page holds what is shown, and the editor follows it.
  let view: EditorView | undefined;
  const current = new Compartment();
  // What follows the file: its language, and what the page calls the field.
  let followed = $derived.by(() => {
    const parsed = codeLanguage(name);
    return [
      ...(parsed ? [parsed] : []),
      EditorView.contentAttributes.of({'aria-label': label, spellcheck: 'false', autocapitalize: 'off', autocorrect: 'off', autocomplete: 'off'}),
      EditorState.phrases.of(phrases[language] ?? {}),
    ];
  });

  $effect(() => {
    const element = host;
    if (!element) return;
    const created = new EditorView({
      parent: element,
      state: EditorState.create({
        doc: untrack(() => value),
        extensions: [
          lineNumbers(), highlightActiveLineGutter(), highlightSpecialChars(), history(), foldGutter(), drawSelection(),
          EditorState.allowMultipleSelections.of(true), indentOnInput(), bracketMatching(), closeBrackets(),
          highlightActiveLine(), highlightSelectionMatches(), search({top: true}), syntaxHighlighting(colors), theme,
          EditorView.lineWrapping, limited(untrack(() => maxlength)),
          // Tab indents, and is let go by Escape, so that the keyboard can leave the field.
          keymap.of([...defaultKeymap, ...historyKeymap, ...searchKeymap, indentWithTab, {key: 'Mod-s', run: () => { onsave(); return true; }}]),
          EditorView.domEventHandlers({focusout: () => { onleave(); return false; }}),
          EditorView.updateListener.of(update => { if (update.docChanged) onchange(update.state.doc.toString()); }),
          current.of(untrack(() => followed)),
        ],
      }),
    });
    view = created;
    return () => {
      view = undefined;
      created.destroy();
    };
  });

  $effect(() => {
    const next = followed;
    view?.dispatch({effects: current.reconfigure(next)});
  });

  // What the page sets is shown where it is not what the field holds, so that typing goes on as it was while a save
  // is running.
  $effect(() => {
    const text = value;
    const state = view?.state;
    if (state && state.doc.toString() !== text) view?.dispatch({changes: {from: 0, to: state.doc.length, insert: text}});
  });
</script>

<div class="code-editor" bind:this={host}></div>

<style>
  /* The field is as tall as the pane and scrolls inside. */
  .code-editor{display:flex;flex:1 1 auto;flex-direction:column;min-width:0;min-height:min(70vh,480px)}
</style>


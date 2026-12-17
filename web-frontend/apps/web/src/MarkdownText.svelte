<script lang="ts">
  import {renderMarkdown} from './markdown.ts';

  let {text}: {text: string} = $props();
  // A conversation is read again on every poll. A reply whose text did not change keeps its rendered markup.
  let source = '';
  let rendered = '';
  const markup = $derived.by(() => {
    if (source !== text) {
      source = text;
      rendered = renderMarkdown(text);
    }
    return rendered;
  });
</script>

<div class="markdown-text">{@html markup}</div>

<style>
  .markdown-text {line-height:1.55;overflow-wrap:anywhere}
  .markdown-text > :global(:first-child) {margin-top:0}
  .markdown-text > :global(:last-child) {margin-bottom:0}
  .markdown-text :global(:is(p,ul,ol,blockquote,pre,table,h1,h2,h3,h4,h5,h6,hr)) {margin:0 0 .6em}
  .markdown-text :global(:is(h1,h2,h3,h4,h5,h6)) {font-weight:650;line-height:1.3;margin-top:.2em}
  .markdown-text :global(h1) {font-size:1.2em}
  .markdown-text :global(h2) {font-size:1.12em}
  .markdown-text :global(h3) {font-size:1.06em}
  .markdown-text :global(:is(h4,h5,h6)) {font-size:1em}
  .markdown-text :global(:is(ul,ol)) {padding-inline-start:1.5em}
  .markdown-text :global(:is(li,blockquote) > :first-child) {margin-top:0}
  .markdown-text :global(:is(li,blockquote) > :last-child) {margin-bottom:0}
  .markdown-text :global(li > p) {margin-bottom:.3em}
  .markdown-text :global(blockquote) {padding-inline-start:.8em;border-inline-start:3px solid var(--agent-border);color:var(--agent-text-muted)}
  .markdown-text :global(a) {color:inherit;text-decoration:underline}
  .markdown-text :global(a:has(> img)) {display:inline-block;text-decoration:none}
  .markdown-text :global(img) {display:inline-block;max-width:100%;height:auto;margin:.2em 0;border-radius:8px;vertical-align:middle}
  .markdown-text :global(code) {font:.9em/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;padding:.1em .3em;border-radius:4px;
    background:color-mix(in srgb,var(--agent-text) 9%,transparent)}
  .markdown-text :global(pre) {max-width:100%;overflow:auto;padding:.65em .8em;border:1px solid var(--agent-border);border-radius:8px;
    background:color-mix(in srgb,var(--agent-text) 6%,transparent)}
  .markdown-text :global(pre code) {padding:0;background:none;font-size:.88em}
  .markdown-text :global(table) {display:block;max-width:100%;overflow:auto;border-collapse:collapse}
  .markdown-text :global(:is(th,td)) {border:1px solid var(--agent-border);padding:.3em .65em}
  .markdown-text :global(hr) {margin:.8em 0;border:0;border-top:1px solid var(--agent-border)}
  .markdown-text :global(li:has(> input[type='checkbox'])) {list-style:none;margin-inline-start:-1.5em}
  .markdown-text :global(input[type='checkbox']) {margin:0 .35em 0 0;accent-color:var(--agent-action)}
</style>
